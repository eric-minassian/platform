/**
 * Links that keep what you're looking at: every link carries the time window
 * (`range`, or `from`/`to`), and every link under an app its stage. Switching
 * app keeps only the window (filters name the other app's routes and rules);
 * switching stage keeps the page and its filters.
 */
import { type AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import type { AppNavTag } from '#domain/nav';
import type { TimeSearch } from '#domain/time';
import { AppRoute, type AppPageRoute, isAppPage, type TraceKind } from './routes.ts';

/** What every link keeps: the window, and under an app, the stage (prod is left out). */
export const Here = Schema.Struct({
  time: Schema.Struct({
    range: Schema.optional(Schema.String),
    from: Schema.optional(Schema.Finite),
    to: Schema.optional(Schema.Finite),
  }),
  stage: Schema.optional(StageName),
});
export type Here = typeof Here.Type;

/** The window a route shows, as its search holds it. */
export const timeOf = (route: AppRoute): TimeSearch => {
  const search = route.search as { readonly range?: string; readonly from?: number; readonly to?: number };
  return { range: search.range, from: search.from, to: search.to };
};

/** The stage an app page shows: prod when its search names none. */
export const stageOf = (route: AppPageRoute): StageName => route.search.stage ?? ('prod' as StageName);

export const hereOf = (route: AppRoute): Here => ({
  time: timeOf(route),
  stage: 'stage' in route.search ? route.search.stage : undefined,
});

const windowSearch = (here: Here) => ({ range: here.time.range, from: here.time.from, to: here.time.to });

const appSearch = (here: Here) => ({
  ...windowSearch(here),
  stage: here.stage === 'prod' ? undefined : here.stage,
});

const LIST = {
  Overview: AppRoute.Overview,
  Deployments: AppRoute.Deployments,
  Logs: AppRoute.Logs,
  Traces: AppRoute.Traces,
  Metrics: AppRoute.Metrics,
  Errors: AppRoute.Errors,
  Vitals: AppRoute.Vitals,
  Alerts: AppRoute.Alerts,
  Analytics: AppRoute.Analytics,
  Events: AppRoute.Events,
  Sessions: AppRoute.Sessions,
  Flags: AppRoute.Flags,
  Jobs: AppRoute.Jobs,
  Email: AppRoute.Email,
  Realtime: AppRoute.Realtime,
  Database: AppRoute.Database,
  Storage: AppRoute.Storage,
  Secrets: AppRoute.Secrets,
  Cost: AppRoute.Cost,
  Settings: AppRoute.Settings,
} satisfies Record<AppNavTag, unknown>;

/** An app's page, keeping the window and the stage. */
export const pageHref = (app: AppName, tag: AppNavTag, here: Here): string =>
  AppRoute.print(LIST[tag]({ params: { app }, search: appSearch(here) }));

/** An app's page with search of its own, keeping the window and the stage. */
export const logsHref = (
  app: AppName,
  here: Here,
  search: Omit<Extract<AppRoute, { _tag: 'Logs' }>['search'], 'stage' | 'range' | 'from' | 'to'>,
) => AppRoute.Logs.href({ params: { app }, search: { ...appSearch(here), ...search } });

export const tracesHref = (
  app: AppName,
  here: Here,
  search: Omit<Extract<AppRoute, { _tag: 'Traces' }>['search'], 'stage' | 'range' | 'from' | 'to'> = {},
) => AppRoute.Traces.href({ params: { app }, search: { ...appSearch(here), ...search } });

export const traceHref = (
  app: AppName,
  here: Here,
  trace: string,
  at?: number,
  kept?: boolean,
  kind?: typeof TraceKind.Type,
) => AppRoute.Trace.href({ params: { app, trace }, search: { ...appSearch(here), at, kept, kind } });

export const sessionHref = (app: AppName, here: Here, sid: string, at?: number, replay?: boolean) =>
  AppRoute.Session.href({ params: { app, sid }, search: { ...appSearch(here), at, replay } });

export const deploymentHref = (app: AppName, here: Here, deployment: string) =>
  AppRoute.Deployment.href({ params: { app, deployment }, search: appSearch(here) });

/** A flag's page; `shape`, from a link that knows the flag (`flagShapeOf`), draws it as it is from the first paint. */
export const flagHref = (
  app: AppName,
  here: Here,
  flag: string,
  experiment?: string,
  shape?: Omit<
    Extract<AppRoute, { _tag: 'Flag' }>['search'],
    'stage' | 'range' | 'from' | 'to' | 'experiment'
  >,
) => AppRoute.Flag.href({ params: { app, flag }, search: { ...appSearch(here), experiment, ...shape } });

export const metricsHref = (
  app: AppName,
  here: Here,
  view?: Extract<AppRoute, { _tag: 'Metrics' }>['search']['view'],
) => AppRoute.Metrics.href({ params: { app }, search: { ...appSearch(here), view } });

export const errorsHref = (
  app: AppName,
  here: Here,
  search: Omit<Extract<AppRoute, { _tag: 'Errors' }>['search'], 'stage' | 'range' | 'from' | 'to'> = {},
) => AppRoute.Errors.href({ params: { app }, search: { ...appSearch(here), ...search } });

export const alertsHref = (
  app: AppName,
  here: Here,
  search: Omit<Extract<AppRoute, { _tag: 'Alerts' }>['search'], 'stage' | 'range' | 'from' | 'to'> = {},
) => AppRoute.Alerts.href({ params: { app }, search: { ...appSearch(here), ...search } });

/** The app's settings, on a tab: General (the default) or Access. */
export const settingsHref = (app: AppName, here: Here, tab?: 'access') =>
  AppRoute.Settings.href({ params: { app }, search: { ...appSearch(here), tab } });

/** The same page of another stage, its filters kept. */
export const withStage = (route: AppPageRoute, stage: StageName): string =>
  AppRoute.print({
    ...route,
    search: { ...route.search, stage: stage === 'prod' ? undefined : stage },
  } as AppPageRoute);

/** The page of the platform's own, keeping the window. */
export const appsHref = (here: Here, org?: string) =>
  AppRoute.Apps.href({ search: { ...windowSearch(here), org } });
export const orgsHref = (here: Here) => AppRoute.Orgs.href({ search: windowSearch(here) });
export const orgHref = (here: Here, org: string) =>
  AppRoute.Org.href({ params: { org }, search: windowSearch(here) });
export const platformHref = (here: Here) => AppRoute.Platform.href({ search: windowSearch(here) });

/** The list a page belongs to: a deployment's is Deployments; a list is its own. */
const listOf = (route: AppPageRoute): AppNavTag =>
  (
    {
      Deployment: 'Deployments',
      Trace: 'Traces',
      Session: 'Sessions',
      Flag: 'Flags',
      AppNotFound: 'Overview',
    } as const
  )[route._tag as 'Deployment'] ?? (route._tag as AppNavTag);

/**
 * Another app, on the same page when it's a list (its Logs for these Logs); one thing's page (a
 * deployment, a trace) belongs to this app, so only its list carries over. Filters name this app's
 * routes and rules, so only the window goes along.
 */
export const otherAppHref = (route: AppPageRoute, app: AppName, here: Here): string =>
  pageHref(app, listOf(route), { time: here.time });

/**
 * An app's stage, from the scope switcher: this app's other stage keeps the page and its filters
 * (`withStage`); another app's lands on the same list (`otherAppHref`); from outside an app, on the
 * app's overview.
 */
export const scopeHref = (route: AppRoute, app: AppName, stage: StageName, here: Here): string => {
  if (!isAppPage(route)) return pageHref(app, 'Overview', { time: here.time, stage });
  if (route.params.app === app) return withStage(route, stage);
  return pageHref(app, listOf(route), { time: here.time, stage });
};

/** A page's title: the page, then the app, and the stage unless it's prod (`Logs · atlas staging`). */
export const pageTitle = (page: string, route: AppPageRoute): string => {
  const stage = stageOf(route);
  return `${page} · ${stage === 'prod' ? route.params.app : `${route.params.app} ${stage}`}`;
};
