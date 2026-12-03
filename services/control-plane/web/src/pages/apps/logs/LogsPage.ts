/**
 * An app stage's logs. Search text, pick facets, read the volume by level
 * (drag across it to zoom), open a line in the split panel for every field it
 * carries; or tail live, or switch to Logs Insights for anything filters
 * can't express. The mode, search, filters and Insights query live in the URL.
 */
import { type DeploymentRecord, LogFilters } from '@ericminassian/platform-core';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html, HtmlCommand, HtmlSubscription } from 'effect/ui/html';
import { fmtNum } from '#domain/format';
import { DEFAULT_RANGE, rangeMs, zoomTo } from '#domain/time';
import { Facets, filterCount, Volume } from '../../../features/logs/Facets.ts';
import { Insights } from '../../../features/logs/Insights.ts';
import { LogDetail } from '../../../features/logs/LogDetail.ts';
import { LogList, type Source } from '../../../features/logs/LogList.ts';
import { hereOf, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { hasFilters, KeyedLine, TailLogs } from '../../../queries/logs.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { Icon } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import { Button, Flash, IconButton, Kbd } from '../../../ui/parts.ts';

const LogsRoute = AppRoute.subset(['Logs']);
type LogsRoute = typeof LogsRoute.Type;

type Mode = 'search' | 'live' | 'insights';
const MODES: ReadonlyArray<{ readonly mode: Mode; readonly label: string }> = [
  { mode: 'search', label: 'Search' },
  { mode: 'live', label: 'Live' },
  { mode: 'insights', label: 'Insights' },
];

const modeOf = (route: LogsRoute): Mode =>
  route.search.insights !== undefined ? 'insights' : route.search.live ? 'live' : 'search';

/** The streams a stage writes, from its live manifest: listed in the facets even before they log. */
const streamsOf = (live: DeploymentRecord | undefined): ReadonlyArray<string> => {
  const manifest = live?.manifest;
  if (manifest === undefined) return [];
  return [
    ...(manifest.web === undefined ? [] : ['web']),
    ...(manifest.worker === undefined ? [] : ['worker']),
    ...(manifest.analytics ? ['browser'] : []),
  ];
};

// ---------------------------------------------------------------------------
// The search box: its own draft, started again from the URL's whenever that changes
// ---------------------------------------------------------------------------

const SearchInput = Html.ref('LogSearch', 'input');

const SearchBoxMessage = UiSchema.TaggedEnum({
  EditedDraft: { value: Schema.String },
  SubmittedSearch: {},
  ClickedClear: {},
  PressedSlash: {},
});
const SearchBoxEvents = UiSchema.TaggedEnum({ Searched: { q: Schema.NullOr(Schema.String) } });

const SearchBox = Html.component({
  name: 'LogSearchBox',
  props: Schema.Struct({ q: Schema.NullOr(Schema.String) }),
  model: Schema.Struct({ draft: Schema.String }),
  message: SearchBoxMessage,
  events: SearchBoxEvents,
}).make({
  init: ($) => ({ draft: $.props.q ?? '' }),
  // `/` puts the cursor in the search, as in most log viewers.
  subscriptions: () => [HtmlSubscription.shortcuts([{ key: '/', message: SearchBoxMessage.PressedSlash() }])],
  update: ($, message) => {
    switch (message._tag) {
      case 'EditedDraft':
        return $.evolve({ draft: message.value });
      case 'SubmittedSearch': {
        const q = $.model.draft.trim();
        return $.emit(SearchBoxEvents.Searched({ q: q === '' ? null : q }));
      }
      case 'ClickedClear':
        return $.evolve({ draft: '' }).emit(SearchBoxEvents.Searched({ q: null }));
      case 'PressedSlash':
        return $.run(HtmlCommand.Focus.make({ ref: SearchInput }).pipe(Command.asNoop));
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) =>
    h.search.class('logs-search').children(
      h.form.on('submit', SearchBoxMessage.SubmittedSearch()).children(
        h.div.class('ctl-wrap').children(
          Icon(h, 'search', 's'),
          h.input
            .ref(SearchInput)
            .class('ctl mono log-search')
            .attrs({
              type: 'search',
              'aria-label': 'Search log lines',
              'aria-keyshortcuts': '/',
              placeholder: 'Search text, or a filter pattern like { $.status >= 500 }',
              autocomplete: 'off',
              spellcheck: 'false',
            })
            .value(model.draft)
            .on('input', ({ value }) => SearchBoxMessage.EditedDraft({ value })),
          h.span
            .class('ctl-end')
            .children(
              h.props.q !== null
                ? IconButton(h, { icon: 'close', label: 'Clear the search', size: 's' }).on(
                    'click',
                    SearchBoxMessage.ClickedClear(),
                  )
                : model.draft === ''
                  ? h.span.class('mr-1').attr('aria-hidden', 'true').children(Kbd(h, '/'))
                  : null,
            ),
        ),
      ),
    ),
});

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

const LogsMessage = UiSchema.TaggedEnum({
  ClickedMode: { mode: Schema.Literals(['search', 'live', 'insights']) },
  Searched: { q: Schema.NullOr(Schema.String) },
  ChangedFilters: { f: LogFilters },
  AddedFilter: { f: LogFilters },
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
  OpenedLine: { line: KeyedLine },
  ClosedLine: {},
  ClickedPause: {},
  ClickedResume: {},
  ClickedFilters: {},
  RanInsights: { query: Schema.String },
});

export const LogsPage = Html.component({
  name: 'LogsPage',
  props: Schema.Struct({ route: LogsRoute }),
  model: Schema.Struct({
    /** The line open in the split panel. */
    open: Schema.NullOr(KeyedLine),
    /** Live: the newest line's key when the reader paused. */
    pausedAt: Schema.NullOr(Schema.String),
    /** Narrow screens: the facets shown above the list. */
    filtersShown: Schema.Boolean,
  }),
  message: LogsMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => {
        if (!AsyncResult.isSuccess(queries.summary)) return undefined;
        const stage = stageOf(props.route);
        const id = queries.summary.value.stages.find((s) => s.stage === stage)?.currentDeployment;
        return id === undefined ? undefined : { id };
      },
    },
    // The list reads the same tail: one stream serves both, and the page counts what arrived while paused.
    tail: {
      query: TailLogs,
      args: ({ props }) =>
        modeOf(props.route) === 'live'
          ? {
              app: props.route.params.app,
              stage: stageOf(props.route),
              ...(props.route.search.q === undefined ? {} : { q: props.route.search.q }),
              ...(hasFilters(props.route.search.f) ? { f: props.route.search.f } : {}),
            }
          : undefined,
    },
  },
}).make({
  init: () => ({ open: null, pausedAt: null, filtersShown: false }),
  subscriptions: ({ model }) =>
    model.open === null
      ? []
      : [HtmlSubscription.shortcuts([{ key: 'Escape', message: LogsMessage.ClosedLine() }])],
  update: ($, message) => {
    const route = $.props.route;
    const f = route.search.f ?? {};
    const patch = (search: Parameters<typeof Router.patchSearch<typeof LogsRoute, LogsRoute>>[2]) =>
      $.run(Router.patchSearch(LogsRoute, route, search, { history: 'push' }).pipe(Command.asNoop));
    const setFilters = (next: LogFilters) => patch({ f: hasFilters(next) ? next : undefined });
    switch (message._tag) {
      case 'ClickedMode':
        if (message.mode === modeOf(route)) return $.model;
        return $.evolve({ pausedAt: null }).run(
          Router.patchSearch(
            LogsRoute,
            route,
            {
              // Insights opens on the sample query, not yet run; a link that carries a query runs it.
              insights: message.mode === 'insights' ? (route.search.insights ?? '') : undefined,
              live: message.mode === 'live' ? true : undefined,
            },
            { history: 'push' },
          ).pipe(Command.asNoop),
        );
      case 'Searched':
        return patch({ q: message.q ?? undefined });
      case 'ChangedFilters':
        return setFilters(message.f);
      case 'AddedFilter':
        return setFilters({ ...f, ...message.f });
      case 'ZoomedChart':
        return patch(zoomTo(message.from, message.to));
      case 'OpenedLine':
        return $.evolve({ open: message.line });
      case 'ClosedLine':
        return $.evolve({ open: null });
      case 'ClickedPause': {
        const tail = $.queries.tail;
        const newest = AsyncResult.isSuccess(tail) ? tail.value.lines[0]?.key : undefined;
        return newest === undefined ? $.model : $.evolve({ pausedAt: newest });
      }
      case 'ClickedResume':
        return $.evolve({ pausedAt: null });
      case 'ClickedFilters':
        return $.evolve({ filtersShown: (shown) => !shown });
      case 'RanInsights':
        return $.run(
          Router.patchSearch(LogsRoute, route, { insights: message.query }, { history: 'replace' }).pipe(
            Command.asNoop,
          ),
        );
      default:
        return absurd<never>(message);
    }
  },
  head: ({ props }) => [Head.title(pageTitle('Logs', props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const time = timeOf(route);
    const here = hereOf(route);
    const mode = modeOf(route);
    const q = route.search.q;
    const f = route.search.f ?? {};
    const window = windowArgs(time, h.reads.prefs.refreshMs);
    const live = AsyncResult.isSuccess(h.queries.live) ? h.queries.live.value : undefined;
    const span =
      time.from !== undefined && time.to !== undefined
        ? time.to - time.from
        : (rangeMs(time.range ?? DEFAULT_RANGE) ?? 0);
    const scoped = {
      ...(q === undefined ? {} : { q }),
      ...(hasFilters(f) ? { f } : {}),
    };
    const source: Source =
      mode === 'live'
        ? { _tag: 'Live', app, stage, ...scoped, pausedAt: model.pausedAt }
        : { _tag: 'Search', app, stage, window, ...scoped };
    const count = filterCount(f);

    // The mode switch sits at the right of the workspace's top row in every mode, so it stays put
    // as the reader moves between them.
    const modes = h.div
      .class('seg logs-modes')
      .attrs({ role: 'group', 'aria-label': 'Mode' })
      .children(
        MODES.map(({ mode: m, label }) =>
          h.button
            .key(m)
            .class('seg-item')
            .attrs({ type: 'button', 'aria-pressed': m === mode ? 'true' : 'false' })
            .on('click', LogsMessage.ClickedMode({ mode: m }))
            .children(label),
        ),
      );
    // The top bar names the page; the heading is for assistive technology and the outline.
    const title = h.h1.class('sr-only').children('Logs');

    if (mode === 'insights') {
      return Page(h, {
        fill: true,
        children: [
          title,
          h.div
            .class('logs')
            .attr('data-mode', 'insights')
            .children(
              h.div
                .class('logs-toolbar')
                .children(h.h2.class('logs-toolbar-title').children('Logs Insights'), modes),
              h.div.class('logs-insights').children(
                Insights(h, {
                  key: 'insights',
                  props: { app, stage, window, query: route.search.insights ?? '' },
                  onEmit: { Ran: ({ query }) => LogsMessage.RanInsights({ query }) },
                }),
              ),
            ),
        ],
      });
    }

    const tail = h.queries.tail;
    const waiting =
      model.pausedAt !== null && AsyncResult.isSuccess(tail)
        ? Math.max(
            0,
            tail.value.lines.findIndex((l) => l.key === model.pausedAt),
          )
        : 0;
    const tailError = AsyncResult.isSuccess(tail) ? tail.value.error : null;

    const top =
      mode === 'live'
        ? h.div.class('live-bar').children(
            h.span
              .class('live-dot')
              .attrs({ 'aria-hidden': 'true', 'data-paused': model.pausedAt === null ? undefined : '' }),
            h.span
              .class('min-w-0 truncate')
              .attrs({ role: 'status' })
              .children(
                model.pausedAt === null
                  ? 'Streaming new lines as they arrive'
                  : `Paused · ${fmtNum(waiting)} new ${waiting === 1 ? 'line' : 'lines'} waiting`,
              ),
            Button(h, { size: 's', icon: model.pausedAt === null ? 'pause' : 'play' })
              .class('ml-auto')
              .on('click', model.pausedAt === null ? LogsMessage.ClickedPause() : LogsMessage.ClickedResume())
              .children(model.pausedAt === null ? 'Pause' : 'Resume'),
          )
        : Volume(h, {
            key: 'volume',
            props: { app, stage, window, time, f, ...(q === undefined ? {} : { q }) },
            onEmit: { Zoomed: ({ from, to }) => LogsMessage.ZoomedChart({ from, to }) },
          });

    return Page(h, {
      fill: true,
      children: [
        title,
        h.div
          .class('logs')
          .attrs({ 'data-mode': mode, 'data-filters': model.filtersShown ? '' : undefined })
          .children(
            h.div.class('logs-toolbar').children(
              SearchBox(h, {
                key: `search:${q ?? ''}`,
                props: { q: q ?? null },
                onEmit: { Searched: ({ q: next }) => LogsMessage.Searched({ q: next }) },
              }),
              Button(h, { icon: 'filter' })
                .class('logs-filters-toggle')
                .attrs({
                  'aria-expanded': model.filtersShown ? 'true' : 'false',
                  'aria-controls': h.id('facets'),
                  'aria-label': count > 0 ? `Filters, ${count} applied` : 'Filters',
                })
                .on('click', LogsMessage.ClickedFilters())
                .children(
                  'Filters',
                  count > 0
                    ? h.span
                        .class('badge')
                        .attrs({ 'aria-hidden': 'true', 'data-tone': 'info' })
                        .children(String(count))
                    : null,
                ),
              modes,
            ),
            h.aside
              .id(h.id('facets'))
              .class('logs-facets')
              .attrs({ 'aria-label': 'Filters', 'data-shown': model.filtersShown ? '' : undefined })
              .children(
                Facets(h, {
                  key: 'facets',
                  props: {
                    app,
                    stage,
                    window,
                    time,
                    f,
                    streams: streamsOf(live),
                    ...(q === undefined ? {} : { q }),
                  },
                  onEmit: { Changed: ({ f: next }) => LogsMessage.ChangedFilters({ f: next }) },
                }),
              ),
            h.section
              .class('logs-card')
              .attr('aria-label', mode === 'live' ? 'Live lines' : 'Lines')
              .children(
                top,
                tailError === null || mode !== 'live'
                  ? null
                  : h.div
                      .class('logs-tail-flash')
                      .children(Flash(h, { tone: 'warn', title: 'The tail stopped', children: [tailError] })),
                LogList(h, {
                  key: mode,
                  props: {
                    source,
                    open: model.open?.key ?? null,
                    withDate: mode === 'search' && span > 86_400_000,
                    // Filtered to one level, every row would carry the same tint.
                    tinted: f.levels?.length !== 1,
                    label: mode === 'live' ? 'Live log lines' : 'Log lines',
                  },
                  onEmit: { Opened: ({ line }) => LogsMessage.OpenedLine({ line }) },
                }),
              ),
          ),
      ],
      split:
        model.open === null
          ? undefined
          : [
              LogDetail(h, {
                key: 'detail',
                props: { app, stage, line: model.open, here },
                onEmit: {
                  Filtered: ({ f: added }) => LogsMessage.AddedFilter({ f: added }),
                  Closed: () => LogsMessage.ClosedLine(),
                },
              }),
            ],
    });
  },
});
