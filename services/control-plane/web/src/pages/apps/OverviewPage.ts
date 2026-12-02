/**
 * An app stage at a glance: the deployment that's live and where it came
 * from, five figures against the previous period (and with analytics,
 * visitors and the Core Web Vitals' p75 as browsers measured them), the charts
 * that explain most incidents (page views, status, latency, errors, and job
 * runs when the app has jobs) on one cursor with deployment markers, the
 * busiest routes, what happened lately, and the custom metrics and rate
 * limits the stage recorded.
 */
import {
  type AppSummary,
  type CustomMetricStats,
  type DeploymentRecord,
  type LimitStats,
  type MetricsView,
  percentile,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  type SeriesQuery,
  type SeriesResponse,
  seriesUnit,
  stageFeatures,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Clock, Duration, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, Subscription, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { fmtVital, RATING_TONE, ratingOf, VITAL_LABELS } from '#domain/analytics';
import { ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtMs, fmtNum, fmtPct, fmtUsd, pctDigits, relTime, shortId, type Tone } from '#domain/format';
import { formatterFor } from '#domain/series';
import { isProtected, statusTone } from '#domain/status';
import { resolveWindow, type TimeSearch, zoomTo } from '#domain/time';
import { resolutionOf } from '#domain/view';
import { Sparkline, settled, SPARKLINE_POINTS } from '../../charts/Sparkline.ts';
import { Delta } from '../../features/analytics/parts.ts';
import { RollbackStage } from '../../features/deployments/commands.ts';
import {
  actorLabel,
  COMPUTE_LABEL,
  deploymentName,
  DeploymentSource,
  DeploymentState,
} from '../../features/deployments/parts.ts';
import { ChartPanel } from '../../features/metrics/ChartPanel.ts';
import {
  alertsHref,
  deploymentHref,
  errorsHref,
  hereOf,
  logsHref,
  metricsHref,
  pageHref,
  stageOf,
  timeOf,
} from '../../links.ts';
import { GetAlertHistory, ListAlertRules } from '../../queries/alerts.ts';
import { GetAnalyticsSummary, GetVitals } from '../../queries/analytics.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetDeployment, ListDeployments } from '../../queries/deployments.ts';
import {
  GetCustomMetrics,
  GetLimits,
  GetRoutes,
  GetUptime,
  GetView,
  ListErrors,
} from '../../queries/observe.ts';
import { windowArgs } from '../../queries/window.ts';
import { AppRoute } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ConfirmDialog } from '../../ui/Confirm.ts';
import { Icon } from '../../ui/Icon.ts';
import { Page } from '../../ui/Page.ts';
import {
  Badge,
  Button,
  EmptyState,
  ExternalLink,
  KeyValues,
  Link,
  PageHeader,
  Panel,
  Skeleton,
  Stat,
  StatusChip,
} from '../../ui/parts.ts';

const OverviewRoute = AppRoute.subset(['Overview']);
type OverviewRoute = typeof OverviewRoute.Type;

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

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

/** A stage's parts from its live manifest, else the summary's. */
const featuresOf = (summary: AppSummary | undefined, live: DeploymentRecord | undefined, stage: string) =>
  live?.manifest !== undefined ? stageFeatures(live.manifest) : summary?.features?.[stage];

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

const OverviewMessage = UiSchema.TaggedEnum({
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});

