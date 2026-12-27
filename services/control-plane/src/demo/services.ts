/**
 * The demo's own implementations of the services that reach AWS or GitHub
 * for the API: logs, traces and analytics generated from `data.ts`'s
 * functions of time, and queues, email, realtime's figures, secrets and the
 * edge floor as the demo's apps have them. The real handlers call
 * these as they would the AWS ones, so validation, access and answers'
 * shapes are the API's own.
 */
import {
  autoQueryResolution,
  type DeadLettersResponse,
  type EdgeFloorState,
  type EmailSending,
  type EmailStatsResponse,
  type LogLine,
  newTraceId,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  REALTIME_MEASURES,
  type RealtimeStatsResponse,
  RESOLUTION_TTL_DAYS,
  type RouteRecord,
  type SecretInfo,
  type SuppressedAddress,
  type TracesResponse,
} from '@ericminassian/platform-core';
import { BadRequest, NotFound } from '@ericminassian/platform-core/platform-api';
import { Clock, Context, Deferred, Effect, Layer, Option, Schema, Stream } from 'effect';
import { Analytics } from '../analytics/service.ts';
import { EndUsers } from '../api/gate.ts';
import type { Aws } from '../aws/clients.ts';
import { DataBrowser } from '../data.ts';
import { Deployer } from '../deploy.ts';
import { EdgeFloor } from '../edge-floor.ts';
import { AppEmail, MANUAL_PAUSE_CAUSE } from '../email.ts';
import { defaultRules } from '../flags.ts';
import { GitHub, GitHubError } from '../github.ts';
import { searchTerms } from '../insights.ts';
import { Rollback, WorkerJobFailed, WorkerJobs } from '../jobs/call.ts';
import { AppQueues } from '../jobs/queues.ts';
import { AppRealtime, type RealtimeMeasure } from '../jobs/realtime.ts';
import { Logs } from '../logs.ts';
import { StageFlags } from '../repos/stage-flags.ts';
import type { Stages } from '../repos/stages.ts';
import { TelemetryTable } from '../repos/telemetry.ts';
import { AppSecrets } from '../secrets.ts';
import { StageEngine } from '../stage-engine.ts';
import {
  breakdown,
  browserErrorGroups,
  browserErrorTimes,
  browserLines,
  eventPropNames,
  eventProps,
  eventSeries,
  eventUsers,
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
  vitalVisits,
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
  revAt,
  serveFrom,
  T0,
} from './data.ts';
import { ITEM_BYTES, ITEM_COUNT, reportsOf } from './documents.ts';
import { bodyOf, EMAIL_FROM, messageById, messagesIn, SUPPRESSED } from './emails.ts';
import { insightsAnswer } from './insights.ts';
import {
  jobTraceEvents,
  jobTraceSummaries,
  LAST_TRY,
  RunByHand,
  runsByHandKey,
  type TracePicks,
} from './jobs.ts';
import {
  buckets,
  errorEventTimes,
  errorGroups,
  logLines,
  matchesLine,
  realtimeSeries,
  requestsAt,
  traceEvents,
  traceSummaries,
  type Window,
} from './observe.ts';
import { DEMO_PLATFORM } from './orgs.ts';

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

/** The stage's log lines with the browser's among them, and those of the runs started from the console. */
const linesOf = (
  app: DemoApp,
  stage: string,
  w: Window,
  byHand: ReadonlyArray<RunByHand>,
  opts: Parameters<typeof logLines>[3],
) => logLines(app, stage, w, { ...opts, byHand, extra: (minute) => browserLines(app, stage, minute) });

type LogsService = Logs['Service'];

