/**
 * One trace as a waterfall: the request, job or page view that started it,
 * every call it made nested under its caller on one time axis, a span's
 * detail in the split panel, and the trace's log lines below. Its id copies,
 * and its lines open in Logs. A request or job whose spans weren't kept has
 * no waterfall to show: it says why, and offers its lines and the traces of
 * the same route or job that were kept.
 *
 * The page has two shapes. Where the panel fits beside the waterfall, it's
 * part of the page from its first frame, the trace's root standing in until a
 * span is picked, so nothing re-lays out as the trace arrives. Narrower, the
 * waterfall comes first and the panel only opens, over it, for a span tapped;
 * closing it gives focus back to the spans.
 */
import { SLOW_TRACE_MS, TRACE_SAMPLE_RATE } from '@ericminassian/platform-core';
import { Effect, Queue, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Mount, Subscription, UiSchema, type View } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureOf } from '#domain/errors';
import { fmtMs, fmtNum, momentFormat, shortId, shortTraceId } from '#domain/format';
import { layoutTrace, type TraceLayout, type TraceSpan } from '#domain/trace';
import { LEVEL_COLORS, LEVEL_TONE } from '../../../features/logs/levels.ts';
import {
  guessSpans,
  readSeen,
  RememberSeen,
  SeenTrace,
  SPANS_GUESS,
  seenKey,
} from '../../../features/traces/remembered.ts';
import { SpanDetail } from '../../../features/traces/SpanDetail.ts';
import { LegendRoom, statusWord, Waterfall } from '../../../features/traces/Waterfall.ts';
import {
  deploymentHref,
  type Here,
  hereOf,
  logsHref,
  pageTitle,
  stageOf,
  timeOf,
  tracesHref,
} from '../../../links.ts';
import { GetTrace } from '../../../queries/traces.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { CopyText } from '../../../ui/clipboard.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Icon } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import {
  Button,
  EmptyState,
  Ghost,
  IconButton,
  Panel,
  Skeleton,
  SkeletonText,
  Stat,
  StatusChip,
} from '../../../ui/parts.ts';

const TraceRoute = AppRoute.subset(['Trace']);

const TraceMessage = UiSchema.TaggedEnum({
  SelectedSpan: { value: Schema.String },
  ClosedSpan: {},
  ClosedPanel: { closed: Schema.Finite },
  ChangedOver: { over: Schema.Boolean },
  ClickedCopy: {},
  CompletedCopy: { ok: Schema.Boolean },
  ReadSeen: { key: Schema.String, trace: Schema.NullOr(SeenTrace) },
  ChangedTrace: {},
});

type Route = typeof TraceRoute.Type;
const seenOf = (route: Route) => seenKey(route.params.app, stageOf(route), route.params.trace);

/** The spans the waterfall draws while it's read, when they weren't counted: a guess. */
const guessOf = (route: Route, seen: SeenTrace | null) =>
  seen?.spans !== undefined
    ? null
    : {
        key: seenOf(route),
        rows: guessSpans(route.params.app, stageOf(route), seen?.title, route.search.kind === 'view'),
      };

/**
 * The request or job whose spans weren't kept, where that's the trace: it has one bar to draw, and
 * no span to inspect. A page view and the calls its page made are always written.
 */
const unkeptRoot = (layout: TraceLayout) =>
  layout.root !== undefined &&
  layout.root.event.t !== 'view' &&
  ![...layout.byValue.values()].some((s) => s.event.t === 'span')
    ? layout.root
    : undefined;

/** No such trace: nothing with its id in the week read, or the API knows of none. */
const missing = (result: AsyncResult.AsyncResult<{ readonly events: ReadonlyArray<unknown> }, ApiFailure>) =>
  AsyncResult.isSuccess(result)
    ? result.value.events.length === 0
    : AsyncResult.isFailure(result) && failureOf(result)?.kind === 'not_found';

/**
 * Focus back on the spans each time `closed` moves on (the panel closed): the tree holds the span
 * that was open, and its keys go on from there. A close button that's gone would leave it nowhere.
 */
const FocusSpans = Mount.make(
  'FocusSpans',
  { args: { closed: Schema.Finite } },
  (node: HTMLElement, initial, changes) =>
    Stream.runForEach(
      changes.pipe(
        Stream.changesWith((a, b) => a.closed === b.closed),
        Stream.filter(({ closed }) => closed !== initial.closed),
      ),
      () =>
        Effect.sync(() =>
          node.querySelector<HTMLElement>('[role="treegrid"]')?.focus({ preventScroll: true }),
        ),
    ).pipe(Effect.as(Component.noop)),
);