export const OverviewPage = Html.component({
  name: 'OverviewPage',
  props: Schema.Struct({ route: OverviewRoute }),
  model: Schema.Null,
  message: OverviewMessage,
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    rules: {
      query: ListAlertRules,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => {
        if (!AsyncResult.isSuccess(queries.summary)) return undefined;
        const stage = stageOf(props.route);
        const id = queries.summary.value.stages.find((s) => s.stage === stage)?.currentDeployment;
        return id === undefined ? undefined : { id };
      },
    },
  },
}).make({
  init: () => null,
  // A drag across any chart zooms the page's window; Back returns to the one before.
  update: ($, { from, to }) =>
    $.run(
      Router.patchSearch(OverviewRoute, $.props.route, zoomTo(from, to), { history: 'push' }).pipe(
        Command.asNoop,
      ),
    ),
  head: ({ props }) => [Head.title(titleOf(props.route))],
  view: (h) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const time = timeOf(route);
    const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
    const current = summary?.stages.find((s) => s.stage === stage);
    if (summary !== undefined && current === undefined) {
      return Page(h, {
        children: [
          PageHeader(h, { title: app, description: summary.app.description }),
          Panel(h, {
            label: 'Stage',
            children: [
              EmptyState(h, {
                title: `${app} has no ${stage} stage`,
                children: [
                  'Deploy it with ',
                  h.code.class('mono').children(`plat deploy${stage === 'prod' ? '' : ` --stage ${stage}`}`),
                  ', or pick another stage in the navigation.',
                ],
              }),
            ],
          }),
        ],
      });
    }
    const firing = AsyncResult.isSuccess(h.queries.rules)
      ? h.queries.rules.value.filter((r) => r.stage === stage && r.state === 'alarm').length
      : stage === 'prod'
        ? summary?.health === undefined
          ? 0
          : (summary.alerts?.alarm ?? 0)
        : 0;
    const live = AsyncResult.isSuccess(h.queries.live) ? h.queries.live.value : undefined;
    const features = featuresOf(summary, live, stage);
    // Unknown until the summary answers: the job chart's place is held rather than inserted later.
    const hasJobs = features === undefined || features.includes('jobs');
    const analytics = features?.includes('analytics');
    const zoom = ({ from, to }: { readonly from: number; readonly to: number }) =>
      OverviewMessage.ZoomedChart({ from, to });
    const chart = (key: string, title: string, description: string, view: MetricsView, empty: string) =>
      ChartPanel(h, {
        key,
        props: { app, stage, time, view, title, description, empty },
        onEmit: { Zoomed: zoom },
      });
    return Page(h, {
      children: [
        header(h, route, summary, firing),
        LiveDeployment(h, { key: 'live', props: { app, stage, time } }),
        Figures(h, {
          key: 'figures',
          props: { app, stage, time, cost: summary?.costMonthToDateUsd ?? null },
        }),
        analytics === false
          ? null
          : analytics === undefined
            ? statsLoading(h, 'browser-loading')
            : BrowserFigures(h, { key: 'browser', props: { app, stage, time } }),
        h.div
          .class('grid grid-cols-1 gap-4 wide:grid-cols-2')
          .children(
            chart(
              'page-views',
              'Page views',
              'Pages served at the edge, up to an hour behind',
              PAGE_VIEWS,
              'No page views in this range',
            ),
            chart(
              'requests',
              'Requests',
              'Server requests by status class',
              STATUS,
              'No requests in this range',
            ),
            chart('latency', 'Latency', 'Percentiles on a log scale', LATENCY, 'No requests in this range'),
            chart(
              'errors',
              '5xx rate',
              'Share of requests answered with a 5xx',
              ERROR_RATE,
              'No requests in this range',
            ),
            hasJobs
              ? h.div
                  .class('wide:col-span-2')
                  .children(chart('jobs', 'Job runs', 'By outcome', JOB_RUNS, 'No runs in this range'))
              : null,
          ),
        h.div
          .class('grid grid-cols-1 gap-4 wide:grid-cols-[3fr_2fr]')
          .children(
            TopRoutes(h, { key: 'routes', props: { app, stage, time } }),
            ActivityCard(h, { key: 'activity', props: { app, stage, time } }),
          ),
        Recorded(h, { key: 'recorded', props: { app, stage, time } }),
      ],
    });
  },
});

export const titleOf = (route: OverviewRoute) => {
  const stage = stageOf(route);
  return `Overview · ${stage === 'prod' ? route.params.app : `${route.params.app} ${stage}`}`;
};

const header = (
  h: Html.H<typeof OverviewMessage.Type>,
  route: OverviewRoute,
  summary: AppSummary | undefined,
  firing: number,
) => {
  const app = route.params.app;
  const stage = stageOf(route);
  const current = summary?.stages.find((s) => s.stage === stage);
  const up = stage === 'prod' ? summary?.health?.up : undefined;
  const host = stage === 'prod' ? summary?.hosts?.[0] : undefined;
  const visit = current === undefined ? undefined : host !== undefined ? `https://${host}` : current.url;
  return h.header.class('flex flex-wrap items-end gap-x-4 gap-y-2').children(
    h.div.class('grid min-w-0 flex-1 gap-1').children(
      h.div.class('flex flex-wrap items-center gap-x-3 gap-y-1').children(
        h.h1.class('t-heading-xl').children(app),
        current === undefined
          ? null
          : StatusChip(
              h,
              up === false ? 'bad' : current.status === 'active' ? 'ok' : statusTone(current.status),
              up === false ? 'Down' : current.status === 'active' ? 'Live' : current.status,
            ),
        // Firing alerts sit beside the status, in the title's line: as prominent as a banner, but
        // arriving with the rules never pushes the page down.
        firing > 0
          ? h.a
              .class('badge')
              .attrs({ 'data-tone': 'bad', href: alertsHref(app, hereOf(route)) })
              .children(
                Icon(h, 'notification', 's'),
                firing === 1 ? ' 1 alert firing' : ` ${firing} alerts firing`,
              )
          : null,
      ),
      summary === undefined
        ? Skeleton(h, 'h-3.5 w-72 max-w-full')
        : summary.app.description === undefined
          ? null
          : h.p.class('t-secondary').children(summary.app.description),
    ),
    h.div.class('flex flex-wrap items-center gap-2').children(
      summary?.app.repo === undefined
        ? null
        : h.a
            .class('btn')
            .attrs({ href: `https://github.com/${summary.app.repo}`, target: '_blank', rel: 'noreferrer' })
            .children(Icon(h, 'git-branch'), 'Repository'),
      visit === undefined || current?.status === 'destroyed'
        ? null
        : h.a
            .class('btn')
            .attrs({
              'data-variant': 'primary',
              href: visit,
              target: '_blank',
              rel: 'noreferrer',
              'aria-label': `Open ${app}`,
            })
            .children('Open app', Icon(h, 'external')),
    ),
  );
};

/** Figures' places while they load: as many as there will be, their size. */
const statsLoading = <M>(h: Html.H<M>, key: string, count = 5) =>
  h.div
    .key(key)
    .class('stats')
    .attr('aria-busy', 'true')
    .children(
      Array.from({ length: count }, (_, i) =>
        h.div
          .key(String(i))
          .class('panel stat')
          .children(Skeleton(h, 'h-4 w-20'), Skeleton(h, 'h-7 w-24'), Skeleton(h, 'h-3 w-28')),
      ),
    );

// ---------------------------------------------------------------------------
// The live deployment
// ---------------------------------------------------------------------------

