/**
 * A demo of the control plane API for working on the console without AWS:
 * `pnpm web:demo` serves `PlatformApi` on http://127.0.0.1:8787 with the
 * sample apps and telemetry of `data.ts`, signed in as an admin, and the
 * console's dev server (`pnpm web:dev`) proxies to it. Alert rules, orgs,
 * which org each app is in and who may open its stages are kept in memory;
 * other writes answer as the real API would without changing anything. Also what `pnpm web:shots` photographs, so screenshots never show
 * real data.
 */
import { toFetchHandler } from '@ericminassian/platform';
import {
  type AlertEvent,
  type AlertRule,
  type AppSummary,
  BINDINGS_ENV,
  type Bindings,
  checkSeriesQuery,
  durationPercentile,
  type LogLine,
  names,
  newId,
  QUERY_RESOLUTION_MS,
  type ResolvedManifest,
  stageFeatures,
  stageProtected,
} from '@ericminassian/platform-core';
import {
  Authenticated,
  BadRequest,
  Conflict,
  CurrentPrincipal,
  NotFound,
  PlatformApi,
} from '@ericminassian/platform-core/platform-api';
import { startServer } from '@ericminassian/platform/server';
import { Effect, Layer, Stream } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import controlPlane from '../../plat.config.ts';
import { RequestValidationLive, RouterErrorsLive } from '../api/errors.ts';
import { directoryDays, publicApp } from '../api/public.ts';
import { accessOf, resetAccess, setAccess } from './access.ts';
import { AnalyticsDemo, FlagsDemo, ReplayChunksDemo } from './analytics-api.ts';
import {
  BROWSER_METRICS,
  browserErrorGroups,
  browserSeries,
  browserLines,
  manifestAnalytics,
  viewTraceEvents,
  viewTraceSummaries,
} from './analytics.ts';
import {
  APPS,
  bucketTraffic,
  type DemoApp,
  deploymentsOf,
  diurnal,
  EDGE_PER_SERVER_REQUEST,
  findApp,
  INCIDENT,
  jobBucket,
  jobLastRun,
  noise,
  nowMinute,
  PAGE_VIEW_SHARE,
  pct,
  stageScale,
  stagesOf,
  T0,
} from './data.ts';
import {
  alertEvaluator,
  type AlertTimeline,
  buckets,
  errorEventTimes,
  errorGroups,
  logLines,
  matchesLine,
  requestsAt,
  revAt,
  routeTraffic,
  series,
  traceEvents,
  traceSummaries,
  type Window,
} from './observe.ts';
import {
  canSeeApp,
  currentCaller,
  DEMO_PLATFORM,
  moveApp,
  orgOfApp,
  OrgsDemo,
  ownersOfApp,
  resetOrgs,
} from './orgs.ts';
import { demoApp, resOf, storedRes, windowOf } from './window.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** The stage's log lines with the browser's among them. */
const linesOf = (app: DemoApp, stage: string, w: Window, opts: Parameters<typeof logLines>[3]) =>
  logLines(app, stage, w, { ...opts, extra: (minute) => browserLines(app, stage, minute) });

/** Crons run by hand ("Run now"): when each finishes, by `app/stage/name`. Kept in memory, like alert rules. */
const manualRuns = new Map<string, number>();

/** A job's last run: its schedule's, or a run by hand once that has finished. */
const lastRunOf = (app: string, stage: string, job: DemoApp['jobs'][number]): number => {
  const manual = manualRuns.get(`${app}/${stage}/${job.name}`);
  const scheduled = jobLastRun(job, stage);
  return manual !== undefined && manual <= Date.now() ? Math.max(manual, scheduled) : scheduled;
};

// ---------------------------------------------------------------------------
// In-memory state: alert rules, triage
// ---------------------------------------------------------------------------

/** Rules start this long before T0; they've been evaluated every minute since, and still are. */
const RULES_SINCE = 7 * DAY;

/** What evaluates each of the demo's own rules, by id, while its query and condition are unchanged. */
const evaluators = new Map<string, (to: number) => AlertTimeline & { readonly evaluatedAt: number }>();

/** State changes of rules whose query or condition was edited since: kept as history. */
const pastEvents: AlertEvent[] = [];

const eventsOf = (r: AlertRule, t: AlertTimeline): AlertEvent[] =>
  t.changes.map((c) => ({
    ts: iso(c.ts),
    rule: r.id,
    name: r.name,
    stage: r.stage,
    from: c.from,
    to: c.to,
    value: c.value,
    threshold: r.condition.threshold,
  }));

/** A rule as of this minute: a demo rule's state, value and check carried on to now. */
function current(r: AlertRule): AlertRule {
  const t = evaluators.get(r.id)?.(nowMinute());
  if (!t) return r;
  return {
    ...r,
    state: t.state,
    value: t.value,
    stateSince: iso(t.since ?? T0 - RULES_SINCE),
    evaluatedAt: iso(t.evaluatedAt),
  };
}

/** Every rule's state changes: the demo rules' up to now, and those kept from before an edit. */
const alertEvents = (): AlertEvent[] => [
  ...pastEvents,
  ...[...alertRules.values()].flatMap((r) => {
    const t = evaluators.get(r.id)?.(nowMinute());
    return t ? eventsOf(r, t) : [];
  }),
];

const rule = (
  id: string,
  app: string,
  name: string,
  query: AlertRule['query'],
  op: 'above' | 'below',
  threshold: number,
  minutes: AlertRule['condition']['minutes'],
): AlertRule => {
  const r: AlertRule = {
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
  };
  evaluators.set(id, evaluatorOf(r));
  return r;
};

/**
 * A demo rule's state, value and history: what the evaluator makes of the demo's minutes, from a
 * week before the server started (evaluated now, so the first read is quick) and on as it runs.
 */
function evaluatorOf(r: AlertRule) {
  const evaluate = alertEvaluator(findApp(r.app)!, r, T0 - RULES_SINCE);
  evaluate(nowMinute());
  return evaluate;
}

