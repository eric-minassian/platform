/**
 * One trace as a waterfall: the request, job or page view that started it,
 * every call it made nested under its caller on one time axis, the selected
 * span's detail in the split panel, and the trace's log lines below. Its id
 * copies, and its lines open in Logs.
 */
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, UiSchema } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtMs, shortId } from '#domain/format';
import { timeFormat } from '#domain/time';
import { layoutTrace, type TraceLayout } from '#domain/trace';
import { LEVEL_COLORS, LEVEL_TONE } from '../../../features/logs/levels.ts';
import { SpanDetail } from '../../../features/traces/SpanDetail.ts';
import { statusWord, Waterfall } from '../../../features/traces/Waterfall.ts';
import { deploymentHref, logsHref, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { GetTrace } from '../../../queries/traces.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { CopyText } from '../../../ui/clipboard.ts';
import { Icon } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import { Button, EmptyState, PageHeader, Panel, Skeleton, Stat, StatusChip } from '../../../ui/parts.ts';

const TraceRoute = AppRoute.subset(['Trace']);

const TraceMessage = UiSchema.TaggedEnum({
  SelectedSpan: { value: Schema.String },
  ClosedSpan: {},
  ClickedCopy: {},
  CompletedCopy: { ok: Schema.Boolean },
});

/** A log line's own fields, after its level and message. */
const LOG_BASE = new Set(['_p', 't', 'ts', 'app', 'stage', 'rev', 'trace', 'span', 'parent', 'level', 'msg']);

export const TracePage = Html.component({
  name: 'TracePage',
  props: Schema.Struct({ route: TraceRoute }),
  model: Schema.Struct({
    /** The span in the split panel; the trace's root until one is picked. */
    selected: Schema.NullOr(Schema.String),
    /** Whether the split panel shows. */
    open: Schema.Boolean,
  }),
  message: TraceMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    trace: {
      query: GetTrace,
      args: ({ props }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        trace: props.route.params.trace,
        ...(props.route.search.at === undefined ? {} : { at: props.route.search.at }),
      }),
    },
  },
}).make({
  init: () => ({ selected: null, open: true }),
  subscriptions: ({ model }) =>
    model.open ? [HtmlSubscription.shortcuts([{ key: 'Escape', message: TraceMessage.ClosedSpan() }])] : [],
  update: {
    SelectedSpan: ($, { value }) => $.evolve({ selected: value, open: true }),
    ClosedSpan: ($) => $.evolve({ open: false }),
    ClickedCopy: ($) =>
      $.run(
        CopyText.make({ text: $.props.route.params.trace }).pipe(
          Command.map((ok) => TraceMessage.CompletedCopy({ ok })),
        ),
      ),
    CompletedCopy: ($, { ok }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: ok
          ? { id: 'copied-trace', title: 'Copied the trace id', type: 'success' }
          : { id: 'copied-trace', title: "Couldn't copy to the clipboard", type: 'error' },
      }),
  },
  head: ({ props }) => [Head.title(pageTitle(`Trace ${shortId(props.route.params.trace)}`, props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const { app, trace } = route.params;
    const stage = stageOf(route);
    const time = timeOf(route);
    const at = route.search.at;
    const result = h.queries.trace;
    const idLine = [h.span('Trace '), h.span.class('mono break-all text-[var(--heading)]').children(trace)];
    // The trace's lines may be older than the page's window: Logs reads the week.
    const logs = h.a
      .class('btn')
      .attrs({ href: logsHref(app, { time: { range: '7d' }, stage }, { f: { trace } }) })
      .children(h.span.class('inline-flex').children(Icon(h, 'script')), 'Logs');
    const copy = Button(h, { icon: 'copy' }).on('click', TraceMessage.ClickedCopy()).children('Copy id');

    if (AsyncResult.isInitial(result)) return Page(h, { children: [loading(h)] });
    if (!AsyncResult.isSuccess(result)) {
      const failure = failureOf(result);
      return Page(h, {
        children: [
          PageHeader(h, { title: shortId(trace), about: idLine, actions: [logs, copy] }),
          Panel(h, {
            label: 'Trace',
            children: [
              h.p
                .class('t-secondary')
                .attr('role', 'alert')
                .children(failure === undefined ? "This trace couldn't be read." : failureMessage(failure)),
            ],
          }),
        ],
      });
    }
    if (result.value.events.length === 0) {
      return Page(h, {
        children: [
          PageHeader(h, { title: shortId(trace), about: idLine, actions: [logs, copy] }),
          Panel(h, {
            label: 'Trace',
            children: [
              EmptyState(h, {
                icon: 'waterfall',
                title: 'No events with this trace id in the last 7 days',
                children: ['Check the stage (traces are per stage), or that the id is complete.'],
              }),
            ],
          }),
        ],
      });
    }

    const layout = layoutTrace(result.value.events);
    const root = layout.root;
    const when = timeFormat(h.reads.prefs.utc, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      fractionalSecondDigits: 3,
    });
    return Page(h, {
      children: [
        h.header
          .class('flex flex-wrap items-end gap-x-4 gap-y-2')
          .children(
            h.div
              .class('grid min-w-0 flex-1 gap-0.5')
              .children(
                h.h1
                  .class('t-heading-xl trace-title flex min-w-0 items-baseline gap-2')
                  .children(
                    root === undefined
                      ? h.span.class('mono truncate').children(trace)
                      : [
                          h.span.class('mono trace-op').children(root.op),
                          h.span.class('mono min-w-0 truncate').children(root.name),
                        ],
                  ),
                h.p.class('t-secondary').children(idLine),
              ),
            h.div.class('flex flex-wrap items-center gap-2').children(logs, copy),
          ),
        h.div
          .class('stats trace-facts')
          .attr('role', 'group')
          .attr('aria-label', 'This trace')
          .children(
            h.div
              .class('stat')
              .children(
                h.div.class('stat-label').children('Outcome'),
                h.div
                  .class('stat-value')
                  .children(
                    root === undefined
                      ? '—'
                      : StatusChip(
                          h,
                          root.failed ? 'bad' : 'ok',
                          root.event.t === 'req'
                            ? `${root.status}${root.failed ? ' error' : ''}`
                            : statusWord(root),
                        ),
                  ),
              ),
            Stat(h, { label: 'Duration', value: fmtMs(root?.duration ?? layout.total) }),
            Stat(h, { label: 'Started', value: when(layout.t0) }),
            h.div.class('stat').children(
              h.div.class('stat-label').children('Deployment'),
              h.div.class('stat-value').children(
                root === undefined
                  ? '—'
                  : h.a
                      .class('link mono')
                      .attr('href', deploymentHref(app, { time, stage }, root.event.rev))
                      .children(shortId(root.event.rev)),
              ),
            ),
          ),
        Waterfall(h, {
          key: 'waterfall',
          props: { app, stage, trace, ...(at === undefined ? {} : { at }), selected: model.selected },
          onEmit: { Selected: ({ value }) => TraceMessage.SelectedSpan({ value }) },
        }),
        layout.lines.length > 0 ? traceLines(h, layout) : null,
      ],
      split: model.open
        ? [
            SpanDetail(h, {
              key: 'detail',
              props: { app, stage, trace, ...(at === undefined ? {} : { at }), value: model.selected, time },
              onEmit: { Closed: () => TraceMessage.ClosedSpan() },
            }),
          ]
        : undefined,
    });
  },
});