/** Lines per bucket by level and the commonest values of each facet, each facet counting what passes the other filters. */
function logStats(o: Parameters<LogsService['stats']>[0], now: number, byHand: ReadonlyArray<RunByHand>) {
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
  // One trace's lines, an error's or those with a word in them are few: each minute is read for them.
  const few = Boolean(f?.error) || (Boolean(o.q?.trim() || f?.trace) && w.to - w.from <= 3 * DAY);
  // An error's, only those it was thrown in.
  const threw =
    f?.error === undefined
      ? undefined
      : new Set(
          [...(errorTimes(app, o.stage, w).get(f.error) ?? []), ...byHand.map((run) => run.at)].map(
            (t) => Math.floor(t / MIN) * MIN,
          ),
        );
  let total = 0;
  for (const t of buckets(w, res).slice(0, 400)) {
    timestamps.push(iso(t));
    // A few sampled minutes per bucket, scaled to the bucket.
    const sample = few ? step / MIN : Math.min(step / MIN, 4);
    const scale = step / MIN / sample;
    const per = { error: 0, warn: 0, info: 0, debug: 0, system: 0 };
    const anyLevel = { ...per };
    for (let i = 0; i < sample; i++) {
      const m = t + Math.floor((i * step) / sample / MIN) * MIN;
      if (m > nowMinute()) break;
      if (threw?.has(m) === false) continue;
      // The list has a few requests a minute of each route and every failure: the rest stand for the
      // traffic the rollups count.
      const listed = requestsAt(app, o.stage, m, 3).filter((r) => r.status < 500).length;
      const traffic = bucketTraffic(app, app.routes, m, MIN, o.stage);
      const each = few || listed === 0 ? 1 : Math.max(1, (traffic.req - traffic.s5xx) / listed);
      const lines = linesOf(app, o.stage, { from: m, to: m + MIN }, byHand, {
        q: o.q,
        stream: o.stream,
        f: {
          ...(f?.trace ? { trace: f.trace } : {}),
          ...(f?.error ? { error: f.error } : {}),
        },
        limit: 400,
      }).lines;
      for (const l of lines) {
        const fails = failing(l);
        const counted = (k: (typeof facetKeys)[number]) =>
          fails.length === 0 || (fails.length === 1 && fails[0] === k);
        const level = (l.level ?? 'info') as keyof typeof per;
        const n = scale * (l.stream === 'web' && level === 'info' ? each : 1);
        if (fails.length === 0) per[level] += n;
        if (counted('levels')) anyLevel[level] += n;
        if (counted('streams')) bump(counts.stream, l.stream, n);
        const e = l.event as { route?: string; rev?: string; status?: unknown } | undefined;
        if (counted('routes')) bump(counts.route, e?.route, n);
        if (counted('revs')) bump(counts.rev, e?.rev, n);
        if (counted('status') && typeof e?.status === 'number')
          bump(counts.status, `${Math.floor(e.status / 100)}xx`, n);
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
function traces(o: Parameters<LogsService['traces']>[0], byHand: ReadonlyArray<RunByHand>): TracesResponse {
  const app = appOf(o.app);
  const limit = Math.min(o.limit ?? 200, 1000);
  const w = { from: o.from, to: o.to };
  const f = o.filters;
  const text = searchTerms(o.q);
  const picks: TracePicks = { f, terms: 'terms' in text ? text.terms : [] };
  // Page views lead their traces unless the filters pick calls (as the real list does). Asked for
  // views alone, `recorded` keeps them all, as each names its own span; what calls did matches none.
  const byCalls =
    f?.routes?.length ||
    f?.jobs?.length ||
    f?.status?.length ||
    f?.outcome ||
    f?.next ||
    f?.minMs !== undefined;
  const narrowed = f?.kind === 'view' ? byCalls : byCalls || f?.recorded;
  const views =
    f?.kind === 'req' || f?.kind === 'job' || narrowed
      ? []
      : viewTraceSummaries(app, o.stage, w, picks, limit + 1);
  if (f?.kind === 'view') return { traces: views.slice(0, limit), truncated: views.length > limit };
  const calls = traceSummaries(app, o.stage, w, picks, limit);
  // Runs are read one by one, back to the oldest of the calls when those fill the page.
  const from = calls.truncated ? Math.max(w.from, Date.parse(calls.traces.at(-1)!.ts)) : w.from;
  const jobs =
    f?.kind === 'req' || f?.status?.length || (f?.routes?.length && !f.jobs?.length)
      ? []
      : jobTraceSummaries(app, o.stage, { from, to: w.to }, picks, limit + 1, byHand);
  const all = [...views, ...calls.traces, ...jobs].toSorted((x, y) => y.ts.localeCompare(x.ts));
  return { traces: all.slice(0, limit), truncated: calls.truncated || all.length > limit };
}

/**
 * A member's Logs Insights query (`insightsAnswer`); one that names its own log groups is refused, as the API
 * does.
 */
function insights(o: Parameters<LogsService['insights']>[0], now: number) {
  const app = appOf(o.app);
  if (/(^|\|)\s*source\b/i.test(o.query))
    return Effect.fail(BadRequest.of('queries run on the stage’s own log groups; SOURCE isn’t allowed'));
  const w = { from: o.from, to: o.to };
  return Effect.succeed(
    insightsAnswer(app, o.stage, o.query, w, now, (read) => linesOf(app, o.stage, w, [], read).lines),
  );
}

/** The stage's error groups' event times in the window, by fingerprint. */
const errorTimes = (app: DemoApp, stage: string, w: Window) =>
  new Map(
    [
      ...errorGroups(app, stage).map((g) => [g.fingerprint, errorEventTimes(g)] as const),
      ...browserErrorGroups(app, stage).map((g) => [g.fingerprint, browserErrorTimes(app)] as const),
    ].map(([fingerprint, times]) => [fingerprint, times.filter((t) => t >= w.from && t < w.to)]),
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

/** Logs, traces and Insights over the demo's generated lines, and the runs started from the console. */
export const DemoLogs: Layer.Layer<Logs, never, TelemetryTable> = Layer.effect(
  Logs,
  Effect.gen(function* () {
    const telemetry = yield* TelemetryTable;
    /** An answer made with the stage's runs started by hand, as of now. */
    const withRuns = <A>(
      o: { readonly app: string; readonly stage: string },
      answer: (byHand: ReadonlyArray<RunByHand>, now: number) => A,
    ): Effect.Effect<A> =>
      Effect.zipWith(
        Effect.orDie(telemetry.partition(RunByHand, runsByHandKey(o.app, o.stage))),
        Clock.currentTimeMillis,
        answer,
      );
    return Logs.of({
      search: (o) =>
        withRuns(o, (byHand) => {
          const page = linesOf(appOf(o.app), o.stage, { from: o.from, to: o.to }, byHand, {
            q: o.q,
            stream: o.stream,
            f: o.filters,
            limit: Math.min(o.limit ?? 200, 1000),
            before: o.nextToken ? Number(o.nextToken) : undefined,
          });
          return { lines: page.lines, ...(page.next !== undefined ? { nextToken: String(page.next) } : {}) };
        }),
      stats: (o) => withRuns(o, (byHand, now) => logStats(o, now, byHand)),
      context: (o) =>
        withRuns(o, (byHand) => {
          const app = appOf(o.app);
          const older = linesOf(app, o.stage, { from: o.ts - 30 * MIN, to: o.ts + 1 }, byHand, {
            stream: o.stream,
            limit: o.before + 1,
          }).lines.toReversed();
          const newer = linesOf(app, o.stage, { from: o.ts + 1, to: o.ts + 30 * MIN }, byHand, {
            stream: o.stream,
            limit: 2000,
          })
            .lines.toReversed()
            .slice(0, o.after);
          return { lines: [...older, ...newer], anchor: Math.max(0, older.length - 1) };
        }),
      // Three of the minute's requests every two seconds, as Live Tail would show them.
      tail: (o) =>
        Stream.tick('2 seconds').pipe(
          Stream.flatMap(() => {
            // The last few minutes' lines over again, a few at a time, as if they were now.
            const now = Date.now();
            const minute = Math.floor(now / MIN) * MIN;
            const past = linesOf(appOf(o.app), o.stage, { from: minute - 5 * MIN, to: minute }, [], {
              limit: 400,
            }).lines;
            const turn = Math.floor(now / 2_000) * 3;
            const lines = Array.from({ length: Math.min(3, past.length) }, (_, i): LogLine => {
              const l = past.at(-1 - ((turn + i) % past.length))!;
              const at = now - (2 - i) * 550;
              return {
                ...l,
                ts: iso(at),
                ...(l.event === undefined ? {} : { event: { ...l.event, ts: at } }),
              };
            });
            return Stream.fromIterable(lines.filter((l) => matchesLine(l, o.q, o.stream, o.filters)));
          }),
        ),
      // A page view's trace holds the view and the calls its page made while it loaded.
      trace: (o) =>
        withRuns(o, (byHand) => {
          const app = appOf(o.app);
          return (
            viewTraceEvents(app, o.stage, o.trace) ??
            jobTraceEvents(app, o.stage, o.trace, byHand) ??
            traceEvents(app, o.stage, o.trace)
          );
        }),
      traces: (o) => withRuns(o, (byHand) => traces(o, byHand)),
      insights: (o) => Effect.flatMap(Clock.currentTimeMillis, (now) => insights(o, now)),
      errorOccurrences: (o) => Effect.map(Clock.currentTimeMillis, (now) => errorOccurrences(o, now)),
      errorsOccurrences: (o) => Effect.map(Clock.currentTimeMillis, (now) => errorsOccurrences(o, now)),
      // Only the AWS analytics read Insights rows; the demo's analytics are generated (`DemoAnalytics`).
      rows: (o) => Effect.die(new Error(`the demo reads no Insights rows (${o.what})`)),
    });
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
      vitalVisits: (app, stage, o) => Effect.sync(() => vitalVisits(appOf(app), stage, window(o), o)),
      events: (app, stage, range) => Effect.sync(() => events(appOf(app), stage, window(range), range.res)),
      eventUsers: (app, stage, o) => Effect.sync(() => eventUsers(appOf(app), stage, window(o))),
      eventSeries: (app, stage, range, o) =>
        Effect.sync(() => eventSeries(appOf(app), stage, window(range), range.res, o)),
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
      exposures: (app, stage, from, to) =>
        Effect.map(flagRepo.list(app, stage), (rules) => {
          const declared = manifestAnalytics(app).flags as Readonly<
            Record<string, { readonly variants?: string[] }>
          >;
          return new Map(
            Object.entries(declared).map(([name, d]) => {
              const rule = rules.find((r) => r.name === name) ?? { state: defaultRules(d.variants) };
              return [name, flagExposures(app, stage, name, rule, from, to)] as const;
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

/** How long a run started from the console takes to finish. */
const RUN_BY_HAND_MS = 5_000;

/** atlas's one dead letter: a refresh of a source with no feed URL, which the incident's deploy broke. */
const DEAD_LETTER = {
  id: 'msg_01',
  kind: 'queue',
  name: 'refresh',
  attempts: 2,
  error: { name: 'TypeError', message: "Cannot read properties of undefined (reading 'feedUrl')" },
  failedAt: iso(LAST_TRY),
  source: 'sdk',
  preview: '{"source":"src_19","reason":"scheduled"}',
} as const satisfies DeadLettersResponse['items'][number];
type DeadLetter = typeof DEAD_LETTER;

/**
 * Dead letters redriven or discarded since the demo was seeded (`dead#<app>#<stage>`, sk the letter's id).
 */
const GoneLetter = Schema.Struct({ sk: Schema.String });
const goneLettersKey = (app: string, stage: string) => `dead#${app}#${stage}`;

/**
 * Queues and job controls. A run started here (a cron, a message, an event, a dead letter again) is
 * kept as a `RunByHand`, so the Jobs page, its trace and its log line show it once it has finished,
 * as a worker's run would.
 */
export const DemoQueues: Layer.Layer<AppQueues, never, TelemetryTable> = Layer.effect(
  AppQueues,
  Effect.gen(function* () {
    const telemetry = yield* TelemetryTable;
    const lettersOf = Effect.fnUntraced(function* (app: string, stage: string, ids?: ReadonlyArray<string>) {
      if (app !== 'atlas' || stage !== 'prod') return [];
      const gone = yield* telemetry.partition(GoneLetter, goneLettersKey(app, stage));
      return [DEAD_LETTER].filter((d) => !gone.some((g) => g.sk === d.id) && (!ids || ids.includes(d.id)));
    }, Effect.orDie);
    /** Takes letters off the queue; answers the job of each. */
    const take = Effect.fnUntraced(function* (
      app: string,
      stage: string,
      letters: ReadonlyArray<DeadLetter>,
    ) {
      yield* Effect.forEach(
        letters,
        ({ id }) => telemetry.put({ Item: { pk: goneLettersKey(app, stage), sk: id } }),
        { discard: true },
      );
      return letters.map(({ name }) => name);
    }, Effect.orDie);
    const run = Effect.fnUntraced(function* (
      app: string,
      stage: string,
      started: Pick<RunByHand, 'kind' | 'name'> & {
        readonly trace?: string | undefined;
        readonly payload?: unknown;
      },
      delaySeconds = 0,
    ) {
      const { kind, name, payload, trace = newTraceId() } = started;
      const job = appOf(app).jobs.find((j) => j.kind === kind && j.name === name);
      const at = (yield* Clock.currentTimeMillis) + delaySeconds * 1_000 + RUN_BY_HAND_MS;
      const item: RunByHand = {
        kind,
        name,
        at,
        dur: job?.median ?? 1_000,
        trace,
        ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
      };
      yield* telemetry.put({ Item: { pk: runsByHandKey(app, stage), sk: `${iso(at)}#${trace}`, ...item } });
    }, Effect.orDie);
    return AppQueues.of({
      stats: (app, stage, names) =>
        Effect.map(lettersOf(app, stage), (letters) =>
          names.map((name) => ({
            name,
            scheduled: app === 'atlas' && stage === 'prod' && name === 'refresh' ? 3 : 0,
            deadLetter: letters.filter((d) => d.name === name).length,
          })),
        ),
      deadLetters: (app, stage) =>
        Effect.map(lettersOf(app, stage), (items) => ({ total: items.length, items })),
      redrive: Effect.fn('DemoQueues.redrive')(function* (app, stage, _manifest, ids) {
        const letters = yield* lettersOf(app, stage, ids);
        yield* Effect.forEach(
          letters,
          ({ kind, name, preview }) => run(app, stage, { kind, name, payload: JSON.parse(preview) }),
          { discard: true },
        );
        return yield* take(app, stage, letters);
      }),
      discard: (app, stage, ids) =>
        Effect.flatMap(lettersOf(app, stage, ids), (letters) => take(app, stage, letters)),
      runCron: (app, stage, _manifest, name, trace) => run(app, stage, { kind: 'cron', name, trace }),
      send: (app, stage, _manifest, job, delaySeconds) =>
        run(
          app,
          stage,
          { kind: job.kind, name: job.name, trace: job.trace, payload: job.body ?? job.detail },
          delaySeconds,
        ),
      invokeJob: (app, stage, { name, payload, trace }) =>
        run(app, stage, { kind: 'invoke', name, payload, trace }),
    });
  }),
);

/** What a stage sent in `range`, counted from its messages, each by when it was sent. */
function emailStats(
  app: string,
  stage: string,
  email: Parameters<AppEmail['Service']['stats']>[2],
  range: { readonly from: number; readonly to: number; readonly res: '1m' | '1h' | '1d' },
): EmailStatsResponse {
  const step = { '1m': MIN, '1h': HOUR, '1d': DAY }[range.res];
  const first = Math.floor(range.from / step) * step;
  const now = Date.now();
  const none = { sends: 0, deliveries: 0, bounces: 0, complaints: 0 };
  const points = Array.from(
    { length: Math.max(0, Math.ceil((Math.min(range.to, now) - first) / step)) },
    (_, i) => ({ ts: iso(first + i * step), ...none }),
  );
  const totals = { ...none };
  for (const m of email ? messagesIn(appOf(app), stage, first, range.to) : []) {
    const point = points[Math.floor((Date.parse(m.ts) - first) / step)];
    if (!point) continue;
    const happened = (type: string) => (m.events.some((e) => e.type === type) ? 1 : 0);
    const counts = {
      sends: 1,
      deliveries: happened('delivered'),
      bounces: happened('bounced'),
      complaints: happened('complained'),
    };
    for (const k of ['sends', 'deliveries', 'bounces', 'complaints'] as const) {
      point[k] += counts[k];
      totals[k] += counts[k];
    }
  }
  const today = Math.floor(now / DAY) * DAY;
  return {
    app,
    stage,
    enabled: email !== undefined,
    ...(email
      ? {
          from: EMAIL_FROM,
          sending: { status: 'enabled' as const },
          today: { sent: messagesIn(appOf(app), stage, today, now).length, limit: email.dailyLimit },
        }
      : {}),
    res: range.res,
    totals,
    points,
  };
}

/**
 * What someone did to a stage's sending since the demo was seeded (`mail#<app>#<stage>`): the
 * addresses put on its suppression list, or taken off it, and whether it's paused (`sk` `paused`).
 */
const MailSwitch = Schema.Struct({
  sk: Schema.String,
  on: Schema.Boolean,
  since: Schema.String,
  reason: Schema.optional(Schema.Literals(['bounce', 'complaint'])),
});
const mailSwitchKey = (app: string, stage: string) => `demo-mail#${app}#${stage}`;
const PAUSED = 'paused';

export const DemoEmail: Layer.Layer<AppEmail, never, TelemetryTable> = Layer.effect(
  AppEmail,
  Effect.gen(function* () {
    // In the demo's table, so Remove reads back as removed until the demo is seeded again.
    const telemetry = yield* TelemetryTable;
    const switches = (app: string, stage: string) =>
      telemetry.partition(MailSwitch, mailSwitchKey(app, stage)).pipe(Effect.orDie);
    const set = Effect.fnUntraced(function* (
      app: string,
      stage: string,
      sk: string,
      on: boolean,
      reason?: SuppressedAddress['reason'],
    ) {
      const since = iso(yield* Clock.currentTimeMillis);
      yield* telemetry.put({
        Item: { pk: mailSwitchKey(app, stage), sk, on, since, ...(reason ? { reason } : {}) },
      });
      return since;
    }, Effect.orDie);
    const sendingOf = (app: string, stage: string) =>
      Effect.map(switches(app, stage), (all): EmailSending => {
        const paused = all.find((s) => s.sk === PAUSED && s.on);
        return paused
          ? { status: 'paused', pausedBy: 'manual', cause: MANUAL_PAUSE_CAUSE, since: paused.since }
          : { status: 'enabled' };
      });
    return AppEmail.of({
      stats: (app, stage, email, range) =>
        Effect.map(sendingOf(app, stage), (sending) => ({
          ...emailStats(app, stage, email, range),
          ...(email ? { sending } : {}),
        })),
      sending: (app, stage) => (appOf(app).email ? Effect.asSome(sendingOf(app, stage)) : Effect.succeedNone),
      suppressed: (app, stage) =>
        Effect.map(switches(app, stage), (all) => ({
          items: [
            ...all.flatMap((s) =>
              s.on && s.reason ? [{ address: s.sk, reason: s.reason, since: s.since }] : [],
            ),
            ...SUPPRESSED.filter((r) => !all.some((s) => s.sk === r.address)),
          ].toSorted((a, b) => b.since.localeCompare(a.since)),
        })),
      suppress: (app, stage, address, reason) =>
        Effect.map(set(app, stage, address, true, reason), (since) => ({ address, reason, since })),
      unsuppress: (app, stage, address) => Effect.asVoid(set(app, stage, address, false)),
      pause: (app, stage) => Effect.andThen(set(app, stage, PAUSED, true), sendingOf(app, stage)),
      resume: (app, stage) =>
        Effect.as(set(app, stage, PAUSED, false), { status: 'enabled' } satisfies EmailSending),
      body: (app, stage, id) =>
        Effect.sync(() => Option.map(Option.fromNullishOr(messageById(appOf(app), stage, id)), bodyOf)),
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
// Data, secrets
// ---------------------------------------------------------------------------

/**
 * The real data browser over the demo's tables, which hold some of atlas's items: its size is what
 * a table too large to read whole would be estimated at.
 */
export const DemoData: Layer.Layer<DataBrowser, never, Aws | Stages | TelemetryTable> = Layer.effect(
  DataBrowser,
  Effect.gen(function* () {
    const real = yield* DataBrowser;
    return DataBrowser.of({
      ...real,
      collections: (app, stage) =>
        // Tables in memory are there once they're asked for; one on AWS once its stage was deployed.
        appOf(app).stages.includes(stage)
          ? Effect.map(real.collections(app, stage), (all) => ({
              ...all,
              collections: all.collections.map((c) =>
                app === 'atlas' && stage === 'prod' && c.name === 'items'
                  ? { ...c, size: { documents: ITEM_COUNT, bytes: ITEM_BYTES, exact: false } }
                  : c,
              ),
            }))
          : Effect.succeed({ database: false, collections: [] }),
    });
  }),
).pipe(Layer.provide(DataBrowser.layer));

/**
 * Secrets as the demo's apps have them: which are set and when, in the demo's table
 * (`secret#<app>`, sk the stage or `*` for every stage, and the name). Values are taken and dropped.
 */
const SecretRow = Schema.Struct({
  sk: Schema.String,
  name: Schema.String,
  stage: Schema.optional(Schema.String),
  updatedAt: Schema.String,
});
export const secretItem = (app: string, name: string, stage: string | undefined, updatedAt: string) => ({
  pk: `secret#${app}`,
  sk: `${stage ?? '*'}#${name}`,
  name,
  ...(stage === undefined ? {} : { stage }),
  updatedAt,
});

export const DemoSecrets: Layer.Layer<AppSecrets, never, TelemetryTable> = Layer.effect(
  AppSecrets,
  Effect.gen(function* () {
    const telemetry = yield* TelemetryTable;
    return AppSecrets.of({
      list: (app, stage) =>
        telemetry.partition(SecretRow, `secret#${app}`).pipe(
          Effect.orDie,
          Effect.map((rows) =>
            rows
              .filter((r) => r.stage === undefined || r.stage === stage)
              .map(({ name, stage: of, updatedAt }): SecretInfo => ({
                name,
                ...(of === undefined ? { scope: 'shared' as const } : { scope: 'stage' as const, stage: of }),
                updatedAt,
              })),
          ),
        ),
      put: (app, name, _value, stage) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => telemetry.put({ Item: secretItem(app, name, stage, iso(now)) })),
          Effect.orDie,
        ),
      remove: (app, name, stage) => {
        const { pk, sk } = secretItem(app, name, stage, '');
        return telemetry.delete({ pk, sk }).pipe(Effect.orDie);
      },
    });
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
 * The worker the API's jobs run on: the real deployer, over the demo's engine. It's handed over once
 * it's made (`DemoDeployer`), since it starts jobs of its own.
 */
export class DemoWorker extends Context.Service<DemoWorker, Deferred.Deferred<Deployer['Service']>>()(
  '@ericminassian/platform-control-plane/DemoWorker',
) {
  static readonly layer = Layer.effect(DemoWorker, Deferred.make<Deployer['Service']>());
}

export const DemoDeployer = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* Deferred.succeed(yield* DemoWorker, yield* Deployer);
  }),
).pipe(Layer.provide(Deployer.layer));

const refused = (what: string) => Effect.die(new Error(`the demo doesn't ${what}`));

/**
 * Rollbacks run on the demo's worker as they're asked for, their input and answer coded as the real
 * one's are. A destroy is finished by the requests that come after it (`DemoRequests`), and a deploy
 * is refused before it would start one.
 */
export const DemoWorkerJobs: Layer.Layer<WorkerJobs, never, DemoWorker> = Layer.effect(
  WorkerJobs,
  Effect.gen(function* () {
    const worker = yield* DemoWorker;
    return WorkerJobs.of({
      start: (job) => (job.kind === 'destroy' ? Effect.void : refused(job.kind)),
      call: (job, input) =>
        Effect.gen(function* () {
          if (job.name !== Rollback.name) return yield* refused(job.name);
          const { app, stage, deploymentId, by } = yield* Schema.decodeUnknownEffect(Rollback.payload)(
            yield* Schema.encodeEffect(job.payload)(input),
          );
          const deployer = yield* Deferred.await(worker);
          const live = yield* deployer
            .rollback(app, stage, deploymentId, by)
            .pipe(Effect.mapError(({ message }) => new WorkerJobFailed({ message })));
          return yield* Schema.decodeUnknownEffect(job.success)(live);
        }).pipe(Effect.catchTag('SchemaError', Effect.die)),
    });
  }),
);

/** A route with the access key in force, or without one. */
const withKey = ({ g: _g, ...route }: RouteRecord, key: string | null | undefined): RouteRecord =>
  key ? { ...route, g: key } : route;

/**
 * The stages' routes as the demo keeps them: access changes put the key on
 * the route it was given, a rollback answers its deployment's, whose processes
 * start and report their collections, and a destroy has nothing to delete.
 * Nothing is ever deployed.
 */
export const DemoStageEngine: Layer.Layer<StageEngine, never, TelemetryTable> = Layer.effect(
  StageEngine,
  Effect.gen(function* () {
    const telemetry = yield* TelemetryTable;
    return StageEngine.of({
      deploy: () => refused('deploy'),
      rollback: Effect.fnUntraced(function* ({ app, stage, route, accessKey }) {
        const now = yield* Clock.currentTimeMillis;
        serveFrom(app, stage, route.d, now);
        yield* Effect.forEach(reportsOf(app, stage, route.d, now), (Item) => telemetry.put({ Item }), {
          discard: true,
        }).pipe(Effect.orDie);
        return withKey(route, accessKey);
      }),
      destroy: () => Effect.void,
      ensureRealtime: () => refused('set up realtime'),
      expireStorage: () => refused('expire storage'),
      setStageAccess: ({ liveRoute, accessKey }) =>
        Effect.succeed(liveRoute ? withKey(liveRoute, accessKey) : undefined),
    });
  }),
);
