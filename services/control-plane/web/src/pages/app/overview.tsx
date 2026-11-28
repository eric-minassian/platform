/**
 * An app stage at a glance: the deployment that's live and where it came
 * from, five figures against the previous period (and with analytics, visitors
 * and the Core Web Vitals' p75 as browsers measured them), page views and the charts
 * that explain most incidents (status, latency, errors, and job runs when the
 * app has jobs) on one cursor with deployment markers, the busiest routes, what
 * happened lately, and the custom metrics and rate limits the stage recorded.
 */
import { useAtomValue } from '@effect/atom-react';
import {
  type CustomMetricStats,
  type DeploymentRecord,
  type ErrorGroup,
  type LimitStats,
  type MetricsView,
  percentile,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  type SeriesQuery,
  type SeriesResponse,
  seriesUnit,
} from '@ericminassian/platform-core';
import { Link, useNavigate } from '@tanstack/react-router';
import { Option } from 'effect';
import { AsyncResult, Atom } from 'effect/reactivity';
import {
  ArrowRight,
  ArrowUpRight,
  Bell,
  CircleCheck,
  Ellipsis,
  FolderGit2,
  Layers,
  Rocket,
  ScrollText,
  TriangleAlert,
  Undo2,
} from 'lucide-react';
import type { ReactElement, ReactNode } from 'react';
import { ApiClient, fresh, timeToLive } from '../../client.ts';
import { SPARKLINE_POINTS, Sparkline, settled } from '../../components/charts/sparkline.tsx';
import { columns, DataTable } from '../../components/data-table.tsx';
import { Delta } from '../../components/delta.tsx';
import {
  actorLabel,
  askRollback,
  COMPUTE_LABEL,
  DeploymentSource,
  DeploymentState,
  RollbackButton,
  useRollback,
} from '../../components/deployments/shared.tsx';
import { ChartPanel } from '../../components/metrics/chart-panel.tsx';
import {
  Detail,
  EmptyState,
  Flagged,
  Loaded,
  Loading,
  LoadError,
  Mono,
  PageHeader,
  Panel,
  PanelLoading,
  PendingFigure,
  PendingNote,
  RouteLabel,
  ScrollFade,
  Stat,
  Stats,
  StatsError,
  StatsLoading,
  StatusPill,
  statusTone,
} from '../../components/page.tsx';
import { useStagePages } from '../../components/shell/nav.ts';
import { Badge } from '../../components/ui/badge.tsx';
import { Button } from '../../components/ui/button.tsx';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '../../components/ui/menu.tsx';
import { Skeleton } from '../../components/ui/skeleton.tsx';
import { summaryAtom, vitalsAtom } from '../../data/analytics.ts';
import { alertRulesAtom, deploymentAtom, deploymentsAtom, family, seriesAtom } from '../../data/atoms.ts';
import { stageOf, useAppSummary, useFiringAlerts, visitOf } from '../../data/hooks.ts';
import { fmtMs, fmtNum, fmtPct, fmtUsd, pctDigits, relTime, shortId } from '../../format.ts';
import { fmtVital, RATING_TONE, ratingOf, VITAL_LABELS } from '../../lib/analytics.ts';
import { isStandIn, useAutoRefresh, useMediaQuery, useStage, useSticky, useTime } from '../../lib/hooks.ts';
import { formatterFor } from '../../lib/series.ts';
import { resolveWindow, type TimeSearch } from '../../lib/time.ts';
import { cn } from '../../lib/utils.ts';
import { viewResolution } from '../../lib/view.ts';
import { overviewRoute } from '../../router.tsx';

const PAGE_VIEWS: MetricsView = {
  kind: 'metrics',
  queries: [{ id: 'a', metric: 'page_views', stat: 'count' }],
  chart: 'bar',
};
const STATUS: MetricsView = {
  kind: 'metrics',
  queries: [{ id: 'a', metric: 'requests', stat: 'count', groupBy: 'status' }],
  chart: 'bar',
};
const LATENCY: MetricsView = {
  kind: 'metrics',
  queries: [
    { id: 'a', metric: 'latency', stat: 'p50', label: 'p50' },
    { id: 'b', metric: 'latency', stat: 'p95', label: 'p95' },
    { id: 'c', metric: 'latency', stat: 'p99', label: 'p99' },
  ],
  chart: 'line',
  scale: 'log',
};
const ERROR_RATE: MetricsView = {
  kind: 'metrics',
  queries: [{ id: 'a', metric: 'requests', stat: 'percent', filter: { status: ['5xx'] }, label: '5xx rate' }],
  chart: 'area',
};
const JOB_RUNS: MetricsView = {
  kind: 'metrics',
  queries: [{ id: 'a', metric: 'jobs', stat: 'count', groupBy: 'outcome' }],
  chart: 'bar',
};

const STATUS_QUERY: SeriesQuery = { metric: 'requests', stat: 'count', groupBy: 'status' };
const HISTOGRAM_QUERY: SeriesQuery = { metric: 'latency', stat: 'histogram' };
const ROUTES_QUERY: SeriesQuery = { metric: 'requests', stat: 'count', groupBy: 'route' };

const uptimeAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('observe', 'uptime', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiParams(k.time) },
      timeToLive,
    }),
  ),
);
const routesAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('observe', 'routes', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiParams(k.time) },
      timeToLive,
    }),
  ),
);
const customMetricsAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('observe', 'customMetrics', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiParams(k.time) },
      timeToLive,
    }),
  ),
);
const limitsAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('observe', 'limits', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiParams(k.time) },
      timeToLive,
    }),
  ),
);
const openErrorsAtom = family((k: { app: string; stage: string }) =>
  fresh(
    ApiClient.query('observe', 'errors', {
      params: { app: k.app },
      query: { stage: k.stage, status: 'open' },
      timeToLive,
    }),
  ),
);
const alertHistoryAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('alerts', 'history', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiParams(k.time) },
      timeToLive,
    }),
  ),
);

