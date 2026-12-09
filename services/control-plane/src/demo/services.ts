/**
 * The demo's own implementations of the services that reach AWS or GitHub
 * for the API: logs, traces and analytics generated from `data.ts`'s
 * functions of time, and queues, email, realtime, the data browser, secrets
 * and the edge floor as the demo's apps have them. The real handlers call
 * these as they would the AWS ones, so validation, access and answers'
 * shapes are the API's own.
 */
import {
  autoQueryResolution,
  type EdgeFloorState,
  type EmailStatsResponse,
  type LogLine,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  REALTIME_MEASURES,
  type RealtimeStatsResponse,
  RESOLUTION_TTL_DAYS,
  type SecretInfo,
  type TracesResponse,
} from '@ericminassian/platform-core';
import { BadRequest, NotFound } from '@ericminassian/platform-core/platform-api';
import { Clock, Effect, Layer, Option, Schema, Stream } from 'effect';
import { Analytics } from '../analytics/service.ts';
import { EndUsers } from '../api/gate.ts';
import { DataBrowser, type StorageListing } from '../data.ts';
import { EdgeFloor } from '../edge-floor.ts';
import { AppEmail } from '../email.ts';
import { defaultRules } from '../flags.ts';
import { GitHub, GitHubError } from '../github.ts';
import { WorkerJobs } from '../jobs/call.ts';
import { AppQueues } from '../jobs/queues.ts';
import { AppRealtime, type RealtimeMeasure } from '../jobs/realtime.ts';
import { Logs } from '../logs.ts';
import { StageFlags } from '../repos/stage-flags.ts';
import { TelemetryTable } from '../repos/telemetry.ts';
import { AppSecrets } from '../secrets.ts';
import { StageEngine } from '../stage-engine.ts';
import {
  breakdown,
  browserErrorGroups,
  browserLines,
  eventPropNames,
  eventProps,
  events,
  experimentCounts,
  flagExposures,
  funnel,
  manifestAnalytics,
  replay,
  retention,
  session,
  sessions,
  summary,
  vitalElements,
  vitals,
  viewTraceEvents,
  viewTraceSummaries,
} from './analytics.ts';
import {
  APPS,
  bucketTraffic,
  type DemoApp,
  diurnal,
  findApp,
  INCIDENT,
  noise,
  nowMinute,
  pct,
  stageScale,
  T0,
} from './data.ts';
import {
  buckets,
  errorEventTimes,
  errorGroups,
  logLines,
  matchesLine,
  realtimeSeries,
  requestsAt,
  revAt,
  routeTraffic,
  traceEvents,
  traceSummaries,
  type Window,
} from './observe.ts';
import { DEMO_PLATFORM } from './orgs.ts';
import { runsByHandKey } from './telemetry.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** A demo app by name: the API checked it exists, and every app the demo has is one of these. */
function appOf(name: string): DemoApp {
  const app = findApp(name);
  if (!app) throw new Error(`${name} isn't one of the demo's apps`);
  return app;
}

/** Buckets for an answer over `w`: those asked for, else the size the console would pick. */
const resOf = (w: Window, res: QueryResolution | undefined, now: number): QueryResolution =>
  res ?? autoQueryResolution(w.from, w.to, now, RESOLUTION_TTL_DAYS['1m'] * DAY);

// ---------------------------------------------------------------------------
// Logs and traces
// ---------------------------------------------------------------------------

/** The stage's log lines with the browser's among them. */
const linesOf = (app: DemoApp, stage: string, w: Window, opts: Parameters<typeof logLines>[3]) =>
  logLines(app, stage, w, { ...opts, extra: (minute) => browserLines(app, stage, minute) });

type LogsService = Logs['Service'];

