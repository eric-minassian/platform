/**
 * The traces that match, newest first, as a dense table: when each started,
 * what started it, its outcome, its duration (with a bar against the longest),
 * whether its spans were kept, and its deployment. Hundreds of rows at once
 * make a page miles long, so they're shown a page at a time. A row opens its
 * trace (a press, Enter or Space).
 */
import { TraceFilters, type TraceSummary } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Subscription, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtMs, fmtNum, listMomentFormat, shortId } from '#domain/format';
import { traceHref } from '../../links.ts';
import { stageMemory } from '../../queries/remembered.ts';
import { ListTraces } from '../../queries/traces.ts';
import { windowArgs } from '../../queries/window.ts';
import { TraceKind } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Icon } from '../../ui/Icon.ts';
import { Moment } from '../../ui/Moment.ts';
import {
  Button,
  EmptyLoading,
  EmptyState,
  Ghost,
  HeldRoom,
  Panel,
  SkeletonText,
  StatusChip,
} from '../../ui/parts.ts';
import { Row, RowLink } from '../../ui/rows.ts';
import { Term } from '../../ui/Term.ts';
import { RememberSeen, seenKey } from './remembered.ts';

/** Rows shown at first, and added each time. */
const PAGE = 50;
/** The most traces read: when that many match, there are likely more. */
const LIMIT = 300;

/**
 * What the list showed last time, by stage and filters: its rows (a page at most, as a load shows)
 * and whether its footer was under them. Its next load draws as many rows.
 */
const Listed = Schema.Struct({ rows: Schema.Finite, footer: Schema.Boolean });
type Listed = typeof Listed.Type;
const listedMemory = stageMemory('traces', Listed);
const listedKey = (props: { readonly app: string; readonly stage: string; readonly f: TraceFilters }) =>
  [
    `${props.app}/${props.stage}`,
    ...Object.entries(props.f)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
      .toSorted(),
  ].join('&');

const RememberListed = Command.make(
  'RememberTraces',
  { args: { key: Schema.String, listed: Listed } },
  ({ key, listed }) => listedMemory.write(key, listed),
);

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
  ClickedRow: { trace: Schema.String, at: Schema.Finite, kept: Schema.Boolean, kind: TraceKind },
  ClickedMore: {},
  ReadRemembered: { key: Schema.String, listed: Schema.NullOr(Listed) },
  ChangedTraces: {},
});

/** A trace opened: whether its spans were kept and what started it, so its page opens in its shape. */
export const TraceTableEvents = UiSchema.TaggedEnum({
  Opened: { trace: Schema.String, at: Schema.Finite, kept: Schema.Boolean, kind: TraceKind },
});

/** The list's read: the chart over it watches it too (one request), to say a failure of both once. */
export const listArgs = ({
  props,
  reads,
}: {
  readonly props: {
    readonly app: AppName;
    readonly stage: StageName;
    readonly time: typeof TimeSearchSchema.Type;
    readonly f: TraceFilters;
  };
  readonly reads: { readonly prefs: { readonly refreshMs: number } };
}) => ({
  app: props.app,
  stage: props.stage,
  window: windowArgs(props.time, reads.prefs.refreshMs),
  f: props.f,
  limit: LIMIT,
});

