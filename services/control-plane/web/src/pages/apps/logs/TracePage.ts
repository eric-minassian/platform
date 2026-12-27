/**
 * One trace as a waterfall: the request, run or page view that started it, every call it made nested
 * under its caller on one time axis, a span's detail in the inspector, and the lines it wrote below.
 * One whose spans weren’t kept has no waterfall to show: it says why, and offers its lines and the
 * traces of the same route or job that were kept.
 *
 * Where the inspector fits beside the waterfall, it's part of the page from its first frame, the
 * trace's root standing in until a span is picked (`item`, in the address), so nothing re-lays out as
 * the trace arrives. Narrower, the inspector only opens, over the waterfall, for a span tapped.
 */
import '../../../styles/trace.css';
import { SLOW_TRACE_MS, TRACE_SAMPLE_RATE } from '@ericminassian/platform-core';
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, Subscription, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { type ApiFailure, failureOf } from '#domain/errors';
import { fmtMs, momentFormat, plural, shortId, shortTraceId } from '#domain/format';
import { JOB_KINDS } from '#domain/jobs';
import { layoutTrace, type TraceLayout, type TraceSpan } from '#domain/trace';
import { LEVEL_TONE } from '../../../features/logs/levels.ts';
import {
  guessSpans,
  readSeen,
  RememberSeen,
  SeenTrace,
  SPANS_GUESS,
  seenKey,
} from '../../../features/traces/remembered.ts';
import { SpanDetail } from '../../../features/traces/SpanDetail.ts';
import { extraFields, outcomeOf, traceTitle } from '../../../features/traces/spans.ts';
import { Waterfall } from '../../../features/traces/Waterfall.ts';
import { type Way, WAYS, waysOf } from '../../../features/traces/ways.ts';
import { deploymentHref, type Here, hereOf, logsHref, pageTitle, stageOf } from '../../../links.ts';
import { GetTrace } from '../../../queries/trace.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { CopyButton } from '../../../ui/CopyButton.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Icon } from '../../../ui/Icon.ts';
import { ItemHeader } from '../../../ui/ItemHeader.ts';
import { missing as nothingAt, NotFound } from '../../../ui/NotFound.ts';
import { Page } from '../../../ui/Page.ts';
import { Ghost, IconButton, Panel, Skeleton, SkeletonText, Status } from '../../../ui/parts.ts';

const TraceRoute = AppRoute.subset(['Trace']);