/** Lines per bucket by level and the commonest values of each facet, each facet counting what passes the other filters. */
function logStats(o: Parameters<LogsService['stats']>[0], now: number) {
  const app = appOf(o.app);
  const w = { from: o.from, to: o.to };
  const res = resOf(w, o.res, now);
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
  const bump = (m: Map<string, number>, k: string | undefined, n = 1) => k && m.set(k, (m.get(k) ?? 0) + n);
  const f = o.filters;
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
        app,
        o.stage,
        { from: m, to: m + MIN },
        {
          q: o.q,
          stream: o.stream,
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
}

/** Requests, jobs and page views that started traces, newest first. */
function traces(o: Parameters<LogsService['traces']>[0]): TracesResponse {
  const app = appOf(o.app);
  const limit = Math.min(o.limit ?? 200, 1000);
  const w = { from: o.from, to: o.to };
  const f = o.filters;
  const calls = traceSummaries(app, o.stage, w, f, limit);
  // Page views lead their traces unless the filters pick calls (as the real list does). Asked for
  // views alone, `recorded` keeps them all, as each names its own span; what calls did matches none.
  const byCalls = f?.routes?.length || f?.jobs?.length || f?.outcome || f?.minMs !== undefined;
  const narrowed = f?.kind === 'view' ? byCalls : byCalls || f?.recorded;
  const views =
    f?.kind === 'req' || f?.kind === 'job' || narrowed ? [] : viewTraceSummaries(app, o.stage, w, limit);
  if (f?.kind === 'view') return { traces: views.slice(0, limit), truncated: views.length > limit };
  const all = [...views, ...calls.traces].toSorted((x, y) => y.ts.localeCompare(x.ts));
  return { traces: all.slice(0, limit), truncated: calls.truncated || all.length > limit };
}

/** A member's Logs Insights query, answered in its three shapes: binned stats, stats, or lines. */
function insights(o: Parameters<LogsService['insights']>[0], now: number) {
  const app = appOf(o.app);
  if (/(^|\|)\s*source\b/i.test(o.query))
    return Effect.fail(BadRequest.of('queries run on the stage’s own log groups; SOURCE isn’t allowed'));
  const w = { from: o.from, to: o.to };
  const stats = /\bstats\b/i.test(o.query);
  if (stats && /bin\(/i.test(o.query)) {
    const res = resOf(w, undefined, now);
    const step = QUERY_RESOLUTION_MS[res];
    const rows = buckets(w, res).flatMap((t) => {
      const m = bucketTraffic(app, app.routes, t, step, o.stage);
      return (['2xx', '3xx', '4xx', '5xx'] as const)
        .filter((c) => m[`s${c}`] > 0)
        .map((c) => [iso(t).replace('T', ' ').slice(0, 19), c, String(m[`s${c}`])]);
    });
    return Effect.succeed({
      columns: ['bin(5m)', 'status', 'count()'],
      rows,
      recordsMatched: 1200,
      recordsScanned: 5400,
      bytesScanned: 1_830_000,
    });
  }
  if (stats)
    return Effect.succeed({
      columns: ['route', 'count()', 'pct(dur, 95)'],
      rows: routeTraffic(app, o.stage, w).map(({ route: r, traffic: t }) => [
        `${r.method} ${r.route}`,
        String(t.req),
        String(pct(t.hist, 95) ?? ''),
      ]),
      recordsMatched: 900,
      recordsScanned: 5400,
      bytesScanned: 1_830_000,
    });
  const lines = linesOf(app, o.stage, w, { limit: 100 }).lines;
  return Effect.succeed({
    columns: ['@timestamp', '@logStream', '@message'],
    rows: lines.map((l) => [l.ts.replace('T', ' ').slice(0, 23), l.stream, l.message]),
    recordsMatched: lines.length,
    recordsScanned: 5400,
    bytesScanned: 1_830_000,
  });
}

/** The stage's error groups' event times in the window, by fingerprint. */
const errorTimes = (app: DemoApp, stage: string, w: Window) =>
  new Map(
    [...errorGroups(app, stage), ...browserErrorGroups(app, stage)].map((g) => [
      g.fingerprint,
      errorEventTimes(g).filter((t) => t >= w.from && t < w.to),
    ]),
  );

/** Event times per bucket, from each bucket's start. */
const perBucket = (times: ReadonlyArray<number>, starts: ReadonlyArray<number>, res: QueryResolution) =>
  starts.map((t) => times.filter((e) => e >= t && e < t + QUERY_RESOLUTION_MS[res]).length);

/** An error group's occurrences per bucket and per deployment. */
function errorOccurrences(o: Parameters<LogsService['errorOccurrences']>[0], now: number) {
  const app = appOf(o.app);
  const w = { from: o.from, to: o.to };
  const res = resOf(w, o.res, now);
  const times = errorTimes(app, o.stage, w).get(o.fingerprint) ?? [];
  const starts = buckets(w, res);
  const byRev = new Map<string, number>();
  for (const t of times) {
    const rev = revAt(app.record.name, o.stage, t);
    byRev.set(rev, (byRev.get(rev) ?? 0) + 1);
  }
  return {
    res,
    timestamps: starts.map(iso),
    counts: perBucket(times, starts, res),
    revs: [...byRev].map(([value, count]) => ({ value, count })).toSorted((x, y) => y.count - x.count),
  };
}

/** Every error group's occurrences per bucket, each counted as its own read counts it. */
function errorsOccurrences(o: Parameters<LogsService['errorsOccurrences']>[0], now: number) {
  const w = { from: o.from, to: o.to };
  const res = resOf(w, o.res, now);
  const starts = buckets(w, res);
  return {
    res,
    timestamps: starts.map(iso),
    groups: [...errorTimes(appOf(o.app), o.stage, w)]
      .filter(([, times]) => times.length > 0)
      .map(([fingerprint, times]) => ({ fingerprint, counts: perBucket(times, starts, res) })),
  };
}

/** Logs, traces and Insights over the demo's generated lines. */
export const DemoLogs: Layer.Layer<Logs> = Layer.succeed(
  Logs,
  Logs.of({
    search: (o) =>
      Effect.sync(() => {
        const page = linesOf(
          appOf(o.app),
          o.stage,
          { from: o.from, to: o.to },
          {
            q: o.q,
            stream: o.stream,
            f: o.filters,
            limit: Math.min(o.limit ?? 200, 1000),
            before: o.nextToken ? Number(o.nextToken) : undefined,
          },
        );
        return { lines: page.lines, ...(page.next !== undefined ? { nextToken: String(page.next) } : {}) };
      }),
    stats: (o) => Effect.map(Clock.currentTimeMillis, (now) => logStats(o, now)),
    context: (o) =>
      Effect.sync(() => {
        const app = appOf(o.app);
        const older = linesOf(
          app,
          o.stage,
          { from: o.ts - 30 * MIN, to: o.ts + 1 },
          {
            stream: o.stream,
            limit: o.before + 1,
          },
        ).lines.toReversed();
        const newer = linesOf(
          app,
          o.stage,
          { from: o.ts + 1, to: o.ts + 30 * MIN },
          { stream: o.stream, limit: 2000 },
        )
          .lines.toReversed()
          .slice(0, o.after);
        return { lines: [...older, ...newer], anchor: Math.max(0, older.length - 1) };
      }),
    // Three of the minute's requests every two seconds, as Live Tail would show them.
    tail: (o) =>
      Stream.tick('2 seconds').pipe(
        Stream.flatMap(() => {
          const now = Date.now();
          const lines: LogLine[] = requestsAt(appOf(o.app), o.stage, Math.floor(now / MIN) * MIN, 1)
            .slice(0, 3)
            .map((r) => ({
              ts: iso(now - Math.floor(noise(now, r.dur) * 1500)),
              stream: 'web',
              level: r.status >= 500 ? 'error' : 'info',
              message: `${r.route.method} ${r.route.route} → ${r.status} · ${r.dur}ms`,
              trace: r.trace,
            }));
          return Stream.fromIterable(lines.filter((l) => matchesLine(l, o.q, o.stream, o.filters)));
        }),
      ),
    // A page view's trace holds the view and the calls its page made while it loaded.
    trace: (o) =>
      Effect.sync(() => {
        const app = appOf(o.app);
        return viewTraceEvents(app, o.stage, o.trace) ?? traceEvents(app, o.stage, o.trace);
      }),
    traces: (o) => Effect.sync(() => traces(o)),
    insights: (o) => Effect.flatMap(Clock.currentTimeMillis, (now) => insights(o, now)),
    errorOccurrences: (o) => Effect.map(Clock.currentTimeMillis, (now) => errorOccurrences(o, now)),
    errorsOccurrences: (o) => Effect.map(Clock.currentTimeMillis, (now) => errorsOccurrences(o, now)),
    // Only the AWS analytics read Insights rows; the demo's analytics are generated (`DemoAnalytics`).
    rows: (o) => Effect.die(new Error(`the demo reads no Insights rows (${o.what})`)),
  }),
);

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

/** Browser analytics from the demo's sessions; flag exposures from its flags' rules. */
export const DemoAnalytics: Layer.Layer<Analytics, never, StageFlags> = Layer.effect(
  Analytics,
  Effect.gen(function* () {
    const flagRepo = yield* StageFlags;
    const window = (o: { readonly from: number; readonly to: number }) => ({ from: o.from, to: o.to });
    return Analytics.of({
      summary: (app, stage, range, filters) =>
        Effect.sync(() => summary(appOf(app), stage, window(range), range.res, filters)),
      breakdown: (app, stage, range, by, filters, limit) =>
        Effect.sync(() => breakdown(appOf(app), stage, window(range), by, filters, limit)),
      vitals: (app, stage, range, filters) =>
        Effect.sync(() => vitals(appOf(app), stage, window(range), range.res, filters)),
      vitalElements: (app, stage, o) =>
        Effect.sync(() => vitalElements(appOf(app), stage, window(o), o.vital, o.limit)),
      events: (app, stage, range) => Effect.sync(() => events(appOf(app), stage, window(range), range.res)),
      eventPropNames: (app, stage, o) =>
        Effect.sync(() => eventPropNames(appOf(app), stage, window(o), o.name)),
      eventProps: (app, stage, o) =>
        Effect.sync(() => eventProps(appOf(app), stage, window(o), o.name, o.prop, o.limit)),
      funnel: (app, stage, o) => Effect.sync(() => funnel(appOf(app), stage, window(o), o.steps, o.within)),
      retention: (app, stage, o) => Effect.sync(() => retention(appOf(app), stage, window(o), o.period)),
      sessions: (app, stage, o) =>
        Effect.sync(() => sessions(appOf(app), stage, window(o), o.filters, Math.min(o.limit, 100))),
      session: (app, stage, o) => {
        const found = session(appOf(app), stage, o.sid);
        return found ? Effect.succeed(found) : Effect.fail(NotFound.of(`session ${o.sid}`));
      },
      replay: (app, stage, o) => {
        const found = replay(appOf(app), stage, o.sid);
        return found ? Effect.succeed(found) : Effect.fail(NotFound.of(`replay of session ${o.sid}`));
      },
      // The last day's exposures of each declared flag, as its rules now serve it.
      exposures: (app, stage) =>
        Effect.map(flagRepo.list(app, stage), (rules) => {
          const declared = manifestAnalytics(app).flags as Readonly<
            Record<string, { readonly variants?: string[] }>
          >;
          return new Map(
            Object.entries(declared).map(([name, d]) => {
              const state = rules.find((r) => r.name === name)?.state ?? defaultRules(d.variants);
              return [name, flagExposures(app, stage, name, state)] as const;
            }),
          );
        }),
      // An experiment started while the demo runs has had no traffic yet.
      experimentCounts: (app, stage, x, from, to) =>
        Effect.succeed(from >= T0 ? {} : experimentCounts(app, stage, x.variants, from, to)),
    });
  }),
);

// ---------------------------------------------------------------------------
// Queues, email, realtime
// ---------------------------------------------------------------------------

/** How long a cron run by hand takes to finish. */
const RUN_BY_HAND_MS = 5_000;

/** atlas's one dead letter: a refresh the incident broke, kept for a redrive. */
const DEAD_LETTER = {
  id: 'msg_01',
  kind: 'queue' as const,
  name: 'refresh',
  attempts: 2,
  error: { name: 'TypeError', message: "Cannot read properties of undefined (reading 'feedUrl')" },
  failedAt: iso(INCIDENT.from + 25 * MIN),
  source: 'sdk' as const,
  preview: '{"source":"src_19","reason":"scheduled"}',
};

const deadLettersOf = (app: string) => (app === 'atlas' ? [DEAD_LETTER] : []);

/**
 * Queues and job controls. A cron run by hand is counted in the job
 * rollups once it has finished (`RunByHand`), so the Jobs page shows it.
 */
export const DemoQueues: Layer.Layer<AppQueues, never, TelemetryTable> = Layer.effect(
  AppQueues,
  Effect.gen(function* () {
    const telemetry = yield* TelemetryTable;
    const count = (app: string, ids: ReadonlyArray<string> | undefined) =>
      Effect.succeed(deadLettersOf(app).filter((d) => !ids || ids.includes(d.id)).length);
    return AppQueues.of({
      stats: (app, _stage, names) =>
        Effect.succeed(
          names.map((name) => ({
            name,
            scheduled: app === 'atlas' && name === 'refresh' ? 3 : 0,
            deadLetter: deadLettersOf(app).filter((d) => d.name === name).length,
          })),
        ),
      deadLetters: (app) => {
        const items = deadLettersOf(app);
        return Effect.succeed({ total: items.length, items });
      },
      redrive: (app, _stage, _manifest, ids) => count(app, ids),
      discard: (app, _stage, ids) => count(app, ids),
      // The run finishes a few seconds later, as a worker's would: the jobs read then shows it.
      runCron: Effect.fn('DemoQueues.runCron')(function* (app, stage, _manifest, cron) {
        const job = appOf(app).jobs.find((j) => j.kind === 'cron' && j.name === cron);
        const at = (yield* Clock.currentTimeMillis) + RUN_BY_HAND_MS;
        yield* telemetry
          .put({
            Item: {
              pk: runsByHandKey(app, stage),
              sk: `${iso(at)}#${cron}`,
              name: cron,
              at,
              dur: job?.median ?? 1000,
            },
          })
          .pipe(Effect.orDie);
      }),
      invokeJob: () => Effect.void,
    });
  }),
);

/** Inbox sends a little mail; a bounce now and then. */
function emailStats(
  app: string,
  stage: string,
  email: Parameters<AppEmail['Service']['stats']>[2],
  range: { readonly from: number; readonly to: number; readonly res: '1m' | '1h' | '1d' },
): EmailStatsResponse {
  const step = { '1m': MIN, '1h': HOUR, '1d': DAY }[range.res];
  const share = stageScale(stage);
  const points: Array<{
    ts: string;
    sends: number;
    deliveries: number;
    bounces: number;
    complaints: number;
  }> = [];
  for (let t = Math.floor(range.from / step) * step; t < range.to && t <= Date.now(); t += step) {
    const sends = email
      ? Math.round(1.6 * share * (step / HOUR) * diurnal(t) * (0.6 + 0.8 * noise(t, 81)))
      : 0;
    // Every message sent was delivered or bounced: the parts add up to what was sent.
    const bounces = sends > 0 && noise(t, 82) < 0.08 ? 1 : 0;
    points.push({ ts: iso(t), sends, deliveries: sends - bounces, bounces, complaints: 0 });
  }
  const sum = (k: 'sends' | 'deliveries' | 'bounces' | 'complaints') => points.reduce((n, p) => n + p[k], 0);
  return {
    app,
    stage,
    enabled: email !== undefined,
    ...(email
      ? {
          from: `${email.name} <inbox@mail.example.com>`,
          sending: { status: 'enabled' as const },
          today: { sent: 41, limit: email.dailyLimit },
        }
      : {}),
    res: range.res,
    totals: {
      sends: sum('sends'),
      deliveries: sum('deliveries'),
      bounces: sum('bounces'),
      complaints: sum('complaints'),
    },
    points,
  };
}

/** Every email stage's suppression list in the demo, less the addresses removed (`unsuppressed#<app>#<stage>`). */
const SUPPRESSED = [{ address: 'bounced@example.net', reason: 'bounce' as const, since: iso(T0 - 5 * DAY) }];
const Unsuppressed = Schema.Struct({ sk: Schema.String });
const unsuppressedKey = (app: string, stage: string) => `unsuppressed#${app}#${stage}`;

export const DemoEmail: Layer.Layer<AppEmail, never, TelemetryTable> = Layer.effect(
  AppEmail,
  Effect.gen(function* () {
    // In the demo's table, so Remove reads back as removed until the demo is seeded again.
    const telemetry = yield* TelemetryTable;
    return AppEmail.of({
      stats: (app, stage, email, range) => Effect.sync(() => emailStats(app, stage, email, range)),
      sending: (app) =>
        Effect.succeed(appOf(app).email ? Option.some({ status: 'enabled' as const }) : Option.none()),
      suppressed: (app, stage) =>
        telemetry.partition(Unsuppressed, unsuppressedKey(app, stage)).pipe(
          Effect.orDie,
          Effect.map((removed) => ({
            items: SUPPRESSED.filter((r) => !removed.some((x) => x.sk === r.address)),
          })),
        ),
      unsuppress: (app, stage, address) =>
        telemetry.put({ Item: { pk: unsuppressedKey(app, stage), sk: address } }).pipe(Effect.orDie),
      resume: () => Effect.succeed({ status: 'enabled' as const }),
    });
  }),
);

export const DemoRealtime: Layer.Layer<AppRealtime> = Layer.succeed(
  AppRealtime,
  AppRealtime.of({
    stats: (app, stage, realtime, range) =>
      Effect.sync((): RealtimeStatsResponse => {
        const a = appOf(app);
        const w = { from: range.from, to: range.to };
        const read = (measure: RealtimeMeasure) => realtimeSeries(a, stage, measure, w, range.res);
        const [sent, published, subscribed, failed] = REALTIME_MEASURES.map(
          (m) => read(m).series[0]?.values ?? [],
        );
        const sum = (v: ReadonlyArray<number | null> = []) => v.reduce<number>((n, x) => n + (x ?? 0), 0);
        const at = (v: ReadonlyArray<number | null> = [], i: number) => v[i] ?? 0;
        return {
          app,
          stage,
          enabled: realtime !== undefined,
          ...(realtime ? { subscribe: realtime.subscribe } : {}),
          channels: realtime ? [...realtime.channels] : [],
          res: range.res,
          totals: {
            events: sum(sent),
            publishes: sum(published),
            subscribes: sum(subscribed),
            errors: sum(failed),
          },
          points: read('events').timestamps.map((ts, i) => ({
            ts,
            events: at(sent, i),
            publishes: at(published, i),
            subscribes: at(subscribed, i),
            errors: at(failed, i),
          })),
        };
      }),
    series: (app, stage, measure, range) =>
      Effect.sync(() =>
        realtimeSeries(appOf(app), stage, measure, { from: range.from, to: range.to }, range.res),
      ),
  }),
);

// ---------------------------------------------------------------------------
// Data, storage, secrets
// ---------------------------------------------------------------------------

/**
 * A sealed value's form (core vault.ts): `sealed1.<kid>.<iv ‖ ciphertext ‖ tag>`, here of made-up
 * bytes, `plain` long.
 */
const demoSealed = (seed: number, plain: number) => {
  let bin = '';
  for (let i = 0; i < 12 + plain + 16; i++) bin += String.fromCharCode((seed * 131 + i * 197) % 256);
  return `sealed1.q3F0bWFrZXk.${btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
};

export const DemoData: Layer.Layer<DataBrowser> = Layer.succeed(
  DataBrowser,
  DataBrowser.of({
    collections: (app) =>
      Effect.sync(() => {
        const a = appOf(app);
        return {
          database: a.db,
          collections:
            app === 'atlas'
              ? [
                  { name: 'sources', sampled: 42 },
                  { name: 'items', sampled: 500 },
                  { name: 'users', sampled: 3 },
                ]
              : a.db
                ? [{ name: 'notes', sampled: 120 }]
                : [],
        };
      }),
    items: (o) =>
      Effect.succeed({
        items: Array.from({ length: 25 }, (_, i) =>
          o.collection === 'notes'
            ? {
                id: `note_${i + 1}`,
                owner: `user_${(i % 3) + 1}`,
                // An `e2ee` app's fields as its browsers sealed them.
                title: demoSealed(i * 2, 24 + (i % 5) * 6),
                body: demoSealed(i * 2 + 1, 180 + i * 37),
                updatedAt: iso(T0 - i * 53 * MIN),
              }
            : o.collection === 'sources'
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
        ...(o.cursor ? {} : { cursor: 'page2' }),
      }),
    storage: (o) =>
      Effect.succeed<StorageListing>({
        objects: Array.from({ length: 12 }, (_, i) => ({
          key: `${o.prefix ?? ''}src_${i + 1}.xml`,
          size: 18_000 + i * 2_311,
          lastModified: iso(T0 - i * 3 * HOUR),
        })),
      }),
    downloadUrl: (o) => Effect.succeed(`https://example.com/${encodeURIComponent(o.key)}`),
  }),
);

