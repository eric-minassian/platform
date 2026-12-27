/**
 * A stage's web analytics: visitors, page views, bounce rate, sessions and time per session against
 * the period before, the one picked over time, and under them the pages with how they loaded and what
 * broke on them; beside those, where visitors came from and what on. A press on any row narrows the
 * whole page by it. The filters, the chart's figure and what each list is of live in the address.
 */
import '../../styles/cards.css';
import type { AnalyticsDimension, AnalyticsResponse } from '@ericminassian/platform-core';
import { AnalyticsDimension as Dimension } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import {
  answeredAt,
  bounceRate,
  bucketWord,
  filterSearch,
  resMs,
  sessionTime,
  sourceNote,
  toggleFilter,
} from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { fmtCount, fmtNum, fmtPct, fmtSpan } from '#domain/format';
import { type DeploymentMark, markersOf } from '#domain/markers';
import { describeTime, type TimeSearch, zoomTo } from '#domain/time';
import { drawnWindow, resolutionOf } from '#domain/view';
import { ChartFailed, ChartSkeleton } from '../../charts/Legend.ts';
import { TimeChart } from '../../charts/TimeChart.ts';
import { stageOf, timeOf } from '../../links.ts';
import { filtersArg, GetAnalyticsSummary } from '../../queries/analytics.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { windowArgs } from '../../queries/window.ts';
import { AppRoute } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { UnreadCell } from '../../ui/ErrorState.ts';
import { type Figure as Kpi, Kpis } from '../../ui/Kpis.ts';
import { PageBody } from '../../ui/Page.ts';
import { Delta, previousPeriod } from '../../ui/parts.ts';
import { Card } from '../overview/Card.ts';
import { Breakdown } from './Breakdown.ts';
import { Pages } from './Pages.ts';
import { filterWords } from './parts.ts';

const TrafficRoute = AppRoute.subset(['Traffic']);
type TrafficRoute = typeof TrafficRoute.Type;
type Search = TrafficRoute['search'];

const Figure = Schema.Literals(['visitors', 'views', 'bounce', 'sessions', 'time']);
type Figure = typeof Figure.Type;
const isFigure = Schema.is(Figure);

const HEIGHT = 188;
const UNREAD = 'Couldn’t load the traffic';

const SOURCES = ['channel', 'referrer', 'utm_source', 'utm_medium', 'utm_campaign'] as const;
const isSource = Schema.is(Schema.Literals(SOURCES));
const TECH = ['device', 'browser', 'os'] as const;
const isTech = Schema.is(Schema.Literals(TECH));

const VisitorsMessage = UiSchema.TaggedEnum({
  PickedFigure: { figure: Figure },
  PickedList: { list: Schema.Literals(['pages', 'sources', 'tech']), by: Dimension },
  ToggledFilter: { dim: Dimension, value: Schema.String },
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});
type Msg = typeof VisitorsMessage.Type;

export const Visitors = Html.component({
  name: 'Visitors',
  props: Schema.Struct({ route: TrafficRoute }),
  model: Schema.Null,
  message: VisitorsMessage,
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
    const patch = (search: Partial<Search>, history: 'push' | 'replace' = 'replace') =>
      $.run(Router.patchSearch(TrafficRoute, route, search, { history }).pipe(Command.asNoop));
    return VisitorsMessage.match(message, {
      PickedFigure: ({ figure }) => patch({ chart: figure === 'visitors' ? undefined : figure }),
      PickedList: ({ list, by }) =>
        list === 'pages'
          ? patch({ pages: by === 'entry' ? 'entry' : undefined })
          : list === 'sources'
            ? patch({ sources: by === 'channel' || !isSource(by) ? undefined : by })
            : patch({ tech: by === 'device' || !isTech(by) ? undefined : by }),
      // A narrowed page is another view: Back returns to the one before.
      ToggledFilter: ({ dim, value }) =>
        patch({ f: filterSearch(toggleFilter(route.search.f ?? [], { dim, value })) }, 'push'),
      ZoomedChart: ({ from, to }) => patch(zoomTo(from, to), 'push'),
    });
  },
  view: (h) => {
    const { route } = h.props;
    const { search } = route;
    const time = timeOf(route);
    const f = search.f ?? [];
    const result = h.queries.summary;
    const failure = failureOf(result);
    const summary = AsyncResult.isSuccess(result) ? result.value : undefined;
    const picked: Figure = search.chart ?? 'visitors';
    const words = filterWords(f);
    const sampled = summary?.sampled === undefined ? '' : sourceNote(undefined, summary.sampled);
    const scope = {
      app: route.params.app,
      stage: stageOf(route),
      window: windowArgs(time, h.reads.prefs.refreshMs),
      f,
    };
    const toggled = ({ dim, value }: { readonly dim: AnalyticsDimension; readonly value: string }) =>
      VisitorsMessage.ToggledFilter({ dim, value });
    return PageBody(h, {
      children: [
        h.div.class('tr-grid').children(
          h.div.class('tr-main').children(
            Card(h, {
              part: 'traffic',
              title: describeTime(time, h.reads.prefs.utc),
              note: [`vs ${previousPeriod(time)}`, words, sampled].filter((part) => part !== '').join(' · '),
              children: [
                Kpis(h, {
                  label: 'Visitors, by figure',
                  figures: figures(h, summary, failure !== undefined, previousPeriod(time)),
                  picked,
                  onPick: (key) => VisitorsMessage.PickedFigure({ figure: isFigure(key) ? key : 'visitors' }),
                  waiting: summary !== undefined && result.waiting,
                }),
                h.div
                  .key('chart')
                  .class('ov-chart kept')
                  .attr('data-dimmed', summary !== undefined && result.waiting ? '' : undefined)
                  .children(
                    summary !== undefined
                      ? chart(h, summary, picked, {
                          time,
                          arrived: AsyncResult.isSuccess(result) ? result.timestamp : Date.parse(summary.to),
                          utc: h.reads.prefs.utc,
                          markers: AsyncResult.isSuccess(h.queries.deployments)
                            ? markersOf(h.queries.deployments.value)
                            : [],
                        })
                      : failure === undefined
                        ? ChartSkeleton(h, HEIGHT)
                        : ChartFailed(h, { height: HEIGHT, title: UNREAD, failure }),
                  ),
              ],
            }),
            Pages(h, {
              key: 'pages',
              props: { ...scope, time, res: resolutionOf(time), by: search.pages ?? 'page' },
              onEmit: {
                Picked: ({ by }) => VisitorsMessage.PickedList({ list: 'pages', by }),
                Toggled: toggled,
              },
            }),
          ),
          h.div.class('tr-rail').children(
            Breakdown(h, {
              key: 'sources',
              props: { ...scope, by: search.sources ?? 'channel', dims: SOURCES },
              onEmit: {
                Picked: ({ by }) => VisitorsMessage.PickedList({ list: 'sources', by }),
                Toggled: toggled,
              },
            }),
            Breakdown(h, {
              key: 'countries',
              props: { ...scope, by: 'country', dims: ['country'] },
              onEmit: { Picked: () => undefined, Toggled: toggled },
            }),
            Breakdown(h, {
              key: 'tech',
              props: { ...scope, by: search.tech ?? 'device', dims: TECH },
              onEmit: {
                Picked: ({ by }) => VisitorsMessage.PickedList({ list: 'tech', by }),
                Toggled: toggled,
              },
            }),
          ),
        ),
      ],
    });
  },
});

