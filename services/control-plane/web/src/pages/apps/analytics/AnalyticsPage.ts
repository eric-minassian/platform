/**
 * A stage's web analytics: visitors, page views, sessions, bounce rate and
 * time per session against the previous period, one of them over time, the
 * visitors on the site now, and what they came for and from: pages, sources,
 * countries and devices. Clicking a row filters the whole page by it (again
 * takes it off); a filtered page is read from Logs Insights and says so. The
 * filters, the chart's figure and each card's tab live in the URL.
 */
import type { AnalyticsDimension, AnalyticsResponse } from '@ericminassian/platform-core';
import { AnalyticsDimension as Dimension } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import {
  answeredAt,
  bounceRate,
  bucketWord,
  filterSearch,
  fmtSpan,
  resMs,
  sessionTime,
  toggleFilter,
  withoutFilter,
} from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { fmtNum, fmtPct } from '#domain/format';
import { markersOf } from '#domain/markers';
import { zoomTo } from '#domain/time';
import { drawnWindow, resolutionOf } from '#domain/view';
import { ChartFailed, ChartSkeleton } from '../../../charts/Legend.ts';
import { TimeChart } from '../../../charts/TimeChart.ts';
import { BreakdownCard, DeviceSplit } from '../../../features/analytics/Breakdown.ts';
import { FilterBar, LiveCount, Segmented, StatsLoading } from '../../../features/analytics/parts.ts';
import { pageTitle, stageOf, timeOf } from '../../../links.ts';
import { filtersArg, GetAnalyticsSummary } from '../../../queries/analytics.ts';
import { ListDeployments } from '../../../queries/deployments.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { Unread } from '../../../ui/ErrorState.ts';
import { Icon } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import { Delta, PageHeader, Panel, previousPeriod, Skeleton, Stat } from '../../../ui/parts.ts';
import { SelectField } from '../../../ui/SelectField.ts';

const AnalyticsRoute = AppRoute.subset(['Analytics']);
type AnalyticsRoute = typeof AnalyticsRoute.Type;
type Search = AnalyticsRoute['search'];

type Figure = NonNullable<Search['chart']>;
type Sources = NonNullable<Search['sources']>;
type UtmTag = Extract<Sources, `utm_${string}`>;

const FIGURES: ReadonlyArray<{ readonly value: Figure; readonly label: string }> = [
  { value: 'visitors', label: 'Visitors' },
  { value: 'views', label: 'Page views' },
  { value: 'sessions', label: 'Sessions' },
];

const EMPTY: Record<Figure, string> = {
  visitors: 'No visitors in this range',
  views: 'No page views in this range',
  sessions: 'No sessions in this range',
};

const UTM_TAGS: ReadonlyArray<{ readonly value: UtmTag; readonly label: string }> = [
  { value: 'utm_source', label: 'Source' },
  { value: 'utm_medium', label: 'Medium' },
  { value: 'utm_campaign', label: 'Campaign' },
];

const isUtm = (v: string): v is UtmTag => UTM_TAGS.some((t) => t.value === v);

const CHART_HEIGHT = 240;

/** Rows a card shows before "Show all". */
const SHOWN = 8;

const AnalyticsMessage = UiSchema.TaggedEnum({
  PickedFigure: { chart: Schema.Literals(['visitors', 'views', 'sessions']) },
  PickedPagesTab: { tab: Schema.String },
  PickedSourcesTab: { tab: Schema.String },
  PickedUtmTag: { tag: Schema.String },
  PickedTechTab: { tab: Schema.String },
  ToggledFilter: { dim: Dimension, value: Schema.String },
  RemovedFilter: { dim: Dimension },
  ClearedFilters: {},
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});