function apiParams(t: TimeSearch): { range?: string; from?: string; to?: string } {
  return t.from !== undefined && t.to !== undefined
    ? { from: String(t.from), to: String(t.to) }
    : { range: t.range ?? '24h' };
}

/**
 * The window just before this one, of the same length. A moving window's is
 * pinned to the start of the current bucket, so it changes once a bucket
 * rather than on every refresh.
 */
function previousWindow(time: TimeSearch, now: number, res: QueryResolution): TimeSearch {
  const step = QUERY_RESOLUTION_MS[res];
  const w = resolveWindow(time, Math.floor(now / step) * step);
  const span = w.to - w.from;
  return { from: w.from - span, to: w.from };
}

interface Figures {
  readonly requests: number;
  readonly errors: number;
  readonly p95: number | null;
}

function figures(status: SeriesResponse, histogram: SeriesResponse): Figures {
  const sum = (key?: string) =>
    status.series
      .filter((s) => key === undefined || s.key === key)
      .reduce((n, s) => n + s.values.reduce<number>((a, v) => a + (v ?? 0), 0), 0);
  const hist: number[] = [];
  for (const counts of histogram.histogram ?? []) counts.forEach((c, i) => (hist[i] = (hist[i] ?? 0) + c));
  return { requests: sum(), errors: sum('5xx'), p95: percentile(hist, 95) };
}

/** The current and previous windows' figures, answered together. */
/** The figures' four reads; refreshing it refreshes them (a derived atom alone would reread their cache). */
/**
 * One window's figures: its status counts and latency histogram. The page reads
 * it for the window and, separately, for the period before, so the figures
 * show as soon as theirs arrive and the comparison fills in after.
 */
const figuresAtom = family((k: { app: string; stage: string; time: TimeSearch; res: QueryResolution }) => {
  const reads = [
    seriesAtom({ app: k.app, stage: k.stage, time: k.time, res: k.res, query: STATUS_QUERY }),
    seriesAtom({ app: k.app, stage: k.stage, time: k.time, res: k.res, query: HISTOGRAM_QUERY }),
  ] as const;
  return Atom.readable(
    (get) => AsyncResult.all([get(reads[0]), get(reads[1])]),
    (refresh) => {
      for (const r of reads) refresh(r);
    },
  );
});

export function OverviewPage(): ReactElement {
  const { app } = overviewRoute.useParams();
  const stage = useStage();
  const time = useTime();
  const summary = Option.getOrUndefined(AsyncResult.value(useAppSummary(app)));
  const current = stageOf(summary, stage);
  const firing = useFiringAlerts(app, stage);

  if (summary && !current) {
    return (
      <>
        <PageHeader title={app} description={summary.app.description} />
        <Panel>
          <EmptyState title={`${app} has no ${stage} stage`}>
            Deploy it with <Mono>plat deploy{stage === 'prod' ? '' : ` --stage ${stage}`}</Mono>, or pick
            another stage in the sidebar.
          </EmptyState>
        </Panel>
      </>
    );
  }

  return (
    <>
      <Header app={app} stage={stage} firing={firing} />
      <LiveDeployment app={app} stage={stage} />
      <Figures app={app} stage={stage} time={time.search} cost={summary?.costMonthToDateUsd} />
      <BrowserFigures app={app} stage={stage} time={time.search} />
      <Charts app={app} stage={stage} time={time.search} />
      {/* Side by side, the two cards end level (the shorter keeps its space inside), but for a short Activity. */}
      <div className="grid grid-cols-1 gap-4 @min-[52rem]:grid-cols-[3fr_2fr]">
        <TopRoutes app={app} stage={stage} time={time.search} />
        <Activity app={app} stage={stage} time={time.search} />
      </div>
      <Recorded app={app} stage={stage} time={time.search} />
    </>
  );
}

function Charts({ app, stage, time }: { app: string; stage: string; time: TimeSearch }) {
  // Remembered from the last visit until the manifest says, so the chart's read starts with the page's.
  // Unknown on a first visit: the slot is held (a skeleton) rather than inserted under the reader later.
  const pages = useStagePages(app, stage);
  const hasJobs = pages === undefined || pages.includes('/apps/$app/jobs');
  return (
    <div className="grid grid-cols-1 gap-4 @min-[52rem]:grid-cols-2">
      <ChartPanel
        title="Page views"
        description="Pages served at the edge, up to an hour behind"
        app={app}
        stage={stage}
        time={time}
        view={PAGE_VIEWS}
        empty="No page views in this range"
      />
      <ChartPanel
        title="Requests"
        description="Server requests by status class"
        app={app}
        stage={stage}
        time={time}
        view={STATUS}
        empty="No requests in this range"
      />
      <ChartPanel
        title="Latency"
        description="Percentiles on a log scale"
        app={app}
        stage={stage}
        time={time}
        view={LATENCY}
        empty="No requests in this range"
      />
      <ChartPanel
        title="5xx rate"
        description="Share of requests answered with a 5xx"
        app={app}
        stage={stage}
        time={time}
        view={ERROR_RATE}
        empty="No requests in this range"
      />
      {hasJobs && (
        <ChartPanel
          title="Job runs"
          description="By outcome"
          app={app}
          stage={stage}
          time={time}
          view={JOB_RUNS}
          className="@min-[52rem]:col-span-2"
          empty="No runs in this range"
        />
      )}
    </div>
  );
}

/**
 * A recorded name takes the row's spare width and truncates in it rather than
 * breaking at its hyphens; the row opens the name's chart in Metrics.
 */
