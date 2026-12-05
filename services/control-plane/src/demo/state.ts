/**
 * What the demo's tables hold as it starts: its apps in their orgs, their
 * stages and deployments (each with the manifest the real API reads), flag
 * rules and experiments, alert rules with the week of state changes the
 * evaluator would have made of the demo's minutes, and who may open each
 * app's stages. The real repositories read and write these in memory.
 */
import {
  type AlertEvent,
  type AlertRule,
  type AppAccess,
  type DeploymentEventEntry,
  seriesUnit,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import type { MemoryDynamo } from '../aws/memory.ts';
import {
  alertRuleItem,
  type AppItem,
  appItem,
  type DeploymentItem,
  deploymentItems,
  deploymentLogCountKey,
  deploymentLogKey,
  experimentItem,
  flagItem,
  type OrgItem,
  orgItem,
  type StageItem,
  stageItem,
} from '../records.ts';
import { demoExperimentsAtStart, demoFlagsAtStart, manifestAnalytics } from './analytics.ts';
import { APP_COSTS, APPS, type DemoApp, deploymentsOf, findApp, prodCompute, stagesOf, T0 } from './data.ts';
import { alertEvaluator } from './observe.ts';
import { initialOrgs } from './orgs.ts';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** The demo's tables, as the foundation names them. */
export const DEMO_TABLES = { state: 'platform', telemetry: 'platform-telemetry' } as const;

/**
 * Who may open each app's stages as the demo starts: notes is for its writing
 * group and a few readers beside them; atlas keeps its previews to its org.
 * The other apps have never set one (open).
 */
const ACCESS: Readonly<Record<string, AppAccess>> = {
  atlas: { protect: 'previews', members: [], emails: [] },
  notes: { protect: 'all', members: ['jo-marsh'], emails: ['lena@example.net', '@example.org'] },
};

/** A demo app's `plat.config.ts`, as the CLI evaluates it: what each deployment's manifest is. */
const demoConfig = (app: DemoApp) => ({
  name: app.record.name,
  web: {
    server: 'src/server.ts',
    static: 'dist',
    spa: true,
    compute: 'auto',
    timeoutSeconds: 30,
    memoryMb: 512,
    serverRoutes: ['/api/'],
  },
  auth: true,
  db: app.db,
  queues: Object.fromEntries(
    app.jobs
      .filter((j) => j.kind === 'queue')
      .map((j) => [j.name, { memoryMb: 512, timeoutSeconds: 60, maxAttempts: 3 }]),
  ),
  events: app.jobs.filter((j) => j.kind === 'event').map((j) => j.name),
  crons: Object.fromEntries(
    app.jobs
      .filter((j) => j.kind === 'cron')
      .map((j) => [j.name, { schedule: j.schedule ?? '0 7 * * *', memoryMb: 512, timeoutSeconds: 60 }]),
  ),
  storage: [...app.storage],
  secrets: ['FEED_TOKEN', 'RANKING_KEY'],
  ...(app.realtime ? { realtime: { subscribe: 'signed-in', channels: { 'notes/*': {} } } } : {}),
  ...(app.email ? { email: { name: 'Inbox', dailyLimit: 200 } } : {}),
  ...manifestAnalytics(app.record.name),
});

/** Rules start this long before T0: the evaluator has checked them every minute since. */
const RULES_SINCE = 7 * DAY;

const rule = (
  id: string,
  app: string,
  name: string,
  query: AlertRule['query'],
  op: 'above' | 'below',
  threshold: number,
  minutes: AlertRule['condition']['minutes'],
): AlertRule => ({
  id,
  app,
  name,
  stage: 'prod',
  query,
  condition: { op, threshold, minutes },
  missing: 'ok',
  notify: true,
  enabled: true,
  state: 'ok',
  createdBy: 'demo',
  createdAt: iso(T0 - RULES_SINCE),
  updatedAt: iso(T0 - RULES_SINCE),
});

/** The demo's own rules: the incident broke atlas's 5xx rule's quiet, and throttling keeps its jobs' firing. */
const DEMO_RULES: ReadonlyArray<AlertRule> = [
  rule(
    'a_5xx',
    'atlas',
    'Requests failing',
    { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } },
    'above',
    2.5,
    10,
  ),
  rule(
    'a_p95',
    'atlas',
    'Search is slow',
    { metric: 'latency', stat: 'p95', filter: { routes: ['GET /api/search'] } },
    'above',
    600,
    10,
  ),
  rule(
    'a_jobs',
    'atlas',
    'Refresh jobs failing',
    { metric: 'jobs', stat: 'count', filter: { jobs: ['queue:refresh'], outcome: 'error' } },
    'above',
    3,
    15,
  ),
  rule(
    'n_5xx',
    'notes',
    'Requests failing',
    { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } },
    'above',
    2,
    30,
  ),
];

/**
 * What evaluates each demo rule, by id: it carries on from the minute it was
 * last asked, so reseeding the demo doesn't read the week again.
 */
