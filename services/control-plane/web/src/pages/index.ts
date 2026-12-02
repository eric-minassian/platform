/**
 * Every page, loaded from a chunk of its own the first time it's shown (or its
 * link is pointed at: the shell declares them for `Router.prefetch`).
 */
import { Component } from 'effect/ui';

export const LoginPage = Component.lazy('LoginPage', () => import('./LoginPage.ts').then((m) => m.LoginPage));
export const AppsPage = Component.lazy('AppsPage', () => import('./AppsPage.ts').then((m) => m.AppsPage));
export const NotFoundPage = Component.lazy('NotFoundPage', () =>
  import('./NotFoundPage.ts').then((m) => m.NotFoundPage),
);
export const OverviewPage = Component.lazy('OverviewPage', () =>
  import('./apps/OverviewPage.ts').then((m) => m.OverviewPage),
);
export const LogsPage = Component.lazy('LogsPage', () =>
  import('./apps/logs/LogsPage.ts').then((m) => m.LogsPage),
);
export const DeploymentsPage = Component.lazy('DeploymentsPage', () =>
  import('./apps/deployments/DeploymentsPage.ts').then((m) => m.DeploymentsPage),
);
export const DeploymentPage = Component.lazy('DeploymentPage', () =>
  import('./apps/deployments/DeploymentPage.ts').then((m) => m.DeploymentPage),
);
export const TracesPage = Component.lazy('TracesPage', () =>
  import('./apps/traces/TracesPage.ts').then((m) => m.TracesPage),
);
export const TracePage = Component.lazy('TracePage', () =>
  import('./apps/traces/TracePage.ts').then((m) => m.TracePage),
);
export const MetricsPage = Component.lazy('MetricsPage', () =>
  import('./apps/metrics/MetricsPage.ts').then((m) => m.MetricsPage),
);
export const ErrorsPage = Component.lazy('ErrorsPage', () =>
  import('./apps/errors/ErrorsPage.ts').then((m) => m.ErrorsPage),
);
export const AlertsPage = Component.lazy('AlertsPage', () =>
  import('./apps/alerts/AlertsPage.ts').then((m) => m.AlertsPage),
);
export const VitalsPage = Component.lazy('VitalsPage', () =>
  import('./apps/vitals/VitalsPage.ts').then((m) => m.VitalsPage),
);
export const AnalyticsPage = Component.lazy('AnalyticsPage', () =>
  import('./apps/analytics/AnalyticsPage.ts').then((m) => m.AnalyticsPage),
);
export const EventsPage = Component.lazy('EventsPage', () =>
  import('./apps/events/EventsPage.ts').then((m) => m.EventsPage),
);
export const SessionsPage = Component.lazy('SessionsPage', () =>
  import('./apps/sessions/SessionsPage.ts').then((m) => m.SessionsPage),
);
export const SessionPage = Component.lazy('SessionPage', () =>
  import('./apps/sessions/SessionPage.ts').then((m) => m.SessionPage),
);
export const FlagsPage = Component.lazy('FlagsPage', () =>
  import('./apps/flags/FlagsPage.ts').then((m) => m.FlagsPage),
);
export const FlagPage = Component.lazy('FlagPage', () =>
  import('./apps/flags/FlagPage.ts').then((m) => m.FlagPage),
);
export const JobsPage = Component.lazy('JobsPage', () =>
  import('./apps/jobs/JobsPage.ts').then((m) => m.JobsPage),
);
export const EmailPage = Component.lazy('EmailPage', () =>
  import('./apps/email/EmailPage.ts').then((m) => m.EmailPage),
);
export const RealtimePage = Component.lazy('RealtimePage', () =>
  import('./apps/realtime/RealtimePage.ts').then((m) => m.RealtimePage),
);
export const DatabasePage = Component.lazy('DatabasePage', () =>
  import('./apps/database/DatabasePage.ts').then((m) => m.DatabasePage),
);
export const StoragePage = Component.lazy('StoragePage', () =>
  import('./apps/storage/StoragePage.ts').then((m) => m.StoragePage),
);
export const SecretsPage = Component.lazy('SecretsPage', () =>
  import('./apps/secrets/SecretsPage.ts').then((m) => m.SecretsPage),
);
export const CostPage = Component.lazy('CostPage', () =>
  import('./apps/cost/CostPage.ts').then((m) => m.CostPage),
);
export const SettingsPage = Component.lazy('SettingsPage', () =>
  import('./apps/settings/SettingsPage.ts').then((m) => m.SettingsPage),
);
export const OrgsPage = Component.lazy('OrgsPage', () => import('./OrgsPage.ts').then((m) => m.OrgsPage));
export const OrgPage = Component.lazy('OrgPage', () => import('./OrgPage.ts').then((m) => m.OrgPage));
export const PlatformPage = Component.lazy('PlatformPage', () =>
  import('./PlatformPage.ts').then((m) => m.PlatformPage),
);
