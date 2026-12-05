/**
 * An app stage's cockpit, read top to bottom: its status and what's live;
 * six figures of its health against the period before, each with its trend;
 * one chart to read them over time (by status, latency, errors, page views or
 * job runs) with deployment markers; then what needs attention and its
 * routes, beside its latest deployments, its other stages, the parts
 * `plat.config.ts` declares and its speed in browsers; what it records itself
 * closes each column. A figure the stage can't have isn't shown; a read that
 * fails says so in its card's place. While it loads nothing in view moves: a
 * card whose size waits on its reads holds its size from the first paint.
 */
import {
  type AlertRule,
  type AppSummary,
  bucketPercentile,
  type CustomMetricStats,
  type DeadLettersResponse,
  type DeploymentRecord,
  type ErrorGroup,
  type JobsResponse,
  type LimitStats,
  type MetricsView,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  type ResolvedManifest,
  STAGE_FEATURES,
  type SeriesQuery,
  type SeriesResponse,
  type StageFeature,
  type StageRecord,
  seriesUnit,
  stageFeatures,
  type UptimePoint,
  type VitalsResponse,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Clock, Duration, Effect, Option, Queue, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Mount, Router, Subscription, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider, Tooltip } from 'effect/ui/kit';
import { fmtVital, RATING_LABEL, RATING_TONE, ratingOf, resMs, VITAL_LABELS } from '#domain/analytics';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtMs, fmtNum, fmtPct, fmtUsd, pctDigits, relTime, shortId, type Tone } from '#domain/format';
import { NAV_ITEMS } from '#domain/nav';
import { formatterFor } from '#domain/series';
import { isProtected, statusTone } from '#domain/status';
import { DEFAULT_RANGE, rangeLabel, rangeShort, resolveWindow, type TimeSearch, zoomTo } from '#domain/time';
import { HISTOGRAM_QUERY, STATUS_QUERY, trafficTotals } from '#domain/traffic';
import { plainQuery, resolutionOf } from '#domain/view';
import { Sparkline, settled, SPARKLINE_POINTS } from '../../charts/Sparkline.ts';
import { Segmented } from '../../features/analytics/parts.ts';
import { RollbackStage } from '../../features/deployments/commands.ts';
import { NoteListed } from '../../features/deployments/listed.ts';
import {
  actorLabel,
  actorShort,
  DeploymentSource,
  DeploymentState,
  deploymentName,
  deploymentTone,
  inProgress,
  RefMark,
  STAGE_LABEL,
  STATUS_LABEL,
} from '../../features/deployments/parts.ts';
import { errorsOccurrencesArgs } from '../../features/errors/ErrorsInRange.ts';
import { noAlert } from '../../features/metrics/ChartPanel.ts';
import { MetricView } from '../../features/metrics/MetricView.ts';
import {
  HeadShown,
  headMemory,
  headOf,
  RememberHead,
  RememberListedHeads,
  sameHead,
  visitOf,
} from '../../features/overview/head.ts';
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
import { GetAppSummary, ListApps } from '../../queries/apps.ts';
import { GetDeployment, ListDeployments } from '../../queries/deployments.ts';
import { type ErrorsOccurrencesRead, ListErrorOccurrences } from '../../queries/errors.ts';
import { ListDeadLetters } from '../../queries/jobs.ts';
import {
  GetCustomMetrics,
  GetLimits,
  GetRoutes,
  GetUptime,
  GetView,
  ListErrors,
} from '../../queries/observe.ts';
import { stageMemory } from '../../queries/remembered.ts';
import { ListJobStats } from '../../queries/traces.ts';
import { windowArgs } from '../../queries/window.ts';
import { AppRoute } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { AppMark } from '../../ui/AppMark.ts';
import { ConfirmDialog } from '../../ui/Confirm.ts';
import { ErrorState, Unread, UnreadCell } from '../../ui/ErrorState.ts';
import { Icon, type IconName } from '../../ui/Icon.ts';
import { MenuButton, type MenuEntry } from '../../ui/MenuButton.ts';
import { Page } from '../../ui/Page.ts';
import {
  Badge,
  Button,
  Delta,
  EmptyLoading,
  EmptyState,
  FailedRoom,
  Ghost,
  HeldRoom,
  Link,
  PageHeader,
  Panel,
  previousPeriod,
  Skeleton,
  SkeletonText,
  StatusChip,
} from '../../ui/parts.ts';
import { Term } from '../../ui/Term.ts';
import { WhyOff } from '../../ui/WhyOff.ts';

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

/** The lock beside a protected stage's name or domain, said for screen readers. */
const Lock = <M>(h: Html.H<M>) =>
  h.span
    .class('inline-flex t-secondary')
    .attr('title', 'Protected')
    .children(Icon(h, 'lock-private', 's'), h.span.class('sr-only').children('Protected'));

// ---------------------------------------------------------------------------
// The page
// ---------------------------------------------------------------------------

const rememberedHead = (key: string) => {
  const shown = headMemory.read(key);
  return shown === null ? null : { key, shown };
};

const OverviewMessage = UiSchema.TaggedEnum({
  /** What the header showed of this stage last time. */
  ReadRememberedHead: { key: Schema.String, shown: Schema.NullOr(HeadShown) },
  /** The stage's summary answered: what the header shows is remembered. */
  ChangedSummary: {},
  /** The apps list answered: what each app's prod header shows is remembered, for the next one opened. */
  ListedApps: {},
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
  PickedChart: { value: ChartKey },
  PickedChartMenu: {},
});
type Msg = typeof OverviewMessage.Type;

