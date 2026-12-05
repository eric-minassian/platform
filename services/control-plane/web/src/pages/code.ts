/**
 * Where each route's page is: its path, as `routes.ts` has it (`routes.test.ts` keeps them the
 * same), and its code, which the page's lazy component loads (`index.ts`) and `../preload.ts`
 * starts for the page the URL names as the console starts. It imports nothing, so that script runs
 * before the console's own code. Nothing may import a page statically, or the bundler keeps it in
 * the importing chunk.
 */
export const PAGE_CODE = {
  Login: { path: '/login', load: () => import('./LoginPage.ts') },
  Apps: { path: '/', load: () => import('./AppsPage.ts') },
  Orgs: { path: '/orgs', load: () => import('./OrgsPage.ts') },
  Org: { path: '/orgs/:org', load: () => import('./OrgPage.ts') },
  Platform: { path: '/platform', load: () => import('./PlatformPage.ts') },
  Overview: { path: '/apps/:app', load: () => import('./apps/OverviewPage.ts') },
  Deployments: {
    path: '/apps/:app/deployments',
    load: () => import('./apps/deployments/DeploymentsPage.ts'),
  },
  Deployment: {
    path: '/apps/:app/deployments/:deployment',
    load: () => import('./apps/deployments/DeploymentPage.ts'),
  },
  Logs: { path: '/apps/:app/logs', load: () => import('./apps/logs/LogsPage.ts') },
  Traces: { path: '/apps/:app/traces', load: () => import('./apps/traces/TracesPage.ts') },
  Trace: { path: '/apps/:app/traces/:trace', load: () => import('./apps/traces/TracePage.ts') },
  Metrics: { path: '/apps/:app/metrics', load: () => import('./apps/metrics/MetricsPage.ts') },
  Errors: { path: '/apps/:app/errors', load: () => import('./apps/errors/ErrorsPage.ts') },
  Alerts: { path: '/apps/:app/alerts', load: () => import('./apps/alerts/AlertsPage.ts') },
  Vitals: { path: '/apps/:app/vitals', load: () => import('./apps/vitals/VitalsPage.ts') },
  Analytics: { path: '/apps/:app/analytics', load: () => import('./apps/analytics/AnalyticsPage.ts') },
  Events: { path: '/apps/:app/events', load: () => import('./apps/events/EventsPage.ts') },
  Sessions: { path: '/apps/:app/sessions', load: () => import('./apps/sessions/SessionsPage.ts') },
  Session: { path: '/apps/:app/sessions/:sid', load: () => import('./apps/sessions/SessionPage.ts') },
  Flags: { path: '/apps/:app/flags', load: () => import('./apps/flags/FlagsPage.ts') },
  Flag: { path: '/apps/:app/flags/:flag', load: () => import('./apps/flags/FlagPage.ts') },
  Jobs: { path: '/apps/:app/jobs', load: () => import('./apps/jobs/JobsPage.ts') },
  Email: { path: '/apps/:app/email', load: () => import('./apps/email/EmailPage.ts') },
  Realtime: { path: '/apps/:app/realtime', load: () => import('./apps/realtime/RealtimePage.ts') },
  Database: { path: '/apps/:app/database', load: () => import('./apps/database/DatabasePage.ts') },
  Storage: { path: '/apps/:app/storage', load: () => import('./apps/storage/StoragePage.ts') },
  Secrets: { path: '/apps/:app/secrets', load: () => import('./apps/secrets/SecretsPage.ts') },
  Cost: { path: '/apps/:app/cost', load: () => import('./apps/cost/CostPage.ts') },
  Settings: { path: '/apps/:app/settings', load: () => import('./apps/settings/SettingsPage.ts') },
  AppNotFound: { path: '/apps/:app/*', load: () => import('./NotFoundPage.ts') },
  NotFound: { path: '/*', load: () => import('./NotFoundPage.ts') },
};
