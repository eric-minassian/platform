/**
 * An app stage's realtime channels (AppSync Events): who may subscribe,
 * which channels it declares, and publishes, events, subscribes and errors
 * over the page's window, errors on a chart of their own. AppSync counts deliveries and connections only
 * for the whole Event API, so there's no per-app figure for either.
 */
import { useAtomValue } from '@effect/atom-react';
import {
  type MetricsView,
  type QueryResolution,
  REALTIME_MEASURES,
  type RealtimeStatsResponse,
} from '@ericminassian/platform-core';
import { Option } from 'effect';
import { AsyncResult, Atom } from 'effect/reactivity';
import type { ReactElement, ReactNode } from 'react';
import { ApiClient, fresh, timeToLive } from '../../client.ts';
import { ChartSkeleton, LEGEND_SLOT_PX } from '../../components/charts/frame.tsx';
import { ChartMenu } from '../../components/metrics/chart-panel.tsx';
import {
  EmptyState,
  Loaded,
  Loading,
  Mono,
  PageHeader,
  Panel,
  PendingFigure,
  Stat,
  Stats,
} from '../../components/page.tsx';
import { type PointSeries, PointsChart } from '../../components/points/points-chart.tsx';
import { family, seriesAtom } from '../../data/atoms.ts';
import { fmtNum } from '../../format.ts';
import { isStandIn, useAutoRefresh, useStage, useSticky, useTime } from '../../lib/hooks.ts';
import { apiTime, type TimeSearch } from '../../lib/time.ts';
import { viewResolution } from '../../lib/view.ts';
import { appRoute } from '../../router.tsx';

// CloudWatch has AppSync's counts a few minutes late; a minute's poll keeps up.
const realtimeAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('observe', 'realtime', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiTime(k.time) },
      timeToLive,
    }),
    { every: '60 seconds' },
  ),
);

type Measure = (typeof REALTIME_MEASURES)[number];
type MeasurePoint = { readonly ts: string } & Readonly<Record<Measure, number>>;

const sum = (points: ReadonlyArray<MeasurePoint>, m: Measure) => points.reduce((n, p) => n + p[m], 0);

const CHART_HEIGHT = 200;

/**
 * Every measure over the window in the buckets each chart of a page uses
 * (`viewResolution`), from the explorer's series: the stats endpoint keeps
 * CloudWatch's minutes, hours or days, so its 24 hours would be 24 bars.
 */
const measuresAtom = family((k: { app: string; stage: string; time: TimeSearch; res: QueryResolution }) => {
  const atoms = REALTIME_MEASURES.map((measure) =>
    seriesAtom({
      app: k.app,
      stage: k.stage,
      time: k.time,
      res: k.res,
      query: { metric: 'realtime', stat: 'sum', filter: { measure } },
    }),
  );
  return Atom.readable(
    (get) =>
      AsyncResult.map(AsyncResult.all(atoms.map((a) => get(a))), (answers) => {
        const [first] = answers;
        const at = (m: Measure, i: number) =>
          answers[REALTIME_MEASURES.indexOf(m)]?.series[0]?.values[i] ?? 0;
        return {
          res: first?.res ?? k.res,
          points: (first?.timestamps ?? []).map((ts, i) => ({
            ts,
            events: at('events', i),
            publishes: at('publishes', i),
            subscribes: at('subscribes', i),
            errors: at('errors', i),
          })),
        };
      }),
    (refresh) => {
      for (const a of atoms) refresh(a);
    },
  );
});

const PUBLISHED: readonly PointSeries<'events' | 'publishes'>[] = [
  { key: 'events', label: 'Events', color: 'var(--chart-1)' },
  { key: 'publishes', label: 'Publish requests', color: 'var(--series-3)' },
];
const SUBSCRIBED: readonly PointSeries<'subscribes'>[] = [
  { key: 'subscribes', label: 'Subscribes', color: 'var(--series-2)' },
];
// Errors are a handful beside hundreds of subscribes: on an axis of their own a spike shows.
const ERRORS: readonly PointSeries<'errors'>[] = [{ key: 'errors', label: 'Errors', color: 'var(--s5xx)' }];

/** The same lines as series queries, for the charts' menus (Metrics, alerts). */
const measureView = (measures: ReadonlyArray<{ measure: string; label: string }>): MetricsView => ({
  kind: 'metrics',
  queries: measures.map((m, i) => ({
    id: String.fromCharCode(97 + i),
    metric: 'realtime',
    stat: 'sum',
    filter: { measure: m.measure },
    label: m.label,
  })),
  chart: 'line',
});
const PUBLISHED_VIEW = measureView([
  { measure: 'events', label: 'Events' },
  { measure: 'publishes', label: 'Publish requests' },
]);
const SUBSCRIBED_VIEW = measureView([{ measure: 'subscribes', label: 'Subscribes' }]);
const ERRORS_VIEW = measureView([{ measure: 'errors', label: 'Errors' }]);