export const AnalyticsPage = Html.component({
  name: 'AnalyticsPage',
  props: Schema.Struct({ route: AnalyticsRoute }),
  model: Schema.Null,
  message: AnalyticsMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    // The page's buckets, as every chart of the range draws them (30 minutes for a day); the
    // Overview's visitors read the same, so the two share one request.
    summary: {
      query: GetAnalyticsSummary,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
        res: resolutionOf(timeOf(props.route)),
        ...filtersArg(props.route.search.f),
      }),
    },
    deployments: {
      query: ListDeployments,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
  },
}).make({
  init: () => null,
  update: ($, message) => {
    const route = $.props.route;
    const filters = route.search.f ?? [];
    const patch = (search: Partial<Search>, history: 'push' | 'replace' = 'replace') =>
      $.run(Router.patchSearch(AnalyticsRoute, route, search, { history }).pipe(Command.asNoop));
    return AnalyticsMessage.match(message, {
      PickedFigure: (msg) => patch({ chart: msg.chart === 'visitors' ? undefined : msg.chart }),
      PickedPagesTab: (msg) => patch({ pages: msg.tab === 'entry' ? 'entry' : undefined }),
      PickedSourcesTab: (msg) =>
        patch({
          sources: msg.tab === 'utm' ? 'utm_source' : msg.tab === 'referrer' ? 'referrer' : undefined,
        }),
      PickedUtmTag: (msg) => (isUtm(msg.tag) ? patch({ sources: msg.tag }) : $.model),
      PickedTechTab: (msg) => patch({ tech: msg.tab === 'os' ? 'os' : undefined }),
      // A row's filter is a new view of the page: Back returns to the one before.
      ToggledFilter: (msg) =>
        patch({ f: filterSearch(toggleFilter(filters, { dim: msg.dim, value: msg.value })) }, 'push'),
      RemovedFilter: (msg) => patch({ f: filterSearch(withoutFilter(filters, msg.dim)) }),
      ClearedFilters: () => patch({ f: undefined }),
      ZoomedChart: (msg) => patch(zoomTo(msg.from, msg.to), 'push'),
    });
  },
  head: ({ props }) => [Head.title(pageTitle('Traffic', props.route))],
  view: (h) => {
    const { route } = h.props;
    const { search } = route;
    const app = route.params.app;
    const stage = stageOf(route);
    const time = timeOf(route);
    const window = windowArgs(time, h.reads.prefs.refreshMs);
    const filters = search.f ?? [];
    const result = h.queries.summary;
    const summary = AsyncResult.isSuccess(result) ? result.value : undefined;
    const figure: Figure = search.chart ?? 'visitors';
    const sources: Sources = search.sources ?? 'channel';
    const sourceTab = isUtm(sources) ? 'utm' : sources;
    // Devices have a card of their own; a link from before still opens Browsers.
    const tech = search.tech === 'os' ? 'os' : 'browser';
    const scope = { app, stage, window, f: filters };
    const toggled = ({ dim, value }: { readonly dim: AnalyticsDimension; readonly value: string }) =>
      AnalyticsMessage.ToggledFilter({ dim, value });
    const failure = failureOf(result);

    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Traffic',
          description: "Visitors and page views, measured in the browsers that load this stage's pages.",
          actions: [
            summary !== undefined
              ? LiveCount(h, summary.live)
              : // Its place, while the count loads: on a phone the actions sit under the title.
                AsyncResult.isInitial(result)
                ? Skeleton(h, 'h-(--control-height) w-36')
                : LiveCount(h, { unread: UNREAD }),
          ],
        }),
        FilterBar(h, {
          filters,
          source: summary?.source,
          sampled: summary?.sampled,
          onRemove: (dim) => AnalyticsMessage.RemovedFilter({ dim }),
          onClear: AnalyticsMessage.ClearedFilters(),
        }),
        AsyncResult.isSuccess(result)
          ? figures(h, result.value, result.waiting, previousPeriod(time))
          : AsyncResult.isFailure(result)
            ? figuresUnread(h)
            : StatsLoading(h, FIGURE_LABELS),
        Panel(h, {
          title: FIGURES.find((f) => f.value === figure)?.label,
          // The buckets of the answer on screen (a kept one keeps its own until the new one arrives).
          description: `Per ${bucketWord(summary?.res ?? resolutionOf(time))}`,
          dimmed: AsyncResult.isSuccess(result) && result.waiting,
          actions: [
            Segmented(h, {
              label: 'Chart',
              value: figure,
              options: FIGURES,
              onPick: (chart) => AnalyticsMessage.PickedFigure({ chart }),
            }),
          ],
          children: [
            summary !== undefined
              ? chart(h, summary, figure, {
                  time,
                  arrived: AsyncResult.isSuccess(result) ? result.timestamp : Date.parse(summary.to),
                  utc: h.reads.prefs.utc,
                  markers: AsyncResult.isSuccess(h.queries.deployments)
                    ? markersOf(h.queries.deployments.value)
                    : [],
                })
              : AsyncResult.isFailure(result)
                ? // The figures above are this read's too: this row says so for both, once.
                  ChartFailed(h, { height: CHART_HEIGHT, title: UNREAD, failure })
                : ChartSkeleton(h, CHART_HEIGHT),
          ],
        }),
        // Side by side, a pair is as tall as the longer card's rows (up to eight, then "Show all");
        // the devices' few values take a split bar, so Countries' list sits beside two short cards.
        h.div.class('grid grid-cols-1 gap-4 wide:grid-cols-2').children(
          BreakdownCard(h, {
            key: 'pages',
            props: {
              ...scope,
              title: 'Pages',
              tabs: [
                { value: 'page', label: 'Pages' },
                { value: 'entry', label: 'Entry pages' },
              ],
              tab: search.pages ?? 'page',
              by: search.pages ?? 'page',
              shown: SHOWN,
            },
            onEmit: {
              PickedTab: ({ tab }) => AnalyticsMessage.PickedPagesTab({ tab }),
              Toggled: toggled,
            },
          }),
          BreakdownCard(h, {
            key: 'sources',
            props: {
              ...scope,
              title: 'Sources',
              tabs: [
                { value: 'channel', label: 'Channels' },
                { value: 'referrer', label: 'Referrers' },
                { value: 'utm', label: 'UTM' },
              ],
              tab: sourceTab,
              by: sources,
              shown: SHOWN,
            },
            onEmit: {
              PickedTab: ({ tab }) => AnalyticsMessage.PickedSourcesTab({ tab }),
              Toggled: toggled,
            },
            slots: {
              actions:
                sourceTab === 'utm'
                  ? SelectField(h, {
                      key: 'utm-tag',
                      props: { label: 'UTM tag', options: UTM_TAGS, value: sources, size: 's' },
                      onEmit: { Picked: ({ value }) => AnalyticsMessage.PickedUtmTag({ tag: value }) },
                    })
                  : null,
            },
          }),
          BreakdownCard(h, {
            key: 'countries',
            props: {
              ...scope,
              title: 'Countries',
              tabs: [{ value: 'country', label: 'Countries' }],
              tab: 'country',
              by: 'country',
              shown: SHOWN,
            },
            onEmit: { PickedTab: () => undefined, Toggled: toggled },
          }),
          h.div.class('flex min-w-0 flex-col gap-4').children(
            DeviceSplit(h, {
              key: 'devices',
              props: scope,
              onEmit: { PickedTab: () => undefined, Toggled: toggled },
            }),
            BreakdownCard(h, {
              key: 'tech',
              props: {
                ...scope,
                title: 'Browsers and OS',
                tabs: [
                  { value: 'browser', label: 'Browsers' },
                  { value: 'os', label: 'OS' },
                ],
                tab: tech,
                by: tech,
                // Five, so the two cards together stand as tall as Countries' eight.
                shown: 5,
                grow: true,
              },
              onEmit: {
                PickedTab: ({ tab }) => AnalyticsMessage.PickedTechTab({ tab }),
                Toggled: toggled,
              },
            }),
          ),
        ),
      ],
    });
  },
});