/** How long the span panel takes to leave, as it takes to come (`--motion-slow`). */
const PANEL_EXIT_MS = 200;

/** The span panel's exit, once it's played: its span goes, unseen. */
const PanelExit = Command.make('TracePanelExit', { args: { closed: Schema.Finite } }, ({ closed }) =>
  Effect.sleep(PANEL_EXIT_MS).pipe(Effect.as(closed)),
);

/**
 * Whether the span panel is drawn over the waterfall (a narrow frame's overlay, a phone's sheet) and
 * motion is welcome: closing it then plays an exit, as opening it plays an entrance. Beside the
 * waterfall it stays, the root in its place. The frame's CSS decides where it's drawn, by the
 * frame's width, so this asks the panel as the frame resizes.
 */
const PanelOver = Mount.makeStream('TracePanelOver', { args: {} }, (node: HTMLElement) =>
  Stream.callback<boolean>((queue) =>
    Effect.gen(function* () {
      const frame = node.closest('.frame');
      if (!(frame instanceof HTMLElement)) return;
      const still = window.matchMedia('(prefers-reduced-motion: reduce)');
      let last: boolean | undefined;
      const check = () => {
        const panel = frame.querySelector(':scope > .split');
        const over = panel !== null && getComputedStyle(panel).position !== 'relative' && !still.matches;
        if (over === last) return;
        last = over;
        Queue.offerUnsafe(queue, over);
      };
      check();
      const observer = new ResizeObserver(check);
      observer.observe(frame);
      still.addEventListener('change', check);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          observer.disconnect();
          still.removeEventListener('change', check);
        }),
      );
    }),
  ),
);

/** A log line's own fields, after its level and message. */
const LOG_BASE = new Set(['_p', 't', 'ts', 'app', 'stage', 'rev', 'trace', 'span', 'parent', 'level', 'msg']);