export function RealtimePage(): ReactElement {
  const { app } = appRoute.useParams();
  const stage = useStage();
  const time = useTime();
  const atom = realtimeAtom({ app, stage, time: time.search });
  useAutoRefresh(atom, time.search.from === undefined);
  const result = useSticky(useAtomValue(atom));
  return (
    <>
      <PageHeader title="Realtime" description={`AppSync Events activity of ${stage}'s channels.`} />
      <Loaded result={result} loading={<Loading />}>
        {(r) =>
          r.enabled ? (
            <RealtimeStage app={app} stage={stage} time={time.search} stats={r} />
          ) : (
            <Panel>
              <EmptyState title={`No realtime channels on ${stage}`}>
                Declare <Mono>realtime</Mono> in <Mono>plat.config.ts</Mono> to publish to subscribers.
              </EmptyState>
            </Panel>
          )
        }
      </Loaded>
    </>
  );
}

function RealtimeStage({
  app,
  stage,
  time,
  stats: r,
}: {
  app: string;
  stage: string;
  time: TimeSearch;
  stats: RealtimeStatsResponse;
}) {
  const now = useTime().window.to;
  const atom = measuresAtom({ app, stage, time, res: viewResolution(time, now) });
  useAutoRefresh(atom, time.from === undefined);
  const measures = useSticky(useAtomValue(atom));
  // The figures add up the buckets the charts draw, so an error bar and the count beside it agree; the
  // stats' own totals stand in only when those can't be read.
  const drawn = Option.getOrUndefined(AsyncResult.value(measures));
  const totals = drawn
    ? {
        events: sum(drawn.points, 'events'),
        publishes: sum(drawn.points, 'publishes'),
        subscribes: sum(drawn.points, 'subscribes'),
        errors: sum(drawn.points, 'errors'),
      }
    : AsyncResult.isFailure(measures)
      ? r.totals
      : undefined;
  const held = isStandIn(measures) ? 'opacity-60 transition-opacity' : 'transition-opacity';
  const figure = (v: number | undefined) => (v === undefined ? <PendingFigure /> : fmtNum(v));
  const chart = (draw: (m: { res: QueryResolution; points: ReadonlyArray<MeasurePoint> }) => ReactNode) => (
    <Loaded result={measures} loading={<ChartSkeleton height={CHART_HEIGHT + LEGEND_SLOT_PX} />}>
      {draw}
    </Loaded>
  );
  return (
    <div className="flex flex-col gap-5">
      <Stats>
        <Stat
          label="Channels"
          value={
            r.channels.length ? (
              <span className="flex flex-wrap gap-x-3 font-mono text-lg leading-8 font-medium tracking-normal">
                {r.channels.map((c) => (
                  <span key={c}>{c}</span>
                ))}
              </span>
            ) : (
              '—'
            )
          }
          note={
            r.subscribe === 'signed-in' ? 'users signed in to the app can subscribe' : 'anyone can subscribe'
          }
        />
        <Stat
          className={held}
          label="Events published"
          value={figure(totals?.events)}
          note={totals ? `${fmtNum(totals.publishes)} publish requests` : 'publish requests'}
        />
        <Stat className={held} label="Subscribes" value={figure(totals?.subscribes)} note="successful" />
        <Stat
          className={held}
          label="Errors"
          value={figure(totals?.errors)}
          // The Errors chart's red: one colour for one quantity.
          tone={totals?.errors ? 'bad' : undefined}
          note="publishes and subscribes refused or failed"
        />
      </Stats>
      <div className="grid grid-cols-1 gap-4 @min-[54rem]:grid-cols-3">
        <Panel
          title="Published"
          description="Events and their publish requests"
          actions={<ChartMenu app={app} title="Realtime events published" view={PUBLISHED_VIEW} />}
        >
          {chart((m) => (
            <PointsChart
              points={m.points}
              res={m.res}
              series={PUBLISHED}
              kind="line"
              format={fmtNum}
              height={CHART_HEIGHT}
              ariaLabel="Realtime events and publish requests"
            />
          ))}
        </Panel>
        <Panel
          title="Subscribes"
          description="Subscriptions accepted"
          actions={<ChartMenu app={app} title="Realtime subscribes" view={SUBSCRIBED_VIEW} />}
        >
          {chart((m) => (
            <PointsChart
              points={m.points}
              res={m.res}
              series={SUBSCRIBED}
              kind="line"
              format={fmtNum}
              height={CHART_HEIGHT}
              ariaLabel="Realtime subscribes"
            />
          ))}
        </Panel>
        <Panel
          title="Errors"
          description="Publishes or subscribes that failed"
          actions={<ChartMenu app={app} title="Realtime errors" view={ERRORS_VIEW} />}
        >
          {chart((m) => (
            <PointsChart
              points={m.points}
              res={m.res}
              series={ERRORS}
              kind="bar"
              format={fmtNum}
              height={CHART_HEIGHT}
              empty="No errors in this range"
              ariaLabel="Realtime errors"
            />
          ))}
        </Panel>
      </div>
      <p className="text-[13px] text-muted-foreground">
        AppSync reports deliveries to subscribers and open connections only for the whole platform, so neither
        is shown per app.
      </p>
    </div>
  );
}