const LiveMessage = UiSchema.TaggedEnum({
  ClickedRollback: {},
  ClickedConfirmRollback: {},
  RequestedCloseConfirm: {},
  SucceededRollback: { name: Schema.String },
  FailedRollback: { reason: Schema.String },
});

/**
 * The stage's live deployment, led with as Vercel leads a project: where it runs, what it is and
 * where it came from, with its logs and an instant rollback to the one before.
 */
const LiveDeployment = Html.component({
  name: 'LiveDeployment',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema }),
  model: Schema.Struct({ confirming: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
  message: LiveMessage,
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
    record: {
      query: GetDeployment,
      args: ({ props, queries }) => {
        if (!AsyncResult.isSuccess(queries.summary)) return undefined;
        const id = queries.summary.value.stages.find((s) => s.stage === props.stage)?.currentDeployment;
        return id === undefined ? undefined : { id };
      },
    },
  },
  restore: (model) => ({ ...model, confirming: false, error: null }),
}).make({
  init: () => ({ confirming: false, error: null }),
  update: ($, message) => {
    const previous = previousOf($.queries);
    switch (message._tag) {
      case 'ClickedRollback':
        return $.evolve({ confirming: true, error: null });
      case 'RequestedCloseConfirm':
        return $.evolve({ confirming: false, error: null });
      case 'ClickedConfirmRollback':
        return previous === undefined
          ? $.model
          : $.evolve({ error: null }).run(
              RollbackStage.make({ app: $.props.app, stage: $.props.stage, deploymentId: previous.id }).pipe(
                Command.match({
                  onSuccess: () => LiveMessage.SucceededRollback({ name: deploymentName(previous) }),
                  onFailure: (failure) => LiveMessage.FailedRollback({ reason: failureMessage(failure) }),
                }),
              ),
            );
      case 'SucceededRollback':
        return $.evolve({ confirming: false }).send(ToastProvider, {
          _tag: 'RequestedAdd',
          toast: {
            id: `rollback:${$.props.app}:${$.props.stage}`,
            title: `${$.props.stage} now runs ${message.name}`,
            type: 'success',
          },
        });
      case 'FailedRollback':
        return $.evolve({ error: message.reason });
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { app, stage } = h.props;
    const here = { time: h.props.time, stage };
    const summary = AsyncResult.isSuccess(h.queries.summary) ? h.queries.summary.value : undefined;
    const current = summary?.stages.find((s) => s.stage === stage);
    const title = stage === 'prod' ? 'Production deployment' : `Live on ${stage}`;
    if (current === undefined) return liveLoading(h);
    const deployments = AsyncResult.isSuccess(h.queries.deployments) ? h.queries.deployments.value : [];
    // The list, read alongside the stage, has the live deployment too: the card needn't wait for its own read.
    const live =
      (AsyncResult.isSuccess(h.queries.record) ? h.queries.record.value : undefined) ??
      deployments.find((d) => d.id === current.currentDeployment);
    if (current.currentDeployment !== undefined && live === undefined) {
      const failure = failureOf(h.queries.record);
      return failure === undefined
        ? liveLoading(h)
        : Panel(h, {
            title,
            children: [h.p.class('t-secondary py-4').attr('role', 'alert').children(failureMessage(failure))],
          });
    }
    const previous = previousOf(h.queries);
    const host = stage === 'prod' ? summary?.hosts?.[0] : undefined;
    const visit =
      host !== undefined ? { host, url: `https://${host}` } : { host: current.host, url: current.url };
    return h.div.class('contents').children(
      Panel(h, {
        title,
        actions:
          live === undefined
            ? []
            : [
                h.a
                  .key('logs')
                  .class('btn')
                  .attr('href', logsHref(app, here, { f: { revs: [live.id] } }))
                  .children(Icon(h, 'script'), 'View logs'),
                previous === undefined
                  ? null
                  : Button(h, { icon: 'undo' })
                      .key('rollback')
                      .on('click', LiveMessage.ClickedRollback())
                      .children('Instant rollback'),
                h.a
                  .key('deployments')
                  .class('btn')
                  .attr('href', pageHref(app, 'Deployments', here))
                  .children(Icon(h, 'layers'), 'Deployments'),
              ],
        children: [
          live === undefined
            ? EmptyState(h, {
                icon: 'layers',
                title: `Nothing is live on ${stage} yet`,
                children: [
                  'Run ',
                  h.code.class('mono').children(`plat deploy${stage === 'prod' ? '' : ` --stage ${stage}`}`),
                  ', or push to the repository.',
                ],
              })
            : KeyValues(h, [
                [
                  'Deployment',
                  h.a
                    .class('link inline-flex items-center gap-2')
                    .attr('href', deploymentHref(app, here, live.id))
                    .children(h.span.class('mono').children(shortId(live.id)), Badge(h, 'Current', 'info')),
                ],
                ['Status', DeploymentState(h, live)],
                [
                  'Domain',
                  h.span
                    .class('flex min-w-0 items-center gap-1.5')
                    .children(
                      ExternalLink(h, visit.url, visit.host),
                      isProtected(summary?.app, stage)
                        ? h.span
                            .attr('title', 'Protected')
                            .children(
                              Icon(h, 'lock-private', 's'),
                              h.span.class('sr-only').children('Protected'),
                            )
                        : null,
                    ),
                ],
                ['Compute', current.compute === undefined ? '—' : COMPUTE_LABEL[current.compute]],
                ['Source', DeploymentSource(h, live, { repo: summary?.app.repo })],
                [
                  'Created',
                  h.span.children(
                    relTime(live.finishedAt ?? live.createdAt),
                    h.span.class('t-secondary').children(` by ${actorLabel(live.actor)}`),
                  ),
                ],
              ]),
          current.status === 'active'
            ? null
            : h.p.class('t-secondary mt-3').children(`The stage is ${current.status}.`),
        ],
      }),
      previous === undefined
        ? null
        : ConfirmDialog(h, {
            key: 'confirm-rollback',
            open: model.confirming,
            title: `Roll ${stage} back to ${deploymentName(previous)}?`,
            description: `${stage} goes back to serving this deployment's build${previous.message ? ` (${previous.message.split('\n')[0]})` : ''}, without a new build.`,
            confirmLabel: `Roll back to ${deploymentName(previous)}`,
            running: h.isRunning(RollbackStage),
            error: model.error,
            onConfirm: LiveMessage.ClickedConfirmRollback(),
            onClose: LiveMessage.RequestedCloseConfirm(),
          }),
    );
  },
});

/** The deployment before the live one that succeeded: what an instant rollback goes back to. */
const previousOf = (queries: {
  readonly summary: AsyncResult.AsyncResult<AppSummary, unknown>;
  readonly deployments: AsyncResult.AsyncResult<ReadonlyArray<DeploymentRecord>, unknown>;
}): DeploymentRecord | undefined => {
  if (!AsyncResult.isSuccess(queries.deployments)) return undefined;
  const list = queries.deployments.value;
  const liveId = AsyncResult.isSuccess(queries.summary)
    ? queries.summary.value.stages.find((s) => list.some((d) => d.stage === s.stage))?.currentDeployment
    : undefined;
  const live = list.find((d) => d.id === liveId);
  return live === undefined
    ? undefined
    : list.find((d) => d.id !== live.id && d.status === 'succeeded' && d.createdAt < live.createdAt);
};

const liveLoading = <M>(h: Html.H<M>) =>
  h.section
    .class('panel')
    .attr('aria-busy', 'true')
    .children(
      h.header.class('panel-header').children(Skeleton(h, 'h-5 w-44')),
      h.div
        .class('panel-body')
        .children(
          h.div
            .class('kv')
            .children(
              [24, 20, 32, 28, 40, 36].map((w) =>
                h.div.key(String(w)).children(Skeleton(h, 'h-3 w-16'), Skeleton(h, `h-4 w-${w}`)),
              ),
            ),
        ),
    );

// ---------------------------------------------------------------------------
// Figures: the window against the one before
// ---------------------------------------------------------------------------

interface Totals {
  readonly requests: number;
  readonly errors: number;
  readonly p95: number | null;
}

const totals = (status: SeriesResponse, histogram: SeriesResponse): Totals => {
  const sum = (key?: string) =>
    status.series
      .filter((s) => key === undefined || s.key === key)
      .reduce((n, s) => n + s.values.reduce<number>((a, v) => a + (v ?? 0), 0), 0);
  const hist: number[] = [];
  for (const counts of histogram.histogram ?? []) counts.forEach((c, i) => (hist[i] = (hist[i] ?? 0) + c));
  return { requests: sum(), errors: sum('5xx'), p95: percentile(hist, 95) };
};

/**
 * The window just before this one, of the same length. A moving window's is pinned to the start
 * of the current bucket, so its args change once a bucket rather than on every refresh.
 */
export const previousWindow = (time: TimeSearch, now: number, res: QueryResolution): TimeSearch => {
  const step = QUERY_RESOLUTION_MS[res];
  const w = resolveWindow(time, Math.floor(now / step) * step);
  const span = w.to - w.from;
  return { from: w.from - span, to: w.from };
};

const FiguresMessage = UiSchema.TaggedEnum({ ReadClock: { now: Schema.Finite } });

/** Reads the clock: the period before a moving window is measured from now. */

const Figures = Html.component({
  name: 'Figures',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    cost: Schema.NullOr(Schema.Finite),
  }),
  model: Schema.Struct({ now: Schema.NullOr(Schema.Finite) }),
  message: FiguresMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    figures: {
      query: GetView,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
        res: resolutionOf(props.time),
        queries: [STATUS_QUERY, HISTOGRAM_QUERY],
      }),
    },
    previous: {
      query: GetView,
      args: ({ props, model }) => {
        if (model.now === null) return undefined;
        const res = resolutionOf(props.time);
        const before = previousWindow(props.time, model.now, res);
        return {
          app: props.app,
          stage: props.stage,
          window: windowArgs(before, 0),
          res,
          queries: [STATUS_QUERY, HISTOGRAM_QUERY],
        };
      },
    },
    uptime: {
      query: GetUptime,
      args: ({ props, reads }) =>
        props.stage === 'prod'
          ? { app: props.app, stage: props.stage, window: windowArgs(props.time, reads.prefs.refreshMs) }
          : undefined,
    },
  },
}).make({
  init: () => ({ now: null }),
  update: (_, { now }) => ({ now }),
  // The clock is read once mounted; the period before a moving window moves once a bucket, so the
  // clock ticks at the bucket's size (its first tick is at once). A fixed window reads it once.
  subscriptions: ({ props }) => {
    const step = props.time.from === undefined ? QUERY_RESOLUTION_MS[resolutionOf(props.time)] : 0;
    return [
      Subscription.make('clock', step, (ms) =>
        (ms === 0 ? Stream.succeed<void>(undefined) : Stream.tick(Duration.millis(ms))).pipe(
          Stream.mapEffect(() => Clock.currentTimeMillis),
          Stream.map((now) => FiguresMessage.ReadClock({ now })),
        ),
      ),
    ];
  },
  view: (h) => {
    const result = h.queries.figures;
    if (AsyncResult.isInitial(result)) return statsLoading(h, 'figures');
    if (!AsyncResult.isSuccess(result)) {
      return h.div
        .class('panel stat')
        .attr('role', 'alert')
        .children(h.p.class('t-secondary').children(failureMessage(failureOf(result) ?? fallback)));
    }
    const [status, hist] = result.value.responses;
    const now = status === undefined || hist === undefined ? undefined : totals(status, hist);
    const before = AsyncResult.isSuccess(h.queries.previous) ? h.queries.previous.value.responses : undefined;
    const prior =
      before?.[0] !== undefined && before[1] !== undefined ? totals(before[0], before[1]) : undefined;
    const rate = now?.requests ? now.errors / now.requests : null;
    const prevRate = prior?.requests ? prior.errors / prior.requests : null;
    const uptime = AsyncResult.isSuccess(h.queries.uptime) ? h.queries.uptime.value : undefined;
    const up = uptime?.length ? uptime.filter((u) => u.ok).length / uptime.length : null;
    const pending = h.span.class('t-secondary').children('comparing…');
    const stage = h.props.stage;
    return h.div
      .class('stats transition-opacity', result.waiting && 'opacity-60')
      .attr('aria-busy', result.waiting ? 'true' : undefined)
      .children(
        h.div.class('panel').children(
          Stat(h, {
            label: 'Requests',
            value: fmtNum(now?.requests),
            note: prior === undefined ? pending : Delta(h, now?.requests ?? null, prior.requests, 'none'),
          }),
        ),
        h.div.class('panel').children(
          Stat(h, {
            label: '5xx rate',
            value: rate === null ? '—' : fmtPct(rate),
            note: prior === undefined ? pending : Delta(h, rate, prevRate, 'down', true),
          }),
        ),
        h.div.class('panel').children(
          Stat(h, {
            label: 'p95 latency',
            value: fmtMs(now?.p95),
            note: prior === undefined ? pending : Delta(h, now?.p95 ?? null, prior.p95, 'down'),
          }),
        ),
        h.div.class('panel').children(
          Stat(h, {
            label: 'Uptime',
            value:
              stage === 'prod' && uptime === undefined
                ? '…'
                : up === null
                  ? '—'
                  : fmtPct(up, up === 1 ? 0 : 2),
            note:
              stage !== 'prod'
                ? 'prod stages only'
                : uptime === undefined
                  ? undefined
                  : uptime.length > 0
                    ? `${fmtNum(uptime.length)} five-minute checks`
                    : 'no checks in this range',
          }),
        ),
        h.div.class('panel').children(
          Stat(h, {
            label: 'Cost, month to date',
            value: h.props.cost === null ? '…' : fmtUsd(h.props.cost),
            note: 'tagged to this app',
          }),
        ),
      );
  },
});

