/**
 * The console's routes. Page state lives in the URL (the time window, the
 * stage, filters, queries), so a link or a reload shows the same thing, and
 * agents build URLs to the view they mean. Every path and search param the
 * console has had keeps working: params are written as they always were
 * (`domain/url.ts`), and one that doesn't decode is dropped, not an error.
 *
 * `range`, `from` and `to` ride along on every link, and `stage` on every
 * link under an app (`links.ts`).
 *
 * A page's own state is named the same way everywhere: `tab` picks a page's
 * tab, `q` is its filter's text, `item` the row open beside or under it (by
 * the row's own id), `sort` the column it's sorted by (`-name` for last
 * first), `f` what narrows it. The default is left out of the URL.
 */
import {
  ActivityGroup,
  AnalyticsFilters,
  AnalyticsStep,
  DataQueryRequest,
  EmailEventType,
  EventWhere,
  FunnelWithin,
  IssueKind,
  JobKind,
  LogFilters,
  MetricsView,
  RetentionPeriod,
  SeriesQuery,
  SessionFilters,
  TraceFilters,
  VITALS,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Option, Schema, SchemaGetter, Struct } from 'effect';
import { Route } from 'effect/ui';
import { UrlBoolean, UrlJson, UrlNumber, UrlString } from './domain/url.ts';

const optional = Schema.optional;

/** The time window every page reads: a relative `range`, or an absolute `from`/`to` in epoch ms. */
export const timeSearch = {
  range: optional(UrlString),
  from: optional(UrlNumber),
  to: optional(UrlNumber),
};

/**
 * An app's pages: the app in the path, the stage they show (prod when absent) in the search.
 * Both are decoded with the API's own checks, so a malformed name never reaches it.
 */
const app = { app: AppName };
const appSearch = { stage: optional(StageName), ...timeSearch };

/** What started a trace: a request, a job, or a page view. */
export const TraceKind = Schema.Literals(['req', 'job', 'view']);
/** The logs' rows: requests, runs and page views (each a trace), or single lines. */
export const LogsView = Schema.Literals(['traces', 'lines']);
export const IssuesTab = Schema.Literals(['open', 'resolved']);
export const CollectionTab = Schema.Literals(['data', 'structure', 'activity']);
export const StoreTab = Schema.Literals(['files', 'activity']);
/** The Overview's figures over the last day; its chart draws the one picked. */
export const DayFigure = Schema.Literals(['requests', 'errors', 'p95', 'uptime', 'visitors']);
export type DayFigure = typeof DayFigure.Type;
export const JobTab = Schema.Literals(['runs', 'dead', 'config', 'activity']);
/** A queue's config is its messages' schema, and its tab says so: an address by either name opens it. */
const UrlJobTab = Schema.Literals([...JobTab.literals, 'schema']).pipe(
  Schema.decodeTo(JobTab, {
    decode: SchemaGetter.transform((tab) => (tab === 'schema' ? 'config' : tab)),
    encode: SchemaGetter.transform((tab) => tab),
  }),
);
/** Failed runs, or of those only the ones that will be tried again. */
export const RunOutcome = Schema.Literals(['failed', 'retrying']);
export const EmailTab = Schema.Literals(['messages', 'suppressed', 'domain']);
export const MetricsTab = Schema.Literals(['board', 'rules']);
export const MapLens = Schema.Literals(['traffic', 'errors', 'latency', 'cost']);
export const TrafficTab = Schema.Literals(['visitors', 'speed']);
export const EventsTab = Schema.Literals(['trends', 'funnels', 'retention']);
export const SettingsTab = Schema.Literals(['general', 'domains', 'access', 'secrets']);
/** The review Settings › Access opens with: ⌘K's way to mint a token or rotate the keys. */
export const AccessAsk = Schema.Literals(['mint', 'rotate']);
/** The review a deployment's page opens with: ⌘K's way to roll its stage back, or forward again. */
export const DeploymentAsk = Schema.Literals(['rollback']);

/** The items under a page: which is open, the text that filters them, the column they're sorted by. */
const listSearch = { q: optional(UrlString), sort: optional(UrlString) };

/**
 * What narrows the logs: traces and lines each read the fields they have, so a route picked in one
 * view still holds in the other.
 */
export const LogsFilters = Schema.Struct({ ...LogFilters.fields, ...TraceFilters.fields });
export type LogsFilters = typeof LogsFilters.Type;

