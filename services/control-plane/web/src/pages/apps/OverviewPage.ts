/**
 * An app stage's cockpit, read top to bottom: what's live and where it came
 * from; six figures of its health against the period before, each with its
 * trend; one chart to read them over time (by status, latency, errors, page
 * views or job runs) with deployment markers; what needs attention and its
 * routes; and beside them its other stages, its speed in browsers, the parts
 * `plat.config.ts` declares (and how to add the rest), and its latest
 * deployments. A figure or a chart the stage can't have isn't shown.
 */
import {
  type AppSummary,
  bucketPercentile,
  type CustomMetricStats,
  type DeploymentRecord,
  type LimitStats,
  type MetricsView,
  percentile,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  type ResolvedManifest,
  STAGE_FEATURES,
  type SeriesQuery,
  type SeriesResponse,
  type StageFeature,
  seriesUnit,
  stageFeatures,
  type UptimePoint,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Clock, Duration, Option, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, Subscription, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { fmtVital, RATING_LABEL, RATING_TONE, ratingOf, resMs, VITAL_LABELS } from '#domain/analytics';
import { ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtMs, fmtNum, fmtPct, fmtUsd, pctDigits, relTime, shortId, type Tone } from '#domain/format';
import { NAV_ITEMS } from '#domain/nav';
import { formatterFor } from '#domain/series';
import { isProtected, statusTone } from '#domain/status';
import { resolveWindow, type TimeSearch, zoomTo } from '#domain/time';
import { plainQuery, resolutionOf } from '#domain/view';
import { Sparkline, settled, SPARKLINE_POINTS } from '../../charts/Sparkline.ts';
import { Segmented } from '../../features/analytics/parts.ts';
import { RollbackStage } from '../../features/deployments/commands.ts';
import {
  actorLabel,
  actorShort,
  COMPUTE_LABEL,
  DeploymentSource,
  DeploymentState,
  deploymentName,
  deploymentTone,
  inProgress,
  RefMark,
  STAGE_LABEL,
  STATUS_LABEL,
} from '../../features/deployments/parts.ts';
import { noAlert } from '../../features/metrics/ChartPanel.ts';
import { MetricView } from '../../features/metrics/MetricView.ts';
import {
  alertsHref,
  deploymentHref,
  errorsHref,
  flagHref,
  type Here,
  logsHref,
  metricsHref,
  pageHref,
  stageOf,
  timeOf,
} from '../../links.ts';
import { ListAlertRules } from '../../queries/alerts.ts';
import { GetAnalyticsSummary, GetVitals } from '../../queries/analytics.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { GetDeployment, ListDeployments } from '../../queries/deployments.ts';
import { ListDeadLetters } from '../../queries/jobs.ts';
import {
  GetCustomMetrics,
  GetLimits,
  GetRoutes,
  GetUptime,
  GetView,
  ListErrors,
} from '../../queries/observe.ts';
import { ListJobStats } from '../../queries/traces.ts';
import { windowArgs } from '../../queries/window.ts';
import { AppRoute } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { AppMark } from '../../ui/AppMark.ts';
import { ConfirmDialog } from '../../ui/Confirm.ts';
import { Icon, type IconName } from '../../ui/Icon.ts';
import { MenuButton, type MenuEntry } from '../../ui/MenuButton.ts';
import { Page } from '../../ui/Page.ts';
import {
  Badge,
  Button,
  EmptyState,
  ExternalLink,
  Link,
  PageHeader,
  Panel,
  Skeleton,
  StatusChip,
  WithCode,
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

/** The charts the cockpit's one chart switches between; job runs only for a stage with jobs. */
const ChartKey = Schema.Literals(['requests', 'latency', 'errors', 'page-views', 'jobs']);
type ChartKey = typeof ChartKey.Type;

interface ChartSpec {
  readonly key: ChartKey;
  readonly label: string;
  readonly about: string;
  readonly view: MetricsView;
  readonly empty: string;
}

const CHARTS: readonly [ChartSpec, ...ChartSpec[]] = [
  {
    key: 'requests',
    label: 'Requests',
    about: 'Server requests by status class',
    view: STATUS,
    empty: 'No requests in this range',
  },
  {
    key: 'latency',
    label: 'Latency',
    about: 'p50, p95 and p99 on a log scale',
    view: LATENCY,
    empty: 'No requests in this range',
  },
  {
    key: 'errors',
    label: '5xx rate',
    about: 'Share of requests answered with a 5xx',
    view: ERROR_RATE,
    empty: 'No requests in this range',
  },
  {
    key: 'page-views',
    label: 'Page views',
    about: 'Pages served at the edge, up to an hour behind',
    view: PAGE_VIEWS,
    empty: 'No page views in this range',
  },
  {
    key: 'jobs',
    label: 'Job runs',
    about: 'Runs by outcome',
    view: JOB_RUNS,
    empty: 'No runs in this range',
  },
];

/** A stage's parts from its live manifest, else the summary's. */
const featuresOf = (summary: AppSummary | undefined, live: DeploymentRecord | undefined, stage: string) =>
  live?.manifest !== undefined ? stageFeatures(live.manifest) : summary?.features?.[stage];

/** A record's stage as the API's name for it (always one: the API wrote it). */
const stageNameOf = (stage: string) => Option.getOrUndefined(Schema.decodeOption(StageName)(stage));

/** Who started a deployment, short: CI, the platform, or a login. The full name is its title. */
/** A card's link to the page with the rest: quiet, at the header's end. */
const MoreLink = <M>(h: Html.H<M>, href: string, text: string, label?: string) =>
  h.a
    .class('btn')
    .attrs({ 'data-variant': 'link', 'data-size': 's', href, 'aria-label': label })
    .children(text, Icon(h, 'angle-right', 's'));

/** The lock beside a protected stage's name or domain, said for screen readers. */
const Lock = <M>(h: Html.H<M>) =>
  h.span
    .class('inline-flex t-secondary')
    .attr('title', 'Protected')
    .children(Icon(h, 'lock-private', 's'), h.span.class('sr-only').children('Protected'));

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

const OverviewMessage = UiSchema.TaggedEnum({
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
  PickedChart: { value: ChartKey },
  PickedChartMenu: {},
});
type Msg = typeof OverviewMessage.Type;

export const OverviewPage = Html.component({
  name: 'OverviewPage',
  props: Schema.Struct({ route: OverviewRoute }),
  model: Schema.Struct({ chart: ChartKey }),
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
  init: () => ({ chart: 'requests' as const }),
  update: ($, message) => {
    switch (message._tag) {
      // A drag across the chart zooms the page's window; Back returns to the one before.
      case 'ZoomedChart':
        return $.run(
          Router.patchSearch(OverviewRoute, $.props.route, zoomTo(message.from, message.to), {
            history: 'push',
          }).pipe(Command.asNoop),
        );
      case 'PickedChart':
        return $.evolve({ chart: message.value });
      // The menu's entries are links.
      case 'PickedChartMenu':
        return $.model;
      default:
        return absurd<never>(message);
    }
  },
  head: ({ props }) => [Head.title(titleOf(props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const time = timeOf(route);
    const here: Here = { time, stage };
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
    const analytics = features === undefined ? null : features.includes('analytics');
    const jobs = features?.includes('jobs') ?? false;
    const charts = CHARTS.filter((c) => c.key !== 'jobs' || jobs);
    const chart = charts.find((c) => c.key === model.chart) ?? CHARTS[0];
    return Page(h, {
      children: [
        header(h, route, summary, firing),
        LiveStrip(h, { key: 'live', props: { app, stage, time } }),
        Health(h, {
          key: 'health',
          props: {
            app,
            stage,
            time,
            analytics,
            ...(summary === undefined ? {} : { cost: summary.costMonthToDateUsd ?? null }),
          },
        }),
        chartPanel(h, app, stage, time, chart, charts),
        h.div.class('overview-columns').children(
          h.div.class('overview-column').children(
            Attention(h, {
              key: 'attention',
              props: { app, stage, time, jobs, analytics: analytics === true },
            }),
            TopRoutes(h, { key: 'routes', props: { app, stage, time } }),
            Recorded(h, { key: 'recorded', props: { app, stage, time } }),
          ),
          h.div
            .class('overview-column')
            .children(
              OtherStages(h, { key: 'stages', props: { app, stage, time } }),
              analytics === true ? Speed(h, { key: 'speed', props: { app, stage, time } }) : null,
              resourcesCard(h, app, here, summary, current?.currentDeployment, live, features),
              RecentDeployments(h, { key: 'recent', props: { app, stage, time } }),
            ),
        ),
      ],
    });
  },
});

const titleOf = (route: OverviewRoute) => {
  const stage = stageOf(route);
  return `Overview · ${stage === 'prod' ? route.params.app : `${route.params.app} ${stage}`}`;
};

const header = (h: Html.H<Msg>, route: OverviewRoute, summary: AppSummary | undefined, firing: number) => {
  const app = route.params.app;
  const stage = stageOf(route);
  const current = summary?.stages.find((s) => s.stage === stage);
  const up = stage === 'prod' ? summary?.health?.up : undefined;
  // An app with hosts of its own in platform.config.ts is visited at the first.
  const host = stage === 'prod' ? summary?.hosts?.[0] : undefined;
  const visit = current === undefined ? undefined : host !== undefined ? `https://${host}` : current.url;
  const live = current?.status === 'active' && up !== false;
  return h.header.class('overview-header').children(
    AppMark(h, app, 'm'),
    h.div.class('grid min-w-0 flex-[1_1_min(100%,20rem)] gap-0.5').children(
      h.div.class('flex flex-wrap items-center gap-x-3 gap-y-1').children(
        h.h1.class('t-heading-xl break-words').children(app),
        current === undefined
          ? null
          : StatusChip(
              h,
              up === false ? 'bad' : current.status === 'deploying' ? 'loading' : statusTone(current.status),
              up === false ? 'Down' : STAGE_LABEL[current.status],
            ).attr('data-live', live ? '' : undefined),
        // Firing alerts sit beside the status, in the title's line: as prominent as a banner, but
        // arriving with the rules never pushes the page down.
        firing > 0
          ? h.a
              .class('badge')
              .attrs({ 'data-tone': 'bad', href: alertsHref(app, { time: timeOf(route), stage }) })
              .children(
                Icon(h, 'notification', 's'),
                firing === 1 ? '1 alert firing' : `${firing} alerts firing`,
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
            .attrs({
              href: `https://github.com/${summary.app.repo}`,
              target: '_blank',
              rel: 'noreferrer',
              title: 'Repository',
            })
            .children(Icon(h, 'git-branch'), summary.app.repo),
      visit === undefined || current?.status === 'destroyed'
        ? null
        : h.a
            .class('btn')
            .attrs({ 'data-variant': 'primary', href: visit, target: '_blank', rel: 'noreferrer' })
            .children('Visit', Icon(h, 'external')),
    ),
  );
};

/** The one chart: a segmented control picks what it draws; its menu opens it in Metrics or starts an alert. */
const chartPanel = (
  h: Html.H<Msg>,
  app: AppName,
  stage: StageName,
  time: TimeSearch,
  chart: ChartSpec,
  charts: ReadonlyArray<ChartSpec>,
) => {
  const here = { time, stage };
  const first = chart.view.queries[0];
  const refusal = noAlert(first);
  const entries: MenuEntry[] = [
    {
      value: 'metrics',
      label: 'Open in Metrics',
      icon: 'line-chart',
      href: metricsHref(app, here, chart.view),
    },
    first !== undefined && refusal === undefined
      ? {
          value: 'alert',
          label: 'Create alert',
          icon: 'notification',
          href: alertsHref(app, here, { draft: plainQuery(first) }),
        }
      : { value: 'alert', label: 'Create alert', icon: 'notification', disabled: true, note: refusal },
  ];
  return h.section
    .class('panel')
    .attr('aria-label', `${chart.label} chart`)
    .children(
      h.header.class('overview-chart-header').children(
        h.h2.class('sr-only').children(chart.label),
        Segmented(h, {
          label: 'Chart',
          value: chart.key,
          options: charts.map((c) => ({ value: c.key, label: c.label })),
          onPick: (value) => OverviewMessage.PickedChart({ value }),
        }),
        h.p.class('overview-chart-about').children(chart.about),
        MenuButton(h, {
          key: 'chart-menu',
          props: {
            entries,
            label: `More for ${chart.label}`,
            icon: 'ellipsis',
            look: 'icon',
            align: 'end',
            size: 's',
          },
          onEmit: { Picked: () => OverviewMessage.PickedChartMenu() },
        }),
      ),
      h.div.class('panel-body').children(
        MetricView(h, {
          key: 'chart',
          props: {
            app,
            stage,
            time,
            view: chart.view,
            height: 240,
            legend: true,
            empty: chart.empty,
            zoomable: true,
          },
          onEmit: { Zoomed: ({ from, to }) => OverviewMessage.ZoomedChart({ from, to }) },
        }),
      ),
    );
};

// ---------------------------------------------------------------------------
// The live deployment
// ---------------------------------------------------------------------------

const LiveMessage = UiSchema.TaggedEnum({
  ClickedRollback: {},
  ClickedConfirmRollback: {},
  RequestedCloseConfirm: {},
  SucceededRollback: { name: Schema.String },
  FailedRollback: { reason: Schema.String },
  PickedMenu: {},
});

/**
 * The stage's live deployment in one line, as Vercel leads a project: its state and id, where it
 * came from, when and by whom, how it runs and where it's served, with an instant rollback to the
 * one before.
 */
const LiveStrip = Html.component({
  name: 'LiveStrip',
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
      case 'PickedMenu':
        return $.model;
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
    if (current === undefined) return stripLoading(h, title);
    const label = stage === 'prod' ? 'Production' : current.preview ? 'Preview' : stage;
    const deployments = AsyncResult.isSuccess(h.queries.deployments) ? h.queries.deployments.value : [];
    // The list, read alongside the stage, has the live deployment too: the strip needn't wait for its own read.
    const live =
      (AsyncResult.isSuccess(h.queries.record) ? h.queries.record.value : undefined) ??
      deployments.find((d) => d.id === current.currentDeployment);
    const strip = <C extends View.Children<typeof LiveMessage.Type>>(children: C) =>
      h.section
        .class('panel live-strip')
        .attr('aria-label', title)
        .children(h.h2.class('live-label').children(label), children);
    if (current.currentDeployment !== undefined && live === undefined) {
      const failure = failureOf(h.queries.record);
      return failure === undefined
        ? stripLoading(h, title)
        : strip([h.p.class('t-secondary').attr('role', 'alert').children(failureMessage(failure))]);
    }
    if (live === undefined) {
      return strip([
        h.p
          .class('live-nothing')
          .children(
            h.span.class('font-medium text-[var(--heading)]').children(`Nothing is live on ${stage} yet. `),
            'Run ',
            h.code.class('mono').children(`plat deploy${stage === 'prod' ? '' : ` --stage ${stage}`}`),
            ', or push to the repository.',
          ),
      ]);
    }
    const previous = previousOf(h.queries);
    const host = stage === 'prod' ? summary?.hosts?.[0] : undefined;
    const visit =
      host !== undefined ? { host, url: `https://${host}` } : { host: current.host, url: current.url };
    const fact = (key: string, name: string, value: View.Input<typeof LiveMessage.Type>) =>
      h.div
        .key(key)
        .class('live-fact')
        .attr('data-fact', key)
        .children(h.dt.class('sr-only').children(name), h.dd.children(value));
    return h.div.class('contents').children(
      strip([
        h.dl.class('live-facts').children(
          fact(
            'state',
            'Deployment',
            h.span.class('inline-flex items-center gap-2').children(
              DeploymentState(h, live, { buildTime: false }),
              Link(h, deploymentHref(app, here, live.id), { plain: true })
                .class('mono')
                .attr('title', 'Inspect the deployment')
                .children(shortId(live.id)),
            ),
          ),
          fact('source', 'Source', DeploymentSource(h, live, { repo: summary?.app.repo })),
          fact(
            'created',
            'Deployed',
            h.span
              .class('whitespace-nowrap t-secondary')
              .attr('title', actorLabel(live.actor))
              .children(`${relTime(live.finishedAt ?? live.createdAt)} by ${actorShort(live.actor)}`),
          ),
          current.compute === undefined
            ? null
            : fact(
                'compute',
                'Compute',
                h.span.class('whitespace-nowrap t-secondary').children(COMPUTE_LABEL[current.compute]),
              ),
          current.status === 'active'
            ? null
            : fact(
                'stage',
                'Stage',
                StatusChip(
                  h,
                  current.status === 'deploying' || current.status === 'destroying'
                    ? 'loading'
                    : statusTone(current.status),
                  STAGE_LABEL[current.status],
                ),
              ),
          fact(
            'domain',
            'Domain',
            h.span
              .class('inline-flex min-w-0 items-center gap-1.5')
              .children(
                ExternalLink(h, visit.url, visit.host),
                isProtected(summary?.app, stage) ? Lock(h) : null,
              ),
          ),
        ),
        h.div.class('live-actions').children(
          previous === undefined
            ? null
            : Button(h, { icon: 'undo', size: 's' })
                .attr('title', `Roll ${stage} back to ${deploymentName(previous)}, without a new build`)
                .on('click', LiveMessage.ClickedRollback())
                .children('Roll back'),
          MenuButton(h, {
            key: 'menu',
            props: {
              entries: [
                {
                  value: 'inspect',
                  label: 'Inspect deployment',
                  icon: 'layers',
                  href: deploymentHref(app, here, live.id),
                },
                {
                  value: 'logs',
                  label: 'View logs',
                  icon: 'script',
                  href: logsHref(app, here, { f: { revs: [live.id] } }),
                },
                {
                  value: 'deployments',
                  label: 'All deployments',
                  icon: 'history',
                  href: pageHref(app, 'Deployments', here),
                },
              ],
              label: 'More for the live deployment',
              icon: 'ellipsis',
              look: 'icon',
              align: 'end',
              size: 's',
            },
            onEmit: { Picked: () => LiveMessage.PickedMenu() },
          }),
        ),
      ]),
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

const stripLoading = <M>(h: Html.H<M>, title: string) =>
  h.section
    .class('panel live-strip')
    .attrs({ 'aria-label': title, 'aria-busy': 'true' })
    .children(
      Skeleton(h, 'h-4 w-20'),
      h.div.class('live-facts').children(
        ['w-24', 'w-80', 'w-28', 'w-20', 'w-36'].map((w) =>
          h.div
            .key(w)
            .class('live-fact')
            .children(Skeleton(h, `h-4 ${w} max-w-full`)),
        ),
      ),
    );

// ---------------------------------------------------------------------------
// Health: six figures against the period before, each with its trend
// ---------------------------------------------------------------------------

/**
 * The window just before this one, of the same length. A moving window's is pinned to the start
 * of the current bucket, so its args change once a bucket rather than on every refresh.
 */
const previousWindow = (time: TimeSearch, now: number, res: QueryResolution): TimeSearch => {
  const step = QUERY_RESOLUTION_MS[res];
  const w = resolveWindow(time, Math.floor(now / step) * step);
  const span = w.to - w.from;
  return { from: w.from - span, to: w.from };
};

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

/** Each bucket's figures, without the bucket still counting: what a tile's sparkline draws. */
const trendsOf = (status: SeriesResponse | undefined, histogram: SeriesResponse | undefined, at: number) => {
  const over = <T>(r: SeriesResponse | undefined, values: readonly T[]) =>
    r === undefined
      ? []
      : settled(
          values,
          r.timestamps.map((t) => Date.parse(t)),
          QUERY_RESOLUTION_MS[r.res],
          at,
        );
  const requests =
    status?.timestamps.map((_, i) => status.series.reduce((n, s) => n + (s.values[i] ?? 0), 0)) ?? [];
  const errors = status?.series.find((s) => s.key === '5xx')?.values ?? [];
  return {
    requests: over(status, requests),
    rate: over(
      status,
      requests.map((n, i) => (n > 0 ? (errors[i] ?? 0) / n : null)),
    ),
    p95: over(
      histogram,
      (histogram?.histogram ?? []).map((counts) => bucketPercentile(counts, 95)),
    ),
  };
};

const HealthMessage = UiSchema.TaggedEnum({ ReadClock: { now: Schema.Finite } });

const Health = Html.component({
  name: 'Health',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    /** The app's cost this month: absent while the summary loads, null when it has none yet. */
    cost: Schema.optional(Schema.NullOr(Schema.Finite)),
    /** Whether the stage measures browsers: null until its parts are known. */
    analytics: Schema.NullOr(Schema.Boolean),
  }),
  model: Schema.Struct({ now: Schema.NullOr(Schema.Finite) }),
  message: HealthMessage,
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
        return {
          app: props.app,
          stage: props.stage,
          window: windowArgs(previousWindow(props.time, model.now, res), 0),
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
    // The Analytics page's read, in the same buckets: one request for both.
    visitors: {
      query: GetAnalyticsSummary,
      args: ({ props, reads }) =>
        props.analytics === true
          ? {
              app: props.app,
              stage: props.stage,
              window: windowArgs(props.time, reads.prefs.refreshMs),
              res: resolutionOf(props.time),
            }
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
          Stream.map((now) => HealthMessage.ReadClock({ now })),
        ),
      ),
    ];
  },
  view: (h) => {
    const { app, stage, time, analytics } = h.props;
    const here = { time, stage };
    const prod = stage === 'prod';
    const count = 3 + (prod ? 2 : 0) + (analytics === false ? 0 : 1);
    const result = h.queries.figures;
    if (AsyncResult.isInitial(result)) return tilesLoading(h, count);
    if (!AsyncResult.isSuccess(result)) {
      return h.div
        .class('tiles')
        .attr('role', 'alert')
        .children(h.p.class('tile t-secondary pb-3').children(failureMessage(failureOf(result) ?? fallback)));
    }
    const [status, hist] = result.value.responses;
    const now = status === undefined || hist === undefined ? undefined : totals(status, hist);
    const trends = trendsOf(status, hist, result.value.at);
    const before = AsyncResult.isSuccess(h.queries.previous) ? h.queries.previous.value.responses : undefined;
    const prior =
      before?.[0] !== undefined && before[1] !== undefined ? totals(before[0], before[1]) : undefined;
    const rate = now?.requests ? now.errors / now.requests : null;
    const prevRate = prior?.requests ? prior.errors / prior.requests : null;
    const comparing = () => h.span.class('tile-delta').children('comparing…');
    const uptime = AsyncResult.isSuccess(h.queries.uptime) ? h.queries.uptime.value : undefined;
    const up = uptime?.length ? uptime.filter((u) => u.ok).length / uptime.length : null;
    const visitors = h.queries.visitors;
    const v = AsyncResult.isSuccess(visitors) ? visitors.value : undefined;
    return h.div.class('tiles transition-opacity', result.waiting && 'opacity-60').children(
      tile(h, {
        key: 'requests',
        label: 'Requests',
        value: fmtNum(now?.requests),
        note: prior === undefined ? comparing() : change(h, now?.requests ?? null, prior.requests, 'none'),
        spark: Spark(h, trends.requests, 'Requests'),
      }),
      tile(h, {
        key: 'errors',
        label: '5xx rate',
        value: rate === null ? '—' : fmtPct(rate),
        tone: rate !== null && rate > 0.01 ? 'bad' : undefined,
        note: prior === undefined ? comparing() : change(h, rate, prevRate, 'down', true),
        spark: Spark(h, trends.rate, '5xx rate', 'var(--s5xx)'),
      }),
      tile(h, {
        key: 'p95',
        label: 'p95 latency',
        value: fmtMs(now?.p95),
        note: prior === undefined ? comparing() : change(h, now?.p95 ?? null, prior.p95, 'down'),
        spark: Spark(h, trends.p95, 'p95 latency'),
      }),
      prod
        ? tile(h, {
            key: 'uptime',
            label: 'Uptime',
            value: uptime === undefined ? '…' : up === null ? '—' : fmtPct(up, up === 1 ? 0 : 2),
            note:
              uptime === undefined
                ? undefined
                : h.span
                    .class('tile-delta')
                    .children(uptime.length > 0 ? `${fmtNum(uptime.length)} checks` : 'no checks'),
            spark: uptime === undefined ? null : UptimeBars(h, uptime),
          })
        : null,
      analytics === false
        ? null
        : analytics === null || AsyncResult.isInitial(visitors)
          ? tileLoading(h, 'visitors')
          : tile(h, {
              key: 'visitors',
              label: Link(h, pageHref(app, 'Analytics', here), { plain: true }).children('Visitors'),
              value: v === undefined ? '—' : fmtNum(v.totals.visitors),
              note:
                v === undefined
                  ? h.span.class('tile-delta').children("couldn't be read")
                  : change(h, v.totals.visitors, v.previous.visitors, 'up'),
              spark:
                v === undefined
                  ? null
                  : Spark(
                      h,
                      settled(
                        v.series.map((p) => p.visitors),
                        v.series.map((p) => Date.parse(p.t)),
                        resMs(v.res),
                        Date.parse(v.to),
                      ),
                      'Visitors',
                    ),
            }),
      prod
        ? tile(h, {
            key: 'cost',
            label: Link(h, pageHref(app, 'Cost', here), { plain: true }).children('Cost'),
            value: h.props.cost === undefined ? '…' : fmtUsd(h.props.cost),
            note: h.span.class('tile-delta').children('month to date'),
            spark: null,
          })
        : null,
    );
  },
});

/** What a failed read says when it failed without an `ApiFailure` (a defect). */
const fallback = new ApiFailure({ kind: 'invalid', message: "These figures couldn't be read." });

const tile = <M>(
  h: Html.H<M>,
  t: {
    readonly key: string;
    readonly label: View.Input<M>;
    readonly value: string;
    readonly tone?: 'bad' | undefined;
    readonly note?: View.Input<M> | undefined;
    readonly spark: View.Input<M>;
  },
) =>
  h.div
    .key(t.key)
    .class('tile')
    .children(
      h.div.class('tile-label').children(t.label),
      h.div
        .class('tile-figure')
        .children(h.span.class('tile-value').attr('data-tone', t.tone).children(t.value), t.note ?? null),
      h.div.class('tile-spark').children(t.spark),
    );

const tileLoading = <M>(h: Html.H<M>, key: string) =>
  h.div
    .key(key)
    .class('tile')
    .attr('aria-busy', 'true')
    .children(
      Skeleton(h, 'h-4 w-16'),
      Skeleton(h, 'mt-1 h-6 w-24'),
      h.div.class('tile-spark').children(Skeleton(h, 'mx-3.5 mb-2 h-5')),
    );

/** The tiles' places while they load: as many as there will be, their size. */
const tilesLoading = <M>(h: Html.H<M>, count: number) =>
  h.div
    .class('tiles')
    .attr('aria-busy', 'true')
    .children(Array.from({ length: count }, (_, i) => tileLoading(h, String(i))));

/** A tile's trend: the width of the tile, its shape against its own peak. */
const Spark = <M>(h: Html.H<M>, values: ReadonlyArray<number | null>, what: string, color?: string) =>
  Sparkline(h, values, {
    width: 240,
    height: 32,
    color: color ?? 'var(--chart-1)',
    label: `${what} over the range`,
  }).attr('preserveAspectRatio', 'none');

/** Up or down, a bar for each run of checks: a check that failed marks its bar. */
const UPTIME_BARS = 40;

const UptimeBars = <M>(h: Html.H<M>, points: ReadonlyArray<UptimePoint>) => {
  const per = Math.max(1, Math.ceil(points.length / UPTIME_BARS));
  const bars = Array.from({ length: Math.ceil(points.length / per) }, (_, i) =>
    points.slice(i * per, (i + 1) * per),
  );
  const down = points.filter((p) => !p.ok).length;
  return h.div
    .class('uptime-bars')
    .attrs({
      role: 'img',
      'aria-label':
        points.length === 0
          ? 'No checks in this range'
          : down === 0
            ? `Up at every one of ${points.length} checks`
            : `Down at ${down} of ${points.length} checks`,
    })
    .children(
      bars.map((run, i) => h.span.key(String(i)).attr('data-state', run.every((p) => p.ok) ? 'up' : 'down')),
    );
};

/** A figure against the period before, short enough for a tile: an arrow and the change. */
const change = <M>(
  h: Html.H<M>,
  now: number | null,
  before: number | null,
  better: 'up' | 'down' | 'none',
  points = false,
) => {
  if (now === null || before === null || (before === 0 && !points)) {
    return h.span.class('tile-delta').children('no earlier data');
  }
  const diff = points ? (now - before) * 100 : before === 0 ? 0 : (now - before) / before;
  if (points ? Math.abs(diff) < 0.05 : Math.abs(diff) < 0.005) {
    return h.span.class('tile-delta').children('no change');
  }
  const good =
    better === 'none' || (!points && Math.abs(diff) < 0.03) ? undefined : diff > 0 === (better === 'up');
  const size = points
    ? `${Math.abs(diff) < 10 ? Math.abs(diff).toFixed(1) : Math.abs(diff).toFixed(0)} pts`
    : fmtPct(Math.abs(diff));
  return h.span
    .class('tile-delta')
    .attrs({
      'data-tone': good === undefined ? undefined : good ? 'ok' : 'bad',
      title: 'Against the period before',
    })
    .children(
      Icon(h, diff > 0 ? 'arrow-up' : 'arrow-down', 's'),
      size,
      h.span.class('sr-only').children(diff > 0 ? ' more than before' : ' less than before'),
    );
};

// ---------------------------------------------------------------------------
// Needs attention
// ---------------------------------------------------------------------------

interface Concern {
  readonly key: string;
  readonly icon: IconName;
  readonly tone: 'bad' | 'warn';
  readonly title: string;
  /** The title is a name in code type: an error's, a job's. */
  readonly code?: boolean | undefined;
  readonly badge?: string | undefined;
  readonly detail?: string | undefined;
  readonly meta?: string | undefined;
  readonly href: string;
}

const CORE_VITALS = ['lcp', 'inp', 'cls'] as const;

/** Open errors listed before the rest are left to the Errors page. */
const ERRORS_SHOWN = 4;

/**
 * What a person should look at first: firing alerts, a deployment that failed, dead letters and
 * jobs that fail, open errors, and Core Web Vitals rated poor. Each links to its page.
 */
const Attention = Html.component({
  name: 'Attention',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    jobs: Schema.Boolean,
    analytics: Schema.Boolean,
  }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    rules: { query: ListAlertRules, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
    errors: {
      query: ListErrors,
      args: ({ props }) => ({ app: props.app, stage: props.stage, status: 'open' as const }),
    },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
    jobs: {
      query: ListJobStats,
      args: ({ props, reads }) =>
        props.jobs
          ? { app: props.app, stage: props.stage, window: windowArgs(props.time, reads.prefs.refreshMs) }
          : undefined,
    },
    dead: {
      query: ListDeadLetters,
      args: ({ props }) => (props.jobs ? { app: props.app, stage: props.stage } : undefined),
    },
    // The Speed card's read: one request for both.
    vitals: {
      query: GetVitals,
      args: ({ props, reads }) =>
        props.analytics
          ? {
              app: props.app,
              stage: props.stage,
              window: windowArgs(props.time, reads.prefs.refreshMs),
              res: resolutionOf(props.time),
            }
          : undefined,
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, time } = h.props;
    const here = { time, stage };
    const q = h.queries;
    const loading = AsyncResult.isInitial(q.rules) || AsyncResult.isInitial(q.errors);
    const rules = AsyncResult.isSuccess(q.rules) ? q.rules.value : [];
    const errors = AsyncResult.isSuccess(q.errors) ? q.errors.value : [];
    const newest = AsyncResult.isSuccess(q.deployments) ? q.deployments.value[0] : undefined;
    const jobs = AsyncResult.isSuccess(q.jobs) ? q.jobs.value.jobs : [];
    const dead = AsyncResult.isSuccess(q.dead) ? q.dead.value : undefined;
    const vitals = AsyncResult.isSuccess(q.vitals) ? q.vitals.value.vitals : [];
    const jobsHref = pageHref(app, 'Jobs', here);
    const openErrors = errors.toSorted((a, b) => b.lastSeen.localeCompare(a.lastSeen));
    const concerns: Concern[] = [
      ...rules
        .filter((r) => r.stage === stage && r.state === 'alarm')
        .map((r): Concern => {
          const fmt = formatterFor(seriesUnit(r.query));
          const value = r.value === undefined || r.value === null ? 'No data' : fmt(r.value);
          return {
            key: `alert:${r.id}`,
            icon: 'notification',
            tone: 'bad',
            title: r.name,
            badge: 'Firing',
            detail: `${value} · ${r.condition.op} ${fmt(r.condition.threshold)} over ${r.condition.minutes} min`,
            meta: r.stateSince === undefined ? undefined : relTime(r.stateSince),
            href: alertsHref(app, here, { rule: r.id }),
          };
        }),
      ...(newest?.status === 'failed'
        ? [
            {
              key: `deploy:${newest.id}`,
              icon: 'layers' as const,
              tone: 'bad' as const,
              title: `Deployment ${deploymentName(newest)} failed`,
              detail: newest.error ?? newest.message?.split('\n')[0],
              meta: relTime(newest.createdAt),
              href: deploymentHref(app, here, newest.id),
            },
          ]
        : []),
      ...(dead !== undefined && dead.total > 0
        ? [
            {
              key: 'dead-letters',
              icon: 'checklist' as const,
              tone: 'warn' as const,
              title: dead.total === 1 ? '1 dead letter' : `${fmtNum(dead.total)} dead letters`,
              detail: `Given up on: ${[...new Set(dead.items.map((d) => d.name))].join(', ') || 'unknown jobs'}`,
              href: jobsHref,
            },
          ]
        : []),
      ...jobs
        .filter((j) => j.error > 0)
        .toSorted((a, b) => b.error - a.error)
        .map((j): Concern => ({
          key: `job:${j.kind}:${j.name}`,
          icon: 'checklist',
          tone: 'bad',
          title: j.name,
          code: true,
          badge: j.kind,
          detail: `${fmtNum(j.error)} of ${fmtNum(j.ok + j.error)} runs failed`,
          meta: j.lastRun === undefined ? undefined : relTime(j.lastRun),
          href: jobsHref,
        })),
      ...openErrors.slice(0, ERRORS_SHOWN).map((g): Concern => ({
        key: `error:${g.fingerprint}`,
        icon: 'bug',
        tone: 'bad',
        title: g.name,
        code: true,
        badge: g.count === 1 ? '1 event' : `${fmtNum(g.count)} events`,
        detail: g.message,
        meta: relTime(g.lastSeen),
        href: errorsHref(app, here, { fp: g.fingerprint }),
      })),
      ...CORE_VITALS.flatMap((name): Concern[] => {
        const measured = vitals.find((x) => x.vital === name);
        const p75 = measured?.count ? measured.p75 : null;
        return ratingOf(name, p75) === 'poor'
          ? [
              {
                key: `vital:${name}`,
                icon: 'gauge',
                tone: 'warn',
                title: `${VITAL_LABELS[name]} is poor`,
                detail: `p75 ${fmtVital(name, p75)} · ${fmtPct(measured?.poor ?? 0)} of page loads poor`,
                href: pageHref(app, 'Vitals', here),
              },
            ]
          : [];
      }),
    ];
    const more = openErrors.length - ERRORS_SHOWN;
    const checked = [
      'firing alerts',
      'open errors',
      h.props.jobs ? 'failing jobs' : undefined,
      h.props.analytics ? 'poor vitals' : undefined,
    ].filter((w) => w !== undefined);
    return Panel(h, {
      title: 'Needs attention',
      count: loading || concerns.length === 0 ? undefined : concerns.length,
      flush: true,
      actions: [MoreLink(h, errorsHref(app, here), 'Errors')],
      children: [
        loading
          ? h.ul
              .class('card-list')
              .attr('aria-busy', 'true')
              .children(
                [0, 1, 2].map((i) =>
                  h.li
                    .key(String(i))
                    .class('attn-row')
                    .children(
                      Skeleton(h, 'h-7 w-7 rounded-lg'),
                      h.span
                        .class('grid gap-1.5')
                        .children(Skeleton(h, 'h-3.5 w-40'), Skeleton(h, 'h-3 w-64 max-w-full')),
                      Skeleton(h, 'h-3 w-8'),
                    ),
                ),
              )
          : concerns.length === 0
            ? h.div.class('attn-clear').children(
                h.span
                  .class('attn-icon')
                  .attr('data-tone', 'ok')
                  .children(Icon(h, 'status-positive', 's')),
                h.span
                  .class('grid gap-0.5')
                  .children(
                    h.span.class('font-medium text-[var(--heading)]').children('Nothing needs attention'),
                    h.span
                      .class('t-small t-secondary')
                      .children(`No ${checked.slice(0, -1).join(', ')} or ${checked.at(-1)}.`),
                  ),
              )
            : h.ul.class('card-list').children(concerns.map((c) => concernRow(h, c))),
        more > 0
          ? h.p
              .class('card-more')
              .children(
                Link(h, errorsHref(app, here), { plain: true }).children(
                  more === 1 ? '1 more open error' : `${more} more open errors`,
                ),
              )
          : null,
      ],
    });
  },
});

const concernRow = <M>(h: Html.H<M>, c: Concern) =>
  h.li.key(c.key).children(
    h.a
      .class('attn-row')
      .attr('href', c.href)
      .children(
        h.span
          .class('attn-icon')
          .attr('data-tone', c.tone)
          .children(Icon(h, c.icon, 's')),
        h.span
          .class('grid min-w-0 gap-0.5')
          .children(
            h.span
              .class('attn-title')
              .children(
                h.span.class(c.code ? 'mono truncate' : 'truncate').children(c.title),
                c.badge === undefined ? null : Badge(h, c.badge, c.badge === 'Firing' ? 'bad' : undefined),
              ),
            c.detail === undefined
              ? null
              : h.span.class('attn-detail').attr('title', c.detail).children(c.detail),
          ),
        c.meta === undefined ? null : h.span.class('attn-meta').children(c.meta),
      ),
  );

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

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
      title: 'Routes',
      description: 'By requests',
      flush: true,
      dimmed: AsyncResult.isSuccess(routes) && routes.waiting,
      actions: [MoreLink(h, metricsHref(app, here, byRoute), 'Latency by route').key('latency')],
      children: [
        AsyncResult.match(routes, {
          onInitial: () =>
            routesTable(
              h,
              Array.from({ length: 6 }, (_, i) => skeletonRow(h, i)),
            ),
          onFailure: (failure) =>
            h.p
              .class('t-secondary px-4 py-4')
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
                    return h.tr.key(route).children(
                      h.td
                        .attr('data-truncate', '')
                        .attr('title', route)
                        .children(
                          h.span.class('top-route').children(
                            h.span.class('top-route-method').children(r.method),
                            // Where a phone may wrap a long path: at its slashes.
                            h.span
                              .class('top-route-path mono')
                              .children(
                                r.route
                                  .split('/')
                                  .flatMap((part, i) => (i === 0 ? [part] : [h.wbr, `/${part}`])),
                              ),
                          ),
                        ),
                      h.td.attr('data-numeric', '').children(fmtNum(r.req)),
                      h.td
                        .attr('data-numeric', '')
                        .children(
                          h.span.class(rate > 0.01 ? 'text-[var(--bad)]' : '').children(fmtPct(rate, digits)),
                        ),
                      h.td
                        .attr('data-numeric', '')
                        .children(
                          h.span
                            .class((r.p95 ?? 0) >= 1000 ? 'text-[var(--warn)]' : '')
                            .children(fmtMs(r.p95)),
                        ),
                      h.td.class('max-sm:hidden').children(
                        Sparkline(h, trendOf(route), {
                          width: 72,
                          color: rate > 0.01 ? 'var(--bad-edge)' : 'var(--chart-1)',
                        }),
                      ),
                    );
                  }),
                );
          },
        }),
      ],
    });
  },
});