/** What a failed read says when it failed without an `ApiFailure` (a defect). */
const fallback = new ApiFailure({ kind: 'invalid', message: "These figures couldn't be read." });

// ---------------------------------------------------------------------------
// What browsers measured
// ---------------------------------------------------------------------------

const CORE_VITALS = ['lcp', 'inp', 'cls'] as const;

/** With analytics: visitors and browser errors against the period before, and the Core Web Vitals' p75. */
const BrowserFigures = Html.component({
  name: 'BrowserFigures',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    // The Analytics page's reads, in the same buckets: one request for both.
    summary: {
      query: GetAnalyticsSummary,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
        res: resolutionOf(props.time),
      }),
    },
    vitals: {
      query: GetVitals,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
        res: resolutionOf(props.time),
      }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, time } = h.props;
    const here = { time, stage };
    const summary = h.queries.summary;
    if (AsyncResult.isInitial(summary)) return statsLoading(h, 'browser');
    if (!AsyncResult.isSuccess(summary)) {
      return h.div
        .class('panel stat')
        .attr('role', 'alert')
        .children(h.p.class('t-secondary').children("The browser figures couldn't be read."));
    }
    const s = summary.value;
    const vitals = AsyncResult.isSuccess(h.queries.vitals) ? h.queries.vitals.value : undefined;
    const vitalsFailed = vitals === undefined && AsyncResult.isFailure(h.queries.vitals);
    const label = (text: string, href: string) => Link(h, href, { plain: true }).children(text);
    return h.div.class('stats transition-opacity', summary.waiting && 'opacity-60').children(
      h.div
        .class('panel')
        .children(
          h.div
            .class('stat')
            .children(
              h.div.class('stat-label').children(label('Visitors', pageHref(app, 'Analytics', here))),
              h.div.class('stat-value').children(fmtNum(s.totals.visitors)),
              h.div.class('stat-note').children(Delta(h, s.totals.visitors, s.previous.visitors, 'up')),
            ),
        ),
      h.div
        .class('panel')
        .children(
          h.div
            .class('stat')
            .children(
              h.div
                .class('stat-label')
                .children(label('Browser errors', errorsHref(app, here, { source: 'browser' }))),
              h.div.class('stat-value').children(fmtNum(s.totals.errors)),
              h.div.class('stat-note').children(Delta(h, s.totals.errors, s.previous.errors, 'down')),
            ),
        ),
      CORE_VITALS.map((v) => {
        const measured = vitals?.vitals.find((x) => x.vital === v);
        const p75 = measured?.count ? measured.p75 : null;
        const rating = ratingOf(v, p75);
        return h.div
          .key(v)
          .class('panel')
          .children(
            h.div.class('stat').children(
              h.div
                .class('stat-label')
                .children(label(`${VITAL_LABELS[v]} p75`, pageHref(app, 'Vitals', here))),
              h.div
                .class('stat-value')
                .attr(
                  'data-tone',
                  rating !== undefined && rating !== 'good' ? RATING_TONE[rating] : undefined,
                )
                .children(vitals !== undefined || vitalsFailed ? fmtVital(v, p75) : '…'),
              h.div
                .class('stat-note')
                .children(
                  vitalsFailed
                    ? 'couldn’t load the vitals'
                    : vitals === undefined
                      ? 'measuring…'
                      : measured?.count
                        ? `${fmtPct(measured.good)} good · ${fmtNum(measured.count)} loads`
                        : 'no page loads reported it',
                ),
            ),
          );
      }),
    );
  },
});