const NAME_CELL = 'w-full max-w-0';

function TruncatedName({ name }: { name: string }) {
  return (
    <Mono className="block truncate" title={name}>
      {name}
    </Mono>
  );
}

/** Sparklines need more width than a phone has beside the figures. */
const TREND_CELL = 'max-sm:hidden';
/** The column that ends the row once the trend is hidden keeps the table's right gutter. */
const LAST_ON_PHONES = 'max-sm:pr-5';

/** `Metrics.count` records a total, `Metrics.value` values to average. */
const isTotal = (m: CustomMetricStats) => (m.unit ?? 'count') === 'count';

const customCol = columns<CustomMetricStats>();
const customColumns = customCol.columns([
  customCol.accessor('name', {
    header: 'Metric',
    meta: { className: NAME_CELL },
    cell: ({ getValue }) => <TruncatedName name={getValue()} />,
  }),
  customCol.accessor((m) => (isTotal(m) ? m.sum : m.count ? m.sum / m.count : 0), {
    id: 'value',
    // A count's total, or a value's average: the cell says "avg" for those.
    header: 'Value',
    meta: { numeric: true, className: 'whitespace-nowrap' },
    cell: ({ row: { original: m } }) =>
      isTotal(m) ? (
        fmtNum(m.sum)
      ) : (
        <>
          {formatterFor(m.unit ?? 'count')(m.count ? m.sum / m.count : 0)}{' '}
          <span className="text-muted-foreground">avg</span>
        </>
      ),
  }),
  customCol.accessor('count', {
    header: 'Recorded',
    meta: { numeric: true, className: LAST_ON_PHONES, headerClassName: LAST_ON_PHONES },
    cell: ({ getValue }) => fmtNum(getValue()),
  }),
  customCol.display({
    id: 'trend',
    header: 'Trend',
    meta: { className: TREND_CELL, headerClassName: TREND_CELL },
    cell: ({ row: { original: m } }) => (
      <Sparkline
        values={m.points.map((p) => (isTotal(m) ? p.sum : p.count ? p.sum / p.count : null))}
        width={84}
        height={20}
      />
    ),
  }),
]);

const limitCol = columns<LimitStats>();
const limitColumns = limitCol.columns([
  limitCol.accessor('name', {
    header: 'Limit',
    meta: { className: NAME_CELL },
    cell: ({ getValue }) => <TruncatedName name={getValue()} />,
  }),
  limitCol.accessor('allowed', {
    header: 'Allowed',
    meta: { numeric: true },
    cell: ({ getValue }) => fmtNum(getValue()),
  }),
  limitCol.accessor('denied', {
    header: 'Denied',
    meta: { numeric: true, className: LAST_ON_PHONES, headerClassName: LAST_ON_PHONES },
    cell: ({ row: { original: l } }) => (
      <Flagged tone={l.denied > 0 ? 'warn' : undefined}>
        {fmtNum(l.denied)}
        {l.denied > 0 && (
          <span className="text-muted-foreground"> · {fmtPct(l.denied / (l.allowed + l.denied))}</span>
        )}
      </Flagged>
    ),
  }),
  limitCol.display({
    id: 'trend',
    header: 'Denied over time',
    meta: { className: TREND_CELL, headerClassName: TREND_CELL },
    cell: ({ row: { original: l } }) => (
      <Sparkline values={l.points.map((p) => p.denied)} width={84} height={20} />
    ),
  }),
]);

const settledPoints = <P extends { readonly ts: string }>(
  points: readonly P[],
  res: QueryResolution,
  now: number,
): P[] => [
  ...settled(
    points,
    points.map((p) => Date.parse(p.ts)),
    QUERY_RESOLUTION_MS[res],
    now,
  ),
];

/** Custom metrics and rate limits, for stages that recorded any; a row opens its chart in Metrics. */
function Recorded({ app, stage, time }: { app: string; stage: string; time: TimeSearch }) {
  const navigate = useNavigate();
  // Held across a new window (dimmed), so the cards don't vanish and come back.
  const customResult = useSticky(useAtomValue(customMetricsAtom({ app, stage, time })));
  const limitsResult = useSticky(useAtomValue(limitsAtom({ app, stage, time })));
  const custom = Option.getOrUndefined(AsyncResult.value(customResult));
  const limits = Option.getOrUndefined(AsyncResult.value(limitsResult));
  const stale = isStandIn(customResult) || isStandIn(limitsResult);
  // Trends end on the last bucket that's over.
  const now = useTime().window.to;
  const metrics = (custom?.metrics ?? []).map((m) => ({
    ...m,
    points: settledPoints(m.points, custom!.res, now),
  }));
  const checked = (limits?.limits ?? []).map((l) => ({
    ...l,
    points: settledPoints(l.points, limits!.res, now),
  }));
  // Its place is held while it loads: most stages that record anything record both.
  if (AsyncResult.isInitial(customResult) || AsyncResult.isInitial(limitsResult)) {
    return (
      <div className="grid grid-cols-1 gap-4 @min-[52rem]:grid-cols-2">
        <PanelLoading rows={2} />
        <PanelLoading rows={2} />
      </div>
    );
  }
  if (metrics.length === 0 && checked.length === 0) return null;
  const explore = (view: MetricsView) =>
    void navigate({ to: '/apps/$app/metrics', params: { app }, search: (prev) => ({ ...prev, view }) });
  return (
    <div
      aria-busy={stale || undefined}
      className={cn(
        'grid animate-fade-in grid-cols-1 gap-4 transition-opacity duration-200 @min-[52rem]:grid-cols-2',
        stale && 'opacity-60',
      )}
    >
      {metrics.length > 0 && (
        <Panel flush title="Custom metrics" description="Recorded with Metrics.count and Metrics.value">
          <DataTable
            dense
            columns={customColumns}
            data={metrics}
            getRowId={(m) => m.name}
            onRowClick={(m) =>
              explore({
                kind: 'metrics',
                queries: [
                  {
                    id: 'a',
                    metric: 'custom',
                    stat: isTotal(m) ? 'sum' : 'avg',
                    filter: { names: [m.name] },
                  },
                ],
                chart: isTotal(m) ? 'bar' : 'line',
              })
            }
          />
        </Panel>
      )}
      {checked.length > 0 && (
        <Panel flush title="Rate limits" description="Checks by limit">
          <DataTable
            dense
            columns={limitColumns}
            data={checked}
            getRowId={(l) => l.name}
            onRowClick={(l) =>
              explore({
                kind: 'metrics',
                queries: [
                  {
                    id: 'a',
                    metric: 'rate_limit',
                    stat: 'count',
                    groupBy: 'outcome',
                    filter: { names: [l.name] },
                  },
                ],
                chart: 'bar',
              })
            }
          />
        </Panel>
      )}
    </div>
  );
}

