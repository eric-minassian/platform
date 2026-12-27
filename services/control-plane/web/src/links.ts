import { type JobKind, parseNodeId } from '@ericminassian/platform-core';
/**
 * Links that keep what you're looking at: every link carries the time window
 * (`range`, or `from`/`to`), and every link under an app its stage. Switching
 * app keeps only the window (filters name the other app's routes and rules);
 * switching stage keeps the page and its filters.
 */
import { type AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { type AppNavTag, type NavItem, navTagOf, type SettingsTab } from '#domain/nav';
import { TimeSearch } from '#domain/time';
import { type AccessAsk, AppRoute, type AppPageRoute, isAppPage, type TraceKind } from './routes.ts';

/** What every link keeps: the window, and under an app, the stage (prod is left out). */
export const Here = Schema.Struct({
  time: TimeSearch,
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
  Issues: AppRoute.Issues,
  Deployments: AppRoute.Deployments,
  Activity: AppRoute.Activity,
  Logs: AppRoute.Logs,
  Database: AppRoute.Database,
  Storage: AppRoute.Storage,
  Jobs: AppRoute.Jobs,
  Email: AppRoute.Email,
  Realtime: AppRoute.Realtime,
  Metrics: AppRoute.Metrics,
  Map: AppRoute.Map,
  Cost: AppRoute.Cost,
  Traffic: AppRoute.Traffic,
  Events: AppRoute.Events,
  Sessions: AppRoute.Sessions,
  Flags: AppRoute.Flags,
  Settings: AppRoute.Settings,
} satisfies Record<AppNavTag, unknown>;

/** What a page's own search holds, past the window and the stage every link carries. */
export type SearchOf<T extends AppRoute['_tag']> = Omit<
  Extract<AppRoute, { _tag: T }>['search'],
  'stage' | 'range' | 'from' | 'to'
>;

/** An app's page, keeping the window and the stage. */
export const pageHref = (app: AppName, tag: AppNavTag, here: Here): string =>
  AppRoute.print(LIST[tag]({ params: { app }, search: appSearch(here) }));

/** An app's page with search of its own, keeping the window and the stage. */
export const issuesHref = (app: AppName, here: Here, search: SearchOf<'Issues'> = {}) =>
  AppRoute.Issues.href({ params: { app }, search: { ...appSearch(here), ...search } });

export const issueHref = (app: AppName, here: Here, issue: string) =>
  AppRoute.Issue.href({ params: { app, issue }, search: appSearch(here) });

/** The id of an error group's issue. */
export const errorIssue = (fingerprint: string) => `err:${fingerprint}`;

/** An error group's issue. */
export const errorHref = (app: AppName, here: Here, fingerprint: string) =>
  issueHref(app, here, errorIssue(fingerprint));

export const deploymentHref = (
  app: AppName,
  here: Here,
  deployment: string,
  search: SearchOf<'Deployment'> = {},
) => AppRoute.Deployment.href({ params: { app, deployment }, search: { ...appSearch(here), ...search } });

/** What `head` changed since `base`, each a deployment's id. */
export const compareHref = (app: AppName, here: Here, base: string, head: string) =>
  AppRoute.Compare.href({ params: { app }, search: { ...appSearch(here), base, head } });

export const activityHref = (app: AppName, here: Here, search: SearchOf<'Activity'> = {}) =>
  AppRoute.Activity.href({ params: { app }, search: { ...appSearch(here), ...search } });

export const logsHref = (app: AppName, here: Here, search: SearchOf<'Logs'> = {}) =>
  AppRoute.Logs.href({ params: { app }, search: { ...appSearch(here), ...search } });

export const traceHref = (
  app: AppName,
  here: Here,
  trace: string,
  at?: number,
  kept?: boolean,
  kind?: typeof TraceKind.Type,
) => AppRoute.Trace.href({ params: { app, trace }, search: { ...appSearch(here), at, kept, kind } });

export const collectionHref = (
  app: AppName,
  here: Here,
  collection: string,
  search: SearchOf<'Collection'> = {},
) => AppRoute.Collection.href({ params: { app, collection }, search: { ...appSearch(here), ...search } });

export const storeHref = (app: AppName, here: Here, store: string, search: SearchOf<'Store'> = {}) =>
  AppRoute.Store.href({ params: { app, store }, search: { ...appSearch(here), ...search } });

export const jobHref = (
  app: AppName,
  here: Here,
  kind: JobKind,
  name: string,
  search: SearchOf<'Job'> = {},
) => AppRoute.Job.href({ params: { app, kind, name }, search: { ...appSearch(here), ...search } });

export const channelHref = (app: AppName, here: Here, channel: string) =>
  AppRoute.Channel.href({ params: { app, channel }, search: appSearch(here) });

/**
 * The page of a part of the stage (`nodeId`): a route's is its requests in Logs; a host elsewhere has none.
 */
export const nodeHref = (app: AppName, here: Here, id: string): string | undefined => {
  const node = parseNodeId(id);
  if (node === undefined) return undefined;
  const { kind, name } = node;
  switch (kind) {
    case 'route':
      return logsHref(app, here, { f: { routes: [name] } });
    case 'queue':
    case 'event':
    case 'cron':
    case 'invoke':
      return jobHref(app, here, kind, name);
    case 'collection':
      return collectionHref(app, here, name);
    case 'store':
      return storeHref(app, here, name);
    case 'channel':
      return channelHref(app, here, name);
    case 'email':
      return pageHref(app, 'Email', here);
    case 'host':
    default:
      return undefined;
  }
};

/** The stage's email: a view of it, an address's messages, or one open. */
export const emailHref = (app: AppName, here: Here, search: SearchOf<'Email'> = {}) =>
  AppRoute.Email.href({ params: { app }, search: { ...appSearch(here), ...search } });

/** The stage's map, through one of its lenses, with a node of it open. */
export const mapHref = (app: AppName, here: Here, search: SearchOf<'Map'> = {}) =>
  AppRoute.Map.href({ params: { app }, search: { ...appSearch(here), ...search } });

/** Metrics, on its board; with `view`, that chart open in the editor, to look into or add. */
export const metricsHref = (
  app: AppName,
  here: Here,
  view?: SearchOf<'Metrics'>['view'],
  search: Pick<SearchOf<'Metrics'>, 'compare'> = {},
) => AppRoute.Metrics.href({ params: { app }, search: { ...appSearch(here), ...search, view } });

/** Metrics, on its alert rules. */
export const rulesHref = (
  app: AppName,
  here: Here,
  search: Pick<SearchOf<'Metrics'>, 'rule' | 'draft' | 'new'> = {},
) => AppRoute.Metrics.href({ params: { app }, search: { ...appSearch(here), tab: 'rules', ...search } });

export const trafficHref = (app: AppName, here: Here, search: SearchOf<'Traffic'> = {}) =>
  AppRoute.Traffic.href({ params: { app }, search: { ...appSearch(here), ...search } });

export const eventsHref = (app: AppName, here: Here, search: SearchOf<'Events'> = {}) =>
  AppRoute.Events.href({ params: { app }, search: { ...appSearch(here), ...search } });

/** The sessions list; `f` keeps the filters it was opened with. */
export const sessionsHref = (app: AppName, here: Here, f?: SearchOf<'Sessions'>['f']) =>
  AppRoute.Sessions.href({ params: { app }, search: { ...appSearch(here), f } });

export const sessionHref = (
  app: AppName,
  here: Here,
  sid: string,
  at?: number,
  replay?: boolean,
  f?: SearchOf<'Session'>['f'],
) => AppRoute.Session.href({ params: { app, sid }, search: { ...appSearch(here), at, replay, f } });

export const flagHref = (app: AppName, here: Here, flag: string) =>
  AppRoute.Flag.href({ params: { app, flag }, search: appSearch(here) });

/** The app's settings, on a tab: General is the default. */
export const settingsHref = (app: AppName, here: Here, tab?: SettingsTab, ask?: typeof AccessAsk.Type) =>
  AppRoute.Settings.href({
    params: { app },
    search: { ...appSearch(here), tab: tab === 'general' ? undefined : tab, ask },
  });

/** Where the navigation's item goes: its page, on its tab when it's one of Settings'. */
export const navHref = (app: AppName, here: Here, item: Pick<NavItem, 'tag' | 'tab'>): string =>
  item.tag === 'Settings' ? settingsHref(app, here, item.tab) : pageHref(app, item.tag, here);

/** The same page of another stage, its filters kept. */
export const withStage = (route: AppPageRoute, stage: StageName): string =>
  AppRoute.print({
    ...route,
    search: { ...route.search, stage: stage === 'prod' ? undefined : stage },
  } as AppPageRoute);

/** The page of the platform's own, keeping the window. */
export const appsHref = (here: Here) => AppRoute.Apps.href({ search: windowSearch(here) });
export const orgsHref = (here: Here) => AppRoute.Orgs.href({ search: windowSearch(here) });
export const orgHref = (here: Here, org: string) =>
  AppRoute.Org.href({ params: { org }, search: windowSearch(here) });
export const platformHref = (here: Here) => AppRoute.Platform.href({ search: windowSearch(here) });

/** The list a page belongs to: a deployment's is Deployments; a list is its own. */
const listOf = (route: AppPageRoute): AppNavTag => navTagOf(route._tag) ?? 'Overview';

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