// ---------------------------------------------------------------------------
// Busiest routes
// ---------------------------------------------------------------------------

const RoutesMessage = UiSchema.TaggedEnum({});

const TopRoutes = Html.component({
  name: 'TopRoutes',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    routes: {
      query: GetRoutes,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
      }),
    },
    trend: {
      query: GetView,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
        res: resolutionOf(props.time, SPARKLINE_POINTS),
        queries: [ROUTES_QUERY],
      }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, time, stage } = h.props;
    const here = { time, stage };
    const routes = h.queries.routes;
    const trend = AsyncResult.isSuccess(h.queries.trend) ? h.queries.trend.value : undefined;
    const answer = trend?.responses[0];
    const starts = answer?.timestamps.map((t) => Date.parse(t)) ?? [];
    const trendOf = (route: string) =>
      settled(
        answer?.series.find((s) => s.key === route)?.values ?? [],
        starts,
        answer === undefined ? 0 : QUERY_RESOLUTION_MS[answer.res],
        trend?.at ?? 0,
      );
    const byRoute: MetricsView = {
      kind: 'metrics',
      queries: [{ id: 'a', metric: 'latency', stat: 'p95', groupBy: 'route' }],
      chart: 'line',
      scale: 'log',
    };
    return Panel(h, {
      title: 'Busiest routes',
      flush: true,
      dimmed: AsyncResult.isSuccess(routes) && routes.waiting,
      actions: [
        h.a
          .key('latency')
          .class('btn')
          .attrs({ 'data-variant': 'link', href: metricsHref(app, here, byRoute) })
          .children('Latency by route'),
      ],
      children: [
        AsyncResult.match(routes, {
          onInitial: () =>
            routesTable(
              h,
              Array.from({ length: 6 }, (_, i) => skeletonRow(h, i)),
            ),
          onFailure: (failure) =>
            h.p
              .class('t-secondary px-5 py-4')
              .attr('role', 'alert')
              .children(failureMessage(failureOf(failure) ?? fallback)),
          onSuccess: ({ value }) => {
            // A route without a request in the range has nothing to say (and no trend to draw).
            const list = value.value.filter((r) => r.req > 0);
            const top = list.toSorted((a, b) => b.req - a.req).slice(0, 8);
            // One number of decimals down the 5xx column, so its figures line up.
            const digits = pctDigits(top.map((r) => r.s5xx / r.req));
            return list.length === 0
              ? EmptyState(h, { title: 'No requests in this range' })
              : routesTable(
                  h,
                  top.map((r) => {
                    const route = `${r.method} ${r.route}`;
                    const rate = r.s5xx / r.req;
                    return h.tr
                      .key(route)
                      .children(
                        h.td
                          .attr('data-truncate', '')
                          .children(h.span.class('mono').attr('title', route).children(route)),
                        h.td.attr('data-numeric', '').children(fmtNum(r.req)),
                        h.td
                          .attr('data-numeric', '')
                          .children(
                            h.span
                              .class(rate > 0.01 ? 'text-[var(--bad)]' : '')
                              .children(fmtPct(rate, digits)),
                          ),
                        h.td
                          .attr('data-numeric', '')
                          .children(
                            h.span
                              .class((r.p95 ?? 0) >= 1000 ? 'text-[var(--warn)]' : '')
                              .children(fmtMs(r.p95)),
                          ),
                        h.td.class('max-sm:hidden').children(Sparkline(h, trendOf(route), { width: 84 })),
                      );
                  }),
                );
          },
        }),
      ],
    });
  },
});
void RoutesMessage;