export const OverviewPage = Html.component({
  name: 'OverviewPage',
  props: Schema.Struct({ route: OverviewRoute }),
  model: Schema.Struct({
    chart: ChartKey,
    head: Schema.NullOr(Schema.Struct({ key: Schema.String, shown: HeadShown })),
  }),
  message: OverviewMessage,
  queries: {
    summary: {
      query: GetAppSummary,
      args: ({ props }) => ({ app: props.route.params.app }),
      onChange: () => OverviewMessage.ChangedSummary(),
    },
    // The navigation's read: arriving from the apps list, prod's parts are known from the first paint.
    apps: { query: ListApps, args: () => ({}), onChange: () => OverviewMessage.ListedApps() },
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
  init: ({ props }) => ({ chart: 'requests' as const, head: rememberedHead(headKey(props.route)) }),
  subscriptions: ({ props }) => [
    Subscription.make('head', headKey(props.route), (key) =>
      Stream.fromEffect(
        Effect.sync(() => OverviewMessage.ReadRememberedHead({ key, shown: headMemory.read(key) })),
      ),
    ),
  ],
  update: ($, message) => {
    switch (message._tag) {
      case 'ReadRememberedHead':
        return message.shown === null || $.model.head?.key === message.key
          ? $.model
          : $.evolve({ head: { key: message.key, shown: message.shown } });
      case 'ChangedSummary': {
        const summary = $.queries.summary;
        if (!AsyncResult.isSuccess(summary)) return $.model;
        const key = headKey($.props.route);
        const shown = headOf(summary.value, stageOf($.props.route));
        const was = $.model.head;
        return was !== null && was.key === key && sameHead(was.shown, shown)
          ? $.model
          : $.evolve({ head: { key, shown } }).run(RememberHead.make({ key, shown }).pipe(Command.asNoop));
      }
      case 'ListedApps': {
        const apps = $.queries.apps;
        return AsyncResult.isSuccess(apps) && !apps.waiting
          ? $.run(RememberListedHeads.make({ apps: apps.value }).pipe(Command.asNoop))
          : $.model;
      }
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
                icon: 'layers',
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
    // The navigation's read of the app, which usually lands first: its record (the header's
    // description, repository and Visit) and prod's parts, as the apps list carries prod's alone.
    const listed =
      summary === undefined && AsyncResult.isSuccess(h.queries.apps)
        ? h.queries.apps.value.find((a) => a.app.name === app)
        : undefined;
    const features = featuresOf(summary ?? (stage === 'prod' ? listed : undefined), live, stage);
    // The stage's parts are unknown (null) while what declares them is read; a read that failed
    // leaves them unknowable, and the cards that wait on them stop waiting.
    const partsPending =
      (AsyncResult.isInitial(h.queries.summary) && features === undefined) ||
      (current?.currentDeployment !== undefined && AsyncResult.isInitial(h.queries.live));
    const has = (feature: StageFeature) =>
      features !== undefined ? features.includes(feature) : partsPending ? null : false;
    const analytics = has('analytics');
    const jobs = has('jobs') ?? false;
    // Every tab from the first paint, so none appears late; Job runs waits for the stage's parts.
    const charts = CHARTS.map((c) => ({
      ...c,
      disabled: c.key === 'jobs' && !jobs,
      note:
        c.key !== 'jobs' || jobs
          ? undefined
          : features === undefined
            ? "Waiting for the stage's parts"
            : `${app} declares no jobs on ${stage}`,
    }));
    const chart = charts.find((c) => c.key === model.chart && !c.disabled) ?? CHARTS[0];
    const head = model.head?.key === headKey(route) ? model.head.shown : null;
    // The Speed card and the Visitors tile while the stage's parts are read, as they were last time
    // (or as the apps list said).
    const measured = analytics ?? head?.speed ?? null;
    const speed = measured ?? false;
    return Page(h, {
      children: [
        header(h, route, summary, listed, firing, head),
        LiveStrip(h, { key: 'live', props: { app, stage, time } }),
        Health(h, {
          key: 'health',
          props: {
            app,
            stage,
            time,
            analytics: measured,
            ...(summary === undefined ? {} : { cost: summary.costMonthToDateUsd ?? null }),
          },
        }),
        chartPanel(h, app, stage, time, chart, charts),
        // Two columns that each run to the end, so no row splits at an x of its own. What the app
        // records itself (custom metrics, rate limits) closes each column.
        h.div.class('overview-columns').children(
          h.div.class('overview-column').children(
            // Its own per stage: what it remembers and counts of a stage's card is that stage's.
            Attention(h, {
              key: `attention:${app}/${stage}`,
              props: { app, stage, time, jobs: has('jobs'), analytics },
            }),
            TopRoutes(h, { key: 'routes', props: { app, stage, time } }),
            // In one column it closes the page instead, under the other column's cards.
            h.div
              .class('overview-late')
              .children(CustomMetrics(h, { key: 'custom', props: { app, stage, time } })),
          ),
          h.div.class('overview-column').children(
            RecentDeployments(h, { key: 'recent', props: { app, stage, time } }),
            OtherStages(h, { key: 'stages', props: { app, stage, time } }),
            Resources(h, { key: 'resources', props: { app, stage, time } }),
            // Under the resources, not above: whether the stage measures browsers is known only
            // with its parts (or as it was last time), and a card that arrives then moves nothing in view.
            speed
              ? Speed(h, { key: 'speed', props: { app, stage, time, measured: analytics === true } })
              : null,
            RateLimits(h, { key: 'limits', props: { app, stage, time } }),
          ),
        ),
      ],
    });
  },
});

const headKey = (route: OverviewRoute) => `${route.params.app}/${stageOf(route)}`;

const titleOf = (route: OverviewRoute) => {
  const stage = stageOf(route);
  return `Overview · ${stage === 'prod' ? route.params.app : `${route.params.app} ${stage}`}`;
};

/**
 * A first visit's guess at the description, when no apps list was read in this browser yet either: a
 * short line, as most are (a phone shows one line of any, `DESCRIPTION`).
 */
const DESCRIPTION_LIKE = 'Xxxxx xxxxx xxxx xxxxx xxxx xxxxxx';

/**
 * The description's line: balanced lines, and one on a phone, cut short with an ellipsis (the whole
 * on its `title`, and to a screen reader, which reads past the cut), so a description of any length
 * lands where its shimmer stood.
 */
const DESCRIPTION = 't-secondary max-w-[80ch] text-pretty max-sm:truncate';

const header = (
  h: Html.H<Msg>,
  route: OverviewRoute,
  summary: AppSummary | undefined,
  listed: AppSummary | undefined,
  firing: number,
  remembered: HeadShown | null,
) => {
  const app = route.params.app;
  const stage = stageOf(route);
  const current = summary?.stages.find((s) => s.stage === stage);
  const up = stage === 'prod' ? summary?.health?.up : undefined;
  // The app's record and stages, from its summary or, until that lands, the apps list's.
  const known = summary ?? listed;
  const visit = known === undefined ? undefined : visitOf(known, stage);
  const live = current?.status === 'active' && up !== false;
  // While the summary is read, what the header showed last time (a first visit: a description,
  // the repository and Visit, as most apps have).
  const like = remembered ?? { description: DESCRIPTION_LIKE, repo: 'owner/name', visit: true };
  return h.header.class('overview-header').children(
    AppMark(h, app, 'm'),
    h.div.class('grid min-w-0 flex-[1_1_min(100%,20rem)] gap-0.5').children(
      h.div.class('flex flex-wrap items-center gap-x-3 gap-y-1').children(
        h.h1.class('t-heading-xl break-words').children(app),
        current === undefined
          ? // The stage's chip holds its place while it's read, so the firing badge beside it stays put.
            summary === undefined
            ? Ghost(h, 'rounded-full', [StatusChip(h, 'ok', 'Live')])
            : null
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
      known === undefined
        ? like.description === null
          ? null
          : // Its words' shape, so it wraps as it will and the page under it stays put when it lands.
            h.p.class(DESCRIPTION).children(SkeletonText(h, like.description))
        : known.app.description === undefined
          ? null
          : // Balanced lines, as every page's description: never one word alone on the last.
            h.p.class(DESCRIPTION).attr('title', known.app.description).children(known.app.description),
    ),
    h.div.class('flex flex-wrap items-center gap-2').children(
      known === undefined
        ? [
            like.repo === null
              ? null
              : Ghost(h, 'rounded-(--radius-control)', [
                  h.span.class('btn').children(Icon(h, 'git-branch'), like.repo),
                ]),
            like.visit
              ? Ghost(h, 'rounded-(--radius-control)', [
                  h.span.class('btn').children('Visit', Icon(h, 'external')),
                ])
              : null,
          ]
        : null,
      known?.app.repo === undefined
        ? null
        : h.a
            .class('btn')
            .attrs({
              href: `https://github.com/${known.app.repo}`,
              target: '_blank',
              rel: 'noreferrer',
              title: 'Repository',
            })
            .children(Icon(h, 'git-branch'), known.app.repo),
      visit === undefined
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
  charts: ReadonlyArray<ChartSpec & { readonly disabled: boolean; readonly note: string | undefined }>,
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
          options: charts.map((c) => ({ value: c.key, label: c.label, disabled: c.disabled, note: c.note })),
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

/**
 * Whether a stage's strip offered Roll back last time (a deployment before the live one to go back
 * to), kept in this browser by `app/stage`: its actions hold that room from the next load's first paint.
 */
const rollbackMemory = stageMemory('rollback', Schema.Boolean);

const RememberRollback = Command.make(
  'RememberRollback',
  { args: { key: Schema.String, offered: Schema.Boolean } },
  ({ key, offered }) => rollbackMemory.write(key, offered),
);

const LiveMessage = UiSchema.TaggedEnum({
  ReadRemembered: { key: Schema.String, offered: Schema.NullOr(Schema.Boolean) },
  /** The stage or its deployments answered: whether Roll back is offered is remembered. */
  Answered: {},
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
  model: Schema.Struct({
    confirming: Schema.Boolean,
    /**
     * The deployment the rollback question names, kept while it closes: once the rollback is done
     * the one before the live one is another, and the question fades out with the words it had.
     */
    asked: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
    /** Whether the strip offered Roll back last time (`rollbackMemory`; `key` is its `app/stage`). */
    remembered: Schema.NullOr(Schema.Struct({ key: Schema.String, offered: Schema.Boolean })),
  }),
  message: LiveMessage,
  queries: {
    summary: {
      query: GetAppSummary,
      args: ({ props }) => ({ app: props.app }),
      onChange: () => LiveMessage.Answered(),
    },
    // The apps list carries each stage's record too: read first (from the apps page), it tells the
    // strip's loading actions whether the stage has a deployment to roll back to.
    apps: { query: ListApps, args: () => ({}) },
    deployments: {
      query: ListDeployments,
      args: ({ props }) => ({ app: props.app, stage: props.stage }),
      onChange: () => LiveMessage.Answered(),
    },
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
  init: ({ props }) => {
    const key = `${props.app}/${props.stage}`;
    const offered = rollbackMemory.read(key);
    return {
      confirming: false,
      asked: null,
      error: null,
      remembered: offered === null ? null : { key, offered },
    };
  },
  subscriptions: ({ props }) => [
    Subscription.make('remembered', `${props.app}/${props.stage}`, (key) =>
      Stream.fromEffect(
        Effect.sync(() => LiveMessage.ReadRemembered({ key, offered: rollbackMemory.read(key) })),
      ),
    ),
  ],
  update: ($, message) => {
    switch (message._tag) {
      case 'ReadRemembered':
        return message.offered === null || $.model.remembered?.key === message.key
          ? $.model
          : $.evolve({ remembered: { key: message.key, offered: message.offered } });
      case 'Answered': {
        if (!AsyncResult.isSuccess($.queries.deployments) || !AsyncResult.isSuccess($.queries.summary)) {
          return $.model;
        }
        const key = `${$.props.app}/${$.props.stage}`;
        const offered = previousOf($.queries) !== undefined;
        return $.model.remembered?.key === key && $.model.remembered.offered === offered
          ? $.model
          : $.evolve({ remembered: { key, offered } }).run(
              RememberRollback.make({ key, offered }).pipe(Command.asNoop),
            );
      }
      case 'ClickedRollback': {
        const previous = previousOf($.queries);
        return previous === undefined
          ? $.model
          : $.evolve({ confirming: true, asked: previous.id, error: null });
      }
      case 'RequestedCloseConfirm':
        return $.evolve({ confirming: false, error: null });
      case 'ClickedConfirmRollback': {
        const previous = askedOf($.queries, $.model.asked);
        return previous === undefined || !$.model.confirming
          ? $.model
          : $.evolve({ error: null }).run(
              RollbackStage.make({ app: $.props.app, stage: $.props.stage, deploymentId: previous.id }).pipe(
                Command.match({
                  onSuccess: () => LiveMessage.SucceededRollback({ name: deploymentName(previous) }),
                  onFailure: (failure) => LiveMessage.FailedRollback({ reason: failureMessage(failure) }),
                }),
              ),
            );
      }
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
    // Until the stage is read, a pull request's is likely a preview.
    const preview = current === undefined ? /^pr-\d+$/.test(stage) : current.preview;
    const label = stage === 'prod' ? 'Production' : preview ? 'Preview' : stage;
    const rollbackRoom = rollbackRoomOf(
      model.remembered?.key === `${app}/${stage}` ? model.remembered.offered : null,
      current ??
        (AsyncResult.isSuccess(h.queries.apps)
          ? h.queries.apps.value.find((a) => a.app.name === app)?.stages.find((s) => s.stage === stage)
          : undefined),
    );
    if (current === undefined) return stripLoading(h, title, label, rollbackRoom);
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
        ? stripLoading(h, title, label, rollbackRoom, current)
        : strip([
            ErrorState(h, {
              key: 'error',
              props: { title: "Couldn't load the live deployment", failure, inline: true },
            }),
          ]);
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
    const asked = askedOf(h.queries, model.asked);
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
                h.span
                  .class('whitespace-nowrap t-secondary')
                  .children(Term(h, { key: 'compute', props: { term: current.compute } })),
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
            h.span.class('inline-flex min-w-0 items-center gap-1.5').children(
              // `ExternalLink`, its host cut short when the line runs out of room.
              h.a
                .class('link inline-flex min-w-0 items-center gap-1')
                .attrs({ href: visit.url, target: '_blank', rel: 'noreferrer', title: visit.host })
                .children(
                  h.span.class('truncate').children(visit.host),
                  h.span.class('sr-only').children(' (opens in a new tab)'),
                  Icon(h, 'external', 's'),
                ),
              isProtected(summary?.app, stage) ? Lock(h) : null,
            ),
          ),
        ),
        h.div.class('live-actions').children(
          previous !== undefined
            ? Button(h, { icon: 'undo', size: 's' })
                .attr('title', `Roll ${stage} back to ${deploymentName(previous)}, without a new build`)
                .on('click', LiveMessage.ClickedRollback())
                .children('Roll back')
            : AsyncResult.isSuccess(h.queries.deployments) || !rollbackRoom
              ? null
              : // What it would roll back to wasn't read: the action stays, off, and says why. Recent
                // deployments says the read failed, with Retry.
                AsyncResult.isFailure(h.queries.deployments)
                ? WhyOff(h, {
                    key: 'rollback-off',
                    props: {
                      label: 'Roll back',
                      why: "Couldn't load the deployments to roll back to",
                      icon: 'undo',
                      size: 's',
                    },
                  })
                : // Still read: its room, as the strip's loading one holds it, so the button (on or
                  // off) takes it rather than pushing the facts.
                  rollbackGhost(h),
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
      asked === undefined
        ? null
        : ConfirmDialog(h, {
            key: 'confirm-rollback',
            open: model.confirming,
            title: `Roll ${stage} back to ${deploymentName(asked)}?`,
            description: `${stage} goes back to serving this deployment's build${asked.message ? ` (${asked.message.split('\n')[0]})` : ''}, without a new build.`,
            confirmLabel: `Roll back to ${deploymentName(asked)}`,
            running: h.isRunning(RollbackStage),
            error: model.error,
            onConfirm: LiveMessage.ClickedConfirmRollback(),
            onClose: LiveMessage.RequestedCloseConfirm(),
          }),
    );
  },
});

/**
 * Whether the strip holds Roll back's room before the deployments are read: as it was last time,
 * else whether the stage records a deployment before the live one; with neither, More alone.
 */
const rollbackRoomOf = (remembered: boolean | null, stage: StageRecord | undefined) =>
  remembered ?? (stage === undefined ? false : stage.previousDeployment !== undefined);

/** The deployment a rollback question names, in the stage's list. */
const askedOf = (
  queries: { readonly deployments: AsyncResult.AsyncResult<ReadonlyArray<DeploymentRecord>, unknown> },
  id: string | null,
): DeploymentRecord | undefined =>
  id === null || !AsyncResult.isSuccess(queries.deployments)
    ? undefined
    : queries.deployments.value.find((d) => d.id === id);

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

/**
 * The strip while the stage is read, as tall as it will be at any width: its label's word, the
 * More button's room beside it (a narrow strip's top line is as tall as that button), and each
 * fact the loaded strip will have, with its rules (`data-fact`): on a wide strip one line, where
 * the source gives way; on a narrow one a line each. Once the stage is read (`current`), which
 * facts it has is known; before, an active stage's with its compute, as most are.
 */
const stripLoading = <M>(
  h: Html.H<M>,
  title: string,
  label: string,
  rollbackRoom: boolean,
  current?: StageRecord,
) => {
  const facts: ReadonlyArray<readonly [fact: string, width: string]> = [
    ['state', 'w-28'],
    ['source', 'w-80'],
    ['created', 'w-24'],
    ...(current !== undefined && current.compute === undefined ? [] : [['compute', 'w-24'] as const]),
    ...(current === undefined || current.status === 'active' ? [] : [['stage', 'w-16'] as const]),
    ['domain', 'w-32'],
  ];
  return h.section
    .class('panel live-strip')
    .attrs({ 'aria-label': title, 'aria-busy': 'true' })
    .children(
      h.div.class('live-label').children(SkeletonText(h, label)),
      h.div.class('live-facts').children(
        facts.map(([fact, w]) =>
          h.div
            .key(fact)
            .class('live-fact h-5')
            .attr('data-fact', fact)
            .children(Skeleton(h, `h-3.5 ${w} max-w-full`)),
        ),
      ),
      h.div
        .class('live-actions')
        .children(rollbackRoom ? rollbackGhost(h) : null, Skeleton(h, 'size-(--control-height-s)')),
    );
};

/**
 * Roll back's room while the deployments it would go back to are read (`rollbackRoomOf`): the actions
 * keep one width from the strip's first paint, whether it lands on or off.
 */
const rollbackGhost = <M>(h: Html.H<M>) =>
  Ghost(h, 'rounded-(--radius-control)', [
    Button(h, { icon: 'undo', size: 's' }).attr('tabindex', '-1').children('Roll back'),
  ]);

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
    /**
     * Whether the stage measures browsers (a Visitors tile): as it was last time while its parts are
     * read, and null when this browser has never known.
     */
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
    const labels = [
      'Requests',
      '5xx rate',
      'p95 latency',
      ...(prod ? ['Uptime'] : []),
      ...(analytics === false ? [] : ['Visitors']),
      ...(prod ? ['Cost'] : []),
    ];
    const result = h.queries.figures;
    if (AsyncResult.isInitial(result)) return tilesFrame(h, labels.length, tilesLoading(h, labels));
    // A figure whose read failed is "—" in its tile, which keeps its place: the chart under the
    // tiles reads the same traffic, and its row says why, with Retry.
    const read = AsyncResult.isSuccess(result) ? result.value : undefined;
    const failed = read === undefined;
    /** A traffic tile's "—", its own focusable figure. */
    const traffic = (key: string) => (failed ? Unread(h, TRAFFIC_UNREAD, key) : undefined);
    const [status, hist] = read?.responses ?? [];
    const now = status === undefined || hist === undefined ? undefined : trafficTotals(status, hist);
    const trends = trendsOf(status, hist, read?.at ?? 0);
    const before = AsyncResult.isSuccess(h.queries.previous) ? h.queries.previous.value.responses : undefined;
    const prior =
      before?.[0] !== undefined && before[1] !== undefined ? trafficTotals(before[0], before[1]) : undefined;
    const rate = now?.requests ? now.errors / now.requests : null;
    const prevRate = prior?.requests ? prior.errors / prior.requests : null;
    const against = previousPeriod(time);
    // The period before is read once the clock is: its place is held rather than a word that flickers.
    const change = (
      key: string,
      current: number | null,
      earlier: number | null,
      better: 'up' | 'down' | 'none',
      points = false,
    ) =>
      AsyncResult.isFailure(h.queries.previous) && prior === undefined
        ? h.span.class('delta').children(Unread(h, "Couldn't load the period before", `before:${key}`))
        : prior === undefined
          ? // The change's own box and baseline (a word's, unseen), so it lands where this sits.
            h.span.class('delta').attr('aria-hidden', 'true').children('\u200b', Skeleton(h, 'h-3 w-10'))
          : Delta(h, { now: current, before: earlier, better, points, against });
    const uptime = AsyncResult.isSuccess(h.queries.uptime) ? h.queries.uptime.value : undefined;
    const uptimeUnread = AsyncResult.isFailure(h.queries.uptime) && uptime === undefined;
    const up = uptime?.length ? uptime.filter((u) => u.ok).length / uptime.length : null;
    const visitors = h.queries.visitors;
    const v = AsyncResult.isSuccess(visitors) ? visitors.value : undefined;
    return tilesFrame(
      h,
      labels.length,
      h.div.class('tiles transition-opacity', result.waiting && 'opacity-60').children(
        tile(h, {
          key: 'requests',
          label: 'Requests',
          value: traffic('requests') ?? fmtNum(now?.requests),
          note: failed
            ? undefined
            : change('requests', now?.requests ?? null, prior?.requests ?? null, 'none'),
          spark: failed ? null : Spark(h, trends.requests, 'Requests'),
        }),
        tile(h, {
          key: 'errors',
          label: '5xx rate',
          value: traffic('errors') ?? (rate === null ? '—' : fmtPct(rate)),
          tone: rate !== null && rate > 0.01 ? 'bad' : undefined,
          note: failed ? undefined : change('errors', rate, prevRate, 'down', true),
          spark: failed ? null : Spark(h, trends.rate, '5xx rate', 'var(--s5xx)'),
        }),
        tile(h, {
          key: 'p95',
          label: 'p95 latency',
          value: traffic('p95') ?? fmtMs(now?.p95),
          note: failed ? undefined : change('p95', now?.p95 ?? null, prior?.p95 ?? null, 'down'),
          spark: failed ? null : Spark(h, trends.p95, 'p95 latency'),
        }),
        prod
          ? tile(h, {
              key: 'uptime',
              label: 'Uptime',
              value: uptimeUnread
                ? Unread(h, "Couldn't load the uptime checks", 'uptime')
                : uptime === undefined
                  ? '…'
                  : up === null
                    ? '—'
                    : fmtPct(up, up === 1 ? 0 : 2),
              note:
                uptime === undefined
                  ? undefined
                  : h.span
                      .class('delta')
                      .children(uptime.length > 0 ? `${fmtNum(uptime.length)} checks` : 'No checks'),
              spark: uptime === undefined ? null : UptimeBars(h, uptime),
            })
          : null,
        analytics === false
          ? null
          : analytics === null || AsyncResult.isInitial(visitors)
            ? tileLoading(h, 'Visitors')
            : tile(h, {
                key: 'visitors',
                label: Link(h, pageHref(app, 'Analytics', here), { plain: true }).children('Visitors'),
                value:
                  v === undefined
                    ? Unread(h, "Couldn't load the visitors", 'visitors')
                    : fmtNum(v.totals.visitors),
                note:
                  v === undefined
                    ? undefined
                    : Delta(h, {
                        now: v.totals.visitors,
                        before: v.previous.visitors,
                        better: 'up',
                        against,
                      }),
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
              note: h.span.class('delta').children('Month to date'),
              spark: null,
            })
          : null,
      ),
    );
  },
});

/**
 * The tiles' frame, loading and loaded: a container whose width (and the tiles' count) sets how
 * many to a row, so no row leaves one tile alone (`.tiles-frame` in overview.css).
 */
const tilesFrame = <M>(h: Html.H<M>, count: number, tiles: View.Input<M>) =>
  h.div.class('tiles-frame').attr('data-count', String(count)).children(tiles);

/** What the traffic tiles' "—" says when their read failed. */
const TRAFFIC_UNREAD = "Couldn't load the traffic";

const tile = <M>(
  h: Html.H<M>,
  t: {
    readonly key: string;
    readonly label: View.Input<M>;
    /** The figure, or "—" when its read failed (`Unread`). */
    readonly value: View.Input<M>;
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

/**
 * A tile while it loads, in the loaded tile's frame: its label, then its figure's value and note as
 * shimmers in the figure's own box (the note beside the value or under it, by the tile's width, as
 * the loaded one's), so it lands in place at any width.
 */
const tileLoading = <M>(h: Html.H<M>, label: string) =>
  h.div
    .key(label)
    .class('tile')
    .attr('aria-busy', 'true')
    .children(
      h.div.class('tile-label').children(label),
      h.div
        .class('tile-figure')
        .attr('aria-hidden', 'true')
        .children(
          h.span.class('tile-value inline-flex h-7 items-center').children(Skeleton(h, 'h-6 w-20')),
          h.span.class('delta h-4').children(Skeleton(h, 'h-3 w-12')),
        ),
      h.div.class('tile-spark').children(Skeleton(h, 'mx-3.5 mb-2 h-5')),
    );

/** The tiles while they load: one for each there will be, in its frame. */
const tilesLoading = <M>(h: Html.H<M>, labels: ReadonlyArray<string>) =>
  h.div
    .class('tiles')
    .attr('aria-busy', 'true')
    .children(labels.map((label) => tileLoading(h, label)));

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

// ---------------------------------------------------------------------------
// Needs attention
// ---------------------------------------------------------------------------

interface Concern {
  readonly key: string;
  readonly icon: IconName;
  /** `quiet` is a row that says a source has nothing new: it isn't counted as needing attention. */
  readonly tone: 'bad' | 'warn' | 'quiet';
  readonly title: string;
  /** The title is a name in code type: an error's, a job's. */
  readonly code?: boolean | undefined;
  readonly badge?: string | undefined;
  /** The figures are another range's, shown faded until this one's are read. */
  readonly stale?: boolean | undefined;
  /** The badge's figure couldn't be read: "—" in its place, which says what failed. */
  readonly unread?: string | undefined;
  readonly detail?: string | undefined;
  readonly meta?: string | undefined;
  readonly href: string;
}

const CORE_VITALS = ['lcp', 'inp', 'cls'] as const;

/** Open errors listed before the rest are left to the Errors page. */
const ERRORS_SHOWN = 4;

/**
 * The rows the card holds, whatever it lists: on a wide screen it's never shorter, so the cards
 * under it stay put whatever its sources answer, and whenever (`.attn-body` in overview.css). Most
 * stages need fewer; one that needs more holds them as soon as it's known (`heldRows`), and is
 * held that tall from then on.
 */
const ATTENTION_ROWS = 4;

/**
 * How many rows the card listed when this browser last saw a stage's card, whether a line under
 * them said more errors were open, and the words of the line that said what it found none of (the
 * clear card's, with no rows): a load holds as many, and those words, while it reads.
 */
const AttentionRows = Schema.Struct({
  rows: Schema.Finite,
  more: Schema.Boolean,
  line: Schema.optional(Schema.String),
});
type AttentionRows = typeof AttentionRows.Type;

const attentionMemory = stageMemory('attention-rows', AttentionRows);

/** The errors' counts the card last showed (by when they were read), and the range they're for. */
const Counted = Schema.Struct({ at: Schema.Finite, time: TimeSearchSchema });
type Counted = typeof Counted.Type;

const AttentionMessage = UiSchema.TaggedEnum({
  ReadRemembered: { rows: Schema.NullOr(AttentionRows) },
  /** One of the card's reads answered: once all have, the rows are remembered. */
  ChangedRead: {},
});

const RememberAttentionRows = Command.make(
  'RememberAttentionRows',
  { args: { key: Schema.String, rows: AttentionRows } },
  ({ key, rows }) => attentionMemory.write(key, rows),
);

interface AttentionProps {
  readonly app: AppName;
  readonly stage: StageName;
  readonly time: TimeSearch;
  readonly jobs: boolean | null;
  readonly analytics: boolean | null;
}

interface AttentionReads {
  readonly rules: AsyncResult.AsyncResult<ReadonlyArray<AlertRule>, ApiFailure>;
  readonly errors: AsyncResult.AsyncResult<ReadonlyArray<ErrorGroup>, ApiFailure>;
  readonly occurrences: AsyncResult.AsyncResult<ErrorsOccurrencesRead, ApiFailure>;
  readonly deployments: AsyncResult.AsyncResult<ReadonlyArray<DeploymentRecord>, ApiFailure>;
  readonly jobs: AsyncResult.AsyncResult<JobsResponse, ApiFailure>;
  readonly dead: AsyncResult.AsyncResult<DeadLettersResponse, ApiFailure>;
  readonly vitals: AsyncResult.AsyncResult<VitalsResponse, ApiFailure>;
}

/** A read a source waits on, and what a row says when it fails. */
interface Read {
  readonly key: string;
  readonly what: string;
  readonly result: AsyncResult.AsyncResult<unknown, ApiFailure>;
  /**
   * A failure is only what the card couldn't check, named quietly on its title's line: another card
   * shows the read and says so with Retry (Recent deployments, Speed), or the read answers last
   * (jobs, dead letters), where a row saying so would grow the card, and the page's reads notice
   * has its Retry.
   */
  readonly noted?: boolean;
}

/** A read that failed, and the card's own to say so with Retry. */
const failedHere = (r: Read) => !r.noted && AsyncResult.isFailure(r.result);

/** A noted read that failed: what the card names as not checked. */
const failedNoted = (r: Read) => r.noted === true && AsyncResult.isFailure(r.result);

/** One source of the card's rows. */
interface Slot {
  readonly key: 'alerts' | 'errors' | 'jobs' | 'vitals';
  /** What it looks for, as a clear card says it has none: "firing alerts". */
  readonly looksFor: string;
  readonly reads: ReadonlyArray<Read>;
  /**
   * Not yet known what its rows are: whether the stage has this source at all, or (errors) which
   * had events in the range.
   */
  readonly unknown: boolean;
  readonly rows: ReadonlyArray<Concern>;
}

const isPending = (slot: Slot) => slot.unknown || slot.reads.some((r) => AsyncResult.isInitial(r.result));

const isWindow = (time: TimeSearch) => time.from !== undefined && time.to !== undefined;

const sameTime = (a: TimeSearch, b: TimeSearch) => a.range === b.range && a.from === b.from && a.to === b.to;

/** "in 24h", beside a figure; a window picked by its ends is "this range". */
const inRangeShort = (time: TimeSearch) =>
  isWindow(time) ? 'in this range' : `in ${rangeShort(time.range ?? DEFAULT_RANGE)}`;

/** "in the last 15 minutes", in a sentence. */
const inRangeWords = (time: TimeSearch) =>
  isWindow(time) ? 'in this range' : `in the ${rangeLabel(time.range ?? DEFAULT_RANGE).toLowerCase()}`;

/**
 * What a person should look at first, source by source: firing alerts and a deployment that failed,
 * errors with events in the range, dead letters and jobs that fail, and Core Web Vitals rated poor.
 * Jobs and vitals come last: their reads wait for the stage's parts, so they answer last and their
 * rows land under the rest rather than pushing it down.
 */
const attentionOf = (props: AttentionProps, q: AttentionReads, counted: Counted | null) => {
  const { app, stage, time } = props;
  const here = { time, stage };
  const rules = AsyncResult.isSuccess(q.rules) ? q.rules.value : [];
  const errors = AsyncResult.isSuccess(q.errors) ? q.errors.value : [];
  const newest = AsyncResult.isSuccess(q.deployments) ? q.deployments.value[0] : undefined;
  const jobs = AsyncResult.isSuccess(q.jobs) ? q.jobs.value.jobs : [];
  const dead = AsyncResult.isSuccess(q.dead) ? q.dead.value : undefined;
  const vitals = AsyncResult.isSuccess(q.vitals) ? q.vitals.value.vitals : [];
  const jobsHref = pageHref(app, 'Jobs', here);
  const openErrors = errors.toSorted((a, b) => b.lastSeen.localeCompare(a.lastSeen));
  // Each error's events in the page's window, from the Errors list's own read (one for every
  // group), so the two pages give one figure.
  const read = AsyncResult.isSuccess(q.occurrences) ? q.occurrences.value : undefined;
  // After a range change the last range's counts stay until this one's land: faded, and named
  // for the range they count. Counts the card hasn't shown before are always this range's.
  const countedFor = read !== undefined && counted?.at === read.at ? counted.time : time;
  const stale = !sameTime(countedFor, time);
  const inRange = new Map(
    read?.value.groups.map((g) => [g.fingerprint, g.counts.reduce((n, c) => n + c, 0)]),
  );
  const unread = AsyncResult.isFailure(q.occurrences) ? "Couldn't load its events in this range" : undefined;
  const countsPending =
    AsyncResult.isSuccess(q.errors) && openErrors.length > 0 && AsyncResult.isInitial(q.occurrences);
  const firing = rules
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
    });
  const failedDeploy: Concern[] =
    newest?.status === 'failed'
      ? [
          {
            key: `deploy:${newest.id}`,
            icon: 'layers',
            tone: 'bad',
            title: `Deployment ${deploymentName(newest)} failed`,
            detail: newest.error ?? newest.message?.split('\n')[0],
            meta: relTime(newest.createdAt),
            href: deploymentHref(app, here, newest.id),
          },
        ]
      : [];
  // The errors that had events in the range, most first; the quiet ones are left to the Errors
  // page, counted in the line under the list. Without counts (their read failed), the newest,
  // each marked as uncounted.
  const ranked =
    read === undefined
      ? openErrors.map((g) => ({ g, n: undefined }))
      : openErrors
          .map((g) => ({ g, n: inRange.get(g.fingerprint) ?? 0 }))
          .filter((r) => r.n > 0)
          .toSorted((a, b) => b.n - a.n);
  const shownErrors = ranked.slice(0, ERRORS_SHOWN).map(({ g, n }): Concern => ({
    key: `error:${g.fingerprint}`,
    icon: 'bug',
    tone: 'bad',
    title: g.name,
    code: true,
    badge: n === undefined ? undefined : `${fmtNum(n)} ${inRangeShort(countedFor)}`,
    stale,
    unread: n === undefined ? unread : undefined,
    detail: g.message,
    meta: relTime(g.lastSeen),
    href: errorsHref(app, here, { fp: g.fingerprint }),
  }));
  // Open errors, none of them with events in the range: one quiet row says so, and how many are open.
  const quietErrors: Concern[] =
    read !== undefined && openErrors.length > 0 && shownErrors.length === 0
      ? [
          {
            key: 'errors:quiet',
            icon: 'status-positive',
            tone: 'quiet',
            title: `No new errors ${inRangeWords(countedFor)}`,
            stale,
            detail: openErrors.length === 1 ? '1 open error' : `${fmtNum(openErrors.length)} open errors`,
            meta: 'All errors',
            href: errorsHref(app, here),
          },
        ]
      : [];
  const failing = jobs.filter((j) => j.error > 0).toSorted((a, b) => b.error - a.error);
  // A failing job's dead letters go on its row, one row to a problem, when the read listed every
  // letter (else its count can't be split); the rest have a row of their own.
  const letters = dead?.items ?? [];
  const listedAll = dead !== undefined && letters.length === dead.total;
  const sameJob = (a: { kind: string; name: string }, b: { kind: string; name: string }) =>
    a.kind === b.kind && a.name === b.name;
  const deadOf = (j: (typeof failing)[number]) =>
    listedAll ? letters.filter((d) => sameJob(d, j)).length : 0;
  const loose = letters.filter((d) => !listedAll || !failing.some((j) => sameJob(d, j)));
  const looseTotal = listedAll ? loose.length : (dead?.total ?? 0);
  const deadLetters: Concern[] =
    looseTotal > 0
      ? [
          {
            key: 'dead-letters',
            icon: 'checklist',
            tone: 'warn',
            title: looseTotal === 1 ? '1 dead letter' : `${fmtNum(looseTotal)} dead letters`,
            detail: `Given up on: ${[...new Set(loose.map((d) => d.name))].join(', ') || 'unknown jobs'}`,
            href: jobsHref,
          },
        ]
      : [];
  const failingJobs = failing.map((j): Concern => {
    const given = deadOf(j);
    return {
      key: `job:${j.kind}:${j.name}`,
      icon: 'checklist',
      tone: 'bad',
      title: j.name,
      code: true,
      badge: j.kind,
      detail: [
        `${fmtNum(j.error)} of ${fmtNum(j.ok + j.error)} runs failed`,
        given === 0 ? undefined : given === 1 ? '1 dead letter' : `${fmtNum(given)} dead letters`,
      ]
        .filter((part) => part !== undefined)
        .join(' · '),
      meta: j.lastRun === undefined ? undefined : relTime(j.lastRun),
      href: jobsHref,
    };
  });
  const poorVitals = CORE_VITALS.flatMap((name): Concern[] => {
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
  });
  const slots: ReadonlyArray<Slot> = [
    {
      key: 'alerts',
      looksFor: 'firing alerts',
      unknown: false,
      reads: [
        { key: 'rules', what: 'Alert rules', result: q.rules },
        { key: 'deployments', what: 'Deployments', result: q.deployments, noted: true },
      ],
      rows: [...firing, ...failedDeploy],
    },
    {
      key: 'errors',
      looksFor: 'open errors',
      // Which errors it lists waits for their counts.
      unknown: countsPending,
      // Counts that couldn't be read are each "—" on its row: a row saying so would push the cards
      // under this one down, and the toolbar already says a read failed, with Retry.
      reads: [{ key: 'errors', what: 'Errors', result: q.errors }],
      rows: [...shownErrors, ...quietErrors],
    },
    {
      key: 'jobs',
      looksFor: 'failing jobs',
      unknown: props.jobs === null,
      reads:
        props.jobs === true
          ? [
              { key: 'jobs', what: 'Jobs', result: q.jobs, noted: true },
              { key: 'dead', what: 'Dead letters', result: q.dead, noted: true },
            ]
          : [],
      rows: [...deadLetters, ...failingJobs],
    },
    {
      key: 'vitals',
      looksFor: 'poor vitals',
      unknown: props.analytics === null,
      reads:
        props.analytics === true ? [{ key: 'vitals', what: 'Vitals', result: q.vitals, noted: true }] : [],
      rows: poorVitals,
    },
  ];
  const errorsRead = !isPending(slots[1]!);
  return {
    slots,
    /** Open errors not listed, once they're read: a quiet row already says how many. */
    more: errorsRead ? (quietErrors.length > 0 ? 0 : openErrors.length - shownErrors.length) : undefined,
    /** Every open error was quiet in the range the counts are for (which `countedFor` is). */
    quiet: quietErrors.length > 0,
    countedFor,
    stale,
  };
};

/** What the sources looked for, as a line says it found none: each the stage has, alerts always. */
const lookedFor = (from: ReadonlyArray<Slot>) =>
  from.filter((s) => s.key === 'alerts' || s.reads.length > 0).map((s) => s.looksFor);

/** "a, b or c". */
const either = (words: ReadonlyArray<string>) =>
  words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words.at(-1)}`;

/**
 * What the card says it found none of: all it looked for when it's clear (open errors that were
 * all quiet in the range are named for it), else the sources with no row, said in the room the rows
 * leave (none when every source has one).
 */
const linesOf = (attention: ReturnType<typeof attentionOf>) => {
  const { quiet, countedFor } = attention;
  const wordsOf = (slots: ReadonlyArray<Slot>) => {
    const others = lookedFor(slots.filter((s) => s.key !== 'errors'));
    // A source whose own read failed has its row saying so.
    const rest = lookedFor(slots.filter((s) => s.rows.length === 0 && !s.reads.some(failedHere)));
    return {
      clear: quiet
        ? `No ${either(others)}${others.length > 1 ? ',' : ''} and no new errors ${inRangeWords(countedFor)}.`
        : `No ${either(lookedFor(slots))}.`,
      rest: rest.length === 0 ? undefined : `No ${either(rest)}.`,
    };
  };
  // A source whose own read (the one keyed as the source is: vitals, jobs) failed found nothing it
  // can vouch for: what the card says it found none of leaves it out, in the room the words naming
  // every source take, so the card is as tall as when every read answers. Alerts still vouch for
  // firing alerts when only the deployments couldn't be read.
  const said = wordsOf(
    attention.slots.filter((s) => !s.reads.some((r) => r.key === s.key && failedNoted(r))),
  );
  const room = wordsOf(attention.slots);
  const unchecked = attention.slots.flatMap((s) =>
    s.reads.filter(failedNoted).map((r) => r.what.toLowerCase()),
  );
  return {
    clear: said.clear,
    clearRoom: room.clear,
    rest: said.rest,
    restRoom: room.rest ?? said.rest,
    /** What it couldn't look at, named on the title's line: "deployments". */
    unchecked,
  };
};

/** Words in the room others take: a line naming fewer sources wraps as the one naming them all would. */
const inRoomOf = <M>(h: Html.H<M>, words: string, room: string | undefined) =>
  room === undefined || room === words
    ? words
    : h.span
        .class('grid')
        .children(
          h.span.class('invisible col-start-1 row-start-1').attr('aria-hidden', 'true').children(room),
          h.span.class('col-start-1 row-start-1').children(words),
        );

/**
 * The rows to remember, once every source answered for this range (a failed one may hold more),
 * with the line the card shows in the room they leave of what it holds (`held`).
 */
const settledRows = (attention: ReturnType<typeof attentionOf>, held: number): AttentionRows | undefined => {
  const { slots, more } = attention;
  if (more === undefined || attention.stale || slots.some(isPending)) return undefined;
  if (slots.some((s) => s.reads.some((r) => AsyncResult.isFailure(r.result)))) return undefined;
  const rows = slots.reduce((n, s) => n + s.rows.length, 0);
  const lines = linesOf(attention);
  const line = rows === 0 ? lines.clear : rows < held ? lines.rest : undefined;
  return { rows, more: more > 0, ...(line === undefined ? {} : { line }) };
};

const sameRows = (a: AttentionRows, b: AttentionRows) =>
  a.rows === b.rows && a.more === b.more && a.line === b.line;

/**
 * The rows to hold while sources are read: as many as the card listed last time, and as many as
 * it's known to list from what has answered (alerts firing, open errors once listed, which the
 * card shows until their counts say which had events). Jobs and vitals answer last and nothing read
 * before says what they'll find, so while either is read they hold a row between them (a stage
 * rarely has more there; one that does grows once, then is remembered), or the rows the one that
 * answered has. A source half read counts for nothing yet: a dead letter read before its job's
 * runs has a row of its own that then joins the job's.
 */
const heldRows = (attention: ReturnType<typeof attentionOf>, remembered: AttentionRows | null) => {
  const late = (s: Slot) => s.key === 'jobs' || s.key === 'vitals';
  const rowsOf = (from: ReadonlyArray<Slot>) => from.reduce((n, s) => n + s.rows.length, 0);
  const early = attention.slots.filter((s) => !late(s));
  const lateSlots = attention.slots.filter(late);
  const answered = rowsOf(lateSlots.filter((s) => !isPending(s)));
  const known = rowsOf(early) + (lateSlots.some(isPending) ? Math.max(1, answered) : rowsOf(lateSlots));
  return Math.max(ATTENTION_ROWS, remembered?.rows ?? 0, known);
};

const Attention = Html.component({
  name: 'Attention',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    /** Whether the stage runs jobs, and measures browsers: null until its parts are known. */
    jobs: Schema.NullOr(Schema.Boolean),
    analytics: Schema.NullOr(Schema.Boolean),
  }),
  model: Schema.Struct({
    /** The rows this browser last saw on the stage's card; null before it's read, or on a first visit. */
    remembered: Schema.NullOr(AttentionRows),
    /** The errors' counts last shown, and their range: null before any. */
    counted: Schema.NullOr(Counted),
    /**
     * The most rows the card held while its sources were read: it stays that tall once they've
     * answered, the room a source left saying it found nothing, so nothing under it moves up.
     */
    reserved: Schema.Finite,
  }),
  message: AttentionMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    rules: {
      query: ListAlertRules,
      args: ({ props }) => ({ app: props.app, stage: props.stage }),
      onChange: () => AttentionMessage.ChangedRead(),
    },
    errors: {
      query: ListErrors,
      args: ({ props }) => ({ app: props.app, stage: props.stage, status: 'open' as const }),
      onChange: () => AttentionMessage.ChangedRead(),
    },
    // The Errors list's read of every group's events over the window (the same args, so one cached
    // answer for both pages), once there are open errors to count.
    occurrences: {
      query: ListErrorOccurrences,
      args: ({ props, reads, queries }) =>
        AsyncResult.isSuccess(queries.errors) && queries.errors.value.length > 0
          ? errorsOccurrencesArgs({
              app: props.app,
              stage: props.stage,
              time: props.time,
              refreshMs: reads.prefs.refreshMs,
            })
          : undefined,
      // Another range's counts stay while this one's are read: faded, and named for their range.
      onChange: () => AttentionMessage.ChangedRead(),
    },
    deployments: {
      query: ListDeployments,
      args: ({ props }) => ({ app: props.app, stage: props.stage }),
      onChange: () => AttentionMessage.ChangedRead(),
    },
    jobs: {
      query: ListJobStats,
      args: ({ props, reads }) =>
        props.jobs === true
          ? { app: props.app, stage: props.stage, window: windowArgs(props.time, reads.prefs.refreshMs) }
          : undefined,
      onChange: () => AttentionMessage.ChangedRead(),
    },
    dead: {
      query: ListDeadLetters,
      args: ({ props }) => (props.jobs === true ? { app: props.app, stage: props.stage } : undefined),
      onChange: () => AttentionMessage.ChangedRead(),
    },
    // The Speed card's read: one request for both.
    vitals: {
      query: GetVitals,
      args: ({ props, reads }) =>
        props.analytics === true
          ? {
              app: props.app,
              stage: props.stage,
              window: windowArgs(props.time, reads.prefs.refreshMs),
              res: resolutionOf(props.time),
            }
          : undefined,
      onChange: () => AttentionMessage.ChangedRead(),
    },
  },
}).make({
  init: () => ({ remembered: null, counted: null, reserved: 0 }),
  // What this browser remembers of the stage's card, read once as it mounts.
  subscriptions: ({ props }) => [
    Subscription.make('remembered', `${props.app}/${props.stage}`, (key) =>
      Stream.fromEffect(
        Effect.sync(() => AttentionMessage.ReadRemembered({ rows: attentionMemory.read(key) })),
      ),
    ),
  ],
  update: {
    // A read that already answered is what the card shows: the memory only sizes what's still read.
    ReadRemembered: ($, { rows }) => {
      if ($.model.remembered !== null) return $.model;
      const attention = attentionOf($.props, $.queries, $.model.counted);
      return $.evolve({
        remembered: rows,
        reserved: attention.slots.some(isPending)
          ? Math.max($.model.reserved, heldRows(attention, rows))
          : $.model.reserved,
      });
    },
    ChangedRead: ($) => {
      // Counts the card hasn't shown are this range's; the range's last ones, kept while the
      // next range is read, are those it showed.
      const occurrences = $.queries.occurrences;
      const at = AsyncResult.isSuccess(occurrences) ? occurrences.value.at : undefined;
      const counted =
        at === undefined || $.model.counted?.at === at ? $.model.counted : { at, time: $.props.time };
      const attention = attentionOf($.props, $.queries, counted);
      // Recorded while a source is read: what this read holds, the view holds too.
      const reserved = attention.slots.some(isPending)
        ? Math.max($.model.reserved, heldRows(attention, $.model.remembered))
        : $.model.reserved;
      const rows = settledRows(attention, Math.max(reserved, ATTENTION_ROWS));
      return rows === undefined || ($.model.remembered !== null && sameRows(rows, $.model.remembered))
        ? counted === $.model.counted && reserved === $.model.reserved
          ? $.model
          : $.evolve({ counted, reserved })
        : $.evolve({ counted, reserved, remembered: rows }).run(
            RememberAttentionRows.make({ key: `${$.props.app}/${$.props.stage}`, rows }).pipe(Command.asNoop),
          );
    },
  },
  view: (h, model) => {
    const { app, time, stage } = h.props;
    const here = { time, stage };
    const attention = attentionOf(h.props, h.queries, model.counted);
    const { slots, more, quiet, stale } = attention;
    const pending = slots.some(isPending);
    // The rows the card is tall enough for: what it holds while it reads, and from then on.
    const rows = Math.max(model.reserved, pending ? heldRows(attention, model.remembered) : ATTENTION_ROWS);
    // Every read that failed: the card can't give a total. Only its own say so as rows, with Retry,
    // and keep it from reading as clear; the rest (`noted`) are named, muted, in the header.
    const failures = slots.flatMap((s) => s.reads.filter((r) => AsyncResult.isFailure(r.result)));
    const concerns = slots.flatMap((s) => (isPending(s) ? [] : s.rows.filter((c) => c.tone !== 'quiet')));
    // A read that failed keeps its place as a row: the card never reads as clear because it couldn't look.
    const failedRow = ({ key, what, result }: Read) =>
      h.li.key(`failed:${key}`).children(
        // Keys are per component, not per parent element: each failed read needs its own.
        ErrorState(h, {
          key: `failed:${key}`,
          props: {
            title: `Couldn't load the ${what.toLowerCase()}`,
            inline: true,
            waiting: result.waiting,
            ...(failureOf(result) === undefined ? {} : { failure: failureOf(result)! }),
          },
        }),
      );
    // Rows land in the sources' order, each source's once every source before it has answered, and
    // each in a place held for it: a row that lands never moves one already shown, nor the cards under.
    const reading = slots.findIndex(isPending);
    const answered = reading === -1 ? slots : slots.slice(0, reading);
    const shown = answered.flatMap((slot) => [
      ...slot.rows.map((c) => concernRow(h, c)),
      ...slot.reads.filter(failedHere).map(failedRow),
    ]);
    // The places still held: as many rows as the card listed last time (the card's height on a
    // wide screen holds the rest of `rows`, and one column has no more room to hold), or `rows`.
    const remembered = model.remembered;
    const held = pending ? Math.max(0, (remembered?.rows ?? rows) - shown.length) : 0;
    const list = [
      ...shown,
      // Each held place keeps its key by where it is, so one under a row that lands stays put.
      ...Array.from({ length: held }, (_, i) => attnSkeleton(h, String(shown.length + i))),
    ];
    // Rows have filled what the card holds, and a source is still read: the header says so.
    const checking = pending && held === 0 && shown.length > 0;
    const clear = !pending && concerns.length === 0 && !slots.some((s) => s.reads.some(failedHere));
    const lines = linesOf(attention);
    // While it reads, the line the card had last time under the places it holds, in its words,
    // until more rows land than it had.
    const lineLoading =
      pending && remembered?.line !== undefined && shown.length <= remembered.rows
        ? remembered.line
        : undefined;
    // In the room the rows leave, as Recent deployments says it has no earlier ones.
    const restLine =
      lineLoading !== undefined && remembered!.rows > 0
        ? restRow(h, SkeletonText(h, lineLoading)).attr('aria-hidden', 'true')
        : !pending && !clear && shown.length < rows && lines.rest !== undefined
          ? restRow(h, inRoomOf(h, lines.rest, lines.restRoom))
          : null;
    // The line under the list: open errors left out, once every source has answered, or its place
    // while they're read if the card had one last time.
    const moreLine = pending
      ? model.remembered?.more
        ? h.div.class('card-more').attr('aria-hidden', 'true').children(Skeleton(h, 'h-3 w-28'))
        : null
      : more !== undefined && more > 0
        ? h.p
            .class('card-more')
            .children(
              Link(h, errorsHref(app, here), { plain: true }).children(
                more === 1 ? '1 more open error' : `${more} more open errors`,
              ),
            )
        : null;
    return Panel(h, {
      title: 'Needs attention',
      // What it couldn't check, on the title's line: the card is as tall, and its rows as many, as
      // when every read answers. Named once its count is there, so the two land together.
      note:
        pending || lines.unchecked.length === 0
          ? null
          : Unchecked(h, {
              key: 'unchecked',
              props: {
                text: `Couldn't check ${either(lines.unchecked)}`,
                short: `${lines.unchecked.length} not checked`,
              },
            }),
      // A count is a total only once every source has answered; one that failed may hold more.
      count:
        pending || concerns.length === 0
          ? undefined
          : failures.length > 0
            ? `${concerns.length}+`
            : concerns.length,
      flush: true,
      actions: checking
        ? [
            h.span
              .class('attn-checking')
              .attrs({ role: 'status', title: 'Still checking' })
              .children(
                h.span.class('spin inline-flex').children(Icon(h, 'status-in-progress', 's')),
                h.span.class('sr-only').children('Still checking'),
              ),
          ]
        : undefined,
      more: { href: errorsHref(app, here), text: 'Errors', short: 'Errors', label: 'All errors' },
      children: [
        h.div
          .class('attn-body')
          .style({ '--attn-rows': String(rows) })
          .children(
            clear
              ? EmptyState(h, {
                  icon: 'status-positive',
                  tone: 'ok',
                  title: 'Nothing needs attention',
                  children: [
                    h.span
                      .class('attn-clear-line')
                      .attr('data-stale', quiet && stale ? '' : undefined)
                      .children(inRoomOf(h, lines.clear, lines.clearRoom)),
                  ],
                })
              : lineLoading !== undefined && remembered!.rows === 0
                ? // Clear last time: the clear card's shape, its line in last time's words.
                  EmptyLoading(h, { body: lineLoading })
                : h.ul
                    .class('card-list')
                    .attr('aria-busy', pending ? 'true' : undefined)
                    .children(list),
            restLine,
            moreLine,
          ),
      ],
    });
  },
});