/** The demo's own rules, as it starts. */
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

const alertRules = new Map<string, AlertRule>(DEMO_RULES.map((r) => [r.id, r]));

const errorStatus = new Map<string, 'open' | 'resolved' | 'ignored'>();

/** Rules, their history, triage, runs by hand, orgs and access as the demo starts, undoing its writes. */
export function resetServerState(): void {
  resetOrgs();
  resetAccess();
  alertRules.clear();
  for (const r of DEMO_RULES) {
    alertRules.set(r.id, r);
    // An edit to what a rule watches dropped its evaluator.
    if (!evaluators.has(r.id)) evaluators.set(r.id, evaluatorOf(r));
  }
  pastEvents.length = 0;
  errorStatus.clear();
  manualRuns.clear();
}

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------

/** An app's record with its org and access as they are now, and that org's members as its owners. */
const recordOf = (app: DemoApp) => {
  const access = accessOf(app.record.name);
  return {
    ...app.record,
    org: orgOfApp(app.record.name),
    owners: ownersOfApp(app.record.name),
    ...(access ? { access } : {}),
  };
};

/** An app the caller can see: others are as good as missing. */
const visibleApp = (name: string): Effect.Effect<DemoApp, NotFound> =>
  canSeeApp(name) ? demoApp(name) : Effect.fail(NotFound.of(`app ${name}`));

function summary(app: DemoApp): AppSummary {
  const stages = stagesOf(app);
  const now = nowMinute();
  const hour = bucketTraffic(app, app.routes, now - HOUR, HOUR, 'prod');
  // As the API reads it: the hour now falls in and the 23 before it.
  const traffic = Array.from(
    { length: 24 },
    (_, i) =>
      bucketTraffic(app, app.routes, Math.floor(now / HOUR) * HOUR - (23 - i) * HOUR, HOUR, 'prod').req,
  );
  const rules = [...alertRules.values()].filter((r) => r.app === app.record.name).map(current);
  const last = deploymentsOf(app.record.name)[0];
  return {
    app: recordOf(app),
    stages,
    health: {
      up: true,
      reqPerMin: hour.req / 60,
      errorRate: hour.req ? hour.s5xx / hour.req : 0,
      p95: pct(hour.hist, 95),
    },
    costMonthToDateUsd: monthToDate(costDays(app.record.name)),
    ...(last ? { lastDeployment: last } : {}),
    traffic,
    alerts: { total: rules.length, alarm: rules.filter((r) => r.state === 'alarm').length },
    ...(stages.some((s) => s.stage === 'prod') ? { listed: true } : {}),
    // Every demo stage runs the same manifest.
    features: Object.fromEntries(
      stages.map((s) => [s.stage, stageFeatures(demoManifest(app) as unknown as ResolvedManifest)]),
    ),
    ...(app.hosts ? { hosts: [...app.hosts] } : {}),
  };
}

/**
 * Each app's server compute a month in either mode (the Cost page's
 * estimates, before the free tier) and the rest of its cost a day (table,
 * storage, mail). An app's days are the mode it runs in plus the rest, so its
 * month to date is in line with the estimate it's shown beside.
 */
const APP_COSTS: Record<string, { request: number; instance: number; rest: number }> = {
  atlas: { request: 3.9, instance: 2.6, rest: 0.02 },
  notes: { request: 2.9, instance: 2.5, rest: 0.012 },
  inbox: { request: 0.55, instance: 2.45, rest: 0.02 },
  shortlinks: { request: 0.04, instance: 2.1, rest: 0.001 },
};

/** The mode an app's prod runs in: shortlinks is quiet enough for request mode, the rest keep an instance. */
const prodCompute = (app: string) => (app === 'shortlinks' ? ('request' as const) : ('instance' as const));

const costDays = (app: string) =>
  Array.from({ length: 30 }, (_, i) => {
    const day = nowMinute() - (29 - i) * DAY;
    const c = APP_COSTS[app];
    const base = c ? c[prodCompute(app)] / 30 + c.rest : 0.01;
    return { date: iso(day).slice(0, 10), usd: Math.round(base * (0.8 + 0.4 * noise(day, 3)) * 1000) / 1000 };
  });

/** What `days` add up to in the current month: every month-to-date figure is this sum of the chart's days. */
const monthToDate = (days: ReadonlyArray<{ date: string; usd: number }>) => {
  const month = iso(Date.now()).slice(0, 7);
  return Math.round(days.filter((d) => d.date.startsWith(month)).reduce((n, d) => n + d.usd, 0) * 100) / 100;
};

/** The shared platform's days, and the account's: the platform's and every app's, so the parts add up. */
const sharedCostDays = () =>
  costDays('platform').map((d) => ({ ...d, usd: Math.round(d.usd * 25_000) / 1000 }));
const accountCostDays = () => {
  const apps = APPS.map((a) => costDays(a.record.name));
  return sharedCostDays().map((d, i) => ({
    date: d.date,
    usd: Math.round((d.usd + apps.reduce((n, days) => n + (days[i]?.usd ?? 0), 0)) * 1000) / 1000,
  }));
};

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

const readOnly = (what: string) =>
  Effect.fail(new Conflict({ code: 'demo', message: `The demo API doesn't ${what}.` }));

const SessionDemo = HttpApiBuilder.group(PlatformApi, 'session', (h) =>
  Effect.succeed(
    h.handleAll({
      cliLogin: () => readOnly('sign in the CLI'),
      me: () =>
        Effect.sync(() => {
          const { github, role } = currentCaller();
          return { github, role };
        }),
    }),
  ),
);