const routesTable = <M, C extends View.Children<M>>(h: Html.H<M>, rows: C) =>
  h.table
    .class('tbl table-fixed')
    .children(
      h.thead.children(
        h.tr.children(
          h.th.children('Route'),
          h.th.class('w-24').attr('data-numeric', '').children('Requests'),
          h.th.class('w-20').attr('data-numeric', '').children('5xx'),
          h.th.class('w-20').attr('data-numeric', '').children('p95'),
          h.th.class('w-32 max-sm:hidden').children('Trend'),
        ),
      ),
      h.tbody.children(rows),
    );

const skeletonRow = <M>(h: Html.H<M>, i: number) =>
  h.tr
    .key(String(i))
    .attr('aria-busy', 'true')
    .children(
      h.td.children(
        Skeleton(h, ['w-3/5', 'w-1/2', 'w-1/4', 'w-2/3', 'w-2/5', 'w-1/3'][i] ?? 'w-1/2').class('h-3.5'),
      ),
      h.td.children(Skeleton(h, 'ml-auto h-3.5 w-10')),
      h.td.children(Skeleton(h, 'ml-auto h-3.5 w-8')),
      h.td.children(Skeleton(h, 'ml-auto h-3.5 w-10')),
      h.td.class('max-sm:hidden').children(Skeleton(h, 'h-3.5 w-[84px]')),
    );

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