/** The line under the rows: what the card found none of. */
const restRow = <M>(h: Html.H<M>, found: View.Input<M>) =>
  h.div
    .key('rest')
    .class('card-note attn-rest')
    .children(
      h.p
        .class('attn-rest-line')
        .children(h.span.class('attn-rest-icon').children(Icon(h, 'status-positive', 's')), found),
    );

/** Whether a note's words are cut short as drawn: by the room it has, or to their short form. */
const MeasureCut = Mount.makeStream('MeasureCut', { args: {} }, (note: HTMLElement) =>
  Stream.callback<boolean>((queue) =>
    Effect.gen(function* () {
      const measure = () => {
        const long = note.querySelector<HTMLElement>('.panel-note-long');
        Queue.offerUnsafe(
          queue,
          long === null || long.getClientRects().length === 0 || long.scrollWidth > long.clientWidth,
        );
      };
      // In the next frame: measuring in the observer's own callback can loop.
      let pending = 0;
      const later = () => {
        if (pending === 0) {
          pending = requestAnimationFrame(() => {
            pending = 0;
            measure();
          });
        }
      };
      measure();
      const observer = new ResizeObserver(later);
      observer.observe(note);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          observer.disconnect();
          cancelAnimationFrame(pending);
        }),
      );
    }),
  ),
);

const UncheckedMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  ClickedNote: {},
  MeasuredNote: { cut: Schema.Boolean },
});

/**
 * What Needs attention couldn't check, on its title's line (`Panel`'s `note`): muted, cut short where
 * it doesn't fit, and "2 not checked" on a phone. Cut short, its whole words show on hover, keyboard
 * focus and a tap (there's no hover on a phone); a screen reader always hears them.
 */
const Unchecked = Html.component({
  name: 'Unchecked',
  props: Schema.Struct({ text: Schema.String, short: Schema.String }),
  model: Schema.Struct({ open: Schema.Boolean, cut: Schema.Boolean }),
  message: UncheckedMessage,
  restore: false,
}).make({
  init: () => ({ open: false, cut: false }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true }),
    RequestedClose: ($) => $.evolve({ open: false }),
    ClickedNote: ($) => ($.model.cut ? $.evolve({ open: !$.model.open }) : $.model),
    MeasuredNote: ($, { cut }) =>
      cut === $.model.cut ? $.model : $.evolve({ cut, open: cut && $.model.open }),
  },
  view: (h, model) => {
    const { text, short } = h.props;
    return Tooltip(h, {
      props: {
        open: model.open,
        disabled: !model.cut,
        // A press opens and closes it, as a tap does on a phone.
        closeOnClick: false,
        side: 'top',
        sideOffset: 6,
        collisionPadding: 8,
      },
      onEmit: {
        RequestedOpen: () => UncheckedMessage.RequestedOpen(),
        RequestedClose: () => UncheckedMessage.RequestedClose(),
      },
      view: (tooltip) =>
        h.span
          .class('panel-note')
          .onMount(MeasureCut().pipe(Mount.map((cut: boolean) => UncheckedMessage.MeasuredNote({ cut }))))
          .children(
            tooltip
              .trigger(
                h.button.class('panel-note-trigger').attrs({
                  type: 'button',
                  'aria-label': text,
                  'data-cut': model.cut ? '' : undefined,
                  // Words drawn whole have nothing more to show: no stop for the keyboard.
                  tabindex: model.cut ? undefined : '-1',
                }),
              )
              .on('click', UncheckedMessage.ClickedNote())
              .children(
                h.span.class('panel-note-long').attr('aria-hidden', 'true').children(text),
                h.span.class('panel-note-short').attr('aria-hidden', 'true').children(short),
              ),
            tooltip
              .positioner(h.div.class('tip-positioner'))
              .children(tooltip.popup(h.div.class('tip').attr('aria-hidden', 'true')).children(text)),
          ),
    });
  },
});

