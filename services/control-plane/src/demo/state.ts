/**
 * What the demo's tables hold as it starts: its apps in their orgs, their stages and deployments (each with
 * the manifest the real API reads), flag rules and experiments, alert rules with the week of state changes
 * the evaluator would have made of the demo's minutes, who may open each app's stages, its documents, sent
 * mail, secrets, board and what people changed. The real repositories read and write these in memory.
 */
import {
  type AlertEvent,
  type AlertRule,
  type AppAccess,
  type DeploymentEventEntry,
  type DeploymentRecord,
  EMAIL_MESSAGE_DAYS,
  manifestChanges,
  payloadJsonSchema,
  seriesUnit,
  telemetryKeys,
  wentLive,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import { Schema } from 'effect';
import { accessKeyFor, membersFingerprint } from '../access.ts';
import type { MemoryDynamo } from '../aws/memory.ts';
import { chart } from '../board.ts';
import {
  alertRuleItem,
  type AppItem,
  appItem,
  type BoardItem,
  boardKey,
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
import { activityRow } from '../repos/activity.ts';
import { pastEvents } from './activity.ts';
import { demoExperimentsAtStart, demoFlagsAtStart, manifestAnalytics } from './analytics.ts';
import {
  APP_COSTS,
  APPS,
  type DemoApp,
  deploymentsOf,
  findApp,
  INCIDENT,
  prodCompute,
  resetServed,
  ROLLED_BACK,
  stagesOf,
  T0,
} from './data.ts';
import { seedDocuments } from './documents.ts';
import { messageRow, messagesIn } from './emails.ts';
import { resetFiles } from './files.ts';
import { alertEvaluator } from './observe.ts';
import { DEMO_PLATFORM, initialOrgs } from './orgs.ts';
import { secretItem } from './services.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** The demo's tables, as the foundation names them. */
export const DEMO_TABLES = { state: 'platform', telemetry: 'platform-telemetry' } as const;

/** Keys the demo's own sessions and stages' access keys; nothing it signs leaves the demo. */
export const DEMO_SESSION_KEY = new TextEncoder().encode('the demo signs with this key, only itself');

/**
 * Who may open each app's stages as the demo starts: notes is for its writing
 * group and a few readers beside them; atlas keeps its previews to its org.
 * The other apps have never set one (open).
 */
const ACCESS: Readonly<Record<string, AppAccess>> = {
  atlas: { protect: 'previews', members: [], emails: [] },
  notes: { protect: 'all', members: ['jo-marsh'], emails: ['lena@example.net', '@example.org'] },
};

const text = Schema.String;

/** The payload schemas of each app's `plat.config.ts`, as the CLI turns them into JSON Schema. */
const SCHEMAS: Readonly<Record<string, Record<'queues' | 'events' | 'channels', Record<string, unknown>>>> = {
  atlas: {
    queues: {
      refresh: payloadJsonSchema(
        Schema.Struct({
          source: text.annotate({ description: 'The source to fetch' }).check(Schema.isNonEmpty()),
          reason: Schema.Literals(['scheduled', 'manual']),
        }),
      ),
    },
    events: {
      'source.updated': payloadJsonSchema(
        Schema.Struct({ id: text, status: Schema.Literals(['ok', 'failing', 'paused']) }),
      ),
    },
    channels: {},
  },
  notes: {
    queues: {},
    events: {},
    channels: {
      'notes/*': payloadJsonSchema(
        Schema.Union([
          Schema.Struct({
            type: Schema.Literal('cursor'),
            user: text,
            x: Schema.Finite,
            y: Schema.Finite,
          }),
          Schema.Struct({
            type: Schema.Literal('edit'),
            user: text,
            rev: Schema.Int,
            chars: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
          }),
          Schema.Struct({
            type: Schema.Literal('presence'),
            user: text,
            status: Schema.Literals(['here', 'away']),
          }),
        ]),
      ),
      announcements: payloadJsonSchema(
        Schema.Struct({ message: text.check(Schema.isMaxLength(200)), until: Schema.optional(text) }),
      ),
    },
  },
  inbox: {
    queues: {
      send: payloadJsonSchema(
        Schema.Struct({
          template: Schema.Literals(['reply-received', 'confirm-email']),
          thread: Schema.optional(text),
        }),
      ),
    },
    events: {},
    channels: {},
  },
};

/**
 * A demo app's `plat.config.ts` as the CLI evaluated it at `at`: what the manifest of a deployment
 * made then says. Each app's config has changed since its first ones, so its deployments' pages have
 * changes to list.
 */
function demoConfig(app: DemoApp, at: number) {
  const { name } = app.record;
  const since = (then: number) => at >= then;
  const parallel = since(INCIDENT.from);
  const { flags, ...analytics } = manifestAnalytics(name);
  const ranked = since(T0 - 2.3 * DAY);
  const secrets = Object.entries(app.secrets ?? {}).filter(
    ([secret]) => secret !== 'RANKING_KEY' || since(T0 - 6 * DAY),
  );
  return {
    name,
    web: {
      server: 'src/server.ts',
      static: 'dist',
      spa: true,
      compute: 'auto',
      timeoutSeconds: name === 'atlas' && !since(T0 - 4 * HOUR) ? 15 : 30,
      memoryMb: 512,
      serverRoutes: ['/api/'],
    },
    auth: true,
    db: app.db,
    queues: Object.fromEntries(
      app.jobs
        .filter((j) => j.kind === 'queue')
        .map((j) => [
          j.name,
          j.name === 'refresh'
            ? { timeoutSeconds: parallel ? 60 : 30, maxAttempts: 2, concurrency: parallel ? 8 : 2 }
            : { timeoutSeconds: 60, maxAttempts: 3 },
        ]),
    ),
    events: app.jobs.filter((j) => j.kind === 'event').map((j) => j.name),
    crons: Object.fromEntries(
      app.jobs
        .filter((j) => j.kind === 'cron')
        .map((j) => [
          j.name,
          {
            schedule: j.name === 'digest' && !ranked ? '0 6 * * *' : (j.schedule ?? '0 7 * * *'),
            timeoutSeconds: 60,
          },
        ]),
    ),
    storage: Object.fromEntries(
      app.storage.map((store) => [store, { public: app.publicStorage?.includes(store) ?? false }]),
    ),
    secrets: Object.fromEntries(secrets.map(([secret, description]) => [secret, { description }])),
    ...(app.channels
      ? {
          realtime: {
            subscribe: 'signed-in',
            channels: Object.fromEntries(
              app.channels
                .filter((channel) => channel !== 'announcements' || since(T0 - DAY))
                .map((channel) => [channel, {}]),
            ),
          },
        }
      : {}),
    ...(app.email ? { email: { name: 'Inbox', dailyLimit: 200, keepBodies: since(T0 - 2 * DAY) } } : {}),
    ...(name === 'notes' ? { e2ee: true } : {}),
    ...(SCHEMAS[name] ? { schemas: SCHEMAS[name] } : {}),
    ...analytics,
    flags: {
      ...Object.fromEntries(Object.entries(flags).filter(([flag]) => flag !== 'new-ranking' || ranked)),
      ...(name === 'atlas' && !parallel ? { 'digest-preview': {} } : {}),
    },
  };
}

/**
 * The secrets set as the demo starts, and since when: RANKING_KEY only on prod, so atlas's preview lacks it.
 */
const SECRETS: ReadonlyArray<Parameters<typeof secretItem>> = [
  ['atlas', 'FEED_TOKEN', undefined, iso(T0 - 12 * DAY - 2 * HOUR)],
  ['atlas', 'RANKING_KEY', 'prod', iso(T0 - 12 * DAY - HOUR)],
  ['atlas', 'SENTRY_DSN', undefined, iso(T0 - 40 * DAY)],
  ['inbox', 'UNSUBSCRIBE_KEY', 'prod', iso(T0 - 20 * DAY)],
];

/** The metrics board atlas's people made; the other apps have the platform's own choice. */
const ATLAS_BOARD: BoardItem = {
  charts: [
    chart(
      'requests-by-status',
      'Requests by status',
      { metric: 'requests', stat: 'count', groupBy: 'status' },
      'bar',
    ),
    chart(
      'p95-latency-by-route',
      'p95 latency by route',
      {
        metric: 'latency',
        stat: 'p95',
        filter: { routes: ['GET /api/search', 'GET /api/items/:id', 'GET /api/sources'] },
        groupBy: 'route',
      },
      'line',
    ),
    chart(
      'runs-of-refresh',
      'Runs of refresh',
      { metric: 'jobs', stat: 'count', filter: { jobs: ['queue:refresh'] }, groupBy: 'outcome' },
      'bar',
    ),
    chart(
      'sum-of-items-indexed',
      'Sum of items_indexed',
      { metric: 'custom', stat: 'sum', filter: { names: ['items_indexed'] } },
      'area',
    ),
    chart(
      'sum-of-feed-bytes',
      'Sum of feed_bytes',
      { metric: 'custom', stat: 'sum', filter: { names: ['feed_bytes'] } },
      'line',
    ),
    chart(
      'rate-limit-search-per-user',
      'Rate limit search-per-user',
      { metric: 'rate_limit', stat: 'count', filter: { names: ['search-per-user'] }, groupBy: 'outcome' },
      'bar',
    ),
  ],
  updatedAt: iso(T0 - 7 * DAY + 20 * MIN),
  updatedBy: 'demo',
};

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

/**
 * Each app's deployments as items, with the manifest its build carried and how that differs from the
 * one live before it, as the deployer stores them when one succeeds.
 */
const deploymentItemsOf = (app: DemoApp): DeploymentItem[] =>
  app.stages.flatMap((stage) => {
    const deployments = deploymentsOf(app.record.name, stage).map(({ events, ...d }) => ({
      ...d,
      manifest: parseManifestSync(demoConfig(app, Date.parse(d.finishedAt!))),
      events,
    }));
    const undone =
      app.record.name === ROLLED_BACK.app && stage === ROLLED_BACK.stage
        ? deployments.findIndex((d) => d.status === 'rolled_back')
        : -1;
    return deployments.map((d, i): DeploymentItem => {
      if (!wentLive(d)) return d;
      const before = deployments.slice(i + 1).find((x) => x.status === 'succeeded');
      return {
        ...d,
        route: routeOf(app, d, null),
        ...(before ? { changes: manifestChanges(before.manifest, d.manifest) } : {}),
        ...(undone >= 0 && i === undone + 1
          ? {
              switchedTo: [{ at: iso(ROLLED_BACK.at), by: ROLLED_BACK.by, from: deployments[undone]!.id }],
            }
          : {}),
      };
    });
  });

/** What the router has of a stage while it serves a deployment, with its access key where it has one. */
function routeOf(
  app: DemoApp,
  { id, stage, compute }: Pick<DeploymentRecord, 'id' | 'stage' | 'compute'>,
  key: string | null,
): NonNullable<StageItem['route']> {
  const { name } = app.record;
  return {
    v: 1,
    app: name,
    stage,
    d: id,
    o: `${name}-${stage}.server.example.com`,
    ...(compute === 'request' ? { c: 'r' as const } : {}),
    s: `sites/${name}/${stage}/${id}`,
    r: ['/api/'],
    spa: 1,
    ...(app.publicStorage ? { p: [...app.publicStorage] } : {}),
    ...(key ? { g: key } : {}),
  };
}

/**
 * Each app's stages as items, up at the last check. Prod's server mode came
 * from the compute chooser's estimate a few hours before the demo started;
 * on `auto`, a mode 25% cheaper three days running takes over, and inbox is
 * two days into its move.
 */
const stageItemsOf = (app: DemoApp, item: AppItem, now: number): StageItem[] =>
  stagesOf(app).map((stage) => {
    const key = accessKeyFor(DEMO_SESSION_KEY, item, stage.stage, membersFingerprint(DEMO_PLATFORM));
    const s = { ...stage, route: routeOf(app, { ...stage, id: stage.currentDeployment! }, key) };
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
  resetFiles();
  resetServed();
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
    const item = apps.find((a) => a.name === demo.record.name)!;
    for (const stage of stageItemsOf(demo, item, now)) db.put(DEMO_TABLES.state, stageItem(stage));
    for (const d of deploymentItemsOf(demo)) {
      for (const row of deploymentItems({ ...d, events: [] })) db.put(DEMO_TABLES.state, row);
      writeLog(db, d.id, d.events);
    }
    seedDocuments(db, DEMO_TABLES.telemetry, demo);
    for (const stage of demo.stages)
      for (const m of messagesIn(demo, stage, now - EMAIL_MESSAGE_DAYS * DAY, now))
        db.put(DEMO_TABLES.telemetry, messageRow(demo, stage, m));
  }
  for (const secret of SECRETS) db.put(DEMO_TABLES.telemetry, secretItem(...secret));
  db.put(DEMO_TABLES.state, { ...boardKey('atlas'), ...ATLAS_BOARD });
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
  for (const { app, at, event } of pastEvents(DEMO_RULES))
    db.put(DEMO_TABLES.telemetry, activityRow(app, at, event));
}

/** A deployment's event log, as the deployer appends it: one batch, counted. */
function writeLog(db: MemoryDynamo, id: string, events: ReadonlyArray<DeploymentEventEntry>): void {
  const first = events[0];
  if (!first) return;
  db.put(DEMO_TABLES.state, { ...deploymentLogKey(id, first.ts, '0'), events });
  db.put(DEMO_TABLES.state, { ...deploymentLogCountKey(id), entries: events.length });
}