const settingsSearch = { ...appSearch, tab: optional(SettingsTab), ask: optional(AccessAsk) };
const logsSearch = {
  ...appSearch,
  view: optional(LogsView),
  q: optional(UrlString),
  f: optional(UrlJson(LogsFilters)),
  insights: optional(UrlString),
  live: optional(UrlBoolean),
  item: optional(UrlString),
};
const metricsSearch = {
  ...appSearch,
  tab: optional(MetricsTab),
  view: optional(UrlJson(MetricsView)),
  chart: optional(UrlString),
  compare: optional(UrlBoolean),
  q: optional(UrlString),
  rule: optional(UrlString),
  draft: optional(UrlJson(SeriesQuery)),
  new: optional(UrlBoolean),
};

/** The alert rule whose page Metrics is on, by its id. */
export const openRuleOf = (search: {
  readonly tab?: string | undefined;
  readonly rule?: string | undefined;
}): string | undefined => (search.tab === 'rules' ? search.rule : undefined);

/** The page whose speed Traffic is on. */
export const speedPageOf = (search: {
  readonly tab?: string | undefined;
  readonly page?: string | undefined;
}): string | undefined => (search.tab === 'speed' ? search.page : undefined);

/** The event Events is on the page of. */
export const eventOf = (search: {
  readonly tab?: string | undefined;
  readonly event?: string | undefined;
}): string | undefined => ((search.tab ?? 'trends') === 'trends' ? search.event : undefined);

/** Whether Metrics is on the page of a rule not made yet. */
export const isNewRule = (search: {
  readonly tab?: string | undefined;
  readonly rule?: string | undefined;
  readonly draft?: unknown;
  readonly new?: boolean | undefined;
}): boolean =>
  search.tab === 'rules' && search.rule === undefined && (search.new === true || search.draft !== undefined);

const trafficSearch = {
  ...appSearch,
  tab: optional(TrafficTab),
  f: optional(UrlJson(AnalyticsFilters)),
  chart: optional(Schema.Literals(['visitors', 'views', 'bounce', 'sessions', 'time'])),
  pages: optional(Schema.Literals(['page', 'entry'])),
  sources: optional(Schema.Literals(['channel', 'referrer', 'utm_source', 'utm_medium', 'utm_campaign'])),
  tech: optional(Schema.Literals(['device', 'browser', 'os'])),
  vital: optional(Schema.Literals(VITALS)),
  // Speed: the one page whose loads are drawn.
  page: optional(UrlString),
};
const issuesSearch = {
  ...appSearch,
  tab: optional(IssuesTab),
  kind: optional(IssueKind),
  ...listSearch,
};

/**
 * A redirect's raw search, as the page it goes to reads it: each param decoded as that page declares it, or
 * dropped.
 */
const carried = <F extends Schema.Struct.Fields>(
  fields: F,
  search: Readonly<Record<string, string | ReadonlyArray<string>>>,
): { readonly [K in keyof F]?: unknown } =>
  Object.fromEntries(
    Object.entries(fields).flatMap(([key, field]) => {
      if (search[key] === undefined) return [];
      const value = Schema.decodeUnknownOption(field as Schema.Codec<unknown, unknown>)(search[key]);
      return Option.isSome(value) ? [[key, value.value]] : [];
    }),
  ) as { readonly [K in keyof F]?: unknown };

/**
 * A page that moved: its old path under an app, and where it is now. The Router replaces the old
 * address with the new one, so Back never returns to it.
 */
const moved = (
  page: string,
  to: (
    search: Readonly<Record<string, string | ReadonlyArray<string>>>,
    app: string,
  ) => { readonly _tag: string; readonly params: object; readonly search: object },
) =>
  Route.redirect(`/apps/:app/${page}`, ({ app: name }, search) =>
    Schema.is(AppName)(name) ? to(search, name) : { _tag: 'NotFound', params: { '*': '' }, search: {} },
  );