/** Every demo app's prod that anyone may open, listed, with its edge traffic by day. */
const PublicDemo = HttpApiBuilder.group(PlatformApi, 'public', (h) =>
  Effect.succeed(
    h.handleAll({
      apps: () => {
        const days = directoryDays(Date.now());
        const apps = APPS.flatMap((app) => {
          if (stageProtected(accessOf(app.record.name)?.protect, 'prod')) return [];
          const prod = stagesOf(app).find((s) => s.stage === 'prod');
          const live = deploymentsOf(app.record.name, 'prod').find((d) => d.id === prod?.currentDeployment);
          if (!prod || !live) return [];
          const requests = days.map(
            (day) => bucketTraffic(app, app.routes, day, DAY, 'prod').req * EDGE_PER_SERVER_REQUEST,
          );
          const pageViews = requests.map((n) => Math.round(n * PAGE_VIEW_SHARE));
          const url = app.hosts?.[0] ? `https://${app.hosts[0]}` : prod.url;
          return [publicApp(app.record, { ...prod, up: true }, live, live, { pageViews, requests }, url)];
        });
        return Effect.succeed({
          generatedAt: iso(Date.now()),
          days: days.map((d) => iso(d).slice(0, 10)),
          apps: apps.toSorted((a, b) => a.name.localeCompare(b.name)),
        });
      },
    }),
  ),
);

const AppsDemo = HttpApiBuilder.group(PlatformApi, 'apps', (h) =>
  Effect.succeed(
    h.handleAll({
      list: () => Effect.sync(() => APPS.filter((a) => canSeeApp(a.record.name)).map(summary)),
      create: () => readOnly('create apps'),
      get: ({ params }) => Effect.map(visibleApp(params.app), summary),
      // Moving an app to another org changes it in memory; its other fields stay as they are.
      update: ({ params, payload }) => {
        const to = payload.org;
        if (to === undefined || payload.description !== undefined || payload.repo !== undefined)
          return readOnly('change apps');
        return visibleApp(params.app).pipe(
          Effect.tap((a) => moveApp(a.record.name, to)),
          Effect.map(recordOf),
        );
      },
      setAccess: ({ params, payload }) => setAccess(params.app, payload, visibleApp(params.app)),
      remove: () => readOnly('remove apps'),
    }),
  ),
);

const StagesDemo = HttpApiBuilder.group(PlatformApi, 'stages', (h) =>
  Effect.succeed(
    h.handleAll({
      list: ({ params }) => Effect.map(demoApp(params.app), stagesOf),
      destroy: () => readOnly('destroy stages'),
      rollback: () => readOnly('roll back stages'),
    }),
  ),
);

/** A demo app's live manifest, as its deployments carry it. */
const demoManifest = (app: DemoApp) => ({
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
  auth: { enabled: true, required: false },
  db: app.db,
  queues: Object.fromEntries(
    app.jobs
      .filter((j) => j.kind === 'queue')
      .map((j) => [j.name, { memoryMb: 512, timeoutSeconds: 60, maxAttempts: 3 }]),
  ),
  events: app.jobs.filter((j) => j.kind === 'event').map((j) => j.name),
  eventOptions: {},
  crons: Object.fromEntries(
    app.jobs
      .filter((j) => j.kind === 'cron')
      .map((j) => [j.name, { schedule: j.schedule ?? '0 7 * * *', memoryMb: 512, timeoutSeconds: 60 }]),
  ),
  storage: [...app.storage],
  storageOptions: {},
  secrets: ['FEED_TOKEN'],
  env: {},
  ...(app.realtime ? { realtime: { subscribe: 'signed-in' as const, channels: ['notes/*'] } } : {}),
  ...(app.email ? { email: { name: 'Inbox', dailyLimit: 200 } } : {}),
  ...manifestAnalytics(app.record.name),
});

const DeploymentsDemo = HttpApiBuilder.group(PlatformApi, 'deployments', (h) =>
  Effect.succeed(
    h.handleAll({
      list: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) =>
          deploymentsOf(a.record.name, query.stage).slice(0, query.limit ?? 50),
        ),
      create: () => readOnly('deploy'),
      get: ({ params }) => {
        const d = APPS.flatMap((a) => deploymentsOf(a.record.name)).find((x) => x.id === params.id);
        if (!d) return Effect.fail(NotFound.of(`deployment ${params.id}`));
        const app = findApp(d.app)!;
        return Effect.succeed({
          ...d,
          manifest: demoManifest(app) as never,
        });
      },
      start: () => readOnly('deploy'),
    }),
  ),
);

