/**
 * The console's routes. Page state lives in the URL (time, stage, filters,
 * queries), validated per route; `retainSearchParams` keeps the time window
 * and the stage on every link, so moving between pages keeps what you're
 * looking at. Pages load on demand.
 */
import {
  AnalyticsFilters,
  AnalyticsStep,
  FunnelWithin,
  LogFilters,
  MetricsView,
  RetentionPeriod,
  SeriesQuery,
  SessionFilters,
  TraceFilters,
  VITALS,
} from '@ericminassian/platform-core';
import {
  createBrowserHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  type RouterHistory,
  lazyRouteComponent,
  Outlet,
  retainSearchParams,
} from '@tanstack/react-router';
import { Schema } from 'effect';
import { Shell } from './components/shell/shell.tsx';
import { alertRulesAtom, deploymentAtom, deploymentsAtom, meAtom, orgAtom, orgsAtom } from './data/atoms.ts';
import { overviewReads } from './data/overview.ts';
import { prefetch, prefetchApp, type RouterContext } from './data/prefetch.ts';
import { RETENTION_SPANS } from './lib/analytics.ts';
import { searchSchema } from './lib/search.ts';
import { type AtLeast, type TimeSearch, validateTimeSearch } from './lib/time.ts';
import { NotFoundPage } from './pages/not-found.tsx';
import { RouteError } from './pages/route-error.tsx';

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
  interface StaticDataRouteOption {
    /** The page reads the time window: the top bar shows the time picker. */
    readonly time?: boolean;
    /** Its name in the top bar's breadcrumb. */
    readonly title?: string;
    /** The page fills the panel's height and scrolls inside its own parts, like a log list. */
    readonly fill?: boolean;
    /**
     * A page whose search picks a view of its own (Events' tabs): the view's name for the tab's
     * title, and the least span it reads, which the time picker then shows when the range is shorter.
     */
    readonly view?: (
      search: Record<string, unknown>,
    ) => { readonly title: string; readonly atLeast?: AtLeast } | undefined;
    /** A page about one thing of a list: the list's page, in the breadcrumb before it. */
    readonly parent?: {
      readonly title: string;
      readonly to:
        | '/apps/$app/deployments'
        | '/apps/$app/traces'
        | '/apps/$app/sessions'
        | '/apps/$app/flags'
        | '/orgs';
    };
  }
}

// A page declares its component's return type: inferred, it would make the router's type depend on
// the page, whose route hooks read the router's type, and type-aware lint would see them as `any`.
const page = <K extends string>(load: () => Promise<Record<K, React.ComponentType>>, name: K) =>
  lazyRouteComponent(load, name);

// A path nothing matches gets the console's frame around the message (the shell route is pathless).
const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: Outlet,
  notFoundComponent: NotFoundPage,
});

/** The stage an app page shows, from its search (prod by default, as `useStage`). */
const stageOf = (search: object): string => {
  const stage = (search as { readonly stage?: unknown }).stage;
  return typeof stage === 'string' && stage ? stage : 'prod';
};

export const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  // `denied`: the GitHub login the server turned away (not a member); a number when it's all digits.
  validateSearch: searchSchema({
    redirect: Schema.String,
    denied: Schema.Union([Schema.String, Schema.Finite]),
  }),
  component: page(() => import('./pages/login.tsx'), 'LoginPage'),
});

const shellRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'shell',
  component: Shell,
  validateSearch: validateTimeSearch,
  search: { middlewares: [retainSearchParams(['range', 'from', 'to'])] },
});

export const appsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/',
  staticData: { title: 'Apps' },
  // `org`: the one org whose apps are listed.
  validateSearch: searchSchema({ org: Schema.String }),
  component: page(() => import('./pages/apps.tsx'), 'AppsPage'),
});

const orgsRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/orgs',
  staticData: { title: 'Orgs' },
  loader: ({ context }) => prefetch(context.registry, [orgsAtom]),
  component: page(() => import('./pages/orgs.tsx'), 'OrgsPage'),
});

export const orgRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/orgs/$org',
  staticData: { title: 'Org', parent: { title: 'Orgs', to: '/orgs' } },
  // Whether you own it decides what the page offers, so the session is read beside the org.
  loader: ({ context, params }) => prefetch(context.registry, [orgAtom(params.org), meAtom]),
  component: page(() => import('./pages/org.tsx'), 'OrgPage'),
});

const platformRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/platform',
  staticData: { title: 'Platform' },
  component: page(() => import('./pages/platform.tsx'), 'PlatformPage'),
});