/** No sparklines: the chart under them draws these over time, at a size that reads. */
/** The figures' names, which their loading cards show. */
const FIGURE_LABELS = ['Visitors', 'Page views', 'Sessions', 'Bounce rate', 'Time per session'];

/** What the page's one read failing says, in the chart's place and on each figure's "—". */
const UNREAD = "Couldn't load the traffic";

/**
 * The figures when their read failed: each card as it stands loaded, "—" for its value and its
 * change's line kept, so the page holds its shape; the chart under them says why, with Retry.
 */
const figuresUnread = (h: Html.H<typeof AnalyticsMessage.Type>) =>
  h.div.class('stats').children(
    FIGURE_LABELS.map((label) =>
      h.div
        .key(label)
        .class('panel')
        .children(
          h.div.class('stat').children(
            h.div.class('stat-label').children(label),
            h.div.class('stat-value').children(Unread(h, UNREAD, label)),
            // Its change's line, unseen, drawn as a change is: the arrow sets where the line sits.
            h.div.class('stat-note').children(
              h.span
                .class('delta invisible')
                .attr('aria-hidden', 'true')
                .children(Icon(h, 'arrow-up', 's'), '0%'),
            ),
          ),
        ),
    ),
  );

const figures = (
  h: Html.H<typeof AnalyticsMessage.Type>,
  summary: AnalyticsResponse,
  waiting: boolean,
  against: string,
) => {
  const { totals: t, previous: p } = summary;
  const delta = (now: number | null, before: number | null, better: 'up' | 'down', points = false) =>
    Delta(h, { now, before, better, points, against });
  const stat = (label: string, value: string, note: View.Input<typeof AnalyticsMessage.Type>) =>
    h.div.key(label).class('panel').children(Stat(h, { label, value, note }));
  return h.div
    .class('stats transition-opacity', waiting && 'opacity-60')
    .attr('aria-busy', waiting ? 'true' : undefined)
    .children(
      stat('Visitors', fmtNum(t.visitors), delta(t.visitors, p.visitors, 'up')),
      stat('Page views', fmtNum(t.views), delta(t.views, p.views, 'up')),
      stat('Sessions', fmtNum(t.sessions), delta(t.sessions, p.sessions, 'up')),
      stat('Bounce rate', fmtPct(bounceRate(t)), delta(bounceRate(t), bounceRate(p), 'down', true)),
      stat('Time per session', fmtSpan(sessionTime(t)), delta(sessionTime(t), sessionTime(p), 'up')),
    );
};