const ObserveDemo = HttpApiBuilder.group(PlatformApi, 'observe', (h) =>
  Effect.succeed(
    h.handleAll({
      metrics: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          const w = windowOf(query);
          const res = storedRes(w);
          const s = series(
            a,
            query.stage ?? 'prod',
            { metric: 'requests', stat: 'count', groupBy: 'status' },
            w,
            res,
          );
          const hist =
            series(a, query.stage ?? 'prod', { metric: 'latency', stat: 'histogram' }, w, res).histogram ??
            [];
          return {
            app: a.record.name,
            stage: query.stage ?? 'prod',
            res,
            points: s.timestamps.map((ts, i) => {
              const v = (k: string) => s.series.find((l) => l.key === k)?.values[i] ?? 0;
              const hh = hist[i] ?? [];
              return {
                ts,
                req: v('2xx') + v('3xx') + v('4xx') + v('5xx'),
                s2xx: v('2xx'),
                s3xx: v('3xx'),
                s4xx: v('4xx'),
                s5xx: v('5xx'),
                p50: pct(hh, 50),
                p95: pct(hh, 95),
                p99: pct(hh, 99),
                cold: 0,
              };
            }),
          };
        }),
      series: ({ params, query }) =>
        Effect.flatMap(demoApp(params.app), (a) => {
          const problem = checkSeriesQuery(query.q);
          if (problem) return Effect.fail(BadRequest.of(problem));
          const w = windowOf(query);
          const stage = query.stage ?? 'prod';
          const res = resOf(w, query.res);
          return Effect.succeed(
            BROWSER_METRICS.has(query.q.metric)
              ? browserSeries(a, stage, query.q, w, res)
              : series(a, stage, query.q, w, res),
          );
        }),
      routes: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) =>
          routeTraffic(a, query.stage ?? 'prod', windowOf(query)).map(({ route: r, traffic: t }) => ({
            route: r.route,
            method: r.method,
            req: t.req,
            s5xx: t.s5xx,
            s4xx: t.s4xx,
            p50: pct(t.hist, 50),
            p95: pct(t.hist, 95),
          })),
        ),
      jobs: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          const w = windowOf(query);
          const stage = query.stage ?? 'prod';
          // As the API's job summaries read them: from the hour (day, past two weeks) the window starts in.
          const unit = w.to - w.from <= 14 * DAY ? HOUR : DAY;
          const from = Math.floor(w.from / unit) * unit;
          return {
            jobs: a.jobs.map((j) => {
              const b = jobBucket(j, from, w.to - from, stage);
              return {
                kind: j.kind,
                name: j.name,
                ok: b.ok,
                error: b.error,
                p95: durationPercentile(b.hist, 95, b.dur),
                lastRun: iso(lastRunOf(params.app, stage, j)),
              };
            }),
            crons: a.jobs
              .filter((j) => j.kind === 'cron')
              .map((j) => ({ name: j.name, schedule: j.schedule ?? '0 7 * * *' })),
          };
        }),
      queues: ({ params }) =>
        Effect.map(demoApp(params.app), (a) =>
          a.jobs
            .filter((j) => j.kind === 'queue')
            .map((j) => ({
              name: j.name,
              scheduled: j.name === 'refresh' ? 3 : 0,
              deadLetter: j.name === 'refresh' ? 1 : 0,
            })),
        ),
      deadLetters: ({ params }) =>
        Effect.map(demoApp(params.app), (a) =>
          a.record.name === 'atlas'
            ? {
                total: 1,
                items: [
                  {
                    id: 'msg_01',
                    kind: 'queue' as const,
                    name: 'refresh',
                    attempts: 2,
                    error: {
                      name: 'TypeError',
                      message: "Cannot read properties of undefined (reading 'feedUrl')",
                    },
                    failedAt: iso(INCIDENT.from + 25 * MIN),
                    source: 'sdk' as const,
                    preview: '{"source":"src_19","reason":"scheduled"}',
                  },
                ],
              }
            : { total: 0, items: [] },
        ),
      realtime: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          const w = windowOf(query);
          const res = storedRes(w);
          const read = (measure: string) =>
            series(a, query.stage ?? 'prod', { metric: 'realtime', stat: 'sum', filter: { measure } }, w, res)
              .series[0]?.values ?? [];
          const [events, publishes, subscribes, errors] = ['events', 'publishes', 'subscribes', 'errors'].map(
            read,
          );
          const ts = series(
            a,
            query.stage ?? 'prod',
            { metric: 'realtime', stat: 'sum', filter: { measure: 'events' } },
            w,
            res,
          ).timestamps;
          const sum = (v: ReadonlyArray<number | null>) => v.reduce<number>((n, x) => n + (x ?? 0), 0);
          return {
            app: a.record.name,
            stage: query.stage ?? 'prod',
            enabled: a.realtime,
            ...(a.realtime ? { subscribe: 'signed-in' as const } : {}),
            channels: a.realtime ? ['notes/*'] : [],
            res,
            totals: {
              events: sum(events!),
              publishes: sum(publishes!),
              subscribes: sum(subscribes!),
              errors: sum(errors!),
            },
            points: ts.map((t, i) => ({
              ts: t,
              events: events![i] ?? 0,
              publishes: publishes![i] ?? 0,
              subscribes: subscribes![i] ?? 0,
              errors: errors![i] ?? 0,
            })),
          };
        }),
      email: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          const w = windowOf(query);
          const res = storedRes(w);
          const step = { '1m': MIN, '1h': HOUR, '1d': DAY }[res];
          const points: Array<{
            ts: string;
            sends: number;
            deliveries: number;
            bounces: number;
            complaints: number;
          }> = [];
          const share = stageScale(query.stage ?? 'prod');
          for (let t = Math.floor(w.from / step) * step; t < w.to && t <= Date.now(); t += step) {
            const sends = a.email
              ? Math.round(1.6 * share * (step / HOUR) * diurnal(t) * (0.6 + 0.8 * noise(t, 81)))
              : 0;
            // Every message sent was delivered or bounced: the parts add up to what was sent.
            const bounces = sends > 0 && noise(t, 82) < 0.08 ? 1 : 0;
            points.push({ ts: iso(t), sends, deliveries: sends - bounces, bounces, complaints: 0 });
          }
          const sum = (k: 'sends' | 'deliveries' | 'bounces' | 'complaints') =>
            points.reduce((n, p) => n + p[k], 0);
          return {
            app: a.record.name,
            stage: query.stage ?? 'prod',
            enabled: a.email,
            ...(a.email
              ? {
                  from: 'Inbox <inbox@mail.example.com>',
                  sending: { status: 'enabled' as const },
                  today: { sent: 41, limit: 200 },
                }
              : {}),
            res,
            totals: {
              sends: sum('sends'),
              deliveries: sum('deliveries'),
              bounces: sum('bounces'),
              complaints: sum('complaints'),
            },
            points,
          };
        }),
      customMetrics: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          const w = windowOf(query);
          const res = w.to - w.from <= 14 * DAY ? ('1h' as const) : ('1d' as const);
          return {
            app: a.record.name,
            stage: query.stage ?? 'prod',
            res,
            metrics: a.metrics.map((m) => {
              const count = series(
                a,
                query.stage ?? 'prod',
                { metric: 'custom', stat: 'count', filter: { names: [m.name] } },
                w,
                res,
              );
              const sum = series(
                a,
                query.stage ?? 'prod',
                { metric: 'custom', stat: 'sum', filter: { names: [m.name] } },
                w,
                res,
              );
              const points = count.timestamps.map((ts, i) => ({
                ts,
                count: count.series[0]?.values[i] ?? 0,
                sum: sum.series[0]?.values[i] ?? 0,
              }));
              return {
                name: m.name,
                ...(m.unit ? { unit: m.unit } : { unit: 'count' }),
                count: points.reduce((n, p) => n + p.count, 0),
                sum: points.reduce((n, p) => n + p.sum, 0),
                points,
              };
            }),
          };
        }),
      limits: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          const w = windowOf(query);
          const res = w.to - w.from <= 14 * DAY ? ('1h' as const) : ('1d' as const);
          return {
            app: a.record.name,
            stage: query.stage ?? 'prod',
            res,
            limits: a.limits.map((l) => {
              const s = series(
                a,
                query.stage ?? 'prod',
                { metric: 'rate_limit', stat: 'count', groupBy: 'outcome', filter: { names: [l] } },
                w,
                res,
              );
              const values = (k: string) => s.series.find((x) => x.key === k)?.values ?? [];
              const points = s.timestamps.map((ts, i) => ({
                ts,
                allowed: values('allowed')[i] ?? 0,
                denied: values('denied')[i] ?? 0,
              }));
              return {
                name: l,
                allowed: points.reduce((n, p) => n + p.allowed, 0),
                denied: points.reduce((n, p) => n + p.denied, 0),
                points,
              };
            }),
          };
        }),
      errors: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) =>
          [...errorGroups(a, query.stage ?? 'prod'), ...browserErrorGroups(a, query.stage ?? 'prod')]
            .map((g) => ({ ...g, status: errorStatus.get(`${a.record.name}/${g.fingerprint}`) ?? g.status }))
            .filter((g) => !query.status || g.status === query.status)
            .toSorted((x, y) => y.lastSeen.localeCompare(x.lastSeen)),
        ),
      updateError: ({ params, payload }) =>
        Effect.sync(() => {
          errorStatus.set(`${params.app}/${params.fingerprint}`, payload.status);
          return payload;
        }),
      uptime: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          if ((query.stage ?? 'prod') !== 'prod') return [];
          const w = windowOf(query);
          const out = [];
          // The pinger's five-minute marks inside the window: 288 in a day.
          const end = Math.min(w.to, Date.now() + 1);
          for (let t = Math.ceil(w.from / (5 * MIN)) * 5 * MIN; t < end; t += 5 * MIN) {
            const traffic = bucketTraffic(a, a.routes, t - 10 * MIN, 10 * MIN, 'prod');
            out.push(
              traffic.req > 0
                ? {
                    ts: iso(t),
                    ok: !(traffic.req >= 3 && traffic.s5xx * 2 >= traffic.req),
                    source: 'traffic' as const,
                    req: traffic.req,
                    s5xx: traffic.s5xx,
                  }
                : { ts: iso(t), ok: true, source: 'check' as const, status: 200, ms: 140 },
            );
          }
          return out;
        }),
      cost: ({ params }) =>
        Effect.map(demoApp(params.app), (a) => {
          const days = costDays(a.record.name);
          const c = APP_COSTS[a.record.name] ?? { request: 1, instance: 2.4, rest: 0 };
          const compute = prodCompute(a.record.name);
          // On auto, a mode 25% cheaper three days running takes over: inbox is two days into its move.
          const streak = compute === 'instance' && c.request < c.instance * 0.75;
          return {
            app: a.record.name,
            currency: 'USD' as const,
            days,
            monthToDateUsd: monthToDate(days),
            compute: [
              {
                stage: 'prod',
                setting: 'auto' as const,
                compute,
                ...(streak
                  ? { streak: { to: 'request' as const, days: 2, day: iso(Date.now()).slice(0, 10) } }
                  : {}),
                estimate: {
                  at: iso(T0 - 7 * HOUR),
                  request: {
                    monthlyUsd: c.request,
                    coldStartsPerMonth: 1800,
                  },
                  instance: {
                    monthlyUsd: c.instance,
                    environmentHoursPerMonth: 744,
                  },
                  requestsPerMonth: Math.round(a.peak * 60 * 24 * 30 * 0.55),
                  days: 7,
                },
              },
            ],
          };
        }),
      logs: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          const w = windowOf(query, '1h');
          const page = linesOf(a, query.stage ?? 'prod', w, {
            q: query.q,
            stream: query.stream,
            f: query.f,
            limit: Math.min(query.limit ?? 200, 1000),
            before: query.next ? Number(query.next) : undefined,
          });
          return { lines: page.lines, ...(page.next !== undefined ? { nextToken: String(page.next) } : {}) };
        }),
      tail: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) =>
          Stream.tick('2 seconds').pipe(
            Stream.flatMap(() => {
              const now = Date.now();
              const lines = requestsAt(a, query.stage ?? 'prod', Math.floor(now / MIN) * MIN, 1)
                .slice(0, 3)
                .map((r) => ({
                  ts: iso(now - Math.floor(noise(now, r.dur) * 1500)),
                  stream: 'web',
                  level: r.status >= 500 ? 'error' : 'info',
                  message: `${r.route.method} ${r.route.route} → ${r.status} · ${r.dur}ms`,
                  trace: r.trace,
                }))
                .filter((l) => matchesLine(l, query.q, query.stream, query.f));
              return Stream.fromIterable(lines.map((data) => ({ event: 'line' as const, data })));
            }),
          ),
        ),
      trace: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => ({
          trace: params.trace,
          // A page view's trace holds the view and the calls its page made while it loaded.
          events:
            viewTraceEvents(a, query.stage ?? 'prod', params.trace) ??
            traceEvents(a, query.stage ?? 'prod', params.trace),
        })),
      traces: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          const limit = Math.min(query.limit ?? 200, 1000);
          const stage = query.stage ?? 'prod';
          const w = windowOf(query, '6h');
          const calls = traceSummaries(a, stage, w, query.f, limit);
          // Page views lead their traces unless the filters pick calls (as the real list does). Asked for
          // views alone, `recorded` keeps them all, as each names its own span; what calls did matches none.
          const f = query.f;
          const byCalls = f?.routes?.length || f?.jobs?.length || f?.outcome || f?.minMs !== undefined;
          const narrowed = f?.kind === 'view' ? byCalls : byCalls || f?.recorded;
          const views =
            f?.kind === 'req' || f?.kind === 'job' || narrowed ? [] : viewTraceSummaries(a, stage, w, limit);
          if (f?.kind === 'view') return { traces: views.slice(0, limit), truncated: views.length > limit };
          const all = [...views, ...calls.traces].toSorted((x, y) => y.ts.localeCompare(x.ts));
          return { traces: all.slice(0, limit), truncated: calls.truncated || all.length > limit };
        }),
      logStats: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          const w = windowOf(query, '1h');
          const res = resOf(w, query.res);
          const step = QUERY_RESOLUTION_MS[res];
          const timestamps: string[] = [];
          const levels = {
            error: [] as number[],
            warn: [] as number[],
            info: [] as number[],
            debug: [] as number[],
            system: [] as number[],
          };
          const counts = {
            level: new Map<string, number>(),
            stream: new Map<string, number>(),
            route: new Map<string, number>(),
            status: new Map<string, number>(),
            rev: new Map<string, number>(),
          };
          const bump = (m: Map<string, number>, k: string | undefined, n = 1) =>
            k && m.set(k, (m.get(k) ?? 0) + n);
          // Each facet counts the lines that pass every filter but its own, as the real stats do.
          const f = query.f;
          const facetKeys = (['levels', 'streams', 'routes', 'status', 'revs'] as const).filter(
            (k) => f?.[k]?.length,
          );
          const failing = (l: LogLine) =>
            facetKeys.filter((k) => !matchesLine(l, undefined, undefined, { [k]: f?.[k] }));
          let total = 0;
          for (const t of buckets(w, res).slice(0, 400)) {
            timestamps.push(iso(t));
            // A few sampled minutes per bucket, scaled to the bucket.
            const sample = Math.min(step / MIN, 4);
            const scale = step / MIN / sample;
            const per = { error: 0, warn: 0, info: 0, debug: 0, system: 0 };
            const anyLevel = { ...per };
            for (let i = 0; i < sample; i++) {
              const m = t + Math.floor((i * step) / sample / MIN) * MIN;
              if (m > nowMinute()) break;
              const lines = linesOf(
                a,
                query.stage ?? 'prod',
                { from: m, to: m + MIN },
                {
                  q: query.q,
                  stream: query.stream,
                  f: f?.trace ? { trace: f.trace } : undefined,
                  limit: 400,
                },
              ).lines;
              for (const l of lines) {
                const fails = failing(l);
                const counted = (k: (typeof facetKeys)[number]) =>
                  fails.length === 0 || (fails.length === 1 && fails[0] === k);
                const level = (l.level ?? 'info') as keyof typeof per;
                if (fails.length === 0) per[level] += scale;
                if (counted('levels')) anyLevel[level] += scale;
                if (counted('streams')) bump(counts.stream, l.stream, scale);
                const e = l.event as { route?: string; rev?: string; status?: number } | undefined;
                if (counted('routes')) bump(counts.route, e?.route, scale);
                if (counted('revs')) bump(counts.rev, e?.rev, scale);
                if (counted('status') && e?.status) bump(counts.status, `${String(e.status)[0]}xx`, scale);
              }
            }
            // Rounded per bucket as the histogram draws them, so unfiltered level counts add up to the total.
            for (const k of Object.keys(levels) as Array<keyof typeof levels>) {
              levels[k].push(Math.round(per[k]));
              total += Math.round(per[k]);
              if (Math.round(anyLevel[k]) > 0) bump(counts.level, k, Math.round(anyLevel[k]));
            }
          }
          const top = (m: Map<string, number>) =>
            [...m.entries()]
              .map(([value, count]) => ({ value, count: Math.round(count) }))
              .toSorted((x, y) => y.count - x.count)
              .slice(0, 10);
          return {
            res,
            timestamps,
            levels,
            total,
            facets: {
              level: top(counts.level),
              stream: top(counts.stream),
              route: top(counts.route),
              status: top(counts.status),
              rev: top(counts.rev),
            },
          };
        }),
      logContext: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          const at = Number(query.ts);
          const before = Math.min(query.before ?? 50, 200);
          const after = Math.min(query.after ?? 50, 200);
          const older = linesOf(
            a,
            query.stage ?? 'prod',
            { from: at - 30 * MIN, to: at + 1 },
            { stream: query.stream, limit: before + 1 },
          ).lines.toReversed();
          const newer = linesOf(
            a,
            query.stage ?? 'prod',
            { from: at + 1, to: at + 30 * MIN },
            { stream: query.stream, limit: 2000 },
          )
            .lines.toReversed()
            .slice(0, after);
          return { lines: [...older, ...newer], anchor: Math.max(0, older.length - 1) };
        }),
      insights: ({ params, payload }) =>
        Effect.flatMap(demoApp(params.app), (a) => {
          if (/(^|\|)\s*source\b/i.test(payload.query))
            return Effect.fail(
              BadRequest.of('queries run on the stage’s own log groups; SOURCE isn’t allowed'),
            );
          const w = windowOf(payload, '1h');
          const stats = /\bstats\b/i.test(payload.query);
          if (stats && /bin\(/i.test(payload.query)) {
            const s = series(
              a,
              payload.stage ?? 'prod',
              { metric: 'requests', stat: 'count', groupBy: 'status' },
              w,
              resOf(w, undefined),
            );
            return Effect.succeed({
              columns: ['bin(5m)', 'status', 'count()'],
              rows: s.timestamps.flatMap((t, i) =>
                s.series
                  .filter((l) => (l.values[i] ?? 0) > 0)
                  .map((l) => [t.replace('T', ' ').slice(0, 19), l.key, String(l.values[i])]),
              ),
              recordsMatched: 1200,
              recordsScanned: 5400,
              bytesScanned: 1_830_000,
            });
          }
          if (stats) {
            return Effect.succeed({
              columns: ['route', 'count()', 'pct(dur, 95)'],
              rows: routeTraffic(a, payload.stage ?? 'prod', w).map(({ route: r, traffic: t }) => [
                `${r.method} ${r.route}`,
                String(t.req),
                String(pct(t.hist, 95) ?? ''),
              ]),
              recordsMatched: 900,
              recordsScanned: 5400,
              bytesScanned: 1_830_000,
            });
          }
          const lines = linesOf(a, payload.stage ?? 'prod', w, { limit: 100 }).lines;
          return Effect.succeed({
            columns: ['@timestamp', '@logStream', '@message'],
            rows: lines.map((l) => [l.ts.replace('T', ' ').slice(0, 23), l.stream, l.message]),
            recordsMatched: lines.length,
            recordsScanned: 5400,
            bytesScanned: 1_830_000,
          });
        }),
      errorOccurrences: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) => {
          const w = windowOf(query, '7d');
          const res = resOf(w, query.res);
          const step = QUERY_RESOLUTION_MS[res];
          const stage = query.stage ?? 'prod';
          const group = [...errorGroups(a, stage), ...browserErrorGroups(a, stage)].find(
            (g) => g.fingerprint === params.fingerprint,
          );
          const events = group ? errorEventTimes(group).filter((t) => t >= w.from && t <= w.to) : [];
          const timestamps: string[] = [];
          const counts: number[] = [];
          for (const t of buckets(w, res)) {
            timestamps.push(iso(t));
            counts.push(events.filter((e) => e >= t && e < t + step).length);
          }
          const byRev = new Map<string, number>();
          for (const e of events) {
            const rev = revAt(a.record.name, stage, e);
            byRev.set(rev, (byRev.get(rev) ?? 0) + 1);
          }
          return {
            res,
            timestamps,
            counts,
            revs: [...byRev]
              .map(([value, count]) => ({ value, count }))
              .toSorted((x, y) => y.count - x.count),
          };
        }),
    }),
  ),
);