export const TracePage = Html.component({
  name: 'TracePage',
  props: Schema.Struct({ route: TraceRoute }),
  model: Schema.Struct({
    /**
     * The span picked, in the split panel. Until one is, the trace's root stands in where the panel
     * fits beside the waterfall; narrower, there's no panel.
     */
    selected: Schema.NullOr(Schema.String),
    /** How many times the panel has closed: each hands focus back to the spans. */
    closed: Schema.Finite,
    /** The panel is drawn over the waterfall, and plays its exit (`PanelOver`). */
    over: Schema.Boolean,
    /** The span whose panel is leaving (over the waterfall): it shows until it's gone. */
    closing: Schema.NullOr(Schema.String),
    /** What this browser saw of the trace (`key`: its app, stage and id), to draw it in its shape. */
    seen: Schema.NullOr(Schema.Struct({ key: Schema.String, trace: SeenTrace })),
    /**
     * The spans the waterfall draws while trace `key` is read, where they weren't counted but guessed
     * (`guessSpans`). Read, it takes the room its spans take: under it is only what came with them.
     */
    guess: Schema.NullOr(Schema.Struct({ key: Schema.String, rows: Schema.Finite })),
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
      onChange: () => TraceMessage.ChangedTrace(),
    },
  },
}).make({
  // What the trace showed last time, or the list said of it, read before the first paint.
  init: ({ props }) => {
    const key = seenOf(props.route);
    const trace = readSeen(key);
    return {
      selected: null,
      closed: 0,
      over: false,
      closing: null,
      seen: trace === null ? null : { key, trace },
      guess: guessOf(props.route, trace),
    };
  },
  subscriptions: ({ model, props }) => [
    ...(model.selected !== null
      ? [HtmlSubscription.shortcuts([{ key: 'Escape', message: TraceMessage.ClosedSpan() }])]
      : []),
    Subscription.make('seen', seenOf(props.route), (key) =>
      Stream.fromEffect(Effect.sync(() => TraceMessage.ReadSeen({ key, trace: readSeen(key) }))),
    ),
  ],
  update: {
    SelectedSpan: ($, { value }) => $.evolve({ selected: value, closing: null }),
    // Over the waterfall, the span stays in the panel while it leaves; beside it, the root takes its place.
    ClosedSpan: ($) => {
      const closed = $.model.closed + 1;
      const closing = $.model.over ? $.model.selected : null;
      const next = $.evolve({ selected: null, closed, closing });
      return closing === null
        ? next
        : next.run(
            PanelExit.make({ closed }).pipe(Command.map((n) => TraceMessage.ClosedPanel({ closed: n }))),
          );
    },
    ClosedPanel: ($, { closed }) =>
      $.model.closed === closed && $.model.closing !== null ? $.evolve({ closing: null }) : $.model,
    ChangedOver: ($, { over }) => (over === $.model.over ? $.model : $.evolve({ over })),
    ReadSeen: ($, { key, trace }) =>
      $.model.guess?.key === key || $.model.seen?.key === key
        ? $.model
        : $.evolve({ seen: trace === null ? null : { key, trace }, guess: guessOf($.props.route, trace) }),
    // Once read: what it showed, for the next time it's opened.
    ChangedTrace: ($) => {
      const result = $.queries.trace;
      const key = seenOf($.props.route);
      if (!AsyncResult.isSuccess(result) || result.waiting) return $.model;
      const layout = layoutTrace(result.value.events);
      const root = layout.root;
      if (root === undefined) return $.model;
      const trace = {
        title: `${root.op} ${root.name}`.trim(),
        kept: unkeptRoot(layout) === undefined,
        spans: layout.byValue.size,
      };
      const was = $.model.seen;
      return was?.key === key &&
        was.trace.title === trace.title &&
        was.trace.kept === trace.kept &&
        was.trace.spans === trace.spans
        ? $.model
        : $.evolve({ seen: { key, trace } }).run(
            RememberSeen.make({ seen: [{ key, trace }] }).pipe(Command.asNoop),
          );
    },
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
  // An id that leads nowhere is titled as not found, not by the id.
  head: ({ props, queries }) => [
    Head.title(
      pageTitle(
        missing(queries.trace) ? 'Not found' : `Trace ${shortTraceId(props.route.params.trace)}`,
        props.route,
      ),
    ),
  ],
  view: (h, model) => {
    const { route } = h.props;
    const { app, trace } = route.params;
    const stage = stageOf(route);
    const time = timeOf(route);
    const at = route.search.at;
    const result = h.queries.trace;
    const idLine = [h.span('Trace '), h.span.class('mono break-all text-[var(--heading)]').children(trace)];
    // The trace's lines may be older than the page's window: Logs reads the week.
    const linesHref = logsHref(app, { time: { range: '7d' }, stage }, { f: { trace } });
    const logs = h.a
      .class('btn')
      .attrs({ href: linesHref })
      .children(h.span.class('inline-flex').children(Icon(h, 'script')), 'Logs');
    const copy = Button(h, { icon: 'copy' }).on('click', TraceMessage.ClickedCopy()).children('Copy id');
    const header = <T extends View.Children<TraceMessage>, A extends View.Children<TraceMessage>>(
      title: T,
      actions: A,
    ) => traceHeader(h, { title, idLine, actions });
    const seen = model.seen?.key === seenOf(route) ? model.seen.trace : null;
    // A page view's trace, as this browser saw it or as the link that brought it said.
    const view = seen === null ? route.search.kind === 'view' : seen.title.startsWith('view ');
    // The span panel, or the root standing in for one (`placeholder`, which a narrow window hides).
    // A span whose panel is leaving stays in it until it's gone.
    const shown = model.selected ?? model.closing;
    const detail = SpanDetail(h, {
      key: 'detail',
      props: {
        app,
        stage,
        trace,
        ...(at === undefined ? {} : { at }),
        value: shown,
        time,
        placeholder: shown === null,
        view,
      },
      onEmit: { Closed: () => TraceMessage.ClosedSpan() },
    });

    if (AsyncResult.isInitial(result)) {
      // Drawn as it was last time, or as the list or the link said: a trace not known yet (a shared
      // link, an id typed) is drawn as kept, as most opened by hand are, and a page view's always is.
      const kept = seen?.kept ?? (view || (route.search.kept ?? true));
      const guess = model.guess?.key === seenOf(route) ? model.guess.rows : undefined;
      const space = seen === null ? -1 : seen.title.indexOf(' ');
      return Page(h, {
        children: [
          header(
            // The op and the name in their own type, as the title will be, so it's as tall.
            seen === null
              ? [
                  h.span.class('mono trace-op').children(SkeletonText(h, view ? 'view' : 'GET')),
                  h.span.class('mono trace-name').children(SkeletonText(h, '/api/items/:id')),
                ]
              : [
                  space < 0 ? null : h.span.class('mono trace-op').children(seen.title.slice(0, space)),
                  h.span.class('mono trace-name').children(seen.title.slice(space + 1)),
                ],
            [kept ? logs : null, copy],
          ),
          loading(h, kept ? { spans: seen?.spans ?? guess ?? SPANS_GUESS } : { linesHref }),
        ],
        split: kept ? [detail] : undefined,
      });
    }
    // Unread, it's named as this browser last saw it, else as a trace, its id in full under that (as
    // the link or the address has it): the header keeps the lines it loaded with. The heading's
    // name is the id in full all the same, read once.
    const unreadHeader = <A extends View.Children<TraceMessage>>(actions: A) =>
      seen === null
        ? traceHeader(h, {
            title: ['Trace', h.span.class('sr-only').children(` ${trace}`)],
            idLine: [
              h.span
                .class('mono break-all text-[var(--heading)]')
                .attr('aria-hidden', 'true')
                .children(trace),
            ],
            actions,
          })
        : header(
            [
              seen.title.indexOf(' ') < 0
                ? null
                : h.span.class('mono trace-op').children(seen.title.slice(0, seen.title.indexOf(' '))),
              h.span.class('mono trace-name').children(seen.title.slice(seen.title.indexOf(' ') + 1)),
            ],
            actions,
          );
    if (missing(result)) {
      return Page(h, {
        children: [
          // There's nothing to open in Logs or to copy: the id led nowhere.
          unreadHeader([]),
          Panel(h, {
            label: 'Trace',
            children: [
              // Named as typed and where it was looked for, as a missing session or flag is.
              EmptyState(h, {
                icon: 'waterfall',
                title: `No trace ${trace} on ${stage}`,
                children: [
                  'It may be older than the 7 days searched, or from another stage. ',
                  h.a
                    .class('link')
                    .attr('href', tracesHref(app, hereOf(route)))
                    .children('All traces'),
                ],
              }).class('wrap-anywhere'),
            ],
          }).key('missing'),
        ],
      });
    }
    if (!AsyncResult.isSuccess(result)) {
      const failure = failureOf(result);
      return Page(h, {
        children: [
          unreadHeader([logs, copy]),
          Panel(h, {
            label: 'Trace',
            children: [
              ErrorState(h, {
                key: 'error',
                props: { title: "Couldn't load the trace", ...(failure === undefined ? {} : { failure }) },
              }),
            ],
          }).key('failed'),
        ],
        // The span panel it loaded with stays, quiet (the same read): the page keeps its width.
        split: (seen?.kept ?? (view || (route.search.kept ?? true))) ? [detail] : undefined,
      });
    }
    const layout = layoutTrace(result.value.events);
    const root = layout.root;
    const when = momentFormat(h.reads.prefs.utc, 'ms');
    // A request or job that kept no spans has one bar to draw: the page says so instead.
    const unkept = unkeptRoot(layout);
    return Page(h, {
      children: [
        header(
          [
            root === undefined ? null : h.span.class('mono trace-op').children(root.op),
            h.span.class('mono trace-name').children(root === undefined ? trace : root.name),
          ],
          // A trace without spans offers its lines in its own panel: once is enough.
          [unkept === undefined ? logs : null, copy],
        ),
        factsRoom(h, [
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
        ]),
        unkept === undefined
          ? h.div
              .class('contents')
              // The panel leaving over the waterfall (`.split`'s exit in observe.css).
              .attr('data-span-closing', model.closing === null ? undefined : '')
              .onMount(FocusSpans({ closed: model.closed }))
              .children(
                h.div
                  .class('contents')
                  .onMount(
                    PanelOver({}).pipe(Mount.map((over: boolean) => TraceMessage.ChangedOver({ over }))),
                  )
                  .children(
                    Waterfall(h, {
                      key: 'waterfall',
                      props: {
                        app,
                        stage,
                        trace,
                        ...(at === undefined ? {} : { at }),
                        selected: model.selected,
                      },
                      onEmit: { Selected: ({ value }) => TraceMessage.SelectedSpan({ value }) },
                    }),
                  ),
              )
          : notKept(h, unkept, { app, here: { time, stage }, linesHref }),
        layout.lines.length > 0 ? traceLines(h, layout) : null,
      ],
      // No spans to inspect: the panel the frame kept for them folds away.
      split: unkept === undefined ? [detail] : undefined,
    });
  },
});

type TraceMessage = typeof TraceMessage.Type;

/**
 * What started the trace, its id, and what to do with it. The title waits on the trace; the id and
 * the actions are the address's, there from the first frame. On a phone the actions take a line of
 * their own under the title, which may take two.
 */
const traceHeader = <M, T extends View.Children<M>, I extends View.Children<M>, A extends View.Children<M>>(
  h: Html.H<M>,
  options: { readonly title: T; readonly idLine: I; readonly actions: A },
) =>
  h.header
    .class('flex flex-wrap items-end gap-x-4 gap-y-2')
    .children(
      h.div
        .class('grid min-w-0 flex-[1_1_min(100%,20rem)] gap-0.5')
        .children(
          h.h1.class('t-heading-xl trace-title flex min-w-0 items-baseline gap-2').children(options.title),
          h.p.class('t-secondary').children(options.idLine),
        ),
      h.div.class('flex flex-wrap items-center gap-2').children(options.actions),
    );

/**
 * The trace's facts, in a container of their own: four in a row where they fit whole, else two by
 * two, never three and one.
 */
const factsRoom = <M, C extends View.Children<M>>(h: Html.H<M>, facts: C) =>
  h.div.class('trace-facts-room').children(facts);

/** A link styled as a small button, its icon first. */
const linkButton = <M>(h: Html.H<M>, href: string, icon: 'script' | 'waterfall', label: string) =>
  h.a
    .class('btn')
    .attrs({ href, 'data-size': 's' })
    .children(h.span.class('inline-flex').children(Icon(h, icon)), label);

/**
 * In place of a waterfall of one bar: that the request's or job's spans weren't kept, and why (it
 * succeeded, was quick, and wasn't sampled), with its lines and the kept traces of its route or job.
 */
const notKept = <M>(
  h: Html.H<M>,
  root: TraceSpan,
  options: {
    readonly app: Parameters<typeof tracesHref>[0];
    readonly here: Here;
    readonly linesHref: string;
  },
) => {
  const e = root.event;
  const job = e.t === 'job';
  const what = job ? 'This job' : 'This request';
  const calls = root.unrecorded;
  const made =
    calls === undefined || calls.calls === 0
      ? `${what}'s spans weren't kept`
      : `${what} made ${fmtNum(calls.calls)} ${calls.calls === 1 ? 'call' : 'calls'} (${fmtMs(calls.ms)}) whose spans weren't kept`;
  const sampled = `1 in ${Math.round(1 / TRACE_SAMPLE_RATE)}`;
  // The rule says why only for a trace it would have dropped; otherwise it's stated as the rule.
  const why =
    !root.failed && root.duration < SLOW_TRACE_MS
      ? `: it succeeded, took under ${SLOW_TRACE_MS / 1000}s, and wasn't among the ${sampled} traces sampled.`
      : `. Spans are kept for failures, for requests and jobs taking ${SLOW_TRACE_MS / 1000}s or longer, and for ${sampled} traces.`;
  const kept =
    e.t === 'req'
      ? tracesHref(options.app, options.here, {
          f: { kind: 'req', routes: [`${e.method} ${e.route}`], recorded: true },
        })
      : e.t === 'job'
        ? tracesHref(options.app, options.here, {
            f: { kind: 'job', jobs: [`${e.kind}:${e.name}`], recorded: true },
          })
        : undefined;
  return Panel(h, {
    title: 'Spans not kept',
    children: [
      h.div
        .class('grid gap-3')
        .children(
          h.p.class('t-secondary max-w-[44rem]').children(`${made}${why}`),
          h.div
            .class('flex flex-wrap gap-2')
            .children(
              linkButton(h, options.linesHref, 'script', "Show this trace's logs"),
              kept === undefined
                ? null
                : linkButton(
                    h,
                    kept,
                    'waterfall',
                    job ? 'Find kept traces of this job' : 'Find kept traces on this route',
                  ),
            ),
        ),
    ],
  });
};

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

/** The span rows a skeleton draws at most: enough to fill the waterfall's tallest (560px) before it scrolls. */
const SKELETON_SPANS = 18;

/**
 * The page's shape under its header while the trace loads: its facts, and its spans (as many as it
 * had, where that's known) or the note that they weren't kept.
 */
const loading = <M>(h: Html.H<M>, shape: { readonly spans: number } | { readonly linesHref: string }) =>
  h.div
    .class('contents')
    .attr('aria-busy', 'true')
    .children(
      factsRoom(h, [
        h.div.class('stats trace-facts').children(
          [
            ['Outcome', '200'],
            ['Duration', '731ms'],
            ['Started', 'Dec 4, 13:11:49.338'],
            ['Deployment', 'tasgq7dp'],
          ].map(([label, like]) =>
            h.div
              .key(label!)
              .class('stat')
              .children(
                h.div.class('stat-label').children(label),
                h.div.class('stat-value').children(SkeletonText(h, like!)),
              ),
          ),
        ),
      ]),
      'linesHref' in shape
        ? Panel(h, {
            title: 'Spans not kept',
            children: [
              h.div
                .class('grid gap-3')
                .children(
                  h.p
                    .class('t-secondary max-w-[44rem]')
                    .children(
                      SkeletonText(
                        h,
                        "This request made 5 calls (51ms) whose spans weren't kept: it succeeded, took under 1s, and wasn't among the 1 in 20 traces sampled.",
                      ),
                    ),
                  h.div
                    .class('flex flex-wrap gap-2')
                    .children(
                      linkButton(h, shape.linesHref, 'script', "Show this trace's logs"),
                      Ghost(h, 'rounded-[var(--radius-control)]', [
                        linkButton(h, '#', 'waterfall', 'Find kept traces on this route'),
                      ]),
                    ),
                ),
            ],
          })
        : Panel(h, {
            title: 'Spans',
            description: null,
            flush: true,
            // The header's one line as it will be: the legend's place, and the buttons of a trace of calls.
            actions: [
              LegendRoom(h, []),
              ...(shape.spans > 1
                ? [
                    Ghost(h, 'rounded-[var(--radius-control)]', [
                      IconButton(h, { icon: 'treeview-expand', label: 'Expand all spans', size: 's' }),
                    ]),
                    Ghost(h, 'rounded-[var(--radius-control)]', [
                      IconButton(h, { icon: 'treeview-collapse', label: 'Collapse all spans', size: 's' }),
                    ]),
                  ]
                : []),
            ],
            children: [
              h.div.class('wf-scroll').children(
                h.div.class('wf').children(
                  h.div
                    .class('wf-head')
                    .attr('aria-hidden', 'true')
                    .children(
                      h.span('Span'),
                      h.span.class('text-right').children('Duration'),
                      h.span.class('wf-axis'),
                    ),
                  h.div.class('wf-viewport').children(
                    SPAN_ROWS.slice(0, Math.max(1, Math.min(shape.spans, SKELETON_SPANS))).map((s, i) =>
                      h.div
                        .key(String(i))
                        .class('wf-row wf-skeleton')
                        .children(
                          h.span
                            .class('wf-name')
                            .style({ '--depth': String(s.depth) })
                            .children(h.span.class('wf-toggle'), Skeleton(h, `h-3 max-w-full ${s.name}`)),
                          h.span.class('wf-dur').children(Skeleton(h, 'ml-auto h-3 w-10')),
                          h.span
                            .class('wf-track')
                            .children(
                              Skeleton(h, 'wf-bar').style({ left: `${s.start}%`, width: `${s.width}%` }),
                            ),
                        ),
                    ),
                  ),
                ),
              ),
            ],
          }),
    );

/** Rows for the skeleton's waterfall: a root, and calls nested under it, cycling. */
const SPAN_ROWS = Array.from({ length: SKELETON_SPANS }, (_, i) => {
  if (i === 0) return { depth: 0, name: 'w-40', start: 0, width: 100 };
  const shapes = [
    { depth: 1, name: 'w-28', width: 26 },
    { depth: 1, name: 'w-32', width: 34 },
    { depth: 2, name: 'w-24', width: 14 },
    { depth: 2, name: 'w-20', width: 15 },
    { depth: 1, name: 'w-28', width: 22 },
  ];
  const shape = shapes[(i - 1) % shapes.length]!;
  return { ...shape, start: ((i - 1) * 37) % (100 - shape.width) };
});