export const TraceTable = Html.component({
  name: 'TraceTable',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    f: TraceFilters,
  }),
  model: Schema.Struct({
    shown: Schema.Finite,
    /** What this browser remembers the list showing (`key`: its stage and filters). */
    remembered: Schema.NullOr(Schema.Struct({ key: Schema.String, listed: Listed })),
  }),
  message: TraceTableMessage,
  events: TraceTableEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    traces: { query: ListTraces, args: listArgs, onChange: () => TraceTableMessage.ChangedTraces() },
  },
}).make({
  // What the list showed last time, read before the first paint so its loading rows are as many.
  init: ({ props }) => {
    const key = listedKey(props);
    const listed = listedMemory.read(key);
    return { shown: PAGE, remembered: listed === null ? null : { key, listed } };
  },
  subscriptions: ({ props }) => [
    Subscription.make('remembered', listedKey(props), (key) =>
      Stream.fromEffect(
        Effect.sync(() => TraceTableMessage.ReadRemembered({ key, listed: listedMemory.read(key) })),
      ),
    ),
  ],
  update: {
    ClickedRow: ($, { trace, at, kept, kind }) => $.emit(TraceTableEvents.Opened({ trace, at, kept, kind })),
    ClickedMore: ($) => $.evolve({ shown: (n) => n + PAGE }),
    ReadRemembered: ($, { key, listed }) =>
      listed === null || $.model.remembered?.key === key
        ? $.model
        : $.evolve({ remembered: { key, listed } }),
    // A load's first page: how many rows it shows, and whether the footer (more, or the limit) is under them.
    ChangedTraces: ($) => {
      const result = $.queries.traces;
      if (!AsyncResult.isSuccess(result) || result.waiting) return $.model;
      const read = result.value.value;
      const key = listedKey($.props);
      const n = read.traces.length;
      const listed = { rows: Math.min(n, PAGE), footer: n > PAGE || (read.truncated && n >= LIMIT) };
      const was = $.model.remembered;
      // What each row's page will show, so it opens in its own shape: its title, and the waterfall
      // or the note that its spans weren't kept (a page view's always are).
      const seen = RememberSeen.make({
        seen: read.traces.slice(0, PAGE).map((t) => ({
          key: seenKey($.props.app, $.props.stage, t.trace),
          trace: { title: t.name, kept: t.kind === 'view' || t.recorded },
        })),
      }).pipe(Command.asNoop);
      return was?.key === key && was.listed.rows === listed.rows && was.listed.footer === listed.footer
        ? $.run(seen)
        : $.evolve({ remembered: { key, listed } })
            .run(RememberListed.make({ key, listed }).pipe(Command.asNoop))
            .run(seen);
    },
  },
  view: (h, model) => {
    const { app, stage, time } = h.props;
    const here = { time, stage };
    const result = h.queries.traces;
    const read = AsyncResult.isSuccess(result) ? result.value.value : undefined;
    const traces = read?.traces ?? [];
    const rows = traces.slice(0, model.shown);
    const longest = Math.max(1, ...traces.map((t) => t.dur));
    const when = listMomentFormat(h.reads.prefs.utc);
    const moments = new Map(traces.map((t) => [t.trace, when(t.ts)]));
    // Any row of the read from an earlier day (shown yet or not, so a page more doesn't move the
    // column): the column is right-aligned, its times level whether a date comes first or not.
    const dated = [...moments.values()].some((m) => m.day !== undefined);
    const failure = read === undefined ? failureOf(result) : undefined;
    const remembered = model.remembered?.key === listedKey(h.props) ? model.remembered.listed : null;
    const row = (t: TraceSummary) => {
      const at = Date.parse(t.ts);
      // Whether its spans were kept and what started it, so its page opens in its shape.
      const kept = t.kind === 'view' || t.recorded;
      const open = TraceTableMessage.ClickedRow({ trace: t.trace, at, kept, kind: t.kind });
      const moment = moments.get(t.trace) ?? when(t.ts);
      // The whole row opens the trace; its name is the trace's link, to open it in a new tab.
      return Row(h, { open, label: `${t.name}, ${moment.full}` })
        .key(t.trace)
        .children(
          h.td
            .class('t-secondary')
            .attr('data-numeric', dated ? '' : undefined)
            .children(Moment(h, moment, t.ts)),
          h.td.attr('data-truncate', '').children(
            RowLink(h, traceHref(app, here, t.trace, at, kept, t.kind), { open })
              .class('block truncate')
              .children(RouteLabel(h, t.name)),
          ),
          h.td
            .class('max-sm:hidden')
            .children(
              StatusChip(
                h,
                t.failed ? 'bad' : 'ok',
                t.status === undefined ? (t.failed ? 'Failed' : 'OK') : String(t.status),
              ),
            ),
          h.td.attr('data-numeric', '').children(
            h.span.class('trace-dur').children(
              h.span
                .class('trace-bar max-sm:hidden')
                .attrs({ 'aria-hidden': 'true', 'data-failed': t.failed ? '' : undefined })
                .style({ width: `${Math.max(2, (t.dur / longest) * 72)}px` }),
              // On a phone the outcome column goes: a failed trace's duration turns red instead.
              h.span.class('tabular', t.failed && 'max-sm:text-[var(--bad)]').children(fmtMs(t.dur)),
            ),
          ),
          // Most traces' spans aren't kept, so only a kept one is marked; the rest are a faint dash,
          // the count they didn't keep in its tooltip (a root line counts only those).
          h.td.class('max-md:hidden whitespace-nowrap').children(
            t.recorded
              ? h.span.class('trace-kept').children(Icon(h, 'waterfall', 's'), 'Kept')
              : h.span
                  .class('t-secondary')
                  .attr(
                    'title',
                    t.calls
                      ? `${fmtNum(t.calls)} ${t.calls === 1 ? "span wasn't" : "spans weren't"} kept`
                      : "Spans weren't kept",
                  )
                  .children(
                    h.span.attr('aria-hidden', 'true').children('—'),
                    h.span.class('sr-only').children('Not kept'),
                  ),
          ),
          h.td.class('mono t-small t-secondary max-md:hidden').children(shortId(t.rev)),
        );
    };
    const head = h.thead.children(
      h.tr.children(
        // Today's times alone need less room than an earlier day's date and time.
        h.th
          .class(dated ? 'w-36' : 'w-24')
          .attr('data-numeric', dated ? '' : undefined)
          .children('Started'),
        h.th.children('Started by'),
        h.th.class('w-28 max-sm:hidden').children('Outcome'),
        h.th.class('w-24 sm:w-40').attr('data-numeric', '').children('Duration'),
        h.th.class('w-24 max-md:hidden').children(Term(h, { key: 'spans', props: { term: 'spans' } })),
        h.th.class('w-28 max-md:hidden').children('Deployment'),
      ),
    );
    const loading = read === undefined && failure === undefined;
    // While it's read, rows in the elements loaded ones draw (shimmers for their words, the outcome's
    // chip unseen under its own), as many as the list showed last time.
    const loadingBody = () =>
      h.tbody.children(
        Array.from({ length: remembered?.rows ?? 8 }, (_, i) =>
          h.tr
            .key(String(i))
            .attr('aria-busy', 'true')
            .children(
              h.td.class('t-secondary').children(SkeletonText(h, '10:30:12')),
              h.td
                .attr('data-truncate', '')
                .children(
                  h.span
                    .class('block truncate')
                    .children(
                      SkeletonText(
                        h,
                        ['GET /api/projects', 'POST /api/checkout', 'GET /', 'cron nightly'][i % 4]!,
                      ),
                    ),
                ),
              h.td.class('max-sm:hidden').children(Ghost(h, 'rounded-full', [StatusChip(h, 'ok', '200')])),
              h.td
                .attr('data-numeric', '')
                .children(
                  h.span
                    .class('trace-dur')
                    .children(
                      h.span.class('trace-bar max-sm:hidden invisible').style({ width: '24px' }),
                      h.span.class('tabular').children(SkeletonText(h, '120ms')),
                    ),
                ),
              h.td.class('max-md:hidden whitespace-nowrap').children(SkeletonText(h, 'Kept')),
              h.td.class('mono t-small t-secondary max-md:hidden').children(SkeletonText(h, 'a1b2c3d')),
            ),
        ),
      );
    const body = loading ? loadingBody() : h.tbody.children(rows.map(row));
    const footerLoading = () =>
      h.div
        .class('panel-footer flex items-center gap-2')
        .attr('aria-busy', 'true')
        .children(
          h.span.class('t-small t-secondary min-w-0').children(SkeletonText(h, '50 of 300')),
          Ghost(h, 'rounded-(--radius-control)', [Button(h, { size: 's' }).children('Show 50 more')]).class(
            'ml-auto shrink-0',
          ),
        );
    // Only when the read stopped at its limit: fewer than that is every trace that matches. Said
    // under the rows, where the list ends: over them it came in late and pushed every row down.
    const truncated = read?.truncated === true && traces.length >= LIMIT;
    const more = traces.length > model.shown;
    return Panel(h, {
      title: 'Newest first',
      flush: true,
      dimmed: AsyncResult.isSuccess(result) && result.waiting,
      children: [
        failure !== undefined
          ? // In the room the list took while it was read, so the card keeps its size. The chart over
            // it reads from the same place, and leaves the saying to this row when it failed too.
            HeldRoom(
              h,
              [
                remembered?.rows === 0
                  ? EmptyLoading(h, { body: true })
                  : h.table.class('tbl table-fixed').children(head, loadingBody()),
                remembered?.footer === true ? footerLoading() : null,
              ],
              [
                ErrorState(h, {
                  key: 'error',
                  props: { title: "Couldn't load the traces", inline: true, failure },
                }),
              ],
            )
          : loading && remembered?.rows === 0
            ? EmptyLoading(h, { body: true })
            : read !== undefined && traces.length === 0
              ? EmptyState(h, {
                  icon: 'waterfall',
                  title: 'No traces match',
                  children: [
                    "Widen the time range or loosen the filters. Requests older than the stage's log retention are gone.",
                  ],
                })
              : h.table.class('tbl table-fixed').attr('aria-label', 'Traces').children(head, body),
        loading && remembered?.footer === true
          ? footerLoading()
          : more || truncated
            ? h.div.class('panel-footer flex items-center gap-2').children(
                h.span
                  .class('t-small t-secondary tabular min-w-0')
                  .children(
                    more
                      ? truncated
                        ? `${fmtNum(model.shown)} of the newest ${fmtNum(traces.length)}. Narrow the range or filters for the rest.`
                        : `${fmtNum(model.shown)} of ${fmtNum(traces.length)}`
                      : `The newest ${fmtNum(traces.length)} that match. Narrow the range or filters for the rest.`,
                  ),
                more
                  ? Button(h, { size: 's' })
                      .class('ml-auto shrink-0')
                      .on('click', TraceTableMessage.ClickedMore())
                      .children(`Show ${fmtNum(Math.min(PAGE, traces.length - model.shown))} more`)
                  : null,
              )
            : null,
      ],
    });
  },
});