const AlertsDemo = HttpApiBuilder.group(PlatformApi, 'alerts', (h) =>
  Effect.succeed(
    h.handleAll({
      list: ({ params, query }) =>
        Effect.sync(() =>
          [...alertRules.values()]
            .filter((r) => r.app === params.app && (!query.stage || r.stage === query.stage))
            .map(current),
        ),
      create: ({ params, payload }) => {
        const problem = checkSeriesQuery(payload.query, { alert: true });
        if (problem) return Effect.fail(BadRequest.of(problem));
        const r: AlertRule = {
          id: newId('a'),
          app: params.app,
          ...payload,
          state: 'no_data',
          createdBy: 'demo',
          createdAt: iso(Date.now()),
          updatedAt: iso(Date.now()),
        };
        alertRules.set(r.id, r);
        return Effect.succeed(r);
      },
      update: ({ params, payload }) => {
        const prev = alertRules.get(params.id);
        if (!prev || prev.app !== params.app) return Effect.fail(NotFound.of('alert rule'));
        const problem = checkSeriesQuery(payload.query, { alert: true });
        if (problem) return Effect.fail(BadRequest.of(problem));
        const changed =
          JSON.stringify([prev.stage, prev.query, prev.condition]) !==
          JSON.stringify([payload.stage, payload.query, payload.condition]);
        // A rule watching something else starts over: what it found so far stays in its history.
        const evaluate = evaluators.get(prev.id);
        if (changed && evaluate) {
          pastEvents.push(...eventsOf(prev, evaluate(nowMinute())));
          evaluators.delete(prev.id);
        }
        const next: AlertRule = {
          ...current(prev),
          ...payload,
          ...(changed ? { state: 'no_data' as const, stateSince: iso(Date.now()) } : {}),
          updatedAt: iso(Date.now()),
        };
        alertRules.set(next.id, next);
        return Effect.succeed(current(next));
      },
      remove: ({ params }) => Effect.sync(() => void alertRules.delete(params.id)),
      history: ({ params, query }) => {
        const w = windowOf(query, '7d');
        return Effect.sync(() => ({
          events: alertEvents()
            .toSorted((x, y) => y.ts.localeCompare(x.ts))
            .filter((e) => {
              const r = alertRules.get(e.rule);
              const t = Date.parse(e.ts);
              return (
                r?.app === params.app && (!query.stage || e.stage === query.stage) && t >= w.from && t <= w.to
              );
            }),
        }));
      },
    }),
  ),
);

