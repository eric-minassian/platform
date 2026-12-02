/**
 * The traces that match, newest first, as a dense table: when each started,
 * what started it, its outcome, its duration (with a bar against the longest),
 * whether its spans were kept, and its deployment. Hundreds of rows at once
 * make a page miles long, so they're shown a page at a time. A row opens its
 * trace (a press, Enter or Space).
 */
import { TraceFilters, type TraceSummary } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtMs, fmtNum, shortId } from '#domain/format';
import { timeFormat } from '#domain/time';
import { traceHref } from '../../links.ts';
import { ListTraces } from '../../queries/traces.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Button, EmptyState, Panel, Skeleton, StatusChip } from '../../ui/parts.ts';

/** Rows shown at first, and added each time. */
const PAGE = 50;

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

/** A route or job's name: the method (or kind) quiet, then the path. */
export const RouteLabel = <M>(h: Html.H<M>, route: string) => {
  const space = route.indexOf(' ');
  const method = space > 0 ? route.slice(0, space) : undefined;
  const path = space > 0 ? route.slice(space + 1) : route;
  return h.span
    .class('route-label')
    .children(
      method === undefined ? null : [h.span.class('route-method').children(method), ' '],
      h.span.class('route-path').children(path),
    );
};

const TraceTableMessage = UiSchema.TaggedEnum({
  ClickedRow: { trace: Schema.String, at: Schema.Finite },
  ClickedMore: {},
});

export const TraceTableEvents = UiSchema.TaggedEnum({ Opened: { trace: Schema.String, at: Schema.Finite } });

export const TraceTable = Html.component({
  name: 'TraceTable',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    f: TraceFilters,
  }),
  model: Schema.Struct({ shown: Schema.Finite }),
  message: TraceTableMessage,
  events: TraceTableEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    traces: {
      query: ListTraces,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
        f: props.f,
        limit: 300,
      }),
    },
  },
}).make({
  init: () => ({ shown: PAGE }),
  update: {
    ClickedRow: ($, { trace, at }) => $.emit(TraceTableEvents.Opened({ trace, at })),
    ClickedMore: ($) => $.evolve({ shown: (n) => n + PAGE }),
  },
  view: (h, model) => {
    const { app, stage, time } = h.props;
    const here = { time, stage };
    const result = h.queries.traces;
    const read = AsyncResult.isSuccess(result) ? result.value.value : undefined;
    const traces = read?.traces ?? [];
    const rows = traces.slice(0, model.shown);
    const longest = Math.max(1, ...traces.map((t) => t.dur));
    const when = timeFormat(h.reads.prefs.utc, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const failure = read === undefined ? failureOf(result) : undefined;
    const row = (t: TraceSummary) => {
      const at = Date.parse(t.ts);
      const open = TraceTableMessage.ClickedRow({ trace: t.trace, at });
      // The name cell is the trace's link (open it in a new tab); the rest of the row opens it here.
      const cell = () => h.td.on('click', open);
      return h.tr
        .key(t.trace)
        .attrs({ 'data-clickable': '', tabindex: '0', 'aria-label': `${t.name}, ${when(t.ts)}` })
        .on('keydown', ({ key }) => (key === 'Enter' || key === ' ' ? open : undefined), {
          preventDefault: true,
        })
        .children(
          cell().class('mono t-small t-secondary whitespace-nowrap').children(when(t.ts)),
          h.td.attr('data-truncate', '').children(
            h.a
              .class('link block truncate')
              .attrs({ href: traceHref(app, here, t.trace, at), 'data-plain': '', tabindex: '-1' })
              .children(RouteLabel(h, t.name)),
          ),
          cell()
            .class('max-sm:hidden')
            .children(
              StatusChip(
                h,
                t.failed ? 'bad' : 'ok',
                t.status === undefined ? (t.failed ? 'Failed' : 'OK') : String(t.status),
              ),
            ),
          cell()
            .attr('data-numeric', '')
            .children(
              h.span.class('inline-flex items-center justify-end gap-2').children(
                h.span
                  .class('trace-bar max-sm:hidden')
                  .attrs({ 'aria-hidden': 'true', 'data-failed': t.failed ? '' : undefined })
                  .style({ width: `${Math.max(2, (t.dur / longest) * 96)}px` }),
                // On a phone the outcome column goes: a failed trace's duration turns red instead.
                h.span
                  .class('w-14 text-right tabular', t.failed && 'max-sm:text-[var(--bad)]')
                  .children(fmtMs(t.dur)),
              ),
            ),
          cell()
            .class('max-md:hidden whitespace-nowrap')
            .children(
              t.recorded
                ? 'Kept'
                : !t.calls
                  ? h.span.class('t-secondary').children('None')
                  : h.span
                      .class('t-secondary')
                      .children(h.span.class('tabular').children(fmtNum(t.calls)), ' not kept'),
            ),
          cell().class('mono t-small t-secondary max-md:hidden').children(shortId(t.rev)),
        );
    };
    const head = h.thead.children(
      h.tr.children(
        h.th.class('w-36').children('Started'),
        h.th.children('Started by'),
        h.th.class('w-28 max-sm:hidden').children('Outcome'),
        h.th.class('w-24 sm:w-40').attr('data-numeric', '').children('Duration'),
        h.th.class('w-28 max-md:hidden').children('Spans'),
        h.th.class('w-28 max-md:hidden').children('Deployment'),
      ),
    );
    const body =
      read === undefined && failure === undefined
        ? h.tbody.children(
            Array.from({ length: 8 }, (_, i) =>
              h.tr
                .key(String(i))
                .attr('aria-busy', 'true')
                .children(
                  h.td.children(Skeleton(h, 'h-3.5 w-24')),
                  h.td.children(
                    Skeleton(h, ['w-3/5', 'w-1/2', 'w-2/5', 'w-2/3'][i % 4] ?? 'w-1/2').class('h-3.5'),
                  ),
                  h.td.class('max-sm:hidden').children(Skeleton(h, 'h-3.5 w-12')),
                  h.td.children(Skeleton(h, 'ml-auto h-3.5 w-20')),
                  h.td.class('max-md:hidden').children(Skeleton(h, 'h-3.5 w-12')),
                  h.td.class('max-md:hidden').children(Skeleton(h, 'h-3.5 w-16')),
                ),
            ),
          )
        : h.tbody.children(rows.map(row));
    return Panel(h, {
      title: 'Newest first',
      description:
        read?.truncated === true
          ? `The newest ${fmtNum(traces.length)} that match; narrow the range or filters for the rest.`
          : undefined,
      flush: true,
      dimmed: AsyncResult.isSuccess(result) && result.waiting,
      children: [
        failure !== undefined
          ? h.p.class('t-secondary p-5').attr('role', 'alert').children(failureMessage(failure))
          : read !== undefined && traces.length === 0
            ? EmptyState(h, {
                icon: 'waterfall',
                title: 'No traces match',
                children: [
                  "Widen the time range or loosen the filters. Requests older than the stage's log retention are gone.",
                ],
              })
            : h.table.class('tbl table-fixed').attr('aria-label', 'Traces').children(head, body),
        traces.length > model.shown
          ? h.div.class('panel-footer flex items-center gap-2').children(
              h.span
                .class('t-small t-secondary tabular')
                .children(`${fmtNum(model.shown)} of ${fmtNum(traces.length)}`),
              Button(h, { size: 's' })
                .class('ml-auto')
                .on('click', TraceTableMessage.ClickedMore())
                .children(`Show ${fmtNum(Math.min(PAGE, traces.length - model.shown))} more`),
            )
          : null,
      ],
    });
  },
});