const evaluators = new Map<string, ReturnType<typeof alertEvaluator>>();

/** A rule as of `now` and its state changes: what the evaluator made of the week of minutes before. */
function evaluated(r: AlertRule, now: number): { readonly rule: AlertRule; readonly events: AlertEvent[] } {
  let evaluate = evaluators.get(r.id);
  if (!evaluate) {
    evaluate = alertEvaluator(findApp(r.app)!, r, T0 - RULES_SINCE);
    evaluators.set(r.id, evaluate);
  }
  const t = evaluate(now);
  return {
    rule: {
      ...r,
      state: t.state,
      ...(t.value === null ? {} : { value: t.value }),
      stateSince: iso(t.since ?? T0 - RULES_SINCE),
      evaluatedAt: iso(t.evaluatedAt),
    },
    events: t.changes.map((c) => ({
      ts: iso(c.ts),
      rule: r.id,
      name: r.name,
      stage: r.stage,
      from: c.from,
      to: c.to,
      value: c.value,
      threshold: r.condition.threshold,
      unit: seriesUnit(r.query),
    })),
  };
}

/** The demo's apps as items, in their first orgs. */
const appItems = (): AppItem[] =>
  APPS.map(({ record: { owners: _owners, ...app } }) => ({
    ...app,
    ...(ACCESS[app.name] ? { access: ACCESS[app.name] } : {}),
  }));

/** Each app's deployments as items, with the manifest its build carried. */
const deploymentItemsOf = (app: DemoApp): DeploymentItem[] => {
  const manifest = parseManifestSync(demoConfig(app));
  return deploymentsOf(app.record.name).map(({ events, ...d }) => ({ ...d, manifest, events }));
};

/**
 * Each app's stages as items, up at the last check. Prod's server mode came
 * from the compute chooser's estimate a few hours before the demo started;
 * on `auto`, a mode 25% cheaper three days running takes over, and inbox is
 * two days into its move.
 */
const stageItemsOf = (app: DemoApp, now: number): StageItem[] =>
  stagesOf(app).map((s) => {
    if (s.stage !== 'prod') return { ...s, up: true };
    const c = APP_COSTS[app.record.name] ?? { request: 1, instance: 2.4, rest: 0 };
    const streak = prodCompute(app.record.name) === 'instance' && c.request < c.instance * 0.75;
    return {
      ...s,
      up: true,
      computeEstimate: {
        at: iso(T0 - 7 * HOUR),
        request: { monthlyUsd: c.request, coldStartsPerMonth: 1800 },
        instance: { monthlyUsd: c.instance, environmentHoursPerMonth: 744 },
        requestsPerMonth: Math.round(app.peak * 60 * 24 * 30 * 0.55),
        days: 7,
      },
      ...(streak ? { computeStreak: { to: 'request' as const, days: 2, day: iso(now).slice(0, 10) } } : {}),
    };
  });

/** Writes the demo's tables as it starts, `now` being when its rules were last checked. */
export function seedDemo(db: MemoryDynamo, now: number): void {
  db.clear();
  const apps = appItems();
  const orgs: OrgItem[] = initialOrgs().map((o) => ({
    ...o,
    apps: apps
      .filter((a) => a.org === o.name)
      .map((a) => a.name)
      .toSorted(),
    version: 1,
  }));
  for (const org of orgs) db.put(DEMO_TABLES.state, orgItem(org));
  for (const app of apps) db.put(DEMO_TABLES.state, appItem(app));
  for (const demo of APPS) {
    for (const stage of stageItemsOf(demo, now)) db.put(DEMO_TABLES.state, stageItem(stage));
    for (const d of deploymentItemsOf(demo)) {
      for (const item of deploymentItems({ ...d, events: [] })) db.put(DEMO_TABLES.state, item);
      writeLog(db, d.id, d.events);
    }
  }
  for (const flag of demoFlagsAtStart()) db.put(DEMO_TABLES.state, flagItem(flag));
  for (const x of demoExperimentsAtStart()) db.put(DEMO_TABLES.state, experimentItem(x));
  for (const r of DEMO_RULES) {
    const { rule: current, events } = evaluated(r, now);
    db.put(DEMO_TABLES.state, alertRuleItem(current));
    for (const { ts, ...e } of events)
      db.put(DEMO_TABLES.telemetry, {
        pk: telemetryKeys.alerts(r.app, e.stage),
        sk: `${ts}#${e.rule}`,
        ...e,
      });
  }
}

/** A deployment's event log, as the deployer appends it: one batch, counted. */
function writeLog(db: MemoryDynamo, id: string, events: ReadonlyArray<DeploymentEventEntry>): void {
  const first = events[0];
  if (!first) return;
  db.put(DEMO_TABLES.state, { ...deploymentLogKey(id, first.ts, '0'), events });
  db.put(DEMO_TABLES.state, { ...deploymentLogCountKey(id), entries: events.length });
}