const ManageDemo = HttpApiBuilder.group(PlatformApi, 'manage', (h) =>
  Effect.succeed(
    h.handleAll({
      collections: ({ params }) =>
        Effect.map(demoApp(params.app), (a) => ({
          database: a.db,
          collections:
            a.record.name === 'atlas'
              ? [
                  { name: 'sources', sampled: 42 },
                  { name: 'items', sampled: 500 },
                  { name: 'users', sampled: 3 },
                ]
              : a.db
                ? [{ name: 'notes', sampled: 120 }]
                : [],
        })),
      items: ({ query }) =>
        Effect.succeed({
          items: Array.from({ length: 25 }, (_, i) =>
            query.collection === 'sources'
              ? {
                  id: `src_${i + 1}`,
                  title: `Source ${i + 1}`,
                  feedUrl: `https://news${i % 4}.example.org/feed.xml`,
                  lastFetched: iso(T0 - i * 7 * MIN),
                  items: 40 + i * 3,
                }
              : {
                  id: `item_${i + 1}`,
                  source: `src_${(i % 12) + 1}`,
                  title: `Item ${i + 1}`,
                  published: iso(T0 - i * 41 * MIN),
                  tags: ['feeds', i % 2 ? 'web' : 'search'],
                },
          ),
          ...(query.cursor ? {} : { cursor: 'page2' }),
        }),
      storage: ({ params, query }) =>
        Effect.map(demoApp(params.app), (a) =>
          query.store
            ? {
                objects: Array.from({ length: 12 }, (_, i) => ({
                  key: `${query.prefix ?? ''}src_${i + 1}.xml`,
                  size: 18_000 + i * 2_311,
                  lastModified: iso(T0 - i * 3 * HOUR),
                })),
              }
            : { stores: [...a.storage], public: [] },
        ),
      storageUrl: ({ query }) =>
        Effect.succeed({ url: `https://example.com/${encodeURIComponent(query.key)}` }),
      secrets: () =>
        Effect.succeed({
          secrets: [
            { name: 'FEED_TOKEN', scope: 'stage' as const, stage: 'prod', updatedAt: iso(T0 - 12 * DAY) },
            { name: 'SENTRY_DSN', scope: 'shared' as const, updatedAt: iso(T0 - 40 * DAY) },
          ],
          declared: ['FEED_TOKEN', 'RANKING_KEY'],
          missing: ['RANKING_KEY'],
        }),
      putSecret: () => Effect.void,
      deleteSecret: () => Effect.void,
      invokeJob: ({ params, query }) =>
        Effect.succeed({
          invoked: params.name,
          stage: query.stage ?? 'prod',
          trace: '0af7651916cd43dd8448eb211c80319c',
          bytes: 0,
        }),
      runCron: ({ params, query }) =>
        Effect.sync(() => {
          // The run finishes a few seconds later, as a real one would: the jobs read then shows it.
          manualRuns.set(`${params.app}/${query.stage ?? 'prod'}/${params.name}`, Date.now() + 5_000);
          return { started: iso(Date.now()) };
        }),
      suppressed: () =>
        Effect.succeed({
          items: [{ address: 'bounced@example.net', reason: 'bounce' as const, since: iso(T0 - 5 * DAY) }],
        }),
      unsuppress: () => Effect.void,
      resumeEmail: () => Effect.succeed({ status: 'enabled' as const }),
      redrive: () => Effect.succeed({ count: 1 }),
      discard: () => Effect.succeed({ count: 1 }),
    }),
  ),
);