const LABEL: Record<Figure, string> = {
  visitors: 'Visitors',
  views: 'Page views',
  bounce: 'Bounce rate',
  sessions: 'Sessions',
  time: 'Time per session',
};

const figures = (
  h: Html.H<Msg>,
  summary: AnalyticsResponse | undefined,
  failed: boolean,
  against: string,
): ReadonlyArray<Kpi<Msg>> => {
  const read = (
    key: Figure,
    of: (totals: AnalyticsResponse['totals']) => number | null,
    say: (value: number | null) => string,
    options: { readonly points?: boolean; readonly whole?: boolean } = {},
  ): Kpi<Msg> => {
    const now = summary === undefined ? undefined : of(summary.totals);
    return {
      key,
      label: LABEL[key],
      value: failed ? UnreadCell(h, UNREAD) : now === undefined ? undefined : say(now),
      title: options.whole && typeof now === 'number' && now >= 1000 ? fmtCount(now) : undefined,
      note:
        now === undefined || summary === undefined
          ? undefined
          : Delta(h, {
              now,
              before: of(summary.previous),
              better: 'none',
              points: options.points,
              against,
            }),
    };
  };
  return [
    read('visitors', (t) => t.visitors, fmtNum, { whole: true }),
    read('views', (t) => t.views, fmtNum, { whole: true }),
    read('bounce', bounceRate, (share) => fmtPct(share, 0), { points: true }),
    read('sessions', (t) => t.sessions, fmtNum, { whole: true }),
    read('time', sessionTime, (ms) => (ms === null ? '—' : fmtSpan(ms))),
  ];
};

const EMPTY: Record<Figure, string> = {
  visitors: 'No visitors in this range',
  views: 'No page views in this range',
  bounce: 'No sessions in this range',
  sessions: 'No sessions in this range',
  time: 'No sessions in this range',
};

const chart = (
  h: Html.H<Msg>,
  summary: AnalyticsResponse,
  figure: Figure,
  options: {
    readonly time: TimeSearch;
    /** When the answer arrived, by the console's clock (`answeredAt`). */
    readonly arrived: number;
    readonly utc: boolean;
    readonly markers: ReadonlyArray<DeploymentMark>;
  },
) => {
  const now = answeredAt(options.time, summary.to, options.arrived);
  const { series } = summary;
  const rate = figure === 'bounce' || figure === 'time';
  const values = series.map((bucket) => {
    if (figure === 'bounce')
      return bucket.sessions === 0 ? null : ((bucket.bounces ?? 0) / bucket.sessions) * 100;
    if (figure === 'time') return bucket.sessions === 0 ? null : (bucket.visMs ?? 0) / bucket.sessions;
    return bucket[figure];
  });
  return TimeChart(
    h,
    {
      timestamps: series.map((bucket) => Date.parse(bucket.t)),
      stepMs: resMs(summary.res),
      series: [
        {
          key: figure,
          label: LABEL[figure],
          color: 'var(--chart-1)',
          values,
          // A rate stands on its sessions; a count is its own.
          ...(rate ? { samples: series.map((bucket) => bucket.sessions) } : { counts: true }),
        },
      ],
      kind: rate ? 'line' : 'area',
      unit: figure === 'bounce' ? 'percent' : figure === 'time' ? 'span' : 'count',
      log: false,
      height: HEIGHT,
      minTop: figure === 'time' ? 60_000 : 4,
      ariaLabel: `${LABEL[figure]} per ${bucketWord(summary.res)}`,
      markers: [...options.markers],
      utc: options.utc,
      window: drawnWindow(options.time, now),
      now,
      zoomable: true,
    },
    { empty: EMPTY[figure], onZoom: ({ from, to }) => VisitorsMessage.ZoomedChart({ from, to }) },
  );
};