const TraceMessage = UiSchema.TaggedEnum({
  SelectedSpan: { value: Schema.String },
  ClosedSpan: {},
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
 * The request or job whose spans weren’t kept, where that's the trace: it has one bar to draw, and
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

/** What started the trace, in the console's words: "Request", "Queue job", "Page view". */
const kindWord = (root: TraceSpan): string =>
  root.event.t === 'req'
    ? 'Request'
    : root.event.t === 'view'
      ? 'Page view'
      : root.event.t === 'job'
        ? (JOB_KINDS[root.event.kind]?.label ?? 'Job run')
        : 'Call';

export const TracePage = Html.component({
  name: 'TracePage',
  props: Schema.Struct({ route: TraceRoute }),
  model: Schema.Struct({
    /** What this browser saw of the trace (`key`: its app, stage and id), to draw it in its shape. */
    seen: Schema.NullOr(Schema.Struct({ key: Schema.String, trace: SeenTrace })),
    /**
     * The spans the waterfall draws while trace `key` is read, where they weren't counted but guessed
     * (`guessSpans`). Read, it takes the room its spans take: under it is only what came with them.
     */
    guess: Schema.NullOr(Schema.Struct({ key: Schema.String, rows: Schema.Finite })),
  }),
  message: TraceMessage,
  // Optional only for `Router.prefetch` (`ConsoleProvider`): its walk renders this view without them.
  reads: { prefs: { owner: ConsoleKey, optional: true } },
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
      seen: trace === null ? null : { key, trace },
      guess: guessOf(props.route, trace),
    };
  },
  subscriptions: ({ props }) => [
    Subscription.make('seen', seenOf(props.route), (key) =>
      Stream.fromEffect(Effect.sync(() => TraceMessage.ReadSeen({ key, trace: readSeen(key) }))),
    ),
  ],
  update: {
    SelectedSpan: ($, { value }) =>
      $.props.route.search.item === value
        ? $.model
        : $.run(
            Router.patchSearch(
              TraceRoute,
              $.props.route,
              { item: value },
              { history: $.props.route.search.item === undefined ? 'push' : 'replace' },
            ).pipe(Command.asNoop),
          ),
    ClosedSpan: ($) =>
      $.run(
        Router.patchSearch(TraceRoute, $.props.route, { item: undefined }, { history: 'replace' }).pipe(
          Command.asNoop,
        ),
      ),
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
        title: traceTitle(root),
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
    const here = hereOf(route);
    const at = route.search.at;
    const result = h.queries.trace;
    // The trace's lines may be older than the page's window: Logs reads the week.
    const linesHref = logsHref(app, { time: { range: '7d' }, stage }, { view: 'lines', f: { trace } });
    const seen = model.seen?.key === seenOf(route) ? model.seen.trace : null;
    // A page view's trace, as this browser saw it or as the link that brought it said.
    const view = seen === null ? route.search.kind === 'view' : seen.title.startsWith('view ');
    const held = `${app}/${stage}/trace/${trace}`;
    const id = h.span
      .class('trace-id')
      .children(
        h.span.children('trace ', h.span.class('mono break-all').children(trace)),
        CopyButton(h, { key: 'copy', props: { text: trace, what: 'the trace’s id', size: 'xs' } }),
      );
    const lines = linkButton(h, { href: linesHref, icon: 'logs', label: 'Its lines' });
    const layout = AsyncResult.isSuccess(result) ? layoutTrace(result.value.events) : undefined;
    const item = route.search.item;
    // The span picked, or the root standing in for one (`placeholder`, which a narrow window hides).
    const picked = item !== undefined && layout?.byValue.has(item) === true ? item : null;
    const detail = SpanDetail(h, {
      key: 'detail',
      props: {
        app,
        stage,
        trace,
        ...(at === undefined ? {} : { at }),
        value: picked,
        here,
        placeholder: picked === null,
        view,
      },
      onEmit: { Closed: () => TraceMessage.ClosedSpan() },
    });

    if (missing(result))
      return Page(h, {
        children: NotFound(h, {
          title: nothingAt(h, 'trace', trace, `on ${stage}`),
          body: 'It may be older than the 7 days searched, or belong to another stage.',
          action: { href: logsHref(app, here), label: 'All requests' },
        }),
      });
    // Drawn as it was last time, or as the list or the link said: a trace not known yet (a shared
    // link, an id typed) is drawn as kept, as most opened by hand are, and a page view's always is.
    const likelyKept = seen?.kept ?? (view || (route.search.kept ?? true));
    if (layout === undefined) {
      const failure = failureOf(result);
      const guess = model.guess?.key === seenOf(route) ? model.guess.rows : undefined;
      return Page(h, {
        children: [
          ItemHeader(h, {
            title: seen?.title ?? (failure === undefined ? undefined : `Trace ${shortTraceId(trace)}`),
            noun: 'Trace',
            held,
            ...(view ? {} : { beside: [failure === undefined ? undefined : null] }),
            // The id is the address's: there from the first frame, where it will be.
            facts:
              failure === undefined
                ? [undefined, null, undefined, undefined, view ? null : undefined, id]
                : [id],
            usual: [44, 0, 40, 150, 58],
            actions: [
              ...Array.from({ length: WAYS }, () => (failure === undefined ? undefined : null)),
              likelyKept ? lines : null,
            ],
          }),
          failure === undefined
            ? loading(h, likelyKept ? { spans: seen?.spans ?? guess ?? SPANS_GUESS } : { linesHref })
            : ErrorState(h, { key: 'error', props: { title: 'Couldn’t load the trace', failure } }),
        ],
        inspector: likelyKept && failure === undefined ? [detail] : undefined,
      });
    }
    const utc = h.reads.prefs?.utc === true;
    const root = layout.root;
    // A page view only shows, so it ended no way or other.
    const ended = root === undefined || root.event.t === 'view' ? undefined : outcomeOf(root);
    // A request or job that kept no spans has one bar to draw: the page says so instead.
    const unkept = unkeptRoot(layout);
    const started = new Date(layout.t0).toISOString();
    const ways = waysOf(app, here, {
      job:
        root?.event.t !== 'job'
          ? undefined
          : { kind: root.event.kind, name: root.event.name, dead: root.event.next === 'dead' },
      layout,
    });
    return Page(h, {
      children: [
        ItemHeader(h, {
          title: root === undefined ? `Trace ${shortTraceId(trace)}` : traceTitle(root),
          noun: 'Trace',
          held,
          ...(ended === undefined ? {} : { beside: [Status(h, ended.tone, ended.word)] }),
          facts: [
            root === undefined ? null : kindWord(root),
            root?.event.t === 'job' && (root.event.attempt ?? 1) > 1 ? `attempt ${root.event.attempt}` : null,
            h.span.class('tabular').children(fmtMs(root?.duration ?? layout.total)),
            h.time
              .class('tabular')
              .attr('datetime', started)
              .children(momentFormat(utc, 'ms')(layout.t0), utc ? ' UTC' : ''),
            root === undefined
              ? null
              : h.a
                  .class('link mono')
                  .attrs({ href: deploymentHref(app, here, root.event.rev), 'data-plain': '' })
                  .children(shortId(root.event.rev)),
            id,
          ],
          // A trace without spans offers its lines in its own panel: once is enough.
          actions: [
            ...Array.from({ length: WAYS }, (_, i) =>
              ways[i] === undefined ? null : linkButton(h, ways[i]),
            ),
            unkept === undefined ? lines : null,
          ],
        }),
        unkept === undefined
          ? Waterfall(h, {
              key: 'waterfall',
              props: { app, stage, trace, ...(at === undefined ? {} : { at }), selected: picked },
              onEmit: { Selected: ({ value }) => TraceMessage.SelectedSpan({ value }) },
            })
          : notKept(h, unkept, { app, here, linesHref }),
        layout.lines.length > 0
          ? traceLines(h, layout, (span) =>
              AppRoute.Trace.href({ params: route.params, search: { ...route.search, item: span } }),
            )
          : null,
      ],
      // No spans to inspect: the inspector the page kept for them folds away.
      inspector: unkept === undefined ? [detail] : undefined,
    });
  },
});