const AdminDemo = HttpApiBuilder.group(PlatformApi, 'admin', (h) =>
  Effect.succeed(
    h.handleAll({
      overview: () =>
        Effect.succeed({
          members: DEMO_PLATFORM.members.map(({ github, role }) => ({ github, role })),
          limits: DEMO_PLATFORM.limits,
          apps: APPS.length,
          stages: APPS.reduce((n, a) => n + a.stages.length, 0),
          previews: APPS.reduce((n, a) => n + a.stages.filter((s) => s !== 'prod').length, 0),
          down: [],
          cost: {
            total: {
              app: 'total',
              currency: 'USD' as const,
              days: accountCostDays(),
              monthToDateUsd: monthToDate(accountCostDays()),
            },
            shared: {
              app: 'platform',
              currency: 'USD' as const,
              days: sharedCostDays(),
              monthToDateUsd: monthToDate(sharedCostDays()),
            },
          },
        }),
      edge: ({ query }) => {
        const w = windowOf(query);
        const res = storedRes(w);
        const step = { '1m': MIN, '1h': HOUR, '1d': DAY }[res];
        const points: Array<{ ts: string; blocked: number; allowed: number }> = [];
        // Every app's traffic passes the edge. The incident's flood (a few clients at about 1,100
        // requests a minute each) took the edge past the 3,000 a minute that turns the floor on;
        // the floor let each 600 a minute through and blocked the rest.
        const peak = APPS.reduce((n, a) => n + a.peak, 0);
        for (let t = Math.floor(w.from / step) * step; t < w.to; t += step) {
          const flooded = Math.max(0, Math.min(t + step, INCIDENT.to) - Math.max(t, INCIDENT.from)) / MIN;
          points.push({
            ts: iso(t),
            blocked: Math.round(flooded * 2_100 * (0.9 + 0.2 * noise(t, 91))),
            allowed: Math.round(
              peak * (step / MIN) * diurnal(t) * (0.8 + 0.4 * noise(t, 92)) + flooded * 2_400,
            ),
          });
        }
        return Effect.succeed({
          enabled: true,
          state: {
            on: false,
            since: iso(INCIDENT.to),
            why: 'requests across the edge fell below 3,000 a minute',
          },
          limit: 600,
          threshold: 3000,
          res,
          totals: {
            blocked: points.reduce((n, p) => n + p.blocked, 0),
            allowed: points.reduce((n, p) => n + p.allowed, 0),
          },
          points,
          samples: [],
        });
      },
    }),
  ),
);