const chart = (
  h: Html.H<typeof AnalyticsMessage.Type>,
  summary: AnalyticsResponse,
  figure: Figure,
  options: {
    readonly time: ReturnType<typeof timeOf>;
    /** When the answer arrived, by the console's clock (`answeredAt`). */
    readonly arrived: number;
    readonly utc: boolean;
    readonly markers: ReturnType<typeof markersOf>;
  },
) => {
  const label = FIGURES.find((f) => f.value === figure)?.label ?? figure;
  const now = answeredAt(options.time, summary.to, options.arrived);
  return h.div.class('min-w-0').children(
    TimeChart(
      h,
      {
        timestamps: summary.series.map((s) => Date.parse(s.t)),
        stepMs: resMs(summary.res),
        series: [
          {
            key: figure,
            label,
            color: 'var(--chart-1)',
            values: summary.series.map((s) => s[figure]),
            counts: true,
          },
        ],
        kind: 'bar',
        unit: 'count',
        log: false,
        height: CHART_HEIGHT,
        minTop: 4,
        ariaLabel: `${label} over time`,
        markers: options.markers,
        utc: options.utc,
        window: drawnWindow(options.time, now),
        now,
        zoomable: true,
      },
      { empty: EMPTY[figure], onZoom: ({ from, to }) => AnalyticsMessage.ZoomedChart({ from, to }) },
    ),
  );
};