export const appRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: '/apps/$app',
  validateSearch: searchSchema({ stage: Schema.String }),
  search: { middlewares: [retainSearchParams<TimeSearch & { stage?: string | undefined }>(['stage'])] },
  // Every app page reads these (the layout, the sidebar and the charts' deployment markers).
  loader: ({ context, params: { app }, location }) => {
    const stage = stageOf(location.search);
    prefetchApp(context.registry, app, stage);
    prefetch(context.registry, [deploymentsAtom({ app, stage }), alertRulesAtom({ app, stage })]);
  },
  component: page(() => import('./pages/app/layout.tsx'), 'AppLayout'),
  notFoundComponent: page(() => import('./pages/app/layout.tsx'), 'AppPageNotFound'),
});

const child = <P extends string>(
  path: P,
  title: string,
  component: ReturnType<typeof page>,
  options: { time?: boolean } = {},
) =>
  createRoute({
    getParentRoute: () => appRoute,
    path,
    staticData: { title, ...(options.time ? { time: true } : {}) },
    component,
  });

export const overviewRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/',
  staticData: { title: 'Overview', time: true },
  loader: ({ context, params: { app }, location }) => {
    const search = location.search as Record<string, unknown>;
    prefetch(context.registry, overviewReads(app, stageOf(search), validateTimeSearch(search)));
  },
  component: page(() => import('./pages/app/overview.tsx'), 'OverviewPage'),
});

export const logsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'logs',
  staticData: { title: 'Logs', time: true, fill: true },
  validateSearch: searchSchema({
    q: Schema.String,
    f: LogFilters,
    insights: Schema.String,
    live: Schema.Boolean,
  }),
  component: page(() => import('./pages/app/logs.tsx'), 'LogsPage'),
});

export const tracesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'traces',
  staticData: { title: 'Traces', time: true },
  validateSearch: searchSchema({ f: TraceFilters }),
  component: page(() => import('./pages/app/traces.tsx'), 'TracesPage'),
});

export const traceRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'traces/$trace',
  staticData: { title: 'Trace', parent: { title: 'Traces', to: '/apps/$app/traces' } },
  // `at`: a moment of the trace (epoch ms; a line of it, from the link), so it's read from the half
  // hour either side rather than the week a bare id needs.
  validateSearch: searchSchema({ at: Schema.Finite }),
  component: page(() => import('./pages/app/trace.tsx'), 'TracePage'),
});

export const metricsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'metrics',
  staticData: { title: 'Metrics', time: true },
  validateSearch: searchSchema({ view: MetricsView }),
  component: page(() => import('./pages/app/metrics.tsx'), 'MetricsPage'),
});

export const errorsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'errors',
  staticData: { title: 'Errors', time: true },
  validateSearch: searchSchema({
    status: Schema.Literals(['open', 'resolved', 'ignored', 'all']),
    // Where the errors happened: the app's server and workers, or its pages.
    source: Schema.Literals(['server', 'browser']),
    fp: Schema.String,
  }),
  component: page(() => import('./pages/app/errors.tsx'), 'ErrorsPage'),
});

export const alertsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'alerts',
  staticData: { title: 'Alerts', time: true },
  // `draft`: a query to start a new rule from ("Create alert" on a chart).
  validateSearch: searchSchema({ rule: Schema.String, draft: SeriesQuery }),
  component: page(() => import('./pages/app/alerts.tsx'), 'AlertsPage'),
});

export const analyticsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'analytics',
  staticData: { title: 'Analytics', time: true },
  // `f`: filters narrowing the whole page; the rest pick each card's tab and the chart's figure.
  validateSearch: searchSchema({
    f: AnalyticsFilters,
    chart: Schema.Literals(['visitors', 'views', 'sessions']),
    pages: Schema.Literals(['page', 'entry']),
    sources: Schema.Literals(['channel', 'referrer', 'utm_source', 'utm_medium', 'utm_campaign']),
    tech: Schema.Literals(['device', 'browser', 'os']),
  }),
  component: page(() => import('./pages/app/analytics.tsx'), 'AnalyticsPage'),
});

export const vitalsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'vitals',
  staticData: { title: 'Vitals', time: true },
  // `vital`: the one charted and listed by page; `elements`: whose poor values are explained;
  // `by`: the breakdown's rows (pages unless it says devices).
  validateSearch: searchSchema({
    f: AnalyticsFilters,
    vital: Schema.Literals(VITALS),
    elements: Schema.Literals(['lcp', 'inp', 'cls']),
    by: Schema.Literals(['page', 'device']),
  }),
  component: page(() => import('./pages/app/vitals.tsx'), 'VitalsPage'),
});

export const eventsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'events',
  staticData: {
    title: 'Events',
    time: true,
    // Retention reads at least eight weeks of cohorts (fourteen days by day).
    view: (search) =>
      search.tab === 'funnels'
        ? { title: 'Funnels' }
        : search.tab === 'retention'
          ? { title: 'Retention', atLeast: RETENTION_SPANS[search.period === 'day' ? 'day' : 'week'] }
          : undefined,
  },
  validateSearch: searchSchema({
    tab: Schema.Literals(['trends', 'funnels', 'retention']),
    // Trends: the event whose props are broken down, and by which prop.
    event: Schema.String,
    prop: Schema.String,
    // Funnels.
    steps: Schema.Array(AnalyticsStep),
    within: FunnelWithin,
    // Retention.
    period: RetentionPeriod,
    start: AnalyticsStep,
    return: AnalyticsStep,
  }),
  component: page(() => import('./pages/app/events.tsx'), 'EventsPage'),
});