function Header({ app, stage, firing }: { app: string; stage: string; firing: number }) {
  const summary = Option.getOrUndefined(AsyncResult.value(useAppSummary(app)));
  const current = stageOf(summary, stage);
  const visit = current ? visitOf(summary, current) : undefined;
  const up = stage === 'prod' ? summary?.health?.up : undefined;
  return (
    <PageHeader
      title={
        <>
          {app}
          {current && (
            <StatusPill tone={up === false ? 'bad' : statusTone(current.status)}>
              {up === false ? 'Down' : current.status === 'active' ? 'Live' : current.status}
            </StatusPill>
          )}
          {/*
           * Firing alerts sit beside the status, in the title's line: as prominent as a banner,
           * but arriving with the rules never pushes the page down.
           */}
          {firing > 0 && (
            <Link
              to="/apps/$app/alerts"
              params={{ app }}
              className="inline-flex h-6 animate-fade-in items-center gap-1.5 rounded-full bg-bad-mark/12 px-2.5 text-[13px] font-medium tracking-normal text-bad outline-hidden transition-colors hover:bg-bad-mark/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid"
            >
              <Bell aria-hidden className="size-3.5" />
              {firing === 1 ? '1 alert firing' : `${firing} alerts firing`}
              <ArrowRight aria-hidden className="size-3.5" />
            </Link>
          )}
        </>
      }
      description={
        summary ? (
          summary.app.description
        ) : (
          <span className="flex h-5 items-center">
            <Skeleton className="h-3.5 w-72 max-w-full" />
          </span>
        )
      }
      actions={
        <>
          {summary?.app.repo && (
            <Button
              variant="outline"
              size="sm"
              render={
                <a
                  href={`https://github.com/${summary.app.repo}`}
                  target="_blank"
                  rel="noreferrer"
                  aria-label="Repository"
                />
              }
            >
              <FolderGit2 />
              Repository
            </Button>
          )}
          {current && visit && current.status !== 'destroyed' && (
            <Button
              size="sm"
              render={
                <a href={visit.url} target="_blank" rel="noreferrer" aria-label={`Visit ${visit.host}`} />
              }
            >
              Visit
              <ArrowUpRight />
            </Button>
          )}
        </>
      }
    />
  );
}

/**
 * The stage's live deployment, the way Vercel leads a project with its
 * production deployment: where it runs, what it is and where it came from,
 * with its logs and a rollback to the one before.
 */