export const AppRoute = Route.union(
  {
    /** `denied`: the GitHub login the server turned away (not a platform member). */
    Login: Route.make('/login', { search: { redirect: optional(UrlString), denied: optional(UrlString) } }),
    /**
     * `org`: the one org whose apps are listed. `view`: as cards (the default) or rows. `sort`: the
     * last deployed first, unless given. `new`: how to make one, open (⌘K's "New app").
     */
    Apps: Route.make('/', {
      search: {
        org: optional(UrlString),
        q: optional(UrlString),
        view: optional(Schema.Literals(['grid', 'list'])),
        sort: optional(Schema.Literals(['name', 'cost'])),
        new: optional(UrlBoolean),
        ...timeSearch,
      },
    }),
    /** `new`: a new org being named (⌘K's "New org"). */
    Orgs: Route.make('/orgs', {
      search: { ...timeSearch, new: optional(UrlBoolean), q: optional(UrlString) },
    }),
    Org: Route.make('/orgs/:org', { params: { org: Schema.String }, search: timeSearch }),
    Platform: Route.make('/platform', { search: timeSearch }),

    Overview: Route.make('/apps/:app', {
      params: app,
      search: { ...appSearch, figure: optional(DayFigure) },
    }),
    /** `kind`: only issues of that kind (`IssueKind`). */
    Issues: Route.make('/apps/:app/issues', { params: app, search: issuesSearch }),
    /** `issue`: its id (`err:<fingerprint>`, `alert:<rule>`…), as `Issue.id` has it. */
    Issue: Route.make('/apps/:app/issues/:issue', {
      params: { ...app, issue: Schema.String },
      search: appSearch,
    }),
    /**
     * The lane shown is the stage's. `by`: the deployer. `deployment`: an old link's, which now has a page.
     */
    Deployments: Route.make('/apps/:app/deployments', {
      params: app,
      search: {
        ...appSearch,
        q: optional(UrlString),
        by: optional(UrlString),
        deployment: optional(UrlString),
      },
    }),
    /** What differs between two deployments: `head` against `base`, each a deployment's id. */
    Compare: Route.make('/apps/:app/deployments/compare', {
      params: app,
      search: { ...appSearch, base: optional(UrlString), head: optional(UrlString) },
    }),
    Deployment: Route.make('/apps/:app/deployments/:deployment', {
      params: { ...app, deployment: Schema.String },
      search: { ...appSearch, ask: optional(DeploymentAsk) },
    }),
    /** `all`: every stage's changes, not only the stage's. `item`: the change shown in full. */
    Activity: Route.make('/apps/:app/activity', {
      params: app,
      search: {
        ...appSearch,
        group: optional(ActivityGroup),
        by: optional(UrlString),
        q: optional(UrlString),
        all: optional(UrlBoolean),
        item: optional(UrlString),
      },
    }),
    /**
     * `view`: traces (the default) or lines; without it, a param only lines have picks them
     * (`logsTabOf`), as every link written before traces were here does. `insights`: a Logs Insights
     * query. `item`: the trace or line open in the list.
     */
    Logs: Route.make('/apps/:app/logs', { params: app, search: logsSearch }),
    /**
     * `at`: a moment of the trace (epoch ms), so it's read from the half hour either side, not a week.
     * `kept`: whether its spans were kept, from a link that knew, so its page draws the waterfall (or
     * the note that they weren't) before the trace is read. `kind`: what started it, from a link that
     * knew, so a page view's facts have their places from the first frame. `item`: the span open.
     */
    Trace: Route.make('/apps/:app/traces/:trace', {
      params: { ...app, trace: Schema.String },
      search: {
        ...appSearch,
        at: optional(UrlNumber),
        kept: optional(UrlBoolean),
        kind: optional(TraceKind),
        item: optional(UrlString),
      },
    }),

    /** `collection`: an old link's, which now has a page (`movedTo`). */
    Database: Route.make('/apps/:app/database', {
      params: app,
      search: {
        ...appSearch,
        ...listSearch,
        collection: optional(UrlString),
        partition: optional(UrlString),
      },
    }),
    /** `f`: how its documents are read (an index, a partition, filters). `item`: the document open. */
    Collection: Route.make('/apps/:app/database/:collection', {
      params: { ...app, collection: Schema.String },
      search: {
        ...appSearch,
        tab: optional(CollectionTab),
        f: optional(
          UrlJson(Schema.Struct(Struct.omit(DataQueryRequest.fields, ['collection', 'cursor', 'limit']))),
        ),
        partition: optional(UrlString),
        item: optional(UrlString),
      },
    }),
    /** `store`: an old link's, which now has a page (`movedTo`). */
    Storage: Route.make('/apps/:app/storage', {
      params: app,
      search: { ...appSearch, ...listSearch, store: optional(UrlString), prefix: optional(UrlString) },
    }),
    /**
     * `prefix`: the folder shown. `q`: only its files and folders with this in their name. `sort`: the
     * newest first without one. `view`: as thumbnails or rows. `item`: the key of the file open.
     */
    Store: Route.make('/apps/:app/storage/:store', {
      params: { ...app, store: Schema.String },
      search: {
        ...appSearch,
        tab: optional(StoreTab),
        prefix: optional(UrlString),
        q: optional(UrlString),
        sort: optional(Schema.Literals(['largest', 'name'])),
        view: optional(Schema.Literals(['grid', 'list'])),
        item: optional(UrlString),
      },
    }),
    /** `kind`: only jobs of that kind. */
    Jobs: Route.make('/apps/:app/jobs', {
      params: app,
      search: { ...appSearch, ...listSearch, kind: optional(JobKind) },
    }),
    /**
     * `item`: the run or the dead letter open, by its id, or `new` for a message being written.
     * `q` and `outcome`: only the runs with that text in what they were given or said, that ended so.
     */
    Job: Route.make('/apps/:app/jobs/:kind/:name', {
      params: { ...app, kind: JobKind, name: Schema.String },
      search: {
        ...appSearch,
        tab: optional(UrlJobTab),
        item: optional(UrlString),
        q: optional(UrlString),
        outcome: optional(RunOutcome),
      },
    }),
    /** `status`: only messages whose last event is that one. `item`: the message open. */
    Email: Route.make('/apps/:app/email', {
      params: app,
      search: {
        ...appSearch,
        tab: optional(EmailTab),
        q: optional(UrlString),
        status: optional(EmailEventType),
        item: optional(UrlString),
      },
    }),
    Realtime: Route.make('/apps/:app/realtime', { params: app, search: { ...appSearch, ...listSearch } }),
    /** `channel`: a channel (`doc:n_8f2k`) or a declared pattern (`board/*`), as one encoded segment. */
    Channel: Route.make('/apps/:app/realtime/:channel', {
      params: { ...app, channel: Schema.String },
      search: appSearch,
    }),

    /**
     * `chart`: the board's chart open in the editor; `view`: that chart as it's being changed, or a
     * new one. `compare`: the last two deployments against each other. `rule`: the alert rule open;
     * `draft`: a query to start a new one from ("Create alert" on a chart); `new`: a blank one (⌘K).
     */
    Metrics: Route.make('/apps/:app/metrics', { params: app, search: metricsSearch }),
    /** `item`: the part of the stage selected, by its node id (`uses.ts`), or two of them joined by `>`. */
    Map: Route.make('/apps/:app/map', {
      params: app,
      search: { ...appSearch, lens: optional(MapLens), item: optional(UrlString) },
    }),
    Cost: Route.make('/apps/:app/cost', { params: app, search: appSearch }),

    /**
     * `f`: filters narrowing both tabs. Visitors: the chart's figure and what each list is of. Speed:
     * `vital` is the one its pages are ranked by, `page` the one whose own speed is open.
     */
    Traffic: Route.make('/apps/:app/traffic', { params: app, search: trafficSearch }),
    Events: Route.make('/apps/:app/events', {
      params: app,
      search: {
        ...appSearch,
        ...listSearch,
        tab: optional(EventsTab),
        // One event's own page: the prop it's split by, the value it's narrowed to, and what's counted.
        event: optional(UrlString),
        prop: optional(UrlString),
        where: optional(UrlJson(EventWhere)),
        count: optional(Schema.Literals(['users'])),
        // Funnels.
        steps: optional(UrlJson(Schema.Array(AnalyticsStep))),
        within: optional(FunnelWithin),
        // Retention.
        period: optional(RetentionPeriod),
        start: optional(UrlJson(AnalyticsStep)),
        return: optional(UrlJson(AnalyticsStep)),
      },
    }),
    Sessions: Route.make('/apps/:app/sessions', {
      params: app,
      search: { ...appSearch, f: optional(UrlJson(SessionFilters)) },
    }),
    /**
     * `at`: a moment of the session (epoch ms, its start), so its lines are read from the day around it.
     * `replay`: whether it was recorded, from a link that knew, so its page holds the player's place
     * (or none) before the session is read.
     * `f`: the filters of the list it was opened from, which J, K and the way back keep.
     */
    Session: Route.make('/apps/:app/sessions/:sid', {
      params: { ...app, sid: Schema.String },
      search: {
        ...appSearch,
        at: optional(UrlNumber),
        replay: optional(UrlBoolean),
        f: optional(UrlJson(SessionFilters)),
      },
    }),
    Flags: Route.make('/apps/:app/flags', { params: app, search: { ...appSearch, q: optional(UrlString) } }),
    /** `experiment`: the past one whose results are open. */
    Flag: Route.make('/apps/:app/flags/:flag', {
      params: { ...app, flag: Schema.String },
      search: { ...appSearch, experiment: optional(UrlString) },
    }),
    /**
     * `tab`: General (the default), Domains, Access or Secrets, each listed in the navigation's Settings
     * section.
     */
    Settings: Route.make('/apps/:app/settings', { params: app, search: settingsSearch }),
    /** A path under an app that no page answers. */
    AppNotFound: Route.make('/apps/:app/*', { params: app, search: appSearch }),
    NotFound: Route.make('/*'),
  },
  // Every page the console has had keeps its address.
  moved('traces', (search, name) => ({
    _tag: 'Logs',
    params: { app: name },
    search: carried(logsSearch, { ...search, view: 'traces' }),
  })),
  // An error group is an issue now; its source and status filters have none.
  moved('errors', (search, name) => {
    const group = carried({ fp: UrlString }, search).fp;
    return typeof group === 'string'
      ? { _tag: 'Issue', params: { app: name, issue: `err:${group}` }, search: carried(appSearch, search) }
      : {
          _tag: 'Issues',
          params: { app: name },
          search: carried(issuesSearch, {
            ...search,
            kind: 'error',
            ...(search.status === 'resolved' ? { tab: 'resolved' } : {}),
          }),
        };
  }),
  moved('alerts', (search, name) => ({
    _tag: 'Metrics',
    params: { app: name },
    search: carried(metricsSearch, { ...search, tab: 'rules' }),
  })),
  moved('vitals', (search, name) => ({
    _tag: 'Traffic',
    params: { app: name },
    search: carried(trafficSearch, { ...search, tab: 'speed' }),
  })),
  moved('analytics', (search, name) => ({
    _tag: 'Traffic',
    params: { app: name },
    search: carried(trafficSearch, search),
  })),
  moved('secrets', (search, name) => ({
    _tag: 'Settings',
    params: { app: name },
    search: carried(settingsSearch, { ...search, tab: 'secrets' }),
  })),
);