/**
 * A source's place in Needs attention while it's read: a row of its shape and height (its lines'
 * boxes are a row's title and detail lines), so a row that lands in its place moves nothing.
 */
const attnSkeleton = <M>(h: Html.H<M>, key: string) =>
  h.li
    .key(`pending:${key}`)
    .class('attn-row')
    .children(
      Skeleton(h, 'h-7 w-7 rounded-lg'),
      h.span
        .class('grid gap-0.5')
        .children(
          h.span.class('flex h-5 items-center').children(Skeleton(h, 'h-3.5 w-40')),
          h.span.class('flex h-[18px] items-center').children(Skeleton(h, 'h-3 w-64 max-w-full')),
        ),
      Skeleton(h, 'h-3 w-8'),
    );

const concernRow = <M>(h: Html.H<M>, c: Concern) =>
  h.li.key(c.key).children(
    h.a
      .class('attn-row')
      .attrs({ href: c.href, 'data-quiet': c.tone === 'quiet' ? '' : undefined })
      .children(
        h.span
          .class('attn-icon')
          .attr('data-tone', c.tone === 'quiet' ? undefined : c.tone)
          .children(Icon(h, c.icon, 's')),
        h.span.class('grid min-w-0 gap-0.5').children(
          h.span.class('attn-title').children(
            h.span
              .class(c.code ? 'mono truncate' : 'truncate')
              // A quiet row's title names the range its figures are for.
              .attr('data-stale', c.stale && c.badge === undefined ? '' : undefined)
              .children(c.title),
            c.badge === undefined
              ? null
              : Badge(h, c.badge, c.badge === 'Firing' ? 'bad' : undefined).attr(
                  'data-stale',
                  c.stale ? '' : undefined,
                ),
            // Inside the row's link: a plain "—", not a stop of its own.
            c.unread === undefined ? null : h.span.class('attn-unread').children(UnreadCell(h, c.unread)),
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

/** Routes the card lists, busiest first. */
const ROUTES_SHOWN = 8;

/** The rows a stage's Routes listed last time; a first visit holds six. */
const routesMemory = stageMemory('routes', Schema.Finite);

const RememberRoutes = Command.make(
  'RememberRoutes',
  { args: { key: Schema.String, rows: Schema.Finite } },
  ({ key, rows }) => routesMemory.write(key, rows),
);

const RoutesMessage = UiSchema.TaggedEnum({
  ReadRemembered: { rows: Schema.NullOr(Schema.Finite) },
  ChangedRoutes: {},
});

/** The routes with a request in the range, busiest first (a route without one has nothing to say). */
const busiest = <R extends { readonly req: number }>(routes: ReadonlyArray<R>) =>
  routes.filter((r) => r.req > 0).toSorted((a, b) => b.req - a.req);

const TopRoutes = Html.component({
  name: 'TopRoutes',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema }),
  model: Schema.Struct({ remembered: Schema.NullOr(Schema.Finite) }),
  message: RoutesMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    routes: {
      query: GetRoutes,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
      }),
      onChange: () => RoutesMessage.ChangedRoutes(),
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
  init: () => ({ remembered: null }),
  subscriptions: ({ props }) => [
    Subscription.make('remembered', `${props.app}/${props.stage}`, (key) =>
      Stream.fromEffect(Effect.sync(() => RoutesMessage.ReadRemembered({ rows: routesMemory.read(key) }))),
    ),
  ],
  update: {
    ReadRemembered: ($, { rows }) => ($.model.remembered === null ? $.evolve({ remembered: rows }) : $.model),
    ChangedRoutes: ($) => {
      const routes = $.queries.routes;
      if (!AsyncResult.isSuccess(routes)) return $.model;
      const rows = Math.min(ROUTES_SHOWN, busiest(routes.value.value).length);
      return rows === $.model.remembered
        ? $.model
        : $.evolve({ remembered: rows }).run(
            RememberRoutes.make({ key: `${$.props.app}/${$.props.stage}`, rows }).pipe(Command.asNoop),
          );
    },
  },
  view: (h, model) => {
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
      more: { href: metricsHref(app, here, byRoute), text: 'Latency by route', short: 'Latency' },
      children: [
        AsyncResult.match(routes, {
          onInitial: () =>
            // As many rows as it listed last time, or the line saying it had none; six on a first visit.
            model.remembered === 0
              ? EmptyLoading(h)
              : routesTable(
                  h,
                  Array.from({ length: model.remembered ?? 6 }, (_, i) => skeletonRow(h, i)),
                ),
          onFailure: (failure) =>
            // In the room the card took while it was read, so the cards under it stay put.
            FailedRoom(h, model.remembered === 0 ? EMPTY_ROOM : tableRoom(model.remembered ?? 6)).children(
              ErrorState(h, {
                key: 'error',
                props: {
                  title: "Couldn't load the routes",
                  inline: true,
                  waiting: failure.waiting,
                  ...(failureOf(failure) === undefined ? {} : { failure: failureOf(failure)! }),
                },
              }),
            ),
          onSuccess: ({ value }) => {
            const list = busiest(value.value);
            const top = list.slice(0, ROUTES_SHOWN);
            // One number of decimals down the 5xx column, so its figures line up.
            const digits = pctDigits(top.map((r) => r.s5xx / r.req));
            return list.length === 0
              ? EmptyState(h, { icon: 'activity', title: 'No requests in this range' })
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
                          h.span
                            .class('top-route')
                            .children(
                              h.span.class('top-route-method').children(r.method),
                              routePath(h, r.route),
                            ),
                        ),
                      h.td.attr('data-numeric', '').children(fmtNum(r.req)),
                      h.td
                        .class('max-sm:hidden')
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

/**
 * A route's path, cut in its middle when it doesn't fit: its start gives way and its last segment
 * stays whole ("/api/sourc…/refresh"), as the end says what the route does. The cell's title has
 * all of it.
 */
const routePath = <M>(h: Html.H<M>, path: string) => {
  const cut = path.lastIndexOf('/');
  return cut <= 0
    ? h.span.class('top-route-path mono').children(h.span.class('top-route-head').children(path))
    : h.span
        .class('top-route-path mono')
        .children(
          h.span.class('top-route-head').children(path.slice(0, cut)),
          h.span.class('top-route-tail').children(path.slice(cut)),
        );
};

const routesTable = <M, C extends View.Children<M>>(h: Html.H<M>, rows: C) =>
  h.table.class('tbl table-fixed').children(
    h.thead.children(
      h.tr.children(
        h.th.children('Route'),
        // Narrower figures on a phone, and no 5xx (the chart above has it), so a path has room.
        h.th.class('w-24 max-sm:w-[4.5rem]').attr('data-numeric', '').children('Requests'),
        h.th.class('w-20 max-sm:hidden').attr('data-numeric', '').children('5xx'),
        h.th.class('w-20 max-sm:w-[4.5rem]').attr('data-numeric', '').children('p95'),
        h.th.class('w-28 max-sm:hidden').children('Trend'),
      ),
    ),
    h.tbody.children(rows),
  );

/**
 * The room a card's table takes while it's read, px: its head (34) and its rows (37, a sparkline's
 * height; 35 where the trend's column drops out), the last without its hairline.
 */
const tableRoom = (rows: number) => ({ wide: 33 + rows * 37, narrow: 33 + rows * 35 });

/** The room of an empty state with no line under its title (`EmptyLoading`). */
const EMPTY_ROOM = { wide: 140, narrow: 140 };

const skeletonRow = <M>(h: Html.H<M>, i: number) =>
  h.tr
    .key(String(i))
    .attr('aria-busy', 'true')
    .children(
      // A line's height: on a phone, without the sparkline, it's what sets the row's.
      h.td.children(
        h.span
          .class('flex h-[18px] items-center')
          .children(
            Skeleton(h, ['w-3/5', 'w-1/2', 'w-1/4', 'w-2/3', 'w-2/5', 'w-1/3'][i] ?? 'w-1/2').class('h-3.5'),
          ),
      ),
      h.td.children(Skeleton(h, 'ml-auto h-3.5 w-10')),
      h.td.class('max-sm:hidden').children(Skeleton(h, 'ml-auto h-3.5 w-8')),
      h.td.children(Skeleton(h, 'ml-auto h-3.5 w-10')),
      // A sparkline's height, so a row that lands in its place is as tall.
      h.td
        .class('max-sm:hidden')
        .children(h.span.class('flex h-5 items-center').children(Skeleton(h, 'h-3.5 w-[72px]'))),
    );

// ---------------------------------------------------------------------------
// What the stage recorded
// ---------------------------------------------------------------------------

/** `Metrics.count` records a total, `Metrics.value` values to average. */
const isTotal = (m: CustomMetricStats) => (m.unit ?? 'count') === 'count';

/**
 * A card whose read failed stays, saying so: it may well have had rows. It keeps the room it took
 * while it was read, when it held rows then (`rows`).
 */
const failedCard = <M>(
  h: Html.H<M>,
  card: { readonly title: string; readonly description: string },
  rows: number | null,
  result: AsyncResult.AsyncResult<unknown, ApiFailure>,
) => {
  const row = ErrorState(h, {
    key: 'error',
    props: {
      title: `Couldn't load the ${card.title.toLowerCase()}`,
      inline: true,
      waiting: result.waiting,
      ...(failureOf(result) === undefined ? {} : { failure: failureOf(result)! }),
    },
  });
  return Panel(h, {
    ...card,
    flush: true,
    children: [rows === null || rows === 0 ? row : FailedRoom(h, tableRoom(rows)).children(row)],
  });
};

/**
 * The rows a stage's recorded cards (Custom metrics, Rate limits) listed last time, 0 for none (and
 * so no card), kept in this browser by `app/stage`: their next load holds the card at its size.
 */
const recordedMemory = stageMemory(
  'recorded-rows',
  Schema.Struct({ custom: Schema.Finite, limits: Schema.Finite }),
);

const RecordedMessage = UiSchema.TaggedEnum({
  ReadRemembered: { rows: Schema.NullOr(Schema.Finite) },
  Answered: {},
});

/**
 * One recorded card's read: the rows it lists, remembered with its sibling's (`card`), and held
 * while it's read when it had any last time. A first visit holds nothing: most stages record none,
 * and each card closes its column.
 */
const recordedCard = <A>(options: {
  readonly name: string;
  readonly card: 'custom' | 'limits';
  readonly rowsOf: (answer: A) => number;
}) => {
  const Remember = Command.make(
    `Remember${options.name}Rows`,
    { args: { key: Schema.String, rows: Schema.Finite } },
    ({ key, rows }) =>
      recordedMemory.writeAll([
        {
          key,
          shown: (was) => ({ custom: was?.custom ?? 0, limits: was?.limits ?? 0, [options.card]: rows }),
        },
      ]),
  );
  const read = (key: string) => recordedMemory.read(key)?.[options.card] ?? null;
  type Props = { readonly props: { readonly app: string; readonly stage: string } };
  return {
    // Read before the first paint, so a card that had rows is there from the start; and again for
    // each stage shown after.
    init: ({ props }: Props) => ({ remembered: read(`${props.app}/${props.stage}`) }),
    subscriptions: ({ props }: Props) => [
      Subscription.make('remembered', `${props.app}/${props.stage}`, (key) =>
        Stream.fromEffect(Effect.sync(() => RecordedMessage.ReadRemembered({ rows: read(key) }))),
      ),
    ],
    remember: (key: string, answer: A, was: number | null) => {
      const rows = options.rowsOf(answer);
      return rows === was ? undefined : { rows, command: Remember.make({ key, rows }).pipe(Command.asNoop) };
    },
  };
};

/** A recorded card's row while it's read: a name, two figures and, beside them, a trend. */
const recordedRow = <M>(h: Html.H<M>, i: number) =>
  h.tr
    .key(String(i))
    .attr('aria-busy', 'true')
    .children(
      h.td.children(
        h.span
          .class('flex h-[18px] items-center')
          .children(Skeleton(h, ['w-1/2', 'w-2/3', 'w-2/5', 'w-3/5'][i % 4] ?? 'w-1/2').class('h-3.5')),
      ),
      h.td.children(Skeleton(h, 'ml-auto h-3.5 w-10')),
      h.td.children(Skeleton(h, 'ml-auto h-3.5 w-10')),
      h.td
        .class('max-sm:hidden')
        .children(h.span.class('flex h-5 items-center').children(Skeleton(h, 'h-3.5 w-16'))),
    );

const CUSTOM = { title: 'Custom metrics', description: 'Recorded with Metrics.count and Metrics.value' };

const customTable = <M, C extends View.Children<M>>(h: Html.H<M>, rows: C) =>
  h.table
    .class('tbl table-fixed')
    .children(
      h.thead.children(
        h.tr.children(
          h.th.children('Metric'),
          h.th.class('w-28').attr('data-numeric', '').children('Value'),
          h.th.class('w-24').attr('data-numeric', '').children('Recorded'),
          h.th.class('w-28 max-sm:hidden').children('Trend'),
        ),
      ),
      h.tbody.children(rows),
    );

const customCard = recordedCard({
  name: 'Custom',
  card: 'custom',
  rowsOf: (answer: { readonly value: { readonly metrics: ReadonlyArray<unknown> } }) =>
    answer.value.metrics.length,
});

/** What the stage records with `Metrics.count` and `Metrics.value`; held while it's read as it was last time. */
const CustomMetrics = Html.component({
  name: 'CustomMetrics',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema }),
  model: Schema.Struct({ remembered: Schema.NullOr(Schema.Finite) }),
  message: RecordedMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    custom: {
      query: GetCustomMetrics,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
      }),
      onChange: () => RecordedMessage.Answered(),
    },
  },
}).make({
  init: customCard.init,
  subscriptions: customCard.subscriptions,
  update: {
    ReadRemembered: ($, { rows }) => (rows === $.model.remembered ? $.model : $.evolve({ remembered: rows })),
    Answered: ($) => {
      const custom = $.queries.custom;
      if (!AsyncResult.isSuccess(custom)) return $.model;
      const next = customCard.remember(`${$.props.app}/${$.props.stage}`, custom.value, $.model.remembered);
      return next === undefined ? $.model : $.evolve({ remembered: next.rows }).run(next.command);
    },
  },
  view: (h, model) => {
    const { app, time, stage } = h.props;
    const here = { time, stage };
    const custom = h.queries.custom;
    if (AsyncResult.isInitial(custom)) {
      return (model.remembered ?? 0) === 0
        ? h.div.class('contents')
        : Panel(h, {
            ...CUSTOM,
            flush: true,
            children: [
              customTable(
                h,
                Array.from({ length: model.remembered! }, (_, i) => recordedRow(h, i)),
              ),
            ],
          });
    }
    if (!AsyncResult.isSuccess(custom)) return failedCard(h, CUSTOM, model.remembered, custom);
    const c = custom.value;
    // Trends end on the last bucket that's over.
    const metrics = c.value.metrics.map((m) => ({
      ...m,
      points: settled(
        m.points,
        m.points.map((p) => Date.parse(p.ts)),
        QUERY_RESOLUTION_MS[c.value.res],
        c.at,
      ),
    }));
    if (metrics.length === 0) return h.div.class('contents');
    return Panel(h, {
      ...CUSTOM,
      flush: true,
      dimmed: custom.waiting,
      children: [
        customTable(
          h,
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
      ],
    });
  },
});

const LIMITS = { title: 'Rate limits', description: 'Checks by limit' };

const limitsTable = <M, C extends View.Children<M>>(h: Html.H<M>, rows: C) =>
  h.table.class('tbl table-fixed').children(
    h.thead.children(
      h.tr.children(
        // The narrower column's card: its figures take what they need, so a limit's name has room.
        h.th.children('Limit'),
        h.th.class('w-20').attr('data-numeric', '').children('Allowed'),
        h.th.class('w-28').attr('data-numeric', '').children('Denied'),
        h.th.class('w-24 max-sm:hidden').children('Trend'),
      ),
    ),
    h.tbody.children(rows),
  );

const limitsCard = recordedCard({
  name: 'Limits',
  card: 'limits',
  rowsOf: (answer: { readonly value: { readonly limits: ReadonlyArray<unknown> } }) =>
    answer.value.limits.length,
});

/** The stage's rate limits, checked and denied; like Custom metrics, it closes its column. */
const RateLimits = Html.component({
  name: 'RateLimits',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema }),
  model: Schema.Struct({ remembered: Schema.NullOr(Schema.Finite) }),
  message: RecordedMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    limits: {
      query: GetLimits,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
      }),
      onChange: () => RecordedMessage.Answered(),
    },
  },
}).make({
  init: limitsCard.init,
  subscriptions: limitsCard.subscriptions,
  update: {
    ReadRemembered: ($, { rows }) => (rows === $.model.remembered ? $.model : $.evolve({ remembered: rows })),
    Answered: ($) => {
      const limits = $.queries.limits;
      if (!AsyncResult.isSuccess(limits)) return $.model;
      const next = limitsCard.remember(`${$.props.app}/${$.props.stage}`, limits.value, $.model.remembered);
      return next === undefined ? $.model : $.evolve({ remembered: next.rows }).run(next.command);
    },
  },
  view: (h, model) => {
    const { app, time, stage } = h.props;
    const here = { time, stage };
    const limits = h.queries.limits;
    if (AsyncResult.isInitial(limits)) {
      return (model.remembered ?? 0) === 0
        ? h.div.class('contents')
        : Panel(h, {
            ...LIMITS,
            flush: true,
            children: [
              limitsTable(
                h,
                Array.from({ length: model.remembered! }, (_, i) => recordedRow(h, i)),
              ),
            ],
          });
    }
    if (!AsyncResult.isSuccess(limits)) return failedCard(h, LIMITS, model.remembered, limits);
    const l = limits.value;
    const checked = l.value.limits.map((x) => ({
      ...x,
      points: settled(
        x.points,
        x.points.map((p) => Date.parse(p.ts)),
        QUERY_RESOLUTION_MS[l.value.res],
        l.at,
      ),
    }));
    if (checked.length === 0) return h.div.class('contents');
    return Panel(h, {
      ...LIMITS,
      flush: true,
      dimmed: limits.waiting,
      children: [
        limitsTable(
          h,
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
                    ? h.span.class('t-secondary').children(` · ${fmtPct(x.denied / (x.allowed + x.denied))}`)
                    : null,
                ),
              h.td.class('max-sm:hidden').children(
                Sparkline(
                  h,
                  x.points.map((p) => p.denied),
                  { width: 64, color: 'var(--warn-edge)' },
                ),
              ),
            );
          }),
        ),
      ],
    });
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

