/**
 * The console's routes. Page state lives in the URL (the time window, the
 * stage, filters, queries), so a link or a reload shows the same thing, and
 * agents build URLs to the view they mean. Every path and search param the
 * console has had keeps working: params are written as they always were
 * (`domain/url.ts`), and one that doesn't decode is dropped, not an error.
 *
 * `range`, `from` and `to` ride along on every link, and `stage` on every
 * link under an app (`links.ts`).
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
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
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

export const ErrorStatus = Schema.Literals(['open', 'resolved', 'ignored', 'all']);
export const ErrorSource = Schema.Literals(['server', 'browser']);
/** What started a trace: a request, a job, or a page view. */
export const TraceKind = Schema.Literals(['req', 'job', 'view']);
export const EventsTab = Schema.Literals(['trends', 'funnels', 'retention']);
export const SettingsTab = Schema.Literals(['general', 'access']);

export const AppRoute = Route.union({
  /** `denied`: the GitHub login the server turned away (not a platform member). */
  Login: Route.make('/login', { search: { redirect: optional(UrlString), denied: optional(UrlString) } }),
  /** `org`: the one org whose apps are listed. */
  Apps: Route.make('/', { search: { org: optional(UrlString), ...timeSearch } }),
  /** `new`: the New org dialog open (⌘K's "New org"). */
  Orgs: Route.make('/orgs', { search: { ...timeSearch, new: optional(UrlBoolean) } }),
  Org: Route.make('/orgs/:org', { params: { org: Schema.String }, search: timeSearch }),
  Platform: Route.make('/platform', { search: timeSearch }),

  Overview: Route.make('/apps/:app', { params: app, search: appSearch }),
  /** `deployment`: the one open in the split panel. */
  Deployments: Route.make('/apps/:app/deployments', {
    params: app,
    search: { ...appSearch, deployment: optional(UrlString) },
  }),
  Deployment: Route.make('/apps/:app/deployments/:deployment', {
    params: { ...app, deployment: Schema.String },
    search: appSearch,
  }),
  Logs: Route.make('/apps/:app/logs', {
    params: app,
    search: {
      ...appSearch,
      q: optional(UrlString),
      f: optional(UrlJson(LogFilters)),
      insights: optional(UrlString),
      live: optional(UrlBoolean),
    },
  }),
  Traces: Route.make('/apps/:app/traces', {
    params: app,
    search: { ...appSearch, f: optional(UrlJson(TraceFilters)) },
  }),
  /**
   * `at`: a moment of the trace (epoch ms), so it's read from the half hour either side, not a week.
   * `kept`: whether its spans were kept, from a link that knew, so its page draws the waterfall (or
   * the note that they weren't) before the trace is read. `kind`: what started it, from a link that
   * knew, so a page view's facts have their places from the first frame.
   */
  Trace: Route.make('/apps/:app/traces/:trace', {
    params: { ...app, trace: Schema.String },
    search: { ...appSearch, at: optional(UrlNumber), kept: optional(UrlBoolean), kind: optional(TraceKind) },
  }),
  Metrics: Route.make('/apps/:app/metrics', {
    params: app,
    search: { ...appSearch, view: optional(UrlJson(MetricsView)) },
  }),
  /** `source`: the app's server and workers, or its pages. `fp`: the error group open in the split panel. */
  Errors: Route.make('/apps/:app/errors', {
    params: app,
    search: {
      ...appSearch,
      status: optional(ErrorStatus),
      source: optional(ErrorSource),
      fp: optional(UrlString),
    },
  }),
  /** `draft`: a query to start a new rule from ("Create alert" on a chart); `new`: a blank one (⌘K). */
  Alerts: Route.make('/apps/:app/alerts', {
    params: app,
    search: {
      ...appSearch,
      rule: optional(UrlString),
      draft: optional(UrlJson(SeriesQuery)),
      new: optional(UrlBoolean),
    },
  }),
  /** `vital`: the one charted and listed by page; `elements`: whose poor values are explained. */
  Vitals: Route.make('/apps/:app/vitals', {
    params: app,
    search: {
      ...appSearch,
      f: optional(UrlJson(AnalyticsFilters)),
      vital: optional(Schema.Literals(VITALS)),
      elements: optional(Schema.Literals(['lcp', 'inp', 'cls'])),
      by: optional(Schema.Literals(['page', 'device'])),
    },
  }),
  /** `f`: filters narrowing the page; the rest pick each card's tab and the chart's figure. */
  Analytics: Route.make('/apps/:app/analytics', {
    params: app,
    search: {
      ...appSearch,
      f: optional(UrlJson(AnalyticsFilters)),
      chart: optional(Schema.Literals(['visitors', 'views', 'sessions'])),
      pages: optional(Schema.Literals(['page', 'entry'])),
      sources: optional(Schema.Literals(['channel', 'referrer', 'utm_source', 'utm_medium', 'utm_campaign'])),
      tech: optional(Schema.Literals(['device', 'browser', 'os'])),
    },
  }),
  Events: Route.make('/apps/:app/events', {
    params: app,
    search: {
      ...appSearch,
      tab: optional(EventsTab),
      // Trends: the event whose props are broken down, and by which prop.
      event: optional(UrlString),
      prop: optional(UrlString),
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
   */
  Session: Route.make('/apps/:app/sessions/:sid', {
    params: { ...app, sid: Schema.String },
    search: { ...appSearch, at: optional(UrlNumber), replay: optional(UrlBoolean) },
  }),
  Flags: Route.make('/apps/:app/flags', { params: app, search: appSearch }),
  /**
   * `experiment`: whose results are shown (the running one by default). The rest are the flag's
   * shape, from a link that knew it (the flags list), so its page draws its cards as they'll be even
   * where nothing of it is remembered: `variants` (comma-separated; none for an on/off flag), `held`
   * (the running experiment that sets its rollout), `declared` (false once its code dropped it),
   * `pins` (its pinned users) and `exposed` (false when nothing read it in the last day).
   */
  Flag: Route.make('/apps/:app/flags/:flag', {
    params: { ...app, flag: Schema.String },
    search: {
      ...appSearch,
      experiment: optional(UrlString),
      variants: optional(UrlString),
      held: optional(UrlString),
      declared: optional(UrlBoolean),
      pins: optional(UrlNumber),
      exposed: optional(UrlBoolean),
    },
  }),
  Jobs: Route.make('/apps/:app/jobs', { params: app, search: appSearch }),
  Email: Route.make('/apps/:app/email', { params: app, search: appSearch }),
  Realtime: Route.make('/apps/:app/realtime', { params: app, search: appSearch }),
  /** `partition`: a partition key value the items are narrowed to. */
  Database: Route.make('/apps/:app/database', {
    params: app,
    search: { ...appSearch, collection: optional(UrlString), partition: optional(UrlString) },
  }),
  Storage: Route.make('/apps/:app/storage', {
    params: app,
    search: { ...appSearch, store: optional(UrlString), prefix: optional(UrlString) },
  }),
  Secrets: Route.make('/apps/:app/secrets', { params: app, search: appSearch }),
  Cost: Route.make('/apps/:app/cost', { params: app, search: appSearch }),
  /** `tab`: General (the default) or Access, each listed in the navigation's Settings section. */
  Settings: Route.make('/apps/:app/settings', {
    params: app,
    search: { ...appSearch, tab: optional(SettingsTab) },
  }),
  /** A path under an app that no page answers. */
  AppNotFound: Route.make('/apps/:app/*', { params: app, search: appSearch }),
  NotFound: Route.make('/*'),
});

export type AppRoute = typeof AppRoute.Type;

/** The routes of one app's pages: each has the app in its params and the stage in its search. */
export const AppPageRoute = AppRoute.subset([
  'Overview',
  'Deployments',
  'Deployment',
  'Logs',
  'Traces',
  'Trace',
  'Metrics',
  'Errors',
  'Alerts',
  'Vitals',
  'Analytics',
  'Events',
  'Sessions',
  'Session',
  'Flags',
  'Flag',
  'Jobs',
  'Email',
  'Realtime',
  'Database',
  'Storage',
  'Secrets',
  'Cost',
  'Settings',
  'AppNotFound',
]);
export type AppPageRoute = typeof AppPageRoute.Type;
export type AppPageTag = AppPageRoute['_tag'];

/** The routes that read a time window: all but sign-in and an unknown path. */
export const TimedRoute = AppRoute.subset([
  'Apps',
  'Orgs',
  'Org',
  'Platform',
  'Overview',
  'Deployments',
  'Deployment',
  'Logs',
  'Traces',
  'Trace',
  'Metrics',
  'Errors',
  'Alerts',
  'Vitals',
  'Analytics',
  'Events',
  'Sessions',
  'Session',
  'Flags',
  'Flag',
  'Jobs',
  'Email',
  'Realtime',
  'Database',
  'Storage',
  'Secrets',
  'Cost',
  'Settings',
  'AppNotFound',
]);
export type TimedRoute = typeof TimedRoute.Type;

export const isTimed = (route: AppRoute): route is TimedRoute =>
  route._tag !== 'Login' && route._tag !== 'NotFound';

/** The routes inside the signed-in frame (everything but sign-in). */
export type ShellRoute = Exclude<AppRoute, { readonly _tag: 'Login' }>;

export const isAppPage = (route: AppRoute): route is AppPageRoute => 'app' in route.params;