const routesTable = <M, C extends View.Children<M>>(h: Html.H<M>, rows: C) =>
  h.table.class('tbl table-fixed').children(
    h.thead.children(
      h.tr.children(
        h.th.children('Route'),
        // Narrower figures on a phone, so a route's path keeps some room.
        h.th.class('w-24 max-sm:w-[4.5rem]').attr('data-numeric', '').children('Requests'),
        h.th.class('w-20 max-sm:w-16').attr('data-numeric', '').children('5xx'),
        h.th.class('w-20 max-sm:w-[4.5rem]').attr('data-numeric', '').children('p95'),
        h.th.class('w-28 max-sm:hidden').children('Trend'),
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
      h.td.class('max-sm:hidden').children(Skeleton(h, 'h-3.5 w-[72px]')),
    );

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
    // Nothing is held for them: most stages record neither, and they sit last in their column.
    if (AsyncResult.isInitial(custom) || AsyncResult.isInitial(limits)) return h.div.class('contents');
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
    return h.div.class('contents').children(
      metrics.length === 0
        ? null
        : Panel(h, {
            title: 'Custom metrics',
            description: 'Recorded with Metrics.count and Metrics.value',
            flush: true,
            dimmed,
            children: [
              h.table.class('tbl table-fixed').children(
                h.thead.children(
                  h.tr.children(
                    h.th.children('Metric'),
                    h.th.class('w-28').attr('data-numeric', '').children('Value'),
                    h.th.class('w-24').attr('data-numeric', '').children('Recorded'),
                    h.th.class('w-28 max-sm:hidden').children('Trend'),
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
                          { width: 72 },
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
            dimmed,
            children: [
              h.table.class('tbl table-fixed').children(
                h.thead.children(
                  h.tr.children(
                    h.th.children('Limit'),
                    h.th.class('w-24').attr('data-numeric', '').children('Allowed'),
                    h.th.class('w-28').attr('data-numeric', '').children('Denied'),
                    h.th.class('w-28 max-sm:hidden').children('Denied'),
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
                          { width: 72, color: 'var(--warn-edge)' },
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

// ---------------------------------------------------------------------------
// The app's other stages: its previews from prod, the rest from a preview
// ---------------------------------------------------------------------------

/** Prod first, then the rest, newest first. */
const prodFirst = <S extends { readonly stage: string; readonly updatedAt: string }>(stages: readonly S[]) =>
  stages.toSorted(
    (a, b) =>
      Number(a.stage !== 'prod') - Number(b.stage !== 'prod') || b.updatedAt.localeCompare(a.updatedAt),
  );

const OtherStages = Html.component({
  name: 'OtherStages',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
    // Each stage's live deployment, for where it came from: read once, kept an hour.
    lives: {
      queryMany: GetDeployment,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.summary)
          ? queries.summary.value.stages.flatMap((s) =>
              s.stage === props.stage || s.status === 'destroyed' || s.currentDeployment === undefined
                ? []
                : [{ id: s.currentDeployment }],
            )
          : [],
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, time } = h.props;
    const here = { time, stage };
    const prod = stage === 'prod';
    const title = prod ? 'Previews' : 'Other stages';
    const summary = h.queries.summary;
    const all = MoreLink(h, pageHref(app, 'Deployments', here), 'All stages');
    if (!AsyncResult.isSuccess(summary)) {
      return Panel(h, {
        title,
        flush: true,
        children: [
          h.div
            .class('grid gap-2 px-4 py-3')
            .attr('aria-busy', 'true')
            .children(Skeleton(h, 'h-4 w-40'), Skeleton(h, 'h-3 w-56 max-w-full')),
        ],
      });
    }
    const lives = new Map(
      h.queries.lives.flatMap((entry) =>
        AsyncResult.isSuccess(entry.result) ? [[entry.args.id, entry.result.value] as const] : [],
      ),
    );
    const others = prodFirst(
      summary.value.stages.filter(
        (s) => s.stage !== stage && s.status !== 'destroyed' && (!prod || s.preview),
      ),
    );
    return Panel(h, {
      title,
      count: others.length === 0 ? undefined : others.length,
      flush: true,
      actions: [all],
      children: [
        others.length === 0
          ? h.p.class('card-note').children('No previews. Each pull request deploys one of its own.')
          : h.ul.class('card-list').children(
              others.map((s) => {
                const lock = isProtected(summary.value.app, s.stage);
                const live = s.currentDeployment === undefined ? undefined : lives.get(s.currentDeployment);
                return h.li.key(s.stage).children(
                  h.div.class('stage-card').children(
                    h.span
                      .class('stage-card-icon')
                      .children(
                        Icon(h, lock ? 'lock-private' : s.preview ? 'git-pull-request' : 'globe', 's'),
                      ),
                    h.span.class('grid min-w-0 gap-0.5').children(
                      h.span.class('flex min-w-0 items-center gap-2').children(
                        h.a
                          .class('stage-card-name mono')
                          .attr('href', pageHref(app, 'Overview', { time, stage: stageNameOf(s.stage) }))
                          .children(s.stage),
                        lock ? h.span.class('sr-only').children(', protected') : null,
                        RefMark(h, live, { chip: true }),
                      ),
                      h.span
                        .class('t-small t-secondary truncate')
                        .children(`${s.host} · ${relTime(s.updatedAt)}`),
                    ),
                    h.span.class('dot').attrs({
                      'data-tone': statusTone(s.status),
                      role: 'img',
                      'aria-label': STAGE_LABEL[s.status],
                      title: STAGE_LABEL[s.status],
                    }),
                  ),
                );
              }),
            ),
      ],
    });
  },
});

// ---------------------------------------------------------------------------
// Speed: the Core Web Vitals as browsers measured them
// ---------------------------------------------------------------------------

const Speed = Html.component({
  name: 'Speed',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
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
    const href = pageHref(app, 'Vitals', { time, stage });
    const result = h.queries.vitals;
    const vitals = AsyncResult.isSuccess(result) ? result.value : undefined;
    const failed = AsyncResult.isFailure(result) && vitals === undefined;
    return Panel(h, {
      title: 'Speed',
      description: 'Core Web Vitals at the 75th percentile of page loads',
      flush: true,
      children: [
        failed
          ? h.p.class('card-note').attr('role', 'alert').children("The vitals couldn't be read.")
          : h.ul.class('card-list').children(
              CORE_VITALS.map((v) => {
                const measured = vitals?.vitals.find((x) => x.vital === v);
                const p75 = measured?.count ? measured.p75 : null;
                const rating = ratingOf(v, p75);
                return h.li
                  .key(v)
                  .class('speed-row')
                  .children(
                    Link(h, href, { plain: true }).children(`${VITAL_LABELS[v]} p75`),
                    vitals === undefined
                      ? Skeleton(h, 'h-4 w-12')
                      : h.span
                          .class('speed-value')
                          .attr('data-tone', rating === undefined ? undefined : RATING_TONE[rating])
                          .children(fmtVital(v, p75)),
                    vitals === undefined
                      ? Skeleton(h, 'h-4 w-20')
                      : rating === undefined
                        ? h.span.class('t-small t-secondary').children('Not measured')
                        : StatusChip(h, RATING_TONE[rating], RATING_LABEL[rating]),
                  );
              }),
            ),
      ],
    });
  },
});

// ---------------------------------------------------------------------------
// Resources: what plat.config.ts declares, and how to add the rest
// ---------------------------------------------------------------------------

interface Resource {
  readonly key: string;
  readonly icon: IconName;
  readonly name: string;
  /** The name is the config's (a store, a queue): in code type. */
  readonly code: boolean;
  readonly kind: string;
  readonly value?: string | undefined;
  readonly href: string;
}

const FEATURE_LABEL: Record<StageFeature, string> = {
  db: 'Database',
  storage: 'Storage',
  jobs: 'Jobs',
  email: 'Email',
  realtime: 'Realtime',
  analytics: 'Analytics',
  flags: 'Flags',
};

const FEATURE_ICON: Record<StageFeature, IconName> = {
  db: 'database',
  storage: 'folder',
  jobs: 'checklist',
  email: 'envelope',
  realtime: 'broadcast',
  analytics: 'bar-chart',
  flags: 'flag',
};

/** The navigation's page for each part: where its row links. */
const FEATURE_PAGE = {
  db: 'Database',
  storage: 'Storage',
  jobs: 'Jobs',
  email: 'Email',
  realtime: 'Realtime',
  analytics: 'Analytics',
  flags: 'Flags',
} as const satisfies Record<StageFeature, string>;

/** Rows the card lists before it says how many more the config declares. */
const RESOURCES_SHOWN = 12;

/** Each thing the live manifest declares, by the name the config gives it. */
const resourcesOf = (app: AppName, here: Here, m: ResolvedManifest): Resource[] => {
  const page = (f: StageFeature) => pageHref(app, FEATURE_PAGE[f], here);
  return [
    ...(m.db
      ? [
          {
            key: 'db',
            icon: 'database' as const,
            name: 'Database',
            code: false,
            kind: 'table',
            href: page('db'),
          },
        ]
      : []),
    ...m.storage.map((name) => ({
      key: `storage:${name}`,
      icon: 'folder' as const,
      name,
      code: true,
      kind: 'storage',
      value: m.storageOptions[name]?.public ? 'public' : undefined,
      href: page('storage'),
    })),
    ...Object.keys(m.queues).map((name) => ({
      key: `queue:${name}`,
      icon: 'checklist' as const,
      name,
      code: true,
      kind: 'queue',
      href: page('jobs'),
    })),
    ...m.events.map((name) => ({
      key: `event:${name}`,
      icon: 'pulse' as const,
      name,
      code: true,
      kind: 'event',
      href: page('jobs'),
    })),
    ...Object.entries(m.crons).map(([name, c]) => ({
      key: `cron:${name}`,
      icon: 'calendar' as const,
      name,
      code: true,
      kind: 'cron',
      value: c.schedule,
      href: page('jobs'),
    })),
    ...(m.email === undefined
      ? []
      : [
          {
            key: 'email',
            icon: 'envelope' as const,
            name: m.email.name ?? 'Email',
            code: false,
            kind: 'email',
            value: `${fmtNum(m.email.dailyLimit)} a day`,
            href: page('email'),
          },
        ]),
    ...(m.realtime === undefined
      ? []
      : [
          {
            key: 'realtime',
            icon: 'broadcast' as const,
            name: 'Realtime',
            code: false,
            kind: 'channels',
            value: m.realtime.channels.join(', '),
            href: page('realtime'),
          },
        ]),
    ...(m.analytics === undefined
      ? []
      : [
          {
            key: 'analytics',
            icon: 'bar-chart' as const,
            name: 'Analytics',
            code: false,
            kind: 'browser',
            value: m.analytics.replay > 0 ? `replay ${fmtPct(m.analytics.replay)}` : undefined,
            href: page('analytics'),
          },
        ]),
    ...Object.keys(m.flags).map((name) => ({
      key: `flag:${name}`,
      icon: 'flag' as const,
      name,
      code: true,
      kind: 'flag',
      href: flagHref(app, here, name),
    })),
  ];
};

const resourcesCard = (
  h: Html.H<Msg>,
  app: AppName,
  here: Here,
  summary: AppSummary | undefined,
  liveId: string | undefined,
  live: DeploymentRecord | undefined,
  features: readonly StageFeature[] | undefined,
) => {
  const title = 'Resources';
  // Until the stage's parts are known, their rows' places are held.
  if (summary === undefined || (liveId !== undefined && features === undefined)) {
    return Panel(h, {
      title,
      flush: true,
      children: [
        h.ul
          .class('card-list')
          .attr('aria-busy', 'true')
          .children(
            ['w-24', 'w-32', 'w-20', 'w-28'].map((w) =>
              h.li
                .key(w)
                .class('res-row')
                .children(Skeleton(h, 'h-4 w-4'), Skeleton(h, `h-3.5 ${w}`)),
            ),
          ),
      ],
    });
  }
  if (features === undefined) {
    return Panel(h, {
      title,
      children: [h.p.class('t-secondary').children(`Nothing is live on ${here.stage ?? 'prod'} yet.`)],
    });
  }
  const declared =
    live?.manifest === undefined
      ? features.map((f): Resource => ({
          key: f,
          icon: FEATURE_ICON[f],
          name: FEATURE_LABEL[f],
          code: false,
          kind: '',
          href: pageHref(app, FEATURE_PAGE[f], here),
        }))
      : resourcesOf(app, here, live.manifest);
  const missing = STAGE_FEATURES.filter((f) => !features.includes(f));
  const more = declared.length - RESOURCES_SHOWN;
  return Panel(h, {
    title,
    count: declared.length === 0 ? undefined : declared.length,
    flush: true,
    children: [
      declared.length === 0
        ? h.p.class('card-note').children('The live deployment declares no resources.')
        : h.ul.class('card-list').children(
            declared.slice(0, RESOURCES_SHOWN).map((r) =>
              h.li.key(r.key).children(
                h.a
                  .class('res-row')
                  .attr('href', r.href)
                  .children(
                    Icon(h, r.icon, 's'),
                    h.span.class(r.code ? 'res-name mono' : 'res-name').children(r.name),
                    h.span.class('res-kind').children(r.kind),
                    r.value === undefined
                      ? null
                      : h.span
                          .class(r.kind === 'cron' ? 'res-value mono' : 'res-value')
                          .attr('title', r.value)
                          .children(r.value),
                  ),
              ),
            ),
          ),
      more > 0 ? h.p.class('card-note').children(`${more} more in plat.config.ts`) : null,
      missing.length === 0
        ? null
        : h.div.class('res-missing').children(
            h.h3.class('res-missing-title').children('Not declared'),
            h.ul.class('card-list').children(
              missing.map((f) =>
                h.li
                  .key(f)
                  .class('res-absent')
                  .children(
                    Icon(h, FEATURE_ICON[f], 's'),
                    h.span
                      .class('grid gap-0.5')
                      .children(
                        h.span.class('res-absent-name').children(FEATURE_LABEL[f]),
                        h.span
                          .class('res-absent-how')
                          .children(WithCode(h, NAV_ITEMS.find((i) => i.feature === f)?.absent ?? '')),
                      ),
                  ),
              ),
            ),
          ),
    ],
  });
};

// ---------------------------------------------------------------------------
// Recent deployments
// ---------------------------------------------------------------------------

const RECENT_SHOWN = 5;

const RecentDeployments = Html.component({
  name: 'RecentDeployments',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { app, stage, time } = h.props;
    const here = { time, stage };
    const list = h.queries.deployments;
    const live = AsyncResult.isSuccess(h.queries.summary)
      ? h.queries.summary.value.stages.find((s) => s.stage === stage)?.currentDeployment
      : undefined;
    return Panel(h, {
      title: 'Recent deployments',
      flush: true,
      actions: [MoreLink(h, pageHref(app, 'Deployments', here), 'All', 'All deployments')],
      children: [
        AsyncResult.isInitial(list)
          ? h.ul
              .class('card-list')
              .attr('aria-busy', 'true')
              .children(
                [0, 1, 2].map((i) =>
                  h.li
                    .key(String(i))
                    .class('recent-row')
                    .children(
                      Skeleton(h, 'h-2 w-2 rounded-full'),
                      h.span
                        .class('grid gap-1.5')
                        .children(Skeleton(h, 'h-3.5 w-48 max-w-full'), Skeleton(h, 'h-3 w-32')),
                      Skeleton(h, 'h-3 w-6'),
                    ),
                ),
              )
          : !AsyncResult.isSuccess(list)
            ? h.p
                .class('card-note')
                .attr('role', 'alert')
                .children(failureMessage(failureOf(list) ?? fallback))
            : list.value.length === 0
              ? h.p.class('card-note').children(`No deployments to ${stage} yet.`)
              : h.ul.class('card-list').children(
                  list.value.slice(0, RECENT_SHOWN).map((d) => {
                    const branch = d.ref
                      ?.replace(/^refs\/heads\//, '')
                      .replace(/^refs\/pull\/(\d+)\/.*/, '#$1');
                    const tone: Tone = inProgress.has(d.status) ? 'info' : deploymentTone(d);
                    return h.li.key(d.id).children(
                      h.a
                        .class('recent-row')
                        .attr('href', deploymentHref(app, here, d.id))
                        .children(
                          h.span.class('dot').attrs({
                            'data-tone': tone,
                            role: 'img',
                            'aria-label': STATUS_LABEL[d.status],
                          }),
                          h.span.class('grid min-w-0 gap-0.5').children(
                            h.span
                              .class('flex min-w-0 items-center gap-2')
                              .children(
                                h.span
                                  .class('recent-message')
                                  .children(d.message?.split('\n')[0] ?? `Deployment ${deploymentName(d)}`),
                                d.id === live ? Badge(h, 'Current', 'info') : null,
                              ),
                            h.span.class('t-small t-secondary truncate').children(
                              h.span.class('mono').children(d.commit?.slice(0, 7) ?? deploymentName(d)),
                              [branch, `by ${actorShort(d.actor)}`]
                                .filter((part) => part !== undefined)
                                .map((part) => ` · ${part}`)
                                .join(''),
                            ),
                          ),
                          h.span.class('attn-meta').children(relTime(d.createdAt)),
                        ),
                    );
                  }),
                ),
      ],
    });
  },
});