type TraceMessage = typeof TraceMessage.Type;

/** A way on, as a small button. */
const linkButton = <M>(h: Html.H<M>, way: Way) =>
  h.a
    .key(way.label)
    .class('btn')
    .attrs({ href: way.href, 'data-size': 's' })
    .children(h.span.class('inline-flex').children(Icon(h, way.icon)), way.label);

/**
 * In place of a waterfall of one bar: that the request's or job's spans weren’t kept, and why (it
 * succeeded, was quick, and wasn't sampled), with its lines and the kept traces of its route or job.
 */
const notKept = <M>(
  h: Html.H<M>,
  root: TraceSpan,
  options: {
    readonly app: Parameters<typeof logsHref>[0];
    readonly here: Here;
    readonly linesHref: string;
  },
) => {
  const e = root.event;
  const job = e.t === 'job';
  const what = job ? 'This run' : 'This request';
  const calls = root.unrecorded;
  const made =
    calls === undefined || calls.calls === 0
      ? `${what}’s spans weren’t kept`
      : `${what} made ${plural(calls.calls, 'call')} (${fmtMs(calls.ms)}) whose spans weren’t kept`;
  const sampled = `1 in ${Math.round(1 / TRACE_SAMPLE_RATE)}`;
  // The rule says why only for a trace it would have dropped; otherwise it's stated as the rule.
  const why =
    !root.failed && root.duration < SLOW_TRACE_MS
      ? `: it succeeded, took under ${SLOW_TRACE_MS / 1000}s, and wasn’t among the ${sampled} kept as a sample.`
      : `. Spans are kept for failures, for anything taking ${SLOW_TRACE_MS / 1000}s or longer, and for ${sampled} of the rest.`;
  const kept =
    e.t === 'req'
      ? logsHref(options.app, options.here, {
          view: 'traces',
          f: { kind: 'req', routes: [`${e.method} ${e.route}`], recorded: true },
        })
      : e.t === 'job'
        ? logsHref(options.app, options.here, {
            view: 'traces',
            f: { kind: 'job', jobs: [`${e.kind}:${e.name}`], recorded: true },
          })
        : undefined;
  return Panel(h, {
    title: 'Spans not kept',
    children: [
      h.div.class('grid gap-3').children(
        h.p.class('t-secondary max-w-[44rem]').children(`${made}${why}`),
        h.div.class('flex flex-wrap gap-2').children(
          linkButton(h, { href: options.linesHref, icon: 'logs', label: 'Its lines' }),
          kept === undefined
            ? null
            : linkButton(h, {
                href: kept,
                icon: 'chart-gantt',
                label: job ? 'Kept traces of this job' : 'Kept traces on this route',
              }),
        ),
      ),
    ],
  });
};