export const sessionsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'sessions',
  staticData: { title: 'Sessions', time: true },
  validateSearch: searchSchema({ f: SessionFilters }),
  component: page(() => import('./pages/app/sessions.tsx'), 'SessionsPage'),
});

export const sessionRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'sessions/$sid',
  staticData: { title: 'Session', parent: { title: 'Sessions', to: '/apps/$app/sessions' } },
  // `at`: a moment of the session (epoch ms; its start, from the list), so its lines are read from
  // the day either side rather than the whole window.
  validateSearch: searchSchema({ at: Schema.Finite }),
  component: page(() => import('./pages/app/session.tsx'), 'SessionPage'),
});

export const flagsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'flags',
  staticData: { title: 'Flags' },
  component: page(() => import('./pages/app/flags.tsx'), 'FlagsPage'),
});

export const flagRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'flags/$flag',
  staticData: { title: 'Flag', parent: { title: 'Flags', to: '/apps/$app/flags' } },
  // `experiment`: whose results are shown (the running one by default).
  validateSearch: searchSchema({ experiment: Schema.String }),
  component: page(() => import('./pages/app/flag.tsx'), 'FlagPage'),
});

export const databaseRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'database',
  staticData: { title: 'Database' },
  // `partition`: a partition key value the items are narrowed to.
  validateSearch: searchSchema({ collection: Schema.String, partition: Schema.String }),
  component: page(() => import('./pages/app/database.tsx'), 'DatabasePage'),
});

export const storageRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'storage',
  staticData: { title: 'Storage' },
  validateSearch: searchSchema({ store: Schema.String, prefix: Schema.String }),
  component: page(() => import('./pages/app/storage.tsx'), 'StoragePage'),
});

export const deploymentsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'deployments',
  staticData: { title: 'Deployments' },
  component: page(() => import('./pages/app/deployments.tsx'), 'DeploymentsPage'),
});

export const deploymentRoute = createRoute({
  getParentRoute: () => appRoute,
  path: 'deployments/$deployment',
  staticData: { title: 'Deployment', parent: { title: 'Deployments', to: '/apps/$app/deployments' } },
  loader: ({ context, params }) => {
    prefetch(context.registry, [deploymentAtom(params.deployment)]);
  },
  component: page(() => import('./pages/app/deployment.tsx'), 'DeploymentPage'),
});

const routeTree = rootRoute.addChildren([
  loginRoute,
  shellRoute.addChildren([
    appsRoute,
    orgsRoute,
    orgRoute,
    platformRoute,
    appRoute.addChildren([
      overviewRoute,
      logsRoute,
      tracesRoute,
      traceRoute,
      metricsRoute,
      errorsRoute,
      alertsRoute,
      vitalsRoute,
      analyticsRoute,
      eventsRoute,
      sessionsRoute,
      sessionRoute,
      flagsRoute,
      flagRoute,
      child(
        'jobs',
        'Jobs',
        page(() => import('./pages/app/jobs.tsx'), 'JobsPage'),
        { time: true },
      ),
      child(
        'email',
        'Email',
        page(() => import('./pages/app/email.tsx'), 'EmailPage'),
        { time: true },
      ),
      child(
        'realtime',
        'Realtime',
        page(() => import('./pages/app/realtime.tsx'), 'RealtimePage'),
        {
          time: true,
        },
      ),
      databaseRoute,
      storageRoute,
      deploymentsRoute,
      deploymentRoute,
      child(
        'secrets',
        'Secrets',
        page(() => import('./pages/app/secrets.tsx'), 'SecretsPage'),
      ),
      child(
        'cost',
        'Cost',
        page(() => import('./pages/app/cost.tsx'), 'CostPage'),
      ),
      child(
        'settings',
        'Settings',
        page(() => import('./pages/app/settings.tsx'), 'SettingsPage'),
      ),
    ]),
  ]),
]);

/** The console's router, on the browser's history; tests pass a memory history. */
export const createConsoleRouter = (history: RouterHistory = createBrowserHistory()) =>
  createRouter({
    routeTree,
    history,
    // The atom registry comes from the app (`App`), where the pages read through it.
    context: {},
    defaultPreload: 'intent',
    defaultErrorComponent: RouteError,
    scrollRestoration: true,
    // Pages scroll inside the content panel, not the window.
    scrollToTopSelectors: ['#main-panel'],
  });

export type ConsoleRouter = ReturnType<typeof createConsoleRouter>;

export const router = createConsoleRouter();