/** Everyone is the demo admin (or whom a test signed in as, `signInAs`). */
const AuthenticatedDemo = Layer.succeed(
  Authenticated,
  Authenticated.of((httpEffect) =>
    Effect.suspend(() => Effect.provideService(httpEffect, CurrentPrincipal, currentCaller())),
  ),
);

export const DemoLive = Layer.mergeAll(
  HttpApiBuilder.layer(PlatformApi),
  RouterErrorsLive,
  ReplayChunksDemo,
).pipe(
  Layer.provide([
    SessionDemo,
    PublicDemo,
    AppsDemo,
    OrgsDemo,
    StagesDemo,
    DeploymentsDemo,
    ObserveDemo,
    AlertsDemo,
    ManageDemo,
    AnalyticsDemo,
    FlagsDemo,
    AdminDemo,
  ]),
  Layer.provide([AuthenticatedDemo, RequestValidationLive]),
);

if (import.meta.main) {
  const port = process.env.PORT ?? '8787';
  process.env.PORT = port;
  process.env[BINDINGS_ENV] ??= JSON.stringify({
    v: 2,
    app: 'platform',
    stage: 'demo',
    host: `127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}`,
    revision: 'demo',
    region: 'us-east-1',
    account: '000000000000',
    secrets: {
      path: names.secretsPath('platform', 'demo'),
      sharedPath: names.sharedSecretsPath('platform'),
      names: [],
    },
  } satisfies Bindings);
  await startServer(toFetchHandler(DemoLive, { app: controlPlane }));
  console.log(`demo API on http://127.0.0.1:${port} (sample data; run \`pnpm web:dev\` for the console)`);
}
