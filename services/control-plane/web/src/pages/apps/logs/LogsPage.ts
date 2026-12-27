/**
 * A stage's logs, in four views, each a tab with an address of its own: its requests, runs and page
 * views; its lines; the lines as they arrive; and Logs Insights. The first two share a search, its
 * filters and the count over time above the rows; Live takes the same search with no window.
 */
import '../../../features/logs/logs.css';
import type { DeploymentRecord } from '@ericminassian/platform-core';
import { Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { liveOn } from '#domain/deployments';
import { fmtNum, plural } from '#domain/format';
import { askedFor, isPattern, type LogsFilters } from '#domain/logs';
import { describeTime, timeFormat, zoomTo } from '#domain/time';
import { NothingLive } from '../../../features/app/NothingLive.ts';
import { Histogram } from '../../../features/logs/Histogram.ts';
import { Insights } from '../../../features/logs/Insights.ts';
import { LogDetail } from '../../../features/logs/LogDetail.ts';
import { LogList, type Source } from '../../../features/logs/LogList.ts';
import { LogsBar } from '../../../features/logs/LogsBar.ts';
import { filtersOf, type LogsTab, logsTabOf, searchFor } from '../../../features/logs/tabs.ts';
import { requestArgs, Requests } from '../../../features/traces/Requests.ts';
import { hereOf, logsHref, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { hasFilters, KeyedLine, ListLogs, LogsLive, TailLogs } from '../../../queries/logs.ts';
import { RetryReads } from '../../../queries/refresh.ts';
import { ListRequests, TracesLive } from '../../../queries/traces.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute, LogsFilters as LogsFiltersSchema } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { Page, PageBody } from '../../../ui/Page.ts';
import { Button, Flash } from '../../../ui/parts.ts';
import { Subbar } from '../../../ui/Subbar.ts';

const LogsRoute = AppRoute.subset(['Logs']);
type LogsRoute = typeof LogsRoute.Type;
type LogsPatch = Parameters<typeof Router.patchSearch<typeof LogsRoute, LogsRoute>>[2];

const LogsMessage = UiSchema.TaggedEnum({
  ChangedSearch: { q: Schema.String, f: LogsFiltersSchema },
  ClearedSearch: {},
  ClearedWindow: {},
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
  OpenedRow: { item: Schema.NullOr(Schema.String) },
  OpenedLine: { line: KeyedLine },
  ClosedLine: {},
  AddedFilter: { f: LogsFiltersSchema },
  RanInsights: { query: Schema.String },
  ClickedPause: {},
  ClickedResume: {},
  ClickedRestart: {},
});

/** The streams a stage writes, from its live manifest: listed among the filters even before they log. */
const streamsOf = (live: DeploymentRecord | undefined): ReadonlyArray<string> => {
  const manifest = live?.manifest;
  if (manifest === undefined) return [];
  return [
    ...(manifest.web === undefined ? [] : ['web']),
    ...(manifest.worker === undefined ? [] : ['worker']),
    ...(manifest.analytics ? ['browser'] : []),
  ];
};

/** What a view of the lines reads, but for its window. */
const lineArgs = (route: LogsRoute) => {
  const f = filtersOf('lines', route.search.f);
  return {
    app: route.params.app,
    stage: stageOf(route),
    ...(route.search.q === undefined ? {} : { q: route.search.q }),
    ...(hasFilters(f) ? { f } : {}),
  };
};

/** What the requests' list reads, as it's told. */
const requestProps = (route: LogsRoute) => ({
  app: route.params.app,
  stage: stageOf(route),
  time: timeOf(route),
  ...(route.search.q === undefined ? {} : { q: route.search.q }),
  f: filtersOf('requests', route.search.f),
});

export const LogsPage = Html.component({
  name: 'LogsPage',
  props: Schema.Struct({ route: LogsRoute }),
  model: Schema.Struct({
    /** The line open in the inspector, in the view it was opened from. */
    open: Schema.NullOr(Schema.Struct({ tab: Schema.String, line: KeyedLine })),
    /** Live: the newest line's key when the reader paused. */
    pausedAt: Schema.NullOr(Schema.String),
  }),
  message: LogsMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => liveOn(queries.summary, stageOf(props.route)),
    },
    // Each list reads its own; the page reads the same for whether it's empty, and what waits while paused.
    requests: {
      query: ListRequests,
      args: ({ props, reads }) =>
        logsTabOf(props.route) === 'requests' && !isPattern(props.route.search.q)
          ? requestArgs(requestProps(props.route), reads.prefs.refreshMs)
          : undefined,
    },
    lines: {
      query: ListLogs,
      args: ({ props, reads }) =>
        logsTabOf(props.route) === 'lines'
          ? { ...lineArgs(props.route), window: windowArgs(timeOf(props.route), reads.prefs.refreshMs) }
          : undefined,
    },
    tail: {
      query: TailLogs,
      args: ({ props }) => (logsTabOf(props.route) === 'live' ? lineArgs(props.route) : undefined),
    },
  },
})
  .make({
    init: () => ({ open: null, pausedAt: null }),
    update: ($, message) => {
      const { route } = $.props;
      const tab = logsTabOf(route);
      const patch = (search: LogsPatch, history: 'push' | 'replace' = 'push') =>
        Router.patchSearch(LogsRoute, route, search, { history }).pipe(Command.asNoop);
      /** Which rows an address lists is said outright once it's searched: a bare search means lines. */
      const view: LogsPatch = tab === 'live' ? {} : { view: tab === 'requests' ? 'traces' : 'lines' };
      const searched = (q: string, f: LogsFilters) =>
        patch({
          ...view,
          q: q === '' ? undefined : q,
          f: hasFilters(f) ? f : undefined,
          item: undefined,
        });
      return LogsMessage.match(message, {
        ChangedSearch: ({ q, f }) =>
          q === (route.search.q ?? '') && f === filtersOf(tab, route.search.f)
            ? $.model
            : $.run(searched(q, f)),
        ClearedSearch: () =>
          $.run(
            patch({
              ...view,
              q: undefined,
              f: undefined,
              item: undefined,
              ...(route.search.from === undefined
                ? {}
                : { range: undefined, from: undefined, to: undefined }),
            }),
          ),
        ClearedWindow: () => $.run(patch({ range: undefined, from: undefined, to: undefined })),
        ZoomedChart: ({ from, to }) => $.run(patch(zoomTo(from, to))),
        OpenedRow: ({ item }) =>
          $.run(
            patch(
              { item: item ?? undefined },
              item !== null && route.search.item === undefined ? 'push' : 'replace',
            ),
          ),
        OpenedLine: ({ line }) => {
          const step = $.evolve({ open: () => ({ tab, line }) });
          // What's being read holds still.
          return tab === 'live' && $.model.pausedAt === null ? step.evolve({ pausedAt: newest($) }) : step;
        },
        ClosedLine: () => $.evolve({ open: null }),
        AddedFilter: ({ f }) =>
          $.run(searched(route.search.q ?? '', { ...filtersOf(tab, route.search.f), ...f })),
        RanInsights: ({ query }) => $.run(patch({ insights: query }, 'replace')),
        ClickedPause: () => $.evolve({ pausedAt: newest($) }),
        ClickedResume: () => $.evolve({ pausedAt: null }),
        ClickedRestart: () => $.evolve({ pausedAt: null }).run(RetryReads.make().pipe(Command.asNoop)),
      });
    },
    head: ({ props }) => [Head.title(pageTitle('Logs', props.route))],
    view: (h, model) => {
      const { route } = h.props;
      const app = route.params.app;
      const stage = stageOf(route);
      const here = hereOf(route);
      const time = timeOf(route);
      const { utc, refreshMs } = h.reads.prefs;
      const open = logsTabOf(route);
      const record = AsyncResult.isSuccess(h.queries.summary)
        ? h.queries.summary.value.stages.find((s) => s.stage === stage)
        : undefined;

      // A stage that has never had a deployment has written nothing.
      if (AsyncResult.isSuccess(h.queries.summary) && record?.currentDeployment === undefined)
        return Page(h, {
          title: 'Logs',
          children: [NothingLive(h, route)],
        });

      const tail = Option.getOrUndefined(AsyncResult.value(h.queries.tail));
      const paused = model.pausedAt !== null;
      const waiting = !paused
        ? 0
        : Math.max(0, tail?.lines.findIndex((line) => line.key === model.pausedAt) ?? 0);
      const tab = (name: LogsTab, label: string) => ({
        label,
        href: logsHref(app, here, open === name ? {} : searchFor(name, route)),
        current: open === name,
        ...(name === 'live' && open === 'live' && !paused && tail?.error === null
          ? { tone: 'live' as const, note: 'running' }
          : {}),
      });
      const subbar = Subbar(h, {
        label: 'Logs views',
        tabs: [
          tab('requests', 'Requests'),
          tab('lines', 'Lines'),
          tab('live', 'Live'),
          tab('insights', 'Insights'),
        ],
        end:
          open !== 'live'
            ? undefined
            : [
                // Said when it's paused and when it goes on, not at every line that arrives.
                h.span
                  .key('said')
                  .class('sr-only')
                  .attr('role', 'status')
                  .children(tail === undefined ? '' : paused ? 'Paused' : 'Following new lines'),
                tail === undefined
                  ? null
                  : h.span
                      .key('note')
                      .class('logs-live-note')
                      .children(
                        paused
                          ? `Paused · ${fmtNum(waiting)} new`
                          : `${plural(tail.received, 'line')} since ${timeFormat(utc, {
                              hour: '2-digit',
                              minute: '2-digit',
                            })(tail.since)}`,
                      ),
                Button(h, { size: 's', icon: paused ? 'play' : 'pause', disabled: !tail?.lines.length })
                  .on('click', paused ? LogsMessage.ClickedResume() : LogsMessage.ClickedPause())
                  .children(paused ? 'Resume' : 'Pause'),
              ],
      });

      if (open === 'insights')
        return Page(h, {
          title: 'Logs',
          subbar,
          body: PageBody(h, {
            fill: true,
            bleed: true,
            children: h.div.class('logs').children(
              Insights(h, {
                key: 'insights',
                props: { app, stage, time, query: route.search.insights ?? '' },
                onEmit: { Ran: ({ query }) => LogsMessage.RanInsights({ query }) },
              }),
            ),
          }),
        });

      const requests = open === 'requests';
      const f = filtersOf(open, route.search.f);
      const q = route.search.q;
      const live = AsyncResult.isSuccess(h.queries.live) ? h.queries.live.value : undefined;
      const search = { app, stage, time, ...(q === undefined ? {} : { q }), f };
      const listed = requests
        ? Option.map(AsyncResult.value(h.queries.requests), ({ items }) => items.length)
        : Option.map(AsyncResult.value(h.queries.lines), ({ items }) => items.length);
      const none = open !== 'live' && Option.contains(listed, 0);
      const source: Source =
        open === 'live'
          ? { _tag: 'Live', ...lineArgs(route), pausedAt: model.pausedAt }
          : { _tag: 'Search', ...lineArgs(route), window: windowArgs(time, refreshMs) };
      const line = model.open !== null && model.open.tab === open ? model.open.line : null;

      return Page(h, {
        title: 'Logs',
        subbar,
        body: PageBody(h, {
          fill: true,
          bleed: true,
          children: h.div.class('logs').children(
            LogsBar(h, {
              key: 'bar',
              props: {
                rows: requests ? 'requests' : 'lines',
                live: open === 'live',
                ...search,
                streams: streamsOf(live),
                none,
              },
              onEmit: {
                Changed: ({ q: text, f: filters }) => LogsMessage.ChangedSearch({ q: text, f: filters }),
                Cleared: () => LogsMessage.ClearedSearch(),
                Widened: () => LogsMessage.ClearedWindow(),
              },
            }),
            open === 'live'
              ? null
              : Histogram(h, {
                  key: 'volume',
                  props: { rows: requests ? 'requests' : 'lines', ...search },
                  onEmit: { Zoomed: ({ from, to }) => LogsMessage.ZoomedChart({ from, to }) },
                }),
            open !== 'live' || (tail?.error ?? null) === null
              ? null
              : h.div.class('logs-flash').children(
                  Flash(h, {
                    tone: 'warn',
                    title: 'The tail stopped',
                    children: [tail!.error],
                    actions: [
                      Button(h, { size: 's', icon: 'rotate-ccw' })
                        .on('click', LogsMessage.ClickedRestart())
                        .children('Start again'),
                    ],
                  }),
                ),
            requests
              ? Requests(h, {
                  key: 'requests',
                  props: { ...requestProps(route), here, item: route.search.item ?? null },
                  onEmit: {
                    Opened: ({ item }) => LogsMessage.OpenedRow({ item }),
                    Filtered: ({ f: filters }) => LogsMessage.ChangedSearch({ q: q ?? '', f: filters }),
                    Cleared: () => LogsMessage.ClearedSearch(),
                  },
                })
              : LogList(h, {
                  key: open,
                  props: {
                    source,
                    open: line?.key ?? null,
                    here,
                    asked: askedFor(
                      q,
                      f,
                      time.from === undefined || open === 'live' ? undefined : describeTime(time, utc),
                    ),
                    // Filtered to one level, every row would carry the same colour.
                    tinted: f.levels?.length !== 1,
                    label: open === 'live' ? 'Lines as they arrive' : 'Log lines',
                  },
                  onEmit: {
                    Opened: ({ line: opened }) => LogsMessage.OpenedLine({ line: opened }),
                    Cleared: () => LogsMessage.ClearedSearch(),
                  },
                }),
          ),
          inspector:
            line === null
              ? undefined
              : LogDetail(h, {
                  key: 'detail',
                  props: { app, stage, line, here },
                  onEmit: {
                    Filtered: ({ f: added }) => LogsMessage.AddedFilter({ f: added }),
                    Closed: () => LogsMessage.ClosedLine(),
                  },
                }),
        }),
      });
    },
  })
  .pipe(Component.provide([LogsLive, TracesLive]));

/** The newest line the tail has, where a pause holds the list. */
const newest = ($: {
  readonly queries: {
    readonly tail: AsyncResult.AsyncResult<{ readonly lines: ReadonlyArray<KeyedLine> }, unknown>;
  };
}): string | null => Option.getOrUndefined(AsyncResult.value($.queries.tail))?.lines[0]?.key ?? null;