export type AppRoute = typeof AppRoute.Type;

/** A list's row that opened in place before it had a page: the page an old link to it means. */
export const movedTo = (route: AppRoute): AppRoute => {
  const { _tag: tag } = route;
  if (tag !== 'Deployments' && tag !== 'Database' && tag !== 'Storage') return route;
  const { params } = route;
  const { stage, range, from, to } = route.search;
  const kept = { stage, range, from, to };
  if (route._tag === 'Deployments') {
    const { deployment } = route.search;
    return deployment === undefined
      ? route
      : AppRoute.Deployment({ params: { ...params, deployment }, search: kept });
  }
  if (route._tag === 'Database') {
    const { collection, partition } = route.search;
    return collection === undefined
      ? route
      : AppRoute.Collection({ params: { ...params, collection }, search: { ...kept, partition } });
  }
  const { store, prefix } = route.search;
  return store === undefined
    ? route
    : AppRoute.Store({ params: { ...params, store }, search: { ...kept, prefix } });
};

const APP_PAGES = [
  'Overview',
  'Issues',
  'Issue',
  'Deployments',
  'Deployment',
  'Compare',
  'Activity',
  'Logs',
  'Trace',
  'Database',
  'Collection',
  'Storage',
  'Store',
  'Jobs',
  'Job',
  'Email',
  'Realtime',
  'Channel',
  'Metrics',
  'Map',
  'Cost',
  'Traffic',
  'Events',
  'Sessions',
  'Session',
  'Flags',
  'Flag',
  'Settings',
  'AppNotFound',
] as const;

/** The routes of one app's pages: each has the app in its params and the stage in its search. */
export const AppPageRoute = AppRoute.subset(APP_PAGES);
export type AppPageRoute = typeof AppPageRoute.Type;
/** The routes that read a time window: all but sign-in and an unknown path. */
export const TimedRoute = AppRoute.subset(['Apps', 'Orgs', 'Org', 'Platform', ...APP_PAGES]);
export type TimedRoute = typeof TimedRoute.Type;

export const isTimed = (route: AppRoute): route is TimedRoute =>
  route._tag !== 'Login' && route._tag !== 'NotFound';

/** The routes inside the signed-in frame (everything but sign-in). */
export const ShellRoute = AppRoute.pipe(
  Schema.refine((route): route is Exclude<AppRoute, { readonly _tag: 'Login' }> => route._tag !== 'Login'),
);
export type ShellRoute = typeof ShellRoute.Type;

export const isAppPage = (route: AppRoute): route is AppPageRoute => 'app' in route.params;