/** Lines written during the trace, each with the span it was written in. */
const traceLines = <M>(h: Html.H<M>, layout: TraceLayout) =>
  Panel(h, {
    title: 'Logs',
    description: 'Lines written during the trace, with the span each was written in',
    flush: true,
    children: [
      h.ul
        .class('trace-lines')
        .attr('aria-label', 'Log lines in this trace')
        .children(
          layout.lines.map((l) => {
            const rest =
              l.event.t === 'log'
                ? Object.fromEntries(Object.entries(l.event).filter(([k]) => !LOG_BASE.has(k)))
                : undefined;
            const fields =
              rest !== undefined && Object.keys(rest).length > 0 ? JSON.stringify(rest) : undefined;
            const owner = l.span === undefined ? undefined : layout.byValue.get(l.span);
            return h.li
              .key(l.key)
              .class('trace-line')
              .attr('data-tone', LEVEL_TONE[l.level])
              .children(
                h.span.class('trace-line-at').children(`+${fmtMs(l.at)}`),
                h.span.class('trace-line-level').children(
                  h.span
                    .class('log-swatch')
                    .attr('aria-hidden', 'true')
                    .style({ background: LEVEL_COLORS[l.level] ?? 'var(--chart-1)' }),
                  l.level,
                ),
                h.span
                  .class('trace-line-text')
                  .children(
                    l.text,
                    fields === undefined ? null : h.span.class('t-secondary').children(` ${fields}`),
                  ),
                h.span.class('trace-line-owner').children(owner?.label ?? ''),
              );
          }),
        ),
    ],
  });

/** The page's shape while the trace loads: its header, facts and spans. */
const loading = <M>(h: Html.H<M>) =>
  h.div
    .class('grid gap-5')
    .attr('aria-busy', 'true')
    .children(
      h.div
        .class('grid gap-2')
        .children(Skeleton(h, 'h-7 w-80 max-w-[70%]'), Skeleton(h, 'h-4 w-72 max-w-full')),
      h.div
        .class('stats trace-facts')
        .children(
          ['Outcome', 'Duration', 'Started', 'Deployment'].map((label) =>
            h.div
              .key(label)
              .class('stat')
              .children(h.div.class('stat-label').children(label), Skeleton(h, 'my-1 h-5 w-20')),
          ),
        ),
      Panel(h, {
        title: 'Spans',
        flush: true,
        children: [
          h.div.class('grid').children(
            [
              { depth: 0, name: 'w-40', start: 0, width: 100 },
              { depth: 1, name: 'w-28', start: 2, width: 26 },
              { depth: 1, name: 'w-32', start: 30, width: 34 },
              { depth: 2, name: 'w-24', start: 32, width: 14 },
              { depth: 2, name: 'w-20', start: 48, width: 15 },
              { depth: 1, name: 'w-28', start: 66, width: 32 },
            ].map((s) =>
              h.div
                .key(`${s.depth}-${s.start}`)
                .class('wf-row wf-skeleton')
                .children(
                  h.span
                    .style({ paddingLeft: `${s.depth + 1.5}rem` })
                    .children(Skeleton(h, `h-3 max-w-full ${s.name}`)),
                  Skeleton(h, 'h-3 w-10 justify-self-end'),
                  h.span
                    .class('wf-track')
                    .children(Skeleton(h, 'wf-bar').style({ left: `${s.start}%`, width: `${s.width}%` })),
                ),
            ),
          ),
        ],
      }),
    );
