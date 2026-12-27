/**
 * Every page, loaded from a chunk of its own the first time it's shown (or its
 * link is pointed at: the shell declares them for `Router.prefetch`). The page
 * the URL names starts loading before the console's code runs (`../preload.ts`).
 */
import { Component } from 'effect/ui';
import { PAGE_CODE } from './code.ts';

export const LoginPage = Component.lazy('LoginPage', () => PAGE_CODE.Login.load().then((m) => m.LoginPage));
export const AppsPage = Component.lazy('AppsPage', () => PAGE_CODE.Apps.load().then((m) => m.AppsPage));
export const OrgsPage = Component.lazy('OrgsPage', () => PAGE_CODE.Orgs.load().then((m) => m.OrgsPage));
export const OrgPage = Component.lazy('OrgPage', () => PAGE_CODE.Org.load().then((m) => m.OrgPage));
export const PlatformPage = Component.lazy('PlatformPage', () =>
  PAGE_CODE.Platform.load().then((m) => m.PlatformPage),
);
export const OverviewPage = Component.lazy('OverviewPage', () =>
  PAGE_CODE.Overview.load().then((m) => m.OverviewPage),
);
export const IssuesPage = Component.lazy('IssuesPage', () =>
  PAGE_CODE.Issues.load().then((m) => m.IssuesPage),
);
export const IssuePage = Component.lazy('IssuePage', () => PAGE_CODE.Issue.load().then((m) => m.IssuePage));
export const DeploymentsPage = Component.lazy('DeploymentsPage', () =>
  PAGE_CODE.Deployments.load().then((m) => m.DeploymentsPage),
);
export const ComparePage = Component.lazy('ComparePage', () =>
  PAGE_CODE.Compare.load().then((m) => m.ComparePage),
);
export const DeploymentPage = Component.lazy('DeploymentPage', () =>
  PAGE_CODE.Deployment.load().then((m) => m.DeploymentPage),
);
export const ActivityPage = Component.lazy('ActivityPage', () =>
  PAGE_CODE.Activity.load().then((m) => m.ActivityPage),
);
export const LogsPage = Component.lazy('LogsPage', () => PAGE_CODE.Logs.load().then((m) => m.LogsPage));
export const TracePage = Component.lazy('TracePage', () => PAGE_CODE.Trace.load().then((m) => m.TracePage));
export const DatabasePage = Component.lazy('DatabasePage', () =>
  PAGE_CODE.Database.load().then((m) => m.DatabasePage),
);
export const CollectionPage = Component.lazy('CollectionPage', () =>
  PAGE_CODE.Collection.load().then((m) => m.CollectionPage),
);
export const StoragePage = Component.lazy('StoragePage', () =>
  PAGE_CODE.Storage.load().then((m) => m.StoragePage),
);
export const StorePage = Component.lazy('StorePage', () => PAGE_CODE.Store.load().then((m) => m.StorePage));
export const JobsPage = Component.lazy('JobsPage', () => PAGE_CODE.Jobs.load().then((m) => m.JobsPage));
export const JobPage = Component.lazy('JobPage', () => PAGE_CODE.Job.load().then((m) => m.JobPage));
export const EmailPage = Component.lazy('EmailPage', () => PAGE_CODE.Email.load().then((m) => m.EmailPage));
export const RealtimePage = Component.lazy('RealtimePage', () =>
  PAGE_CODE.Realtime.load().then((m) => m.RealtimePage),
);
export const ChannelPage = Component.lazy('ChannelPage', () =>
  PAGE_CODE.Channel.load().then((m) => m.ChannelPage),
);
export const MetricsPage = Component.lazy('MetricsPage', () =>
  PAGE_CODE.Metrics.load().then((m) => m.MetricsPage),
);
export const MapPage = Component.lazy('MapPage', () => PAGE_CODE.Map.load().then((m) => m.MapPage));
export const CostPage = Component.lazy('CostPage', () => PAGE_CODE.Cost.load().then((m) => m.CostPage));
export const TrafficPage = Component.lazy('TrafficPage', () =>
  PAGE_CODE.Traffic.load().then((m) => m.TrafficPage),
);
export const EventsPage = Component.lazy('EventsPage', () =>
  PAGE_CODE.Events.load().then((m) => m.EventsPage),
);
export const SessionsPage = Component.lazy('SessionsPage', () =>
  PAGE_CODE.Sessions.load().then((m) => m.SessionsPage),
);
export const SessionPage = Component.lazy('SessionPage', () =>
  PAGE_CODE.Session.load().then((m) => m.SessionPage),
);
export const FlagsPage = Component.lazy('FlagsPage', () => PAGE_CODE.Flags.load().then((m) => m.FlagsPage));
export const FlagPage = Component.lazy('FlagPage', () => PAGE_CODE.Flag.load().then((m) => m.FlagPage));
export const SettingsPage = Component.lazy('SettingsPage', () =>
  PAGE_CODE.Settings.load().then((m) => m.SettingsPage),
);
export const NotFoundPage = Component.lazy('NotFoundPage', () =>
  PAGE_CODE.AppNotFound.load().then((m) => m.NotFoundPage),
);