function LiveDeployment({ app, stage }: { app: string; stage: string }) {
  const summary = Option.getOrUndefined(AsyncResult.value(useAppSummary(app)));
  const current = stageOf(summary, stage);
  const id = current?.currentDeployment;
  const record = useAtomValue(id ? deploymentAtom(id) : noDeploymentAtom);
  const list = useAtomValue(deploymentsAtom({ app, stage }));
  const deployments = Option.getOrElse(AsyncResult.value(list), (): readonly DeploymentRecord[] => []);
  // The list, read alongside the stage, has the live deployment too: the card needn't wait for its own read.
  const live = Option.getOrUndefined(AsyncResult.value(record)) ?? deployments.find((d) => d.id === id);
  const { busy, rollBack } = useRollback(app);
  const phone = useMediaQuery('(max-width: 639px)');
  if (!current) return <LiveDeploymentLoading />;
  const visit = visitOf(summary, current);
  if (id && !live) {
    return record._tag === 'Failure' && list._tag === 'Failure' ? (
      <Panel title={stage === 'prod' ? 'Production deployment' : `Live on ${stage}`}>
        <LoadError error={record.cause} className="py-6" />
      </Panel>
    ) : (
      <LiveDeploymentLoading />
    );
  }
  const previous = live
    ? deployments.find((d) => d.id !== live.id && d.status === 'succeeded' && d.createdAt < live.createdAt)
    : undefined;
  return (
    <Panel
      title={stage === 'prod' ? 'Production deployment' : `Live on ${stage}`}
      actions={
        // On a phone the three don't fit beside the title, and a rollback must keep its words on a
        // touch screen (no hover to name an icon): they go in a menu, labelled.
        phone ? (
          <LiveDeploymentMenu
            app={app}
            stage={stage}
            live={live}
            previous={previous}
            busy={busy}
            onRollback={(d) => rollBack(stage, d)}
          />
        ) : (
          <>
            {live && (
              <Button
                variant="outline"
                size="sm"
                render={
                  <Link
                    to="/apps/$app/logs"
                    params={{ app }}
                    search={(prev) => ({ ...prev, f: { revs: [live.id] } })}
                  />
                }
              >
                <ScrollText />
                View logs
              </Button>
            )}
            {previous && (
              <RollbackButton
                stage={stage}
                deployment={previous}
                busy={busy}
                onRollback={() => rollBack(stage, previous)}
                trigger={<Button variant="outline" size="sm" />}
                label="Instant rollback"
              />
            )}
            <Button
              variant="outline"
              size="sm"
              render={<Link to="/apps/$app/deployments" params={{ app }} />}
            >
              <Layers />
              Deployments
            </Button>
          </>
        )
      }
      footer={current.status !== 'active' ? <span>The stage is {current.status}.</span> : undefined}
    >
      {live ? (
        <div className={FACT_GRID}>
          <Detail label="Deployment">
            <Link
              to="/apps/$app/deployments/$deployment"
              params={{ app, deployment: live.id }}
              className="inline-flex items-center gap-2 rounded-sm outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
            >
              <Mono>{shortId(live.id)}</Mono>
              <Badge variant="info">Current</Badge>
            </Link>
          </Detail>
          <Detail label="Status">
            <DeploymentState d={live} stack />
          </Detail>
          <Detail label="Domain">
            <a
              href={visit.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex max-w-full items-center gap-1 rounded-sm outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
            >
              <span className="truncate">{visit.host}</span>
              <ArrowUpRight className="size-3.5 shrink-0 text-subtle" />
            </a>
          </Detail>
          <Detail label="Compute">{current.compute ? COMPUTE_LABEL[current.compute] : '—'}</Detail>
          <Detail label="Source" className="col-span-2">
            <DeploymentSource d={live} repo={summary?.app.repo} />
          </Detail>
          <Detail label="Created" className="col-span-2">
            {relTime(live.finishedAt ?? live.createdAt)}{' '}
            <span className="font-normal text-muted-foreground">by {actorLabel(live.actor)}</span>
          </Detail>
        </div>
      ) : (
        <EmptyState icon={<Rocket />} title={`Nothing is live on ${stage} yet`} className="py-6">
          Run <Mono>plat deploy{stage === 'prod' ? '' : ` --stage ${stage}`}</Mono>, or push to the
          repository.
        </EmptyState>
      )}
    </Panel>
  );
}

/** The live deployment card's actions on a phone: one button, and the same three by name. */
function LiveDeploymentMenu({
  app,
  stage,
  live,
  previous,
  busy,
  onRollback,
}: {
  app: string;
  stage: string;
  live: DeploymentRecord | undefined;
  previous: DeploymentRecord | undefined;
  busy: boolean;
  onRollback: (d: DeploymentRecord) => Promise<boolean>;
}) {
  const navigate = useNavigate();
  return (
    <Menu
      onAction={(value) => {
        if (value === 'logs' && live)
          void navigate({
            to: '/apps/$app/logs',
            params: { app },
            search: (prev) => ({ ...prev, f: { revs: [live.id] } }),
          });
        else if (value === 'deployments') void navigate({ to: '/apps/$app/deployments', params: { app } });
        else if (value === 'rollback' && previous)
          void askRollback(stage, previous).then((yes) => (yes ? onRollback(previous) : false));
      }}
    >
      <MenuTrigger aria-label="Deployment actions" render={<Button variant="outline" size="icon-sm" />}>
        <Ellipsis />
      </MenuTrigger>
      <MenuContent align="end" className="w-52">
        {live && (
          <MenuItem value="logs">
            <ScrollText />
            View logs
          </MenuItem>
        )}
        <MenuItem value="deployments">
          <Layers />
          Deployments
        </MenuItem>
        {previous && (
          <>
            <MenuSeparator />
            <MenuItem value="rollback" disabled={busy}>
              <Undo2 />
              Instant rollback
            </MenuItem>
          </>
        )}
      </MenuContent>
    </Menu>
  );
}

// Two to a row even on a phone: each fact is a word or two, and one column made the card a screen tall.
/** Stands in for the live deployment's read when the stage has none. */
const noDeploymentAtom = Atom.make(AsyncResult.initial<DeploymentRecord>());

const FACT_GRID =
  'grid grid-cols-2 gap-x-6 gap-y-5 sm:gap-x-10 @min-[48rem]:grid-cols-[repeat(4,minmax(0,1fr))]';

/** The live deployment's card while the stage and its record load, laid out as it will be. */
function LiveDeploymentLoading() {
  return (
    <Panel title={<Skeleton className="h-4 w-44" />}>
      <div aria-busy className={FACT_GRID}>
        {[24, 20, 32, 28, 40, 36].map((w, i) => (
          // A `Detail`'s line boxes (a zero-width space holds each line's height): the card keeps its size.
          <div key={w} className={cn('flex flex-col gap-1.5', i >= 4 && 'col-span-2')}>
            <div className="flex items-center text-[13px]">
              {'\u200b'}
              <Skeleton className="h-3 w-16" />
            </div>
            <div className="flex items-center text-sm">
              {'\u200b'}
              <Skeleton className="h-3.5" style={{ width: `${w * 4}px` }} />
            </div>
          </div>
        ))}
      </div>
    </Panel>
  );
}

function Figures({
  app,
  stage,
  time,
  cost,
}: {
  app: string;
  stage: string;
  time: TimeSearch;
  cost: number | undefined;
}) {
  const { window } = useTime();
  const res = viewResolution(time, window.to);
  const previous = previousWindow(time, window.to, res);
  const atom = figuresAtom({ app, stage, time, res });
  const previousAtom = figuresAtom({ app, stage, time: previous, res });
  useAutoRefresh(atom, time.from === undefined);
  useAutoRefresh(previousAtom, time.from === undefined);
  const result = useSticky(useAtomValue(atom));
  const before = Option.getOrUndefined(AsyncResult.value(useSticky(useAtomValue(previousAtom))));
  // Held across a new window like the figures around it, so it dims with them instead of blanking.
  const uptime = Option.getOrUndefined(
    AsyncResult.value(useSticky(useAtomValue(uptimeAtom({ app, stage, time })))),
  );
  const up = uptime?.length ? uptime.filter((u) => u.ok).length / uptime.length : null;
  return (
    <Loaded
      result={result}
      loading={<StatsLoading count={5} />}
      renderFailure={(error) => <StatsError error={error} />}
      dimStale={false}
    >
      {([status, hist]) => {
        // A new window dims what depends on it; month-to-date cost doesn't.
        const held = isStandIn(result) ? 'opacity-60 transition-opacity' : 'transition-opacity';
        const nowF = figures(status, hist);
        const prior = before ? figures(before[0], before[1]) : undefined;
        const rate = nowF.requests ? nowF.errors / nowF.requests : null;
        const prevRate = prior?.requests ? prior.errors / prior.requests : null;
        // The comparison fills in when the period before arrives; its line holds its place till then.
        return (
          <Stats>
            {/* No sparklines: the charts below draw these figures over time, at a size that reads. */}
            <Stat
              className={held}
              label="Requests"
              value={fmtNum(nowF.requests)}
              note={
                prior ? <Delta now={nowF.requests} before={prior.requests} better="none" /> : <PendingNote />
              }
            />
            <Stat
              className={held}
              label="5xx rate"
              value={rate === null ? '—' : fmtPct(rate)}
              tone={rate !== null && rate > 0.01 ? 'bad' : undefined}
              note={prior ? <Delta points now={rate} before={prevRate} better="down" /> : <PendingNote />}
            />
            <Stat
              className={held}
              label="p95 latency"
              value={fmtMs(nowF.p95)}
              note={prior ? <Delta now={nowF.p95} before={prior.p95} better="down" /> : <PendingNote />}
            />
            <Stat
              className={held}
              label="Uptime"
              value={
                stage === 'prod' && !uptime ? (
                  <PendingFigure />
                ) : up === null ? (
                  '—'
                ) : (
                  fmtPct(up, up === 1 ? 0 : 2)
                )
              }
              tone={up !== null && up < 0.999 ? 'warn' : undefined}
              note={
                stage !== 'prod'
                  ? 'prod stages only'
                  : !uptime
                    ? undefined
                    : uptime.length
                      ? `${fmtNum(uptime.length)} five-minute checks`
                      : 'no checks in this range'
              }
            />
            <Stat
              label="Cost, month to date"
              value={cost === undefined ? <PendingFigure /> : fmtUsd(cost)}
              note="tagged to this app"
            />
          </Stats>
        );
      }}
    </Loaded>
  );
}

const CORE_VITALS = ['lcp', 'inp', 'cls'] as const;

const figureLink =
  'rounded-sm outline-hidden hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid';

/** With analytics, what browsers measured: visitors against the previous period, and the Core Web Vitals' p75. */
function BrowserFigures({ app, stage, time }: { app: string; stage: string; time: TimeSearch }) {
  // Remembered from the last visit until the manifest says: unknown on a first visit, the strip's
  // place is held (a skeleton) rather than inserted above the charts later.
  const pages = useStagePages(app, stage);
  if (pages === undefined) return <StatsLoading count={5} />;
  if (!pages.includes('/apps/$app/analytics')) return null;
  return <BrowserFiguresOf app={app} stage={stage} time={time} />;
}

function BrowserFiguresOf({ app, stage, time }: { app: string; stage: string; time: TimeSearch }) {
  const { window } = useTime();
  // The Analytics page's read, in the same buckets: one request for both.
  const res = viewResolution(time, window.to);
  const visits = summaryAtom({ app, stage, time, res, f: undefined });
  const measures = vitalsAtom({ app, stage, time, res, f: undefined });
  useAutoRefresh(visits, time.from === undefined);
  useAutoRefresh(measures, time.from === undefined);
  const summary = useSticky(useAtomValue(visits));
  const vitalsResult = useSticky(useAtomValue(measures));
  const vitals = Option.getOrUndefined(AsyncResult.value(vitalsResult));
  // The vitals fill in when their own read answers; a failed one says so in its cells.
  const vitalsFailed = !vitals && AsyncResult.isFailure(vitalsResult);
  return (
    <Loaded
      result={summary}
      loading={<StatsLoading count={5} />}
      renderFailure={(error) => <StatsError error={error} />}
      dimStale={false}
    >
      {(s) => (
        // Five, like the server's strip above, so the two line up column by column (visitors under
        // requests, browser errors under the 5xx rate, LCP under p95).
        // No sparklines, as in the figures above: the charts below draw these over time.
        <Stats>
          <Stat
            className={heldFigure(isStandIn(summary))}
            label={
              <Link to="/apps/$app/analytics" params={{ app }} className={figureLink}>
                Visitors
              </Link>
            }
            value={fmtNum(s.totals.visitors)}
            note={<Delta now={s.totals.visitors} before={s.previous.visitors} better="up" />}
          />
          <Stat
            className={heldFigure(isStandIn(summary))}
            label={
              <Link to="/apps/$app/errors" params={{ app }} className={figureLink}>
                Browser errors
              </Link>
            }
            value={fmtNum(s.totals.errors)}
            note={<Delta now={s.totals.errors} before={s.previous.errors} better="down" />}
          />
          {CORE_VITALS.map((v) => {
            const measured = vitals?.vitals.find((x) => x.vital === v);
            const p75 = measured?.count ? measured.p75 : null;
            const rating = ratingOf(v, p75);
            return (
              <Stat
                key={v}
                className={heldFigure(isStandIn(vitalsResult))}
                label={
                  <Link
                    to="/apps/$app/vitals"
                    params={{ app }}
                    search={v === 'lcp' ? {} : { vital: v }}
                    className={figureLink}
                  >
                    {VITAL_LABELS[v]} p75
                  </Link>
                }
                value={vitals || vitalsFailed ? fmtVital(v, p75) : <PendingFigure />}
                // A rating below good is a status: its dot, as a figure past its threshold gets one.
                tone={rating && rating !== 'good' ? RATING_TONE[rating] : undefined}
                note={
                  vitalsFailed ? (
                    'couldn’t load the vitals'
                  ) : !vitals ? (
                    <PendingNote />
                  ) : measured?.count ? (
                    // Two halves that each keep together, so a narrow cell breaks between them.
                    <>
                      <span className="whitespace-nowrap">{fmtPct(measured.good)} good</span> ·{' '}
                      <span className="whitespace-nowrap">{fmtNum(measured.count)} loads</span>
                    </>
                  ) : (
                    'no page loads reported it'
                  )
                }
              />
            );
          })}
        </Stats>
      )}
    </Loaded>
  );
}

/** A figure held over from the previous window dims until its own arrives, as the figures above do. */
const heldFigure = (held: boolean) => (held ? 'opacity-60 transition-opacity' : 'transition-opacity');

function TopRoutes({ app, stage, time }: { app: string; stage: string; time: TimeSearch }) {
  const routes = useAtomValue(routesAtom({ app, stage, time }));
  const now = useTime().window.to;
  const res = viewResolution(time, now, SPARKLINE_POINTS);
  const trend = Option.getOrUndefined(
    AsyncResult.value(useSticky(useAtomValue(seriesAtom({ app, stage, time, res, query: ROUTES_QUERY })))),
  );
  const starts = trend?.timestamps.map((t) => Date.parse(t)) ?? [];
  const trendOf = (route: string) =>
    settled(
      trend?.series.find((s) => s.key === route)?.values ?? [],
      starts,
      trend ? QUERY_RESOLUTION_MS[trend.res] : 0,
      now,
    );
  return (
    <Panel
      flush
      title="Busiest routes"
      actions={
        <Button
          variant="ghost"
          size="sm"
          render={
            <Link
              to="/apps/$app/metrics"
              params={{ app }}
              search={(prev) => ({
                ...prev,
                view: {
                  kind: 'metrics',
                  queries: [{ id: 'a', metric: 'latency', stat: 'p95', groupBy: 'route' }],
                  chart: 'line',
                  scale: 'log',
                } satisfies MetricsView,
              })}
            />
          }
        >
          Latency by route
        </Button>
      }
    >
      <Loaded
        result={routes}
        loading={
          // The table's own shape, six rows (most stages' count), so the rows arriving move nothing.
          <RoutesTable>
            {Array.from({ length: 6 }, (_, i) => (
              <tr key={i} aria-busy className={ROUTE_ROW}>
                <td className="py-2 pl-5">
                  <span className="flex h-5 items-center">
                    <Skeleton className="h-3.5" style={{ width: `${[60, 50, 25, 70, 45, 35][i]}%` }} />
                  </span>
                </td>
                <td className="px-3">
                  <Skeleton className="ml-auto h-3.5 w-10" />
                </td>
                <td className="px-3">
                  <Skeleton className="ml-auto h-3.5 w-8" />
                </td>
                <td className="px-3">
                  <Skeleton className="ml-auto h-3.5 w-10" />
                </td>
                <td className="pr-5 pl-3 max-sm:hidden">
                  <Skeleton className="h-3.5 w-[84px]" />
                </td>
              </tr>
            ))}
          </RoutesTable>
        }
      >
        {(all) => {
          // A route without a request in the range has nothing to say (and no trend to draw).
          const list = all.filter((r) => r.req > 0);
          const top = list.toSorted((a, b) => b.req - a.req).slice(0, 8);
          // One number of decimals down the 5xx column, so its figures line up.
          const digits = pctDigits(top.map((r) => r.s5xx / r.req));
          return list.length === 0 ? (
            <EmptyState title="No requests in this range" />
          ) : (
            <RoutesTable>
              {top.map((r) => {
                const route = `${r.method} ${r.route}`;
                const rate = r.s5xx / r.req;
                return (
                  <tr key={route} className={ROUTE_ROW}>
                    <td className="py-2 pl-5">
                      <RouteLabel route={route} className="max-w-full" />
                    </td>
                    <td className="px-3 text-right tabular">{fmtNum(r.req)}</td>
                    <td className="px-3 text-right tabular">
                      <Flagged tone={rate > 0.01 ? 'bad' : undefined}>{fmtPct(rate, digits)}</Flagged>
                    </td>
                    <td className="px-3 text-right tabular">
                      <Flagged tone={(r.p95 ?? 0) >= 1000 ? 'warn' : undefined}>{fmtMs(r.p95)}</Flagged>
                    </td>
                    <td className="pr-5 pl-3 max-sm:hidden">
                      <Sparkline values={trendOf(route)} width={84} height={20} />
                    </td>
                  </tr>
                );
              })}
            </RoutesTable>
          );
        }}
      </Loaded>
    </Panel>
  );
}

/** One height for a route's row and its skeleton's, whatever the fonts make of the label. */
const ROUTE_ROW = 'h-[38px] border-b last:border-0';

function RoutesTable({ children }: { children: ReactNode }) {
  return (
    <table className="w-full table-fixed text-sm">
      <thead className="text-xs text-muted-foreground">
        <tr className="border-b">
          <th className="h-9 pl-5 text-left font-medium">Route</th>
          {/* Fixed widths that fit a phone; the trend joins from sm. */}
          <th className="w-20 px-3 text-right font-medium sm:w-24">Requests</th>
          <th className="w-16 px-3 text-right font-medium sm:w-20">5xx</th>
          <th className="w-16 px-3 text-right font-medium sm:w-20">p95</th>
          <th className="w-32 pr-5 pl-3 text-left font-medium max-sm:hidden">Trend</th>
        </tr>
      </thead>
      <tbody>{children}</tbody>
    </table>
  );
}

interface ActivityItem {
  readonly key: string;
  readonly at: number;
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly detail?: string | undefined;
}

function Activity({ app, stage, time }: { app: string; stage: string; time: TimeSearch }) {
  const deploymentsResult = useAtomValue(deploymentsAtom({ app, stage }));
  const errorsResult = useAtomValue(openErrorsAtom({ app, stage }));
  const deployments = Option.getOrElse(AsyncResult.value(deploymentsResult), () => []);
  const errors = Option.getOrElse(AsyncResult.value(errorsResult), (): readonly ErrorGroup[] => []);
  const rules = Option.getOrElse(AsyncResult.value(useAtomValue(alertRulesAtom({ app, stage }))), () => []);
  // Values in the rule's own unit (ms, %, …); a deleted rule's events read as plain numbers.
  const formatOf = (id: string) => {
    const rule = rules.find((r) => r.id === id);
    return rule ? formatterFor(seriesUnit(rule.query)) : fmtNum;
  };
  const alertsResult = useSticky(useAtomValue(alertHistoryAtom({ app, stage, time })));
  const alerts = Option.getOrUndefined(AsyncResult.value(alertsResult))?.events ?? [];
  // Empty only once every source answered: until then it's loading, not quiet.
  const loading =
    AsyncResult.isInitial(deploymentsResult) ||
    AsyncResult.isInitial(errorsResult) ||
    AsyncResult.isInitial(alertsResult);
  const items: ActivityItem[] = [
    ...deployments.slice(0, 6).map((d) => ({
      key: `deploy:${d.id}`,
      at: Date.parse(d.finishedAt ?? d.createdAt),
      icon: <Layers className={d.status === 'failed' ? 'text-bad' : 'text-muted-foreground'} />,
      title: (
        <>
          {d.status === 'failed'
            ? 'Failed to deploy'
            : d.computeSwitchOf
              ? 'Switched compute of'
              : 'Deployed'}{' '}
          <Mono>{d.commit?.slice(0, 7) ?? shortId(d.id)}</Mono>
        </>
      ),
      detail: [d.message?.split('\n')[0], d.actor.replace(/^ci:/, 'CI ')].filter(Boolean).join(' · '),
    })),
    ...errors.slice(0, 4).map((g) => ({
      key: `error:${g.fingerprint}`,
      at: Date.parse(g.lastSeen),
      icon: <TriangleAlert className="text-bad" />,
      title: (
        <>
          {g.name} <span className="text-muted-foreground">· {fmtNum(g.count)} events</span>
        </>
      ),
      detail: g.message,
    })),
    ...alerts.slice(0, 6).map((e) => ({
      key: `alert:${e.rule}:${e.ts}`,
      at: Date.parse(e.ts),
      icon: e.to === 'alarm' ? <Bell className="text-bad" /> : <CircleCheck className="text-ok" />,
      title: (
        <>
          <span className="text-muted-foreground">
            {e.to === 'alarm' ? 'Fired' : e.to === 'ok' ? 'Recovered' : 'No data'}:
          </span>{' '}
          {e.name}
        </>
      ),
      detail:
        e.value === null
          ? undefined
          : `${formatOf(e.rule)(e.value)} (threshold ${formatOf(e.rule)(e.threshold)})`,
    })),
  ]
    .filter((i) => Number.isFinite(i.at))
    .toSorted((a, b) => b.at - a.at)
    .slice(0, 8);
  const list = (
    <ul>
      {items.map((i) => (
        <li key={i.key} className="grid grid-cols-[20px_1fr_auto] gap-x-3 border-b px-5 py-2.5 last:border-0">
          <span className="mt-0.5 [&_svg]:size-4">{i.icon}</span>
          <span className="min-w-0 truncate text-sm">{i.title}</span>
          <span className="text-xs text-muted-foreground tabular">
            {relTime(new Date(i.at).toISOString())}
          </span>
          {i.detail && <span className="col-start-2 truncate text-xs text-muted-foreground">{i.detail}</span>}
        </li>
      ))}
    </ul>
  );
  // A quiet stage's two or three items end the card, rather than a stretch of blank beside the routes.
  const few = !loading && items.length > 0 && items.length < 4;
  return (
    <Panel
      flush
      title="Activity"
      className={cn(few && '@min-[52rem]:self-start')}
      bodyClassName="flex flex-col"
    >
      {/* Shown once every source answered, so the list doesn't re-sort as each arrives. */}
      {loading ? (
        // Beside Busiest routes, it takes that card's height, as the list will.
        <div className="min-h-0 flex-1 overflow-hidden @min-[52rem]:contain-size">
          <Loading rows={6} />
        </div>
      ) : items.length === 0 ? (
        <EmptyState title="Nothing happened lately" />
      ) : few ? (
        <div className={cn('transition-opacity duration-200', isStandIn(alertsResult) && 'opacity-60')}>
          {list}
        </div>
      ) : (
        // Beside Busiest routes, the list takes that card's height (size-contained) and scrolls inside it.
        // Four items at least, which six routes' rows exceed, so it doesn't set the row's height.
        <ScrollFade
          floor={228}
          className={cn(
            'min-h-0 flex-1 transition-opacity duration-200 @min-[52rem]:contain-size',
            isStandIn(alertsResult) && 'opacity-60',
          )}
        >
          {list}
        </ScrollFade>
      )}
    </Panel>
  );
}