/** Every app has a feed token on prod and a shared error-reporting key; values are never shown. */
const SECRETS: ReadonlyArray<SecretInfo> = [
  { name: 'FEED_TOKEN', scope: 'stage', stage: 'prod', updatedAt: iso(T0 - 12 * DAY) },
  { name: 'SENTRY_DSN', scope: 'shared', updatedAt: iso(T0 - 40 * DAY) },
];

/** Secrets as the demo's apps have them; setting or deleting one changes nothing. */
export const DemoSecrets: Layer.Layer<AppSecrets> = Layer.succeed(
  AppSecrets,
  AppSecrets.of({
    list: (_app, stage) => Effect.succeed(SECRETS.filter((s) => s.scope === 'shared' || s.stage === stage)),
    put: () => Effect.void,
    remove: () => Effect.void,
  }),
);

// ---------------------------------------------------------------------------
// The edge floor
// ---------------------------------------------------------------------------

/** The floor turned off when the incident's flood ended. */
const FLOOR: EdgeFloorState = {
  on: false,
  since: iso(INCIDENT.to),
  why: 'requests across the edge fell below 3,000 a minute',
};

export const DemoEdgeFloor: Layer.Layer<EdgeFloor> = Layer.succeed(
  EdgeFloor,
  EdgeFloor.of({
    stats: (range) =>
      Effect.sync(() => {
        const step = { '1m': MIN, '1h': HOUR, '1d': DAY }[range.res];
        const points: Array<{ ts: string; blocked: number; allowed: number }> = [];
        // Every app's traffic passes the edge. The incident's flood (a few clients at about 1,100
        // requests a minute each) took the edge past the 3,000 a minute that turns the floor on;
        // the floor let each 600 a minute through and blocked the rest.
        const peak = APPS.reduce((n, a) => n + a.peak, 0);
        for (let t = Math.floor(range.from / step) * step; t < range.to; t += step) {
          const flooded = Math.max(0, Math.min(t + step, INCIDENT.to) - Math.max(t, INCIDENT.from)) / MIN;
          points.push({
            ts: iso(t),
            blocked: Math.round(flooded * 2_100 * (0.9 + 0.2 * noise(t, 91))),
            allowed: Math.round(
              peak * (step / MIN) * diurnal(t) * (0.8 + 0.4 * noise(t, 92)) + flooded * 2_400,
            ),
          });
        }
        return {
          enabled: true,
          state: FLOOR,
          limit: DEMO_PLATFORM.limits.edgeRequestsPerMinute ?? 600,
          threshold: DEMO_PLATFORM.limits.edgeFloorAt ?? 3000,
          res: range.res,
          totals: {
            blocked: points.reduce((n, p) => n + p.blocked, 0),
            allowed: points.reduce((n, p) => n + p.allowed, 0),
          },
          points,
          samples: [],
        };
      }),
    reconcile: () => Effect.succeed(FLOOR),
  }),
);