interface ActivityItem {
  readonly key: string;
  readonly at: number;
  readonly icon: 'layers' | 'bug' | 'notification' | 'status-positive';
  readonly tone: Tone | undefined;
  readonly title: string;
  readonly code?: string | undefined;
  readonly detail?: string | undefined;
  readonly href?: string | undefined;
}

const ActivityCard = Html.component({
  name: 'ActivityCard',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
    errors: {
      query: ListErrors,
      args: ({ props }) => ({ app: props.app, stage: props.stage, status: 'open' as const }),
    },
    rules: { query: ListAlertRules, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
    alerts: {
      query: GetAlertHistory,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
      }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, time } = h.props;
    const here = { time, stage };
    const q = h.queries;
    // Empty only once every source answered: until then it's loading, not quiet.
    const loading =
      AsyncResult.isInitial(q.deployments) ||
      AsyncResult.isInitial(q.errors) ||
      AsyncResult.isInitial(q.alerts);
    const deployments = AsyncResult.isSuccess(q.deployments) ? q.deployments.value : [];
    const errors = AsyncResult.isSuccess(q.errors) ? q.errors.value : [];
    const rules = AsyncResult.isSuccess(q.rules) ? q.rules.value : [];
    const alerts = AsyncResult.isSuccess(q.alerts) ? q.alerts.value.events : [];
    // Values in the rule's own unit (ms, %, …); a deleted rule's events read as plain numbers.
    const formatOf = (id: string) => {
      const rule = rules.find((r) => r.id === id);
      return rule === undefined ? fmtNum : formatterFor(seriesUnit(rule.query));
    };
    const items: ActivityItem[] = [
      ...deployments.slice(0, 6).map((d): ActivityItem => ({
        key: `deploy:${d.id}`,
        at: Date.parse(d.finishedAt ?? d.createdAt),
        icon: 'layers',
        tone: d.status === 'failed' ? 'bad' : undefined,
        title:
          d.status === 'failed' ? 'Failed to deploy' : d.computeSwitchOf ? 'Switched compute of' : 'Deployed',
        code: d.commit?.slice(0, 7) ?? shortId(d.id),
        detail: [d.message?.split('\n')[0], d.actor.replace(/^ci:/, 'CI ')].filter(Boolean).join(' · '),
        href: deploymentHref(app, here, d.id),
      })),
      ...errors.slice(0, 4).map((g): ActivityItem => ({
        key: `error:${g.fingerprint}`,
        at: Date.parse(g.lastSeen),
        icon: 'bug',
        tone: 'bad',
        title: `${g.name} · ${fmtNum(g.count)} events`,
        detail: g.message,
        href: errorsHref(app, here, { fp: g.fingerprint }),
      })),
      ...alerts.slice(0, 6).map((e): ActivityItem => ({
        key: `alert:${e.rule}:${e.ts}`,
        at: Date.parse(e.ts),
        icon: e.to === 'alarm' ? 'notification' : 'status-positive',
        tone: e.to === 'alarm' ? 'bad' : 'ok',
        title: `${e.to === 'alarm' ? 'Fired' : e.to === 'ok' ? 'Recovered' : 'No data'}: ${e.name}`,
        detail:
          e.value === null
            ? undefined
            : `${formatOf(e.rule)(e.value)} (threshold ${formatOf(e.rule)(e.threshold)})`,
        href: alertsHref(app, here, { rule: e.rule }),
      })),
    ]
      .filter((i) => Number.isFinite(i.at))
      .toSorted((a, b) => b.at - a.at)
      .slice(0, 8);
    return Panel(h, {
      title: 'Activity',
      flush: true,
      children: [
        loading
          ? h.div
              .class('grid gap-3 px-5 py-4')
              .attr('aria-busy', 'true')
              .children(Array.from({ length: 6 }, (_, i) => Skeleton(h, 'h-4 w-full').key(String(i))))
          : items.length === 0
            ? EmptyState(h, { title: 'Nothing happened lately' })
            : h.ul.class('activity').children(
                items.map((i) =>
                  h.li
                    .key(i.key)
                    .class('activity-item')
                    .children(
                      h.span.class('activity-icon').attr('data-tone', i.tone).children(Icon(h, i.icon)),
                      h.span
                        .class('min-w-0 truncate')
                        .children(
                          i.href === undefined ? i.title : Link(h, i.href, { plain: true }).children(i.title),
                          i.code === undefined
                            ? null
                            : h.span.children(' ', h.code.class('mono').children(i.code)),
                        ),
                      h.span
                        .class('t-small t-secondary tabular whitespace-nowrap')
                        .children(relTime(new Date(i.at).toISOString())),
                      i.detail === undefined || i.detail === ''
                        ? null
                        : h.span.class('col-start-2 truncate t-small t-secondary').children(i.detail),
                    ),
                ),
              ),
      ],
    });
  },
});

