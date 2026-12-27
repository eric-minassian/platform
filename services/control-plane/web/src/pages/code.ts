/**
 * Where each route's page is: its path, as `routes.ts` has it (`routes.test.ts` keeps them the
 * same), and its code, which the page's lazy component loads (`index.ts`) and `../preload.ts`
 * starts for the page the URL names as the console starts. It imports nothing, so that script runs
 * before the console's own code. Nothing may import a page statically, or the bundler keeps it in
 * the importing chunk. A path of fixed words comes before one with a param in their place
 * (`/deployments/compare` before `/deployments/:deployment`): the first that matches is the page's.
 */
export const PAGE_CODE = {
  Login: { path: '/login', load: () => import('./LoginPage.ts') },
  Apps: { path: '/', load: () => import('./AppsPage.ts') },
  Orgs: { path: '/orgs', load: () => import('./OrgsPage.ts') },
  Org: { path: '/orgs/:org', load: () => import('./OrgPage.ts') },
  Platform: { path: '/platform', load: () => import('./PlatformPage.ts') },
  Overview: { path: '/apps/:app', load: () => import('./apps/overview/OverviewPage.ts') },
  Issues: { path: '/apps/:app/issues', load: () => import('./apps/issues/IssuesPage.ts') },
  Issue: { path: '/apps/:app/issues/:issue', load: () => import('./apps/issues/IssuePage.ts') },
  Deployments: {
    path: '/apps/:app/deployments',
    load: () => import('./apps/deployments/DeploymentsPage.ts'),
  },
  Compare: {
    path: '/apps/:app/deployments/compare',
    load: () => import('./apps/deployments/ComparePage.ts'),
  },
  Deployment: {
    path: '/apps/:app/deployments/:deployment',
    load: () => import('./apps/deployments/DeploymentPage.ts'),
  },
  Activity: { path: '/apps/:app/activity', load: () => import('./apps/activity/ActivityPage.ts') },
  Logs: { path: '/apps/:app/logs', load: () => import('./apps/logs/LogsPage.ts') },
  Trace: { path: '/apps/:app/traces/:trace', load: () => import('./apps/logs/TracePage.ts') },
  Database: { path: '/apps/:app/database', load: () => import('./apps/database/DatabasePage.ts') },
  Collection: {
    path: '/apps/:app/database/:collection',
    load: () => import('./apps/database/CollectionPage.ts'),
  },
  Storage: { path: '/apps/:app/storage', load: () => import('./apps/storage/StoragePage.ts') },
  Store: { path: '/apps/:app/storage/:store', load: () => import('./apps/storage/StorePage.ts') },
  Jobs: { path: '/apps/:app/jobs', load: () => import('./apps/jobs/JobsPage.ts') },
  Job: { path: '/apps/:app/jobs/:kind/:name', load: () => import('./apps/jobs/JobPage.ts') },
  Email: { path: '/apps/:app/email', load: () => import('./apps/email/EmailPage.ts') },
  Realtime: { path: '/apps/:app/realtime', load: () => import('./apps/realtime/RealtimePage.ts') },
  Channel: { path: '/apps/:app/realtime/:channel', load: () => import('./apps/realtime/ChannelPage.ts') },
  Metrics: { path: '/apps/:app/metrics', load: () => import('./apps/metrics/MetricsPage.ts') },
  Map: { path: '/apps/:app/map', load: () => import('./apps/map/MapPage.ts') },
  Cost: { path: '/apps/:app/cost', load: () => import('./apps/cost/CostPage.ts') },
  Traffic: { path: '/apps/:app/traffic', load: () => import('./apps/traffic/TrafficPage.ts') },
  Events: { path: '/apps/:app/events', load: () => import('./apps/events/EventsPage.ts') },
  Sessions: { path: '/apps/:app/sessions', load: () => import('./apps/sessions/SessionsPage.ts') },
  Session: { path: '/apps/:app/sessions/:sid', load: () => import('./apps/sessions/SessionPage.ts') },
  Flags: { path: '/apps/:app/flags', load: () => import('./apps/flags/FlagsPage.ts') },
  Flag: { path: '/apps/:app/flags/:flag', load: () => import('./apps/flags/FlagPage.ts') },
  Settings: { path: '/apps/:app/settings', load: () => import('./apps/settings/SettingsPage.ts') },
  AppNotFound: { path: '/apps/:app/*', load: () => import('./NotFoundPage.ts') },
  NotFound: { path: '/*', load: () => import('./NotFoundPage.ts') },
};