// ---------------------------------------------------------------------------
// What the demo has none of: end users, GitHub, a worker, AWS resources
// ---------------------------------------------------------------------------

/** Nobody is signed in to the demo's user pool. */
export const DemoEndUsers: Layer.Layer<EndUsers> = Layer.succeed(
  EndUsers,
  EndUsers.of({ email: Effect.succeedNone }),
);

const noGitHub = () => Effect.fail(new GitHubError({ message: 'the demo has no GitHub App' }));

/** The demo signs in no one with GitHub and opens no issues. */
export const DemoGitHub: Layer.Layer<GitHub> = Layer.succeed(
  GitHub,
  GitHub.of({ login: noGitHub, exchangeCode: noGitHub, openIssue: () => Effect.succeedNone }),
);

/**
 * The demo has no worker: the API's deploys, rollbacks and destroys are
 * refused before they'd start one (`DemoRefusals`), so these are never asked.
 */
const noWorker = (what: string) => Effect.die(new Error(`the demo has no worker to ${what}`));

export const DemoWorkerJobs: Layer.Layer<WorkerJobs> = Layer.succeed(
  WorkerJobs,
  WorkerJobs.of({ start: (job) => noWorker(job.kind), call: (job) => noWorker(job.name) }),
);

/**
 * The stages' routes as the demo keeps them: access changes put the key on
 * the route it was given; nothing is ever deployed, rolled back or destroyed.
 */
export const DemoStageEngine: Layer.Layer<StageEngine> = Layer.succeed(
  StageEngine,
  StageEngine.of({
    deploy: () => noWorker('deploy'),
    rollback: () => noWorker('roll back'),
    destroy: () => noWorker('destroy'),
    ensureRealtime: () => noWorker('set up realtime'),
    expireStorage: () => noWorker('expire storage'),
    setStageAccess: (input) =>
      Effect.succeed(
        input.liveRoute
          ? (({ g: _g, ...route }) => (input.accessKey ? { ...route, g: input.accessKey } : route))(
              input.liveRoute,
            )
          : undefined,
      ),
  }),
);