/** Lines written during the trace, each with the span it was written in, which its name opens. */
const traceLines = <M>(h: Html.H<M>, layout: TraceLayout, spanHref: (span: string) => string) =>
  Panel(h, {
    title: 'Lines',
    count: layout.lines.length,
    flush: true,
    children: [
      h.ul
        .class('trace-lines')
        .attr('aria-label', 'Lines written during this trace')
        .children(
          layout.lines.map((l) => {
            const fields = extraFields(l.event);
            const owner = l.span === undefined ? undefined : layout.byValue.get(l.span);
            return h.li
              .key(l.key)
              .class('trace-line')
              .attr('data-tone', LEVEL_TONE[l.level])
              .children(
                h.span.class('trace-line-at').children(`+${fmtMs(l.at)}`),
                h.span.class('trace-line-level').children(l.level),
                h.span
                  .class('trace-line-text')
                  .children(
                    l.text,
                    fields === undefined ? null : h.span.class('t-secondary').children(` ${fields}`),
                  ),
                owner === undefined
                  ? null
                  : h.a
                      .class('trace-line-owner link')
                      .attrs({ href: spanHref(owner.value), 'data-plain': '', title: owner.label })
                      .children(owner.label),
              );
          }),
        ),
    ],
  });

/**
 * The span rows a skeleton draws at most: enough to fill the waterfall's tallest (560px) before it scrolls.
 */
const SKELETON_SPANS = 18;

/**
 * The page's shape under its header while the trace loads: its spans (as many as it had, where
 * that's known) or the note that they weren't kept.
 */
const loading = <M>(h: Html.H<M>, shape: { readonly spans: number } | { readonly linesHref: string }) =>
  h.div
    .class('contents')
    .attr('aria-busy', 'true')
    .children(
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
                        'This request made 5 calls (51ms) whose spans weren’t kept: it succeeded, took under 1s, and wasn’t among the 1 in 20 kept as a sample.',
                      ),
                    ),
                  h.div
                    .class('flex flex-wrap gap-2')
                    .children(
                      linkButton(h, { href: shape.linesHref, icon: 'logs', label: 'Its lines' }),
                      Ghost(h, [
                        linkButton(h, { href: '#', icon: 'chart-gantt', label: 'Kept traces on this route' }),
                      ]),
                    ),
                ),
            ],
          })
        : Panel(h, {
            title: 'Spans',
            flush: true,
            // The buttons of a trace of calls, as they will be.
            actions:
              shape.spans > 1
                ? [
                    Ghost(h, [
                      IconButton(h, { icon: 'chevrons-up-down', label: 'Expand all spans', size: 's' }),
                    ]),
                    Ghost(h, [
                      IconButton(h, { icon: 'chevrons-down-up', label: 'Collapse all spans', size: 's' }),
                    ]),
                  ]
                : [],
            children: [
              h.div.class('wf-scroll').children(
                h.div.class('wf').children(
                  h.div
                    .class('wf-head')
                    .attr('aria-hidden', 'true')
                    .children(
                      h.span('Span'),
                      h.span.class('trace-ruler'),
                      h.span.class('text-right').children('Duration'),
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
                          h.span
                            .class('wf-track')
                            .children(
                              Skeleton(h, 'wf-bar').style({ left: `${s.start}%`, width: `${s.width}%` }),
                            ),
                          h.span.class('wf-dur').children(Skeleton(h, 'ml-auto h-3 w-10')),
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