// ---------------------------------------------------------------------------
// What the stage recorded
// ---------------------------------------------------------------------------

/** `Metrics.count` records a total, `Metrics.value` values to average. */
const isTotal = (m: CustomMetricStats) => (m.unit ?? 'count') === 'count';

const Recorded = Html.component({
  name: 'Recorded',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    custom: {
      query: GetCustomMetrics,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
      }),
    },
    limits: {
      query: GetLimits,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
      }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, time, stage } = h.props;
    const here = { time, stage };
    const custom = h.queries.custom;
    const limits = h.queries.limits;
    // Its place is held while it loads: most stages that record anything record both.
    if (AsyncResult.isInitial(custom) || AsyncResult.isInitial(limits)) {
      return h.div
        .class('grid grid-cols-1 gap-4 wide:grid-cols-2')
        .children(h.div.class('panel skeleton h-32').key('a'), h.div.class('panel skeleton h-32').key('b'));
    }
    const c = AsyncResult.isSuccess(custom) ? custom.value : undefined;
    const l = AsyncResult.isSuccess(limits) ? limits.value : undefined;
    // Trends end on the last bucket that's over.
    const metrics = (c?.value.metrics ?? []).map((m) => ({
      ...m,
      points: settled(
        m.points,
        m.points.map((p) => Date.parse(p.ts)),
        QUERY_RESOLUTION_MS[c!.value.res],
        c!.at,
      ),
    }));
    const checked = (l?.value.limits ?? []).map((x) => ({
      ...x,
      points: settled(
        x.points,
        x.points.map((p) => Date.parse(p.ts)),
        QUERY_RESOLUTION_MS[l!.value.res],
        l!.at,
      ),
    }));
    if (metrics.length === 0 && checked.length === 0) return h.div.class('contents');
    const dimmed =
      (AsyncResult.isSuccess(custom) && custom.waiting) || (AsyncResult.isSuccess(limits) && limits.waiting);
    return h.div.class('grid grid-cols-1 gap-4 wide:grid-cols-2', dimmed && 'opacity-60').children(
      metrics.length === 0
        ? null
        : Panel(h, {
            title: 'Custom metrics',
            description: 'Recorded with Metrics.count and Metrics.value',
            flush: true,
            children: [
              h.table.class('tbl').children(
                h.thead.children(
                  h.tr.children(
                    h.th.children('Metric'),
                    h.th.attr('data-numeric', '').children('Value'),
                    h.th.attr('data-numeric', '').children('Recorded'),
                    h.th.class('max-sm:hidden').children('Trend'),
                  ),
                ),
                h.tbody.children(
                  metrics.map((m) => {
                    const view: MetricsView = {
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
                    };
                    return h.tr.key(m.name).children(
                      h.td.attr('data-truncate', '').children(
                        Link(h, metricsHref(app, here, view), { plain: true })
                          .class('mono')
                          .children(m.name),
                      ),
                      h.td
                        .attr('data-numeric', '')
                        .children(
                          isTotal(m)
                            ? fmtNum(m.sum)
                            : h.span.children(
                                formatterFor(m.unit ?? 'count')(m.count ? m.sum / m.count : 0),
                                h.span.class('t-secondary').children(' avg'),
                              ),
                        ),
                      h.td.attr('data-numeric', '').children(fmtNum(m.count)),
                      h.td.class('max-sm:hidden').children(
                        Sparkline(
                          h,
                          m.points.map((p) => (isTotal(m) ? p.sum : p.count ? p.sum / p.count : null)),
                          { width: 84 },
                        ),
                      ),
                    );
                  }),
                ),
              ),
            ],
          }),
      checked.length === 0
        ? null
        : Panel(h, {
            title: 'Rate limits',
            description: 'Checks by limit',
            flush: true,
            children: [
              h.table.class('tbl').children(
                h.thead.children(
                  h.tr.children(
                    h.th.children('Limit'),
                    h.th.attr('data-numeric', '').children('Allowed'),
                    h.th.attr('data-numeric', '').children('Denied'),
                    h.th.class('max-sm:hidden').children('Denied over time'),
                  ),
                ),
                h.tbody.children(
                  checked.map((x: LimitStats) => {
                    const view: MetricsView = {
                      kind: 'metrics',
                      queries: [
                        {
                          id: 'a',
                          metric: 'rate_limit',
                          stat: 'count',
                          groupBy: 'outcome',
                          filter: { names: [x.name] },
                        },
                      ],
                      chart: 'bar',
                    };
                    return h.tr.key(x.name).children(
                      h.td.attr('data-truncate', '').children(
                        Link(h, metricsHref(app, here, view), { plain: true })
                          .class('mono')
                          .children(x.name),
                      ),
                      h.td.attr('data-numeric', '').children(fmtNum(x.allowed)),
                      h.td
                        .attr('data-numeric', '')
                        .children(
                          h.span.class(x.denied > 0 ? 'text-[var(--warn)]' : '').children(fmtNum(x.denied)),
                          x.denied > 0
                            ? h.span
                                .class('t-secondary')
                                .children(` · ${fmtPct(x.denied / (x.allowed + x.denied))}`)
                            : null,
                        ),
                      h.td.class('max-sm:hidden').children(
                        Sparkline(
                          h,
                          x.points.map((p) => p.denied),
                          { width: 84 },
                        ),
                      ),
                    );
                  }),
                ),
              ),
            ],
          }),
    );
  },
});