/** What the card says with no other stage to list. */
const NO_STAGES = 'No previews. Each pull request deploys one of its own.';

/** The stages a stage's card listed last time; a first visit holds one (or the line saying none). */
const stagesMemory = stageMemory('other-stages', Schema.Finite);

const RememberStages = Command.make(
  'RememberStages',
  { args: { key: Schema.String, rows: Schema.Finite } },
  ({ key, rows }) => stagesMemory.write(key, rows),
);

const StagesMessage = UiSchema.TaggedEnum({
  ReadRemembered: { rows: Schema.NullOr(Schema.Finite) },
  ChangedSummary: {},
});

/** The app's stages the card lists: on prod its previews, on another stage the rest, prod first. */
const othersOf = (summary: AppSummary, stage: string) =>
  prodFirst(
    summary.stages.filter(
      (s) => s.stage !== stage && s.status !== 'destroyed' && (stage !== 'prod' || s.preview),
    ),
  );

const OtherStages = Html.component({
  name: 'OtherStages',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema }),
  model: Schema.Struct({ remembered: Schema.NullOr(Schema.Finite) }),
  message: StagesMessage,
  queries: {
    summary: {
      query: GetAppSummary,
      args: ({ props }) => ({ app: props.app }),
      onChange: () => StagesMessage.ChangedSummary(),
    },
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
  init: () => ({ remembered: null }),
  subscriptions: ({ props }) => [
    Subscription.make('remembered', `${props.app}/${props.stage}`, (key) =>
      Stream.fromEffect(Effect.sync(() => StagesMessage.ReadRemembered({ rows: stagesMemory.read(key) }))),
    ),
  ],
  update: {
    ReadRemembered: ($, { rows }) => ($.model.remembered === null ? $.evolve({ remembered: rows }) : $.model),
    ChangedSummary: ($) => {
      const summary = $.queries.summary;
      if (!AsyncResult.isSuccess(summary)) return $.model;
      const rows = othersOf(summary.value, $.props.stage).length;
      return rows === $.model.remembered
        ? $.model
        : $.evolve({ remembered: rows }).run(
            RememberStages.make({ key: `${$.props.app}/${$.props.stage}`, rows }).pipe(Command.asNoop),
          );
    },
  },
  view: (h, model) => {
    const { app, stage, time } = h.props;
    const here = { time, stage };
    const prod = stage === 'prod';
    const title = prod ? 'Previews' : 'Other stages';
    const summary = h.queries.summary;
    const all = { href: pageHref(app, 'Deployments', here), text: 'All stages', label: 'All stages' };
    if (!AsyncResult.isSuccess(summary)) {
      return Panel(h, {
        title,
        flush: true,
        more: all,
        children: [
          // Rows of a stage's boxes, as many as it listed last time, or the line saying there were
          // none, in its words so it wraps as it will.
          model.remembered === 0
            ? h.p.class('card-note stage-none').attr('aria-busy', 'true').children(SkeletonText(h, NO_STAGES))
            : h.ul
                .class('card-list')
                .attr('aria-busy', 'true')
                .children(
                  Array.from({ length: model.remembered ?? 1 }, (_, i) =>
                    h.li
                      .key(String(i))
                      .children(
                        h.div
                          .class('stage-card')
                          .children(
                            Skeleton(h, 'h-7 w-7 rounded-lg'),
                            h.span
                              .class('grid gap-0.5')
                              .children(
                                h.span.class('flex h-5 items-center').children(Skeleton(h, 'h-3.5 w-24')),
                                h.span
                                  .class('flex h-4 items-center')
                                  .children(Skeleton(h, 'h-3 w-56 max-w-full')),
                              ),
                            Skeleton(h, 'h-2 w-2 rounded-full'),
                          ),
                      ),
                  ),
                ),
        ],
      });
    }
    const lives = new Map(
      h.queries.lives.flatMap((entry) =>
        AsyncResult.isSuccess(entry.result) ? [[entry.args.id, entry.result.value] as const] : [],
      ),
    );
    const others = othersOf(summary.value, stage);
    return Panel(h, {
      title,
      count: others.length === 0 ? undefined : others.length,
      flush: true,
      more: all,
      children: [
        others.length === 0
          ? h.p.class('card-note stage-none').children(NO_STAGES)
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

/** The Speed card's list, px: a row per core vital (`.speed-row`, 40) with a hairline between. */
const SPEED_PX = CORE_VITALS.length * 41 - 1;

const Speed = Html.component({
  name: 'Speed',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    /** Its parts say the stage measures browsers: until then it holds its place, unread. */
    measured: Schema.Boolean,
  }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    vitals: {
      query: GetVitals,
      args: ({ props, reads }) =>
        props.measured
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
          ? ErrorState(h, {
              key: 'error',
              props: {
                title: "Couldn't load the vitals",
                inline: true,
                // Its three rows' room.
                height: SPEED_PX,
                waiting: result.waiting,
                ...(failureOf(result) === undefined ? {} : { failure: failureOf(result)! }),
              },
            })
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

/**
 * One thing the stage declares, as the card shows it (and as this browser remembers it): its page
 * and icon follow from its part and kind.
 */
const Resource = Schema.Struct({
  key: Schema.String,
  feature: Schema.Literals(STAGE_FEATURES),
  name: Schema.String,
  /** The name is the config's (a store, a queue): in code type. */
  code: Schema.Boolean,
  /** "storage", "queue"; empty for a part named by the summary alone. */
  kind: Schema.String,
  value: Schema.optional(Schema.String),
});
type Resource = typeof Resource.Type;

/** What the card showed: the stage's parts, the resources listed, and how many it declares. */
const Declared = Schema.Struct({
  features: Schema.Array(Schema.Literals(STAGE_FEATURES)),
  shown: Schema.Array(Resource),
  total: Schema.Finite,
});
type Declared = typeof Declared.Type;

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

/** Kinds whose icon isn't their part's: a job's event or cron. */
const KIND_ICON: Partial<Record<string, IconName>> = { event: 'pulse', cron: 'calendar' };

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

/** A resource's page: a flag's own, else its part's. */
const resourceHref = (app: AppName, here: Here, r: Resource) =>
  r.kind === 'flag' ? flagHref(app, here, r.name) : pageHref(app, FEATURE_PAGE[r.feature], here);

/** Resources the card lists before it says how many more the config declares. */
const RESOURCES_SHOWN = 16;

/** Each thing the live manifest declares, by the name the config gives it. */
const resourcesOf = (m: ResolvedManifest): Resource[] => [
  ...(m.db ? [{ key: 'db', feature: 'db' as const, name: 'Database', code: false, kind: 'table' }] : []),
  ...m.storage.map((name) => ({
    key: `storage:${name}`,
    feature: 'storage' as const,
    name,
    code: true,
    kind: 'storage',
    value: m.storageOptions[name]?.public ? 'public' : undefined,
  })),
  ...Object.keys(m.queues).map((name) => ({
    key: `queue:${name}`,
    feature: 'jobs' as const,
    name,
    code: true,
    kind: 'queue',
  })),
  ...m.events.map((name) => ({
    key: `event:${name}`,
    feature: 'jobs' as const,
    name,
    code: true,
    kind: 'event',
  })),
  ...Object.entries(m.crons).map(([name, c]) => ({
    key: `cron:${name}`,
    feature: 'jobs' as const,
    name,
    code: true,
    kind: 'cron',
    value: c.schedule,
  })),
  ...(m.email === undefined
    ? []
    : [
        {
          key: 'email',
          feature: 'email' as const,
          name: m.email.name ?? 'Email',
          code: false,
          kind: 'email',
          value: `${fmtNum(m.email.dailyLimit)} a day`,
        },
      ]),
  ...(m.realtime === undefined
    ? []
    : [
        {
          key: 'realtime',
          feature: 'realtime' as const,
          name: 'Realtime',
          code: false,
          kind: 'channels',
          value: m.realtime.channels.join(', '),
        },
      ]),
  ...(m.analytics === undefined
    ? []
    : [
        {
          key: 'analytics',
          feature: 'analytics' as const,
          name: 'Analytics',
          code: false,
          kind: 'browser',
          value: m.analytics.replay > 0 ? `replay ${fmtPct(m.analytics.replay)}` : undefined,
        },
      ]),
  ...Object.keys(m.flags).map((name) => ({
    key: `flag:${name}`,
    feature: 'flags' as const,
    name,
    code: true,
    kind: 'flag',
  })),
];

const resourcesMemory = stageMemory('resources', Declared);

const RememberResources = Command.make(
  'RememberResources',
  { args: { key: Schema.String, declared: Declared } },
  ({ key, declared }) => resourcesMemory.write(key, declared),
);

const ResourcesMessage = UiSchema.TaggedEnum({
  ReadRemembered: { declared: Schema.NullOr(Declared) },
  /** The summary or the live deployment answered: once both have, what's shown is remembered. */
  ChangedRead: {},
});

interface ResourcesReads {
  readonly summary: AsyncResult.AsyncResult<AppSummary, ApiFailure>;
  readonly live: AsyncResult.AsyncResult<DeploymentRecord, ApiFailure>;
}

/** The stage's live deployment couldn't be read: what it declares is unknown, not the summary's parts. */
const liveUnread = (stage: string, q: ResourcesReads) =>
  AsyncResult.isSuccess(q.summary) &&
  q.summary.value.stages.find((s) => s.stage === stage)?.currentDeployment !== undefined &&
  AsyncResult.isFailure(q.live) &&
  !AsyncResult.isSuccess(q.live);

/**
 * What the stage declares, once it's known: from the live manifest, which names each resource;
 * without one, the summary's parts. Undefined while either is read, or when the live deployment
 * couldn't be (`liveUnread`); null when nothing is live.
 */
const declaredOf = (stage: string, q: ResourcesReads): Declared | null | undefined => {
  if (!AsyncResult.isSuccess(q.summary)) return undefined;
  const current = q.summary.value.stages.find((s) => s.stage === stage);
  if (current?.currentDeployment !== undefined && !AsyncResult.isSuccess(q.live)) return undefined;
  const live = AsyncResult.isSuccess(q.live) ? q.live.value : undefined;
  const features = featuresOf(q.summary.value, live, stage);
  if (features === undefined) return null;
  const all =
    live?.manifest === undefined
      ? features.map((f): Resource => ({ key: f, feature: f, name: FEATURE_LABEL[f], code: false, kind: '' }))
      : resourcesOf(live.manifest);
  return { features, shown: all.slice(0, RESOURCES_SHOWN), total: all.length };
};

/**
 * The stage's parts before its live manifest is read: the summary's, else the apps list's (prod's,
 * usually in already from the navigation).
 */
const partsKnown = (
  app: AppName,
  stage: string,
  q: ResourcesReads & { readonly listed: AsyncResult.AsyncResult<ReadonlyArray<AppSummary>, ApiFailure> },
) =>
  AsyncResult.isSuccess(q.summary)
    ? featuresOf(q.summary.value, undefined, stage)
    : AsyncResult.isSuccess(q.listed)
      ? q.listed.value.find((a) => a.app.name === app)?.features?.[stage]
      : undefined;

/**
 * Resources like a stage's, in the card's order, whose shapes its chips hold while they're read: as
 * many as a stage commonly declares of each part (`common`: what a stage whose parts aren't known yet
 * most likely has), so the chips wrap to the lines the stage's own will.
 */
const RESOURCES_LIKE: ReadonlyArray<Resource & { readonly common: boolean }> = [
  { key: 'db', feature: 'db', name: 'Database', code: false, kind: 'table', common: true },
  { key: 'storage', feature: 'storage', name: 'uploads', code: true, kind: 'storage', common: true },
  { key: 'queue', feature: 'jobs', name: 'refresh', code: true, kind: 'queue', common: true },
  { key: 'event', feature: 'jobs', name: 'item.saved', code: true, kind: 'event', common: true },
  { key: 'cron', feature: 'jobs', name: 'digest', code: true, kind: 'cron', common: true },
  { key: 'email', feature: 'email', name: 'Email', code: false, kind: 'email', common: false },
  { key: 'realtime', feature: 'realtime', name: 'Realtime', code: false, kind: 'channels', common: false },
  { key: 'analytics', feature: 'analytics', name: 'Analytics', code: false, kind: 'browser', common: true },
  { key: 'flag:1', feature: 'flags', name: 'new-search', code: true, kind: 'flag', common: true },
  { key: 'flag:2', feature: 'flags', name: 'digest-preview', code: true, kind: 'flag', common: true },
  { key: 'flag:3', feature: 'flags', name: 'ranking', code: true, kind: 'flag', common: true },
];

/**
 * What `plat.config.ts` declares, and how to add the rest. Until the live manifest is read, the
 * chips this browser showed last time hold their places, faded (chips of a common shape on a first
 * visit): the summary's parts alone would show a chip a part ("Jobs"), then swap it for the queues
 * and crons the manifest names.
 */
const Resources = Html.component({
  name: 'Resources',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema }),
  model: Schema.Struct({ remembered: Schema.NullOr(Declared) }),
  message: ResourcesMessage,
  queries: {
    summary: {
      query: GetAppSummary,
      args: ({ props }) => ({ app: props.app }),
      onChange: () => ResourcesMessage.ChangedRead(),
    },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => {
        if (!AsyncResult.isSuccess(queries.summary)) return undefined;
        const id = queries.summary.value.stages.find((s) => s.stage === props.stage)?.currentDeployment;
        return id === undefined ? undefined : { id };
      },
      onChange: () => ResourcesMessage.ChangedRead(),
    },
    // The live strip's read (the same args, one request): when it has the live deployment, the strip
    // shows it whatever its own read did, and a failure of that read is this card's to say.
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
    // The navigation's read, often in before the summary: it has prod's parts.
    listed: { query: ListApps, args: () => ({}) },
  },
}).make({
  init: () => ({ remembered: null }),
  // What this browser showed of the stage's resources, read once as it mounts.
  subscriptions: ({ props }) => [
    Subscription.make('remembered', `${props.app}/${props.stage}`, (key) =>
      Stream.fromEffect(
        Effect.sync(() => ResourcesMessage.ReadRemembered({ declared: resourcesMemory.read(key) })),
      ),
    ),
  ],
  update: {
    ReadRemembered: ($, { declared }) =>
      $.model.remembered === null ? $.evolve({ remembered: declared }) : $.model,
    ChangedRead: ($) => {
      const declared = declaredOf($.props.stage, $.queries);
      return declared === undefined ||
        declared === null ||
        JSON.stringify(declared) === JSON.stringify($.model.remembered)
        ? $.model
        : $.evolve({ remembered: declared }).run(
            RememberResources.make({ key: `${$.props.app}/${$.props.stage}`, declared }).pipe(Command.asNoop),
          );
    },
  },
  view: (h, model) => {
    const { app, stage, time } = h.props;
    const here = { time, stage };
    const title = 'Resources';
    const declared = declaredOf(stage, h.queries);
    if (declared === null) {
      return Panel(h, {
        title,
        children: [h.p.class('t-secondary').children(`Nothing is live on ${stage} yet.`)],
      });
    }
    // The live deployment couldn't be read: the summary's parts would count kinds where the card
    // counts resources, so it keeps its frame, as it stood while it was read, with the failure on top.
    // When the strip couldn't show the live deployment either, it says so with Retry; this frame is quiet.
    if (liveUnread(stage, h.queries)) {
      const liveId = AsyncResult.isSuccess(h.queries.summary)
        ? h.queries.summary.value.stages.find((s) => s.stage === stage)?.currentDeployment
        : undefined;
      const stripShows =
        AsyncResult.isSuccess(h.queries.deployments) &&
        h.queries.deployments.value.some((d) => d.id === liveId);
      const failure = failureOf(h.queries.live);
      return Panel(h, {
        title,
        count: '—',
        children: [
          HeldRoom(
            h,
            model.remembered === null
              ? resourcesLoading(h, partsKnown(app, stage, h.queries))
              : resourceList(h, { app, here, shown: model.remembered }),
            stripShows
              ? [
                  ErrorState(h, {
                    key: 'error',
                    props: {
                      title: "Couldn't load the resources",
                      inline: true,
                      flush: true,
                      waiting: h.queries.live.waiting,
                      ...(failure === undefined ? {} : { failure }),
                    },
                  }),
                ]
              : [],
          ),
        ],
      });
    }
    const shown = declared ?? model.remembered;
    if (shown === null)
      return Panel(h, { title, children: resourcesLoading(h, partsKnown(app, stage, h.queries)) });
    return Panel(h, {
      title,
      count: shown.total === 0 ? undefined : shown.total,
      // What this browser showed last time, while the live deployment is read.
      dimmed: declared === undefined,
      children: resourceList(h, { app, here, shown }),
    });
  },
});

/**
 * The chips while the live deployment is read on a first visit, in the shapes of resources like the
 * stage's (`RESOURCES_LIKE`, of its parts when they're known), and the line saying what isn't declared.
 */
const resourcesLoading = <M>(h: Html.H<M>, parts: ReadonlyArray<StageFeature> | undefined) => {
  const like = RESOURCES_LIKE.filter((r) => (parts === undefined ? r.common : parts.includes(r.feature)));
  const missing: ReadonlyArray<StageFeature> =
    parts === undefined ? ['email', 'realtime'] : STAGE_FEATURES.filter((f) => !parts.includes(f));
  return [
    h.ul
      .class('res-chips')
      .attrs({ 'aria-busy': 'true', 'aria-label': 'Resources' })
      .children(
        like.map((r) =>
          h.li.key(r.key).children(
            h.span
              .class('res-chip')
              .attr('data-held', '')
              .children(
                Skeleton(h, 'h-3 w-3 rounded-sm'),
                h.span
                  .class(r.code ? 'res-chip-name mono' : 'res-chip-name')
                  .children(SkeletonText(h, r.name)),
                // Its kind ("storage", "queue"), quieter after the name.
                h.span.class('res-chip-kind opacity-60').children(SkeletonText(h, r.kind)),
              ),
          ),
        ),
      ),
    missing.length === 0
      ? null
      : h.p
          .class('res-note')
          .attr('aria-hidden', 'true')
          .children(SkeletonText(h, `Not declared: ${missing.map((f) => FEATURE_LABEL[f]).join(', ')}`)),
  ];
};

/** The stage's resources as chips, each to its page, and the lines under them: how many more, and the parts not declared. */
const resourceList = <M>(
  h: Html.H<M>,
  options: { readonly app: AppName; readonly here: Here; readonly shown: Declared },
) => {
  const { app, here, shown } = options;
  const missing = STAGE_FEATURES.filter((f) => !shown.features.includes(f));
  const more = shown.total - shown.shown.length;
  return [
    shown.total === 0
      ? h.p.class('t-secondary').children('The live deployment declares no resources.')
      : h.ul.class('res-chips').children(
          shown.shown.map((r) =>
            h.li.key(r.key).children(
              h.a
                .class('res-chip')
                .attrs({
                  href: resourceHref(app, here, r),
                  title: [r.kind, r.value].filter((part) => part !== undefined && part !== '').join(' · '),
                })
                .children(
                  Icon(h, KIND_ICON[r.kind] ?? FEATURE_ICON[r.feature], 's'),
                  h.span.class(r.code ? 'res-chip-name mono' : 'res-chip-name').children(r.name),
                  r.kind === '' ? null : h.span.class('res-chip-kind').children(r.kind),
                ),
            ),
          ),
        ),
    more > 0 ? h.p.class('res-note').children(`${more} more in plat.config.ts`) : null,
    // Each part's page says how to declare it.
    missing.length === 0
      ? null
      : h.p.class('res-note').children(
          'Not declared: ',
          missing.flatMap((f, i) => [
            i === 0 ? null : ', ',
            Link(h, pageHref(app, FEATURE_PAGE[f], here), { plain: true })
              .key(f)
              .attr('title', NAV_ITEMS.find((item) => item.feature === f)?.absent?.replaceAll('`', ''))
              .children(FEATURE_LABEL[f]),
          ]),
        ),
  ];
};

// ---------------------------------------------------------------------------
// Recent deployments
// ---------------------------------------------------------------------------

/** Deployments the card lists; on a wide screen it holds as many rows whatever it has (`.recent-body`). */
const RECENT_SHOWN = 3;

/** The deployments a stage's card listed last time; a first visit holds RECENT_SHOWN. */
const recentMemory = stageMemory('recent-deployments', Schema.Finite);

const RememberRecent = Command.make(
  'RememberRecent',
  { args: { key: Schema.String, rows: Schema.Finite } },
  ({ key, rows }) => recentMemory.write(key, rows),
);

const RecentMessage = UiSchema.TaggedEnum({
  ReadRemembered: { rows: Schema.NullOr(Schema.Finite) },
  ChangedList: {},
});

const RecentDeployments = Html.component({
  name: 'RecentDeployments',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema }),
  model: Schema.Struct({ remembered: Schema.NullOr(Schema.Finite) }),
  message: RecentMessage,
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.app }) },
    deployments: {
      query: ListDeployments,
      args: ({ props }) => ({ app: props.app, stage: props.stage }),
      onChange: () => RecentMessage.ChangedList(),
    },
  },
}).make({
  init: () => ({ remembered: null }),
  subscriptions: ({ props }) => [
    Subscription.make('remembered', `${props.app}/${props.stage}`, (key) =>
      Stream.fromEffect(Effect.sync(() => RecentMessage.ReadRemembered({ rows: recentMemory.read(key) }))),
    ),
  ],
  update: {
    ReadRemembered: ($, { rows }) => ($.model.remembered === null ? $.evolve({ remembered: rows }) : $.model),
    ChangedList: ($) => {
      const { app, stage } = $.props;
      const list = $.queries.deployments;
      if (!AsyncResult.isSuccess(list)) return $.model;
      const rows = Math.min(RECENT_SHOWN, list.value.length);
      // The whole count, for the Deployments page's first visit: the rows its stage's card will hold.
      const noted = NoteListed.make({ app, stage, rows: list.value.length }).pipe(Command.asNoop);
      return rows === $.model.remembered
        ? $.run(noted)
        : $.evolve({ remembered: rows }).run(
            RememberRecent.make({ key: `${app}/${stage}`, rows }).pipe(Command.asNoop),
            noted,
          );
    },
  },
  view: (h, model) => {
    const { app, stage, time } = h.props;
    const here = { time, stage };
    const list = h.queries.deployments;
    const live = AsyncResult.isSuccess(h.queries.summary)
      ? h.queries.summary.value.stages.find((s) => s.stage === stage)?.currentDeployment
      : undefined;
    return Panel(h, {
      title: 'Recent deployments',
      flush: true,
      more: { href: pageHref(app, 'Deployments', here), text: 'All', label: 'All deployments' },
      children: [
        h.div.class('recent-body').children(
          AsyncResult.isInitial(list)
            ? recentLoading(h, stage, model.remembered ?? RECENT_SHOWN)
            : !AsyncResult.isSuccess(list)
              ? ErrorState(h, {
                  key: 'error',
                  props: {
                    title: "Couldn't load the deployments",
                    inline: true,
                    height: recentRoom(model.remembered ?? RECENT_SHOWN),
                    waiting: list.waiting,
                    ...(failureOf(list) === undefined ? {} : { failure: failureOf(list)! }),
                  },
                })
              : list.value.length === 0
                ? h.p.class('card-note').children(noDeployments(stage))
                : [
                    h.ul.class('card-list').children(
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
                                      .children(
                                        d.message?.split('\n')[0] ?? `Deployment ${deploymentName(d)}`,
                                      ),
                                    d.id === live ? Badge(h, 'Current') : null,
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
                    // Fewer than the card lists: the room left says the list is the stage's whole history.
                    list.value.length < RECENT_SHOWN ? h.p.class('card-note').children(NO_EARLIER) : null,
                  ],
        ),
      ],
    });
  },
});

const noDeployments = (stage: string) => `No deployments to ${stage} yet.`;

const NO_EARLIER = 'No earlier deployments.';

/**
 * The room the list takes while it's read (`recentLoading`), px: its rows (58) with a hairline
 * between, and under fewer than it lists the line that says so (48); or that line alone.
 */
const recentRoom = (rows: number) => (rows === 0 ? 48 : rows * 59 - 1 + (rows < RECENT_SHOWN ? 48 : 0));

/**
 * The card while its list is read: as many rows as it listed last time, and the line under them
 * when it had fewer than it lists (or the line saying it had none), in its words.
 */
const recentLoading = <M>(h: Html.H<M>, stage: string, rows: number) =>
  rows === 0
    ? h.p
        .class('card-note')
        .attr('aria-busy', 'true')
        .children(SkeletonText(h, noDeployments(stage)))
    : [
        h.ul
          .class('card-list')
          .attr('aria-busy', 'true')
          .children(
            Array.from({ length: rows }, (_, i) =>
              h.li
                .key(String(i))
                .class('recent-row')
                .children(
                  Skeleton(h, 'h-2 w-2 rounded-full'),
                  // A row's two lines' boxes, so the row that lands is as tall.
                  h.span
                    .class('grid gap-0.5')
                    .children(
                      h.span.class('flex h-5 items-center').children(Skeleton(h, 'h-3.5 w-48 max-w-full')),
                      h.span.class('flex h-4 items-center').children(Skeleton(h, 'h-3 w-32')),
                    ),
                  Skeleton(h, 'h-3 w-6'),
                ),
            ),
          ),
        rows < RECENT_SHOWN
          ? h.p.class('card-note').attr('aria-busy', 'true').children(SkeletonText(h, NO_EARLIER))
          : null,
      ];
