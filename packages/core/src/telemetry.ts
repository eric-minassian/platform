/**
 * Telemetry contract. The runtime SDK writes one JSON object per line to
 * stdout; Lambda ships it to CloudWatch Logs; one account-level subscription
 * filter forwards the interesting kinds to the telemetry processor, which
 * aggregates rollups into the telemetry table. Logs Insights covers the rest
 * (search, traces) on demand. No CloudWatch custom metrics are ever created.
 *
 * CloudWatch Logs bills every byte ingested, so lines leave out what a reader
 * can tell without it (a `path` equal to its `route`, a first `attempt`), and
 * most requests and jobs fold their spans into a count (`traceSampled`).
 */
import { Schema } from 'effect';
import { CollectionDefinition } from './collections.ts';
import { fingerprint, fnv1a } from './fingerprint.ts';
import { CallTally } from './uses.ts';

export const TelemetryKind = Schema.Literals([
  'req',
  'err',
  'job',
  'span',
  'log',
  'metric',
  'limit',
  'env',
  'view',
  'leave',
  'track',
  'call',
  'exposure',
  'replay',
  'coll',
]);
export type TelemetryKind = typeof TelemetryKind.Type;

const base = {
  /** Marker so the subscription filter only matches platform lines. */
  _p: Schema.Literal(1),
  /** Epoch milliseconds. */
  ts: Schema.Finite,
  app: Schema.String,
  stage: Schema.String,
  /** Deployment id. */
  rev: Schema.String,
  trace: Schema.optional(Schema.String),
  span: Schema.optional(Schema.String),
  parent: Schema.optional(Schema.String),
};

/**
 * Browser analytics (`analytics.ts`): who and where, on every line the ingest
 * writes. `sid` is the session, `view` the page view (its span id), `user`
 * the signed-in user's hash (`fingerprint([sub])`, as on `req` lines). The
 * ingest derives `country`, `dev`, `br` and `os` from the request; the
 * client's address and full user agent are never written.
 */
const browserFields = {
  sid: Schema.optional(Schema.String),
  view: Schema.optional(Schema.String),
  user: Schema.optional(Schema.String),
  country: Schema.optional(Schema.String),
  dev: Schema.optional(Schema.Literals(['desktop', 'mobile', 'tablet'])),
  /** Browser family (`Chrome`, `Safari`, `Firefox`, `Edge`, …). */
  br: Schema.optional(Schema.String),
  /** OS family (`macOS`, `iOS`, `Windows`, `Android`, `Linux`, …). */
  os: Schema.optional(Schema.String),
};

/**
 * This line ended its session's bounce (its second page view, its first
 * `track()`, or its first page visible `BOUNCE_ENGAGED_MS`): the processor
 * takes the bounce back from the session's entry page and channel. The ingest
 * sets it at most once per session. `at` is the session's start (its first
 * view's `ts`, the session row's `start`): the take-back lands in the bucket
 * the bounce was counted in, so a minute or hour never goes below zero.
 */
const Unbounce = Schema.optional(
  Schema.Struct({ entry: Schema.String, ch: Schema.String, at: Schema.optional(Schema.Finite) }),
);

/**
 * On a `req` or `job` line: the spans it made (SDK calls, `fetch`es, `Effect.withSpan`
 * units) that weren't written as `span` lines, how many and their total ms.
 * Absent when every span was written. See `TRACE_SAMPLE_RATE`.
 */
const unwrittenSpans = {
  calls: Schema.optional(Schema.Finite),
  callMs: Schema.optional(Schema.Finite),
};

/**
 * On a `req` or `job` line: every call it made to a part of the stage or another host, and every
 * flag it evaluated, tallied (`uses.ts`), whether or not its spans were written. The processor adds
 * them up by hour.
 */
const callTallies = { uses: Schema.optional(Schema.Array(CallTally)) };

/** Characters of a job's payload its line keeps, as JSON; a longer one is cut, and `payloadCut` says so. */
export const JOB_PAYLOAD_LOG_CHARS = 2_000;
/** Characters of it the runs list shows. */
export const JOB_PAYLOAD_PREVIEW_CHARS = 120;
/** Characters a `job` line's `said` keeps. */
export const JOB_SAID_CHARS = 200;

export const RequestEvent = Schema.Struct({
  ...base,
  t: Schema.Literal('req'),
  method: Schema.String,
  /** Route pattern when known (`/api/todos/:id`), else the raw path with ids as `:id`. */
  route: Schema.String,
  /** The raw path, when it isn't `route`. */
  path: Schema.optional(Schema.String),
  status: Schema.Finite,
  /** Duration in ms. */
  dur: Schema.Finite,
  bytes: Schema.optional(Schema.Finite),
  country: Schema.optional(Schema.String),
  /** Hashed user id when signed in. */
  user: Schema.optional(Schema.String),
  cold: Schema.optional(Schema.Boolean),
  /** The browser session that made the call (`SESSION_HEADER`, sent by the analytics agent). */
  sid: Schema.optional(Schema.String),
  ...unwrittenSpans,
  ...callTallies,
});
export type RequestEvent = typeof RequestEvent.Type;

export const ErrorEvent = Schema.Struct({
  ...base,
  ...browserFields,
  t: Schema.Literal('err'),
  /** `browser`: a page's error, written by the analytics ingest with its stack source-mapped. */
  source: Schema.Literals(['http', 'job', 'unhandled', 'log', 'browser']),
  name: Schema.String,
  message: Schema.String,
  stack: Schema.optional(Schema.String),
  route: Schema.optional(Schema.String),
  job: Schema.optional(Schema.String),
  /** A browser error's page path. */
  path: Schema.optional(Schema.String),
  fingerprint: Schema.String,
});
export type ErrorEvent = typeof ErrorEvent.Type;

/** One unit of work. */
export const JobEvent = Schema.Struct({
  ...base,
  t: Schema.Literal('job'),
  kind: Schema.Literals(['queue', 'event', 'cron', 'invoke']),
  name: Schema.String,
  status: Schema.Literals(['ok', 'error']),
  dur: Schema.Finite,
  /** A queue message's, event's or cron run's attempt, when it isn't the first. */
  attempt: Schema.optional(Schema.Finite),
  /** What happens after a failed run: tried again later, or moved to the dead-letter queue. */
  next: Schema.optional(Schema.Literals(['retry', 'dead'])),
  /** The error a failed run ended with (`Name: message`), or the last line a run that worked logged. */
  said: Schema.optional(Schema.String),
  /** What it was given, as JSON (`JOB_PAYLOAD_LOG_CHARS`), unless its config says `logPayload: false`. */
  payload: Schema.optional(Schema.String),
  payloadCut: Schema.optional(Schema.Literal(true)),
  ...unwrittenSpans,
  ...callTallies,
});
export type JobEvent = typeof JobEvent.Type;

/**
 * A call a request or job made, written only when its request or job keeps its
 * spans (`TRACE_SAMPLE_RATE`); `parent` is that request's or job's `span`.
 */
export const SpanEvent = Schema.Struct({
  ...base,
  t: Schema.Literal('span'),
  /** `db.get`, `db.query`, `queue.send`, `events.publish`, `storage.put`, `fetch`, ... */
  op: Schema.String,
  name: Schema.optional(Schema.String),
  dur: Schema.Finite,
  status: Schema.Literals(['ok', 'error']),
  /** Start offset relative to the trace root, ms. */
  start: Schema.optional(Schema.Finite),
});
export type SpanEvent = typeof SpanEvent.Type;

/** A log line; any other fields are the structured fields it was logged with. */
export const LogEvent = Schema.StructWithRest(
  Schema.Struct({
    ...base,
    t: Schema.Literal('log'),
    level: Schema.Literals(['debug', 'info', 'warn', 'error']),
    msg: Schema.String,
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
export type LogEvent = typeof LogEvent.Type;

export const MetricEvent = Schema.Struct({
  ...base,
  t: Schema.Literal('metric'),
  name: Schema.String,
  value: Schema.Finite,
  unit: Schema.optional(Schema.String),
});
export type MetricEvent = typeof MetricEvent.Type;

/** One `RateLimits` check, and whether the limit let it through. */
export const LimitEvent = Schema.Struct({
  ...base,
  t: Schema.Literal('limit'),
  /** The limit's name (`signups`). Its key (whom it counts) is never sent: it can be a client address. */
  name: Schema.String,
  ok: Schema.Boolean,
});
export type LimitEvent = typeof LimitEvent.Type;

/** A runtime process starting or stopping. */
export const EnvEvent = Schema.Struct({
  ...base,
  t: Schema.Literal('env'),
  event: Schema.Literals(['start', 'stop']),
  runtime: Schema.Literals(['web', 'worker']),
  /**
   * How a deployed server runs (`runtime: 'web'`): `request`, a function per
   * request, or `instance`, a Web Function environment. Absent under `plat dev`.
   */
  compute: Schema.optional(Schema.Literals(['request', 'instance'])),
  initMs: Schema.optional(Schema.Finite),
});
export type EnvEvent = typeof EnvEvent.Type;

// ---------------------------------------------------------------------------
// Browser lines (the analytics ingest writes them to the stage's `browser` log group)
// ---------------------------------------------------------------------------

/** A page view: a page load, or an SPA route change. `span` is the view's id, `trace` its trace. */
export const ViewEvent = Schema.Struct({
  ...base,
  ...browserFields,
  t: Schema.Literal('view'),
  path: Schema.String,
  /** `path` with ids as `:id` (`normalizePath`): what rollups key pages by. */
  route: Schema.String,
  /** The referrer's host, when another site. */
  ref: Schema.optional(Schema.String),
  /** The session's channel (`channelOf`), on every view of it. */
  ch: Schema.String,
  /** UTM source, medium and campaign. */
  us: Schema.optional(Schema.String),
  um: Schema.optional(Schema.String),
  uc: Schema.optional(Schema.String),
  /** The day's visitor hash (daily salt, app, client network, user agent). */
  vis: Schema.String,
  /** The view's place in its session: 1 started it. */
  n: Schema.Finite,
  /** The session's entry page (its first view's `route`). */
  entry: Schema.String,
  /** First time today the ingest saw this visitor, and this user. */
  nv: Schema.optional(Schema.Literal(true)),
  nu: Schema.optional(Schema.Literal(true)),
  /** The session's sample bucket, 0–99 (`SAMPLE_BUCKETS`). */
  sb: Schema.Finite,
  /** Screen width, CSS px. */
  sw: Schema.optional(Schema.Finite),
  ttfb: Schema.optional(Schema.Finite),
  fcp: Schema.optional(Schema.Finite),
  unb: Unbounce,
});
export type ViewEvent = typeof ViewEvent.Type;

/** A page view ended (route change or pagehide): time visible, scroll, and the page load's vitals. */
export const LeaveEvent = Schema.Struct({
  ...base,
  ...browserFields,
  t: Schema.Literal('leave'),
  path: Schema.String,
  route: Schema.String,
  /** Ms visible. */
  ms: Schema.Finite,
  scroll: Schema.optional(Schema.Finite),
  lcp: Schema.optional(Schema.Finite),
  inp: Schema.optional(Schema.Finite),
  cls: Schema.optional(Schema.Finite),
  lcpEl: Schema.optional(Schema.String),
  inpEl: Schema.optional(Schema.String),
  clsEl: Schema.optional(Schema.String),
  rage: Schema.optional(Schema.Finite),
  dead: Schema.optional(Schema.Finite),
  unb: Unbounce,
});
export type LeaveEvent = typeof LeaveEvent.Type;

/** A product event: `track()` in the browser, or `Analytics.track` on the server or worker. */
export const TrackEvent = Schema.Struct({
  ...base,
  ...browserFields,
  t: Schema.Literal('track'),
  name: Schema.String,
  props: Schema.optional(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])),
  ),
  src: Schema.Literals(['browser', 'server']),
  unb: Unbounce,
});
export type TrackEvent = typeof TrackEvent.Type;

/** A same-origin call that failed in the browser: no response (`status` 0), or a 5xx. */
export const CallEvent = Schema.Struct({
  ...base,
  ...browserFields,
  t: Schema.Literal('call'),
  method: Schema.String,
  route: Schema.String,
  status: Schema.Finite,
  ms: Schema.Finite,
  reason: Schema.Literals(['network', 'abort', 'timeout', 'http']),
});
export type CallEvent = typeof CallEvent.Type;

/** A flag read for the first time in a view (browser) or a request or job (server). */
export const ExposureEvent = Schema.Struct({
  ...base,
  ...browserFields,
  t: Schema.Literal('exposure'),
  flag: Schema.String,
  variant: Schema.String,
  /** What it was bucketed by (`FlagEvaluation.unit`); absent when it got the default for having none. */
  unit: Schema.optional(Schema.Literals(['user', 'session', 'key'])),
  src: Schema.Literals(['browser', 'server']),
});
export type ExposureEvent = typeof ExposureEvent.Type;

/** How the app defines a collection: written the first time a process uses it (`collections.ts`). */
export const CollectionEvent = Schema.Struct({
  ...base,
  t: Schema.Literal('coll'),
  def: CollectionDefinition,
});
export type CollectionEvent = typeof CollectionEvent.Type;

/** A replay chunk was stored (`names.replayKey`). */
export const ReplayEvent = Schema.Struct({
  ...base,
  ...browserFields,
  t: Schema.Literal('replay'),
  seq: Schema.Finite,
  bytes: Schema.Finite,
});
export type ReplayEvent = typeof ReplayEvent.Type;

/** One telemetry line, as the SDK writes it and the telemetry processor reads it. */
export const TelemetryEvent = Schema.Union([
  RequestEvent,
  ErrorEvent,
  JobEvent,
  SpanEvent,
  LogEvent,
  MetricEvent,
  LimitEvent,
  EnvEvent,
  ViewEvent,
  LeaveEvent,
  TrackEvent,
  CallEvent,
  ExposureEvent,
  ReplayEvent,
  CollectionEvent,
]);
export type TelemetryEvent = typeof TelemetryEvent.Type;

/**
 * The control plane worker's invoke job that processes one telemetry buffer: an object Firehose
 * wrote to the telemetry bucket (`platformNames.telemetryBucket`), handed over by an EventBridge rule
 * in the foundation stack.
 */
export const TELEMETRY_BATCH_JOB = 'telemetry-batch';
/** Where the telemetry bucket holds buffers, and the records Firehose couldn't deliver. */
export const TELEMETRY_BATCH_PREFIX = 'batches/';
export const TELEMETRY_FAILED_PREFIX = 'failed/';
/**
 * How long Firehose collects lines before it writes them out as one buffer. Every line of a buffer
 * is merged into one row write per series and bucket, so writes follow series, not traffic; it is
 * also how much later rollups, error groups and trace rows are written.
 */
export const TELEMETRY_BUFFER_SECONDS = 60;
/** Days a buffer stays in the bucket, to be replayed: as long as the worker's dead letters. */
export const TELEMETRY_BATCH_RETENTION_DAYS = 14;

/** Account-level subscription filter: only aggregate-worthy kinds reach the processor. */
export const TELEMETRY_FILTER_PATTERN =
  '{ ($._p = 1) && (($.t = "req") || ($.t = "err") || ($.t = "job") || ($.t = "metric") || ($.t = "limit") || ($.t = "env") || ($.t = "view") || ($.t = "leave") || ($.t = "track") || ($.t = "call") || ($.t = "exposure") || ($.t = "coll")) }';

// ---------------------------------------------------------------------------
// Span sampling
// ---------------------------------------------------------------------------

/**
 * A request or job writes its spans when it fails (a 5xx, a failed job, or an
 * `err` line while it runs), takes `SLOW_TRACE_MS` or longer, or its trace is
 * in this share of traces (`traceSampled`). The rest write only their own
 * line, with the spans counted on it (`calls`, `callMs`).
 */
export const TRACE_SAMPLE_RATE = 1 / 20;

/** A request or job that takes this long (ms) or longer writes its spans. */
export const SLOW_TRACE_MS = 1_000;

/**
 * Whether `trace` is one of the sampled traces. It depends on the trace id
 * alone, so every hop of a trace (server → queue → worker) makes the same
 * choice. Any string works: a client can send its own `x-platform-trace`.
 */
export function traceSampled(trace: string): boolean {
  // Comparing the hash with a threshold (not `% 20`) keeps a trace sampled at
  // one rate sampled at any higher rate.
  return fnv1a(trace) < TRACE_SAMPLE_RATE * 2 ** 32;
}

export function isTelemetryEvent(v: unknown): v is TelemetryEvent {
  return (
    typeof v === 'object' &&
    v !== null &&
    (v as { _p?: unknown })._p === 1 &&
    typeof (v as { t?: unknown }).t === 'string'
  );
}

// ---------------------------------------------------------------------------
// Latency histogram (fixed buckets so rollups can be summed with DynamoDB ADD)
// ---------------------------------------------------------------------------

/** Upper bounds in ms; the last bucket is open-ended. */
export const LATENCY_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000] as const;

export function latencyBucket(ms: number): number {
  for (let i = 0; i < LATENCY_BUCKETS_MS.length; i++) if (ms <= LATENCY_BUCKETS_MS[i]!) return i;
  return LATENCY_BUCKETS_MS.length;
}

/**
 * Approximate percentile, ms, of a histogram (`hist[i]` = count in bucket i),
 * the way Prometheus's `histogram_quantile` estimates it: linear inside the
 * bucket that holds it, from 0 for the first bucket. Returning the bucket's
 * upper bound instead would make every p95 read 500ms or 1s and a chart of
 * it a square wave. The open-ended last bucket has no upper bound, so a
 * percentile there is its lower bound. Whole milliseconds: the buckets
 * can't place it any finer.
 */
export function percentile(hist: readonly number[], p: number): number | null {
  const total = hist.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const rank = (Math.min(Math.max(p, 0), 100) / 100) * total;
  let below = 0;
  for (let i = 0; i < hist.length; i++) {
    const count = hist[i] ?? 0;
    if (count > 0 && below + count >= rank) {
      const upper = LATENCY_BUCKETS_MS[i];
      const lower = i === 0 ? 0 : (LATENCY_BUCKETS_MS[i - 1] ?? LATENCY_BUCKETS_MS.at(-1)!);
      if (upper === undefined) return lower;
      return Math.round(lower + ((upper - lower) * (rank - below)) / count);
    }
    below += count;
  }
  return null;
}

/**
 * A percentile of runs whose durations were also summed (`sum`, ms; undefined
 * when any wasn't): a lone run's every percentile is its own duration, which
 * its histogram bucket can only bracket (a 520ms run would read 975ms, 95% of
 * the way up 500ms–1s). A job's p95 in a table and in its chart's bucket then
 * agree when both hold that one run.
 */
export function durationPercentile(
  hist: readonly number[],
  p: number,
  sum: number | undefined,
): number | null {
  return sum !== undefined && hist.reduce((a, b) => a + b, 0) === 1 ? Math.round(sum) : percentile(hist, p);
}

/**
 * Fewest requests a chart's time bucket needs before it plots an estimate
 * from them (`isSampled`): a latency percentile or a share of requests. A
 * p95 is the slowest request in twenty; with fewer, it is simply the slowest
 * one, and on a quiet app the line jumps from histogram bucket to histogram
 * bucket (10ms, 70ms, 10ms): a comb, not a trend. One error in eight
 * requests is a 12% spike. Whole-window figures (a route's p95, an alert's
 * window) keep theirs.
 */
export const MIN_BUCKET_REQUESTS = 20;

/**
 * Fewest requests a bucket needs for percentile `p`: `MIN_BUCKET_REQUESTS`,
 * or enough that a request lies above it (a p99 needs 100: of fewer, it is
 * the slowest request, and reads the same as the p95).
 */
export const percentileMinRequests = (p: number): number =>
  Math.max(MIN_BUCKET_REQUESTS, Math.ceil(100 / Math.max(100 - p, 1e-6) - 1e-9));

/** A chart bucket's latency percentile, or null when it holds too few requests to mean anything. */
export function bucketPercentile(hist: readonly number[], p: number): number | null {
  return hist.reduce((a, b) => a + b, 0) < percentileMinRequests(p) ? null : percentile(hist, p);
}

// ---------------------------------------------------------------------------
// Rollups (telemetry table layout)
// ---------------------------------------------------------------------------

export const Resolution = Schema.Literals(['1m', '1h', '1d']);
export type Resolution = typeof Resolution.Type;

export const RESOLUTION_MS: Record<Resolution, number> = { '1m': 60_000, '1h': 3_600_000, '1d': 86_400_000 };

/** How long each resolution is kept (DynamoDB TTL). */
export const RESOLUTION_TTL_DAYS: Record<Resolution, number> = { '1m': 3, '1h': 35, '1d': 400 };

export function bucketStart(ts: number, res: Resolution): number {
  return Math.floor(ts / RESOLUTION_MS[res]) * RESOLUTION_MS[res];
}

/** How far back rows of a resolution reach. */
export const storedHorizonMs = (res: Resolution): number => RESOLUTION_TTL_DAYS[res] * RESOLUTION_MS['1d'];

/** The resolution that has a few hundred buckets at most over a range. */
export const autoResolution = (from: number, to: number): Resolution =>
  to - from <= 6 * RESOLUTION_MS['1h'] ? '1m' : to - from <= 14 * RESOLUTION_MS['1d'] ? '1h' : '1d';

/** `res`, or the finest coarser one whose rows are still there since `from`. */
export const keptResolution = (res: Resolution, from: number, now: number): Resolution => {
  if (res === '1m' && from >= now - storedHorizonMs('1m')) return '1m';
  return res !== '1d' && from >= now - storedHorizonMs('1h') ? '1h' : '1d';
};

/**
 * What a count over a range covers: the whole buckets it touches of the rows that are added up, up to now
 * where the last isn't over.
 */
export const countedRange = (
  { from, to }: { readonly from: number; readonly to: number },
  now: number,
): { readonly from: number; readonly to: number; readonly res: Resolution } => {
  const res = keptResolution(autoResolution(from, to), from, now);
  const start = bucketStart(from, res);
  const end = bucketStart(to - 1, res) + RESOLUTION_MS[res];
  return { from: start, to: Math.max(start, Math.min(end, now)), res };
};

/**
 * Telemetry table keys. `pk` groups one series family for one stage at one
 * resolution; `sk` starts with the bucket time so a Query with `BETWEEN`
 * returns a time range.
 *
 * Every rollup family is written at `1m`, `1h` and `1d` (`RESOLUTION_TTL_DAYS`).
 * Route, job, custom metric and rate limit rows have had minute buckets only
 * since November 2026; before, they started at `1h`.
 *
 * - `m#<app>#<stage>#<res>`  sk `<iso>`           whole-stage HTTP: req, s2xx, s3xx, s4xx, s5xx, lat[], cold,
 *                                                  dur (ms handling them, summed), and process starts:
 *                                                  webStarts (webInits of them reported webInitMs, summed),
 *                                                  workerStarts
 * - `r#<app>#<stage>#<res>`  sk `<iso>#<METHOD> <route>`  per-route HTTP: req, s2xx, s3xx, s4xx, s5xx, lat[],
 *                                                  cold, method, route. Rows from before November 2026 have no
 *                                                  s2xx, s3xx or cold: their req − s4xx − s5xx were 2xx
 * - `j#<app>#<stage>#<res>`  sk `<iso>#<kind>:<name>`  jobs: ok, error, lat[], and dur (ms the runs took,
 *                                                  summed; rows from before it was kept have none)
 * - `c#<app>#<stage>#<res>`  sk `<iso>#<metric>`  custom metrics: count, sum, max (and the unit); rows from
 *                                                  before November 2026 have no max
 * - `l#<app>#<stage>#<res>`  sk `<iso>#<limit>`   rate limit checks: allowed, denied
 * - `v#<app>#<stage>#<res>`  sk `<iso>`           edge traffic from the router's access log, every
 *                                                  request to the stage's host (files, server,
 *                                                  stores) but health checks: req, s2xx, s3xx,
 *                                                  s4xx, s5xx, pages (`isPageView`), and hits (answered
 *                                                  from the edge's cache); per public store,
 *                                                  `store:<name>` and `storehit:<name>`. Since
 *                                                  November 2026; written up to an hour late
 * - `e#<app>#<stage>`        sk `<fingerprint>`   error groups: count, firstSeen, lastSeen, sample, status
 * - `x#<app>#<stage>`        sk `<iso hour>`      what called what (`uses.ts`), every pair in one row, so a
 *                                                  busy stage writes one row a batch and not one per pair:
 *                                                  `n|<from>|<mode>|<to>` calls, `e|…` errors, `m|…` ms, and
 *                                                  for hosts `s|…|<status>`; and which flags were
 *                                                  evaluated, `f|<from>|<flag>`; kept 35 days
 * - `xm#<app>#<stage>`       sk `<iso minute>`    the same by the minute, for a range of a few hours; kept 3
 *                                                  days
 * - `xd#<app>#<stage>`       sk `<iso day>`       the same over a day that has ended, which the first read
 *                                                  of a long range adds up from the hours; or `late`, put
 *                                                  there when lines came in after that: add it up again
 * - `coll#<app>#<stage>`     sk `<collection>`    the live deployment's `CollectionDefinition` and the
 *                                                  newest other's (`said`: `def` as JSON, `rev`, `at`)
 * - `ac#<app>`               sk `<iso>#<id>`      an `ActivityEvent` (activity.ts), kept `ACTIVITY_DAYS`
 * - `ic#<app>`               sk `-`               how many issues need attention: open, firing, secrets, as
 *                                                  counted `at`; `changed` when a change made it outdated
 * - `em#<app>#<stage>`       sk `<iso>#<ses id>`  a sent message (`SentEmail`) and its delivery events,
 *                                                  kept `EMAIL_MESSAGE_DAYS`; `emid#<ses id>` sk `-` finds it
 * - `u#<app>#<stage>`        sk `<iso>`           uptime: ok, source (`traffic`: req, s5xx; `check`, or none on
 *                                                  rows before traffic counted: status, ms)
 * - `a#<app>#<stage>`        sk `<iso>#<ruleId>`  alert rule state changes (`AlertEvent` fields but `ts`),
 *                                                  kept `ALERT_HISTORY_DAYS`
 *
 * Browser analytics (`analytics.ts`), from the ingest's lines:
 * - `b#<app>#<stage>#<res>`  sk `<iso>`           views, sessions, bounces, visMs (ms visible, summed),
 *                                                  visitors and users (first seen that day), errors,
 *                                                  calls (failed), rage, dead, and a histogram per vital
 *                                                  (`vitalAttr`: lcp0…, inp0…, cls0…, fcp0…, ttfb0…)
 * - `bp#<app>#<stage>#<res>` sk `<iso>#<route>`   per page, 1h and 1d: views, entries, bounces, visMs,
 *                                                  errors, the vitals' histograms; route
 * - `bd#<app>#<stage>#<res>` sk `<iso>#<dim>#<v>` per dimension value, 1h and 1d (`BROWSER_DIMENSIONS`):
 *                                                  sessions, visitors (at session start), views (country,
 *                                                  device, browser, os: every view), bounces (channel,
 *                                                  country, device, browser, os: the take-back line
 *                                                  names those; a referrer or UTM tag it doesn't), and
 *                                                  device rows the vitals' histograms; dim, value
 * - `be#<app>#<stage>#<res>` sk `<iso>#<name>`    `track` events (declared and `$` system ones): count; name
 * - `bx#<app>#<stage>#<res>` sk `<iso>#<flag>#<variant>`  flag exposures, 1h and 1d: count; flag, variant
 *
 * The ingest's own state, in the same table:
 * - `bs#<app>#<stage>#<visitor>` sk `-`           a visitor's session: sid, start, last, n, entry, ch, eng
 *                                                  (bounce taken back), sb, and when it's recorded for
 *                                                  replay, rb and rc (bytes and chunks stored so far,
 *                                                  capped per session); TTL a day
 * - `bu#<app>#<stage>#<day>` sk `<user>`          users seen that day (`nu`); TTL two days
 * - `br#<app>#<stage>` sk `<day>`                 sessions recorded for replay that day (`n`)
 * - `salt#analytics` sk `<day>`                   that day's visitor salt; the `analytics-salt` job deletes
 *                                                  it the day after
 * - `flags#<app>#<stage>` sk `rules`              the stage's `FlagsDocument` (`doc`, JSON), written by the
 *                                                  control plane; stage roles may read their own
 *
 * The console's trace and session lists, so a list is a key range rather than a Logs Insights query
 * (`listKeys`; each is kept as long as the lines it stands for, and read only from its `ix#` row's
 * `since`):
 * - `tr#<app>#<stage>#<day>` sk `<ms>#<id>`      a root line (`req`, `job`, `view` with a trace), by its log
 *                                                  event's time and a hash of the event's id: the line's
 *                                                  fields the list shows and filters by. The telemetry
 *                                                  processor writes them
 * - `ss#<app>#<stage>#<day>` sk `<ms>#<sid>`     a session, by the ingest's time of its first view (the
 *                                                  `bs#` row's start): `SessionListRow`. The ingest keeps it
 * - `ix#traces`, `ix#sessions` sk `since`        `since`: the first time (epoch ms) from which the list
 *                                                  has every row, written once by its first writer
 * - `gap#<list>#<app>#<stage>` sk `<day>`        a day whose list may miss rows: a write of one failed
 *                                                  or took too long. Reads of that day ask Logs Insights
 *
 * The processor's own:
 * - `tb#<batch>` sk `-`                          a buffer it processed or is processing (an object of the
 *                                                  telemetry bucket, or a delivery straight from a
 *                                                  subscription): done, or how far it got and who holds it,
 *                                                  so a buffer delivered again adds nothing twice; kept
 *                                                  past the buffer's own retention
 */
export const telemetryKeys = {
  stage: (app: string, stage: string, res: Resolution) => `m#${app}#${stage}#${res}`,
  route: (app: string, stage: string, res: Resolution) => `r#${app}#${stage}#${res}`,
  job: (app: string, stage: string, res: Resolution) => `j#${app}#${stage}#${res}`,
  metric: (app: string, stage: string, res: Resolution) => `c#${app}#${stage}#${res}`,
  limit: (app: string, stage: string, res: Resolution) => `l#${app}#${stage}#${res}`,
  edge: (app: string, stage: string, res: Resolution) => `v#${app}#${stage}#${res}`,
  errors: (app: string, stage: string) => `e#${app}#${stage}`,
  uptime: (app: string, stage: string) => `u#${app}#${stage}`,
  uses: (app: string, stage: string) => `x#${app}#${stage}`,
  usesMinute: (app: string, stage: string) => `xm#${app}#${stage}`,
  usesDay: (app: string, stage: string) => `xd#${app}#${stage}`,
  collections: (app: string, stage: string) => `coll#${app}#${stage}`,
  activity: (app: string) => `ac#${app}`,
  issueCounts: (app: string) => `ic#${app}`,
  emailMessages: (app: string, stage: string) => `em#${app}#${stage}`,
  emailMessage: (id: string) => `emid#${id}`,
  alerts: (app: string, stage: string) => `a#${app}#${stage}`,
  /**
   * Email usage: sk `YYYY-MM-DD` (UTC), `n` recipients sent. The SDK writes it
   * with the stage role, whose IAM grant covers only this partition.
   */
  email: (app: string, stage: string) => `mail#${app}#${stage}`,
  browser: (app: string, stage: string, res: Resolution) => `b#${app}#${stage}#${res}`,
  browserPage: (app: string, stage: string, res: Resolution) => `bp#${app}#${stage}#${res}`,
  browserDim: (app: string, stage: string, res: Resolution) => `bd#${app}#${stage}#${res}`,
  browserEvent: (app: string, stage: string, res: Resolution) => `be#${app}#${stage}#${res}`,
  browserExposure: (app: string, stage: string, res: Resolution) => `bx#${app}#${stage}#${res}`,
  session: (app: string, stage: string, visitor: string) => `bs#${app}#${stage}#${visitor}`,
  dayUsers: (app: string, stage: string, day: string) => `bu#${app}#${stage}#${day}`,
  replays: (app: string, stage: string) => `br#${app}#${stage}`,
  salt: 'salt#analytics',
  flags: (app: string, stage: string) => `flags#${app}#${stage}`,
  traceList: (app: string, stage: string, day: string) => `tr#${app}#${stage}#${day}`,
  sessionList: (app: string, stage: string, day: string) => `ss#${app}#${stage}#${day}`,
  listedSince: (list: ListName) => `ix#${list}`,
  listGaps: (list: ListName, app: string, stage: string) => `gap#${list}#${app}#${stage}`,
  batch: (id: string) => `tb#${id}`,
  time: (ts: number) => new Date(ts).toISOString(),
} as const;

/** The trace and session lists (`telemetryKeys.traceList`, `sessionList`). */
export type ListName = 'traces' | 'sessions';

/** The `ix#` rows' sort key. */
export const LISTED_SINCE_SK = 'since';

/**
 * How long after its first writer ran a list's `since` is. A Lambda function serves invocations
 * from its previous code for up to a minute after an update, and those write no rows.
 */
export const LISTED_SINCE_MARGIN_MS = 2 * 60_000;

/** Digits of the time in a list row's sort key: epoch ms, zero-padded so keys sort as times do. */
const LIST_TIME_DIGITS = 13;
const listTime = (ms: number) =>
  String(Math.min(Math.max(0, Math.floor(ms)), 10 ** LIST_TIME_DIGITS - 1)).padStart(LIST_TIME_DIGITS, '0');

/**
 * Keys of the trace and session lists (`tr#`, `ss#`). A UTC day is one partition, and a sort key
 * starts with the row's time, so a Query of a day's partition with `ScanIndexForward: false` reads
 * its rows newest first.
 */
export const listKeys = {
  /** A row's sort key: its time, then what tells rows of the same millisecond apart (hex, never `~`). */
  sk: (ms: number, id: string) => `${listTime(ms)}#${id}`,
  /** The time a sort key starts with. */
  time: (sk: string) => Number(sk.slice(0, LIST_TIME_DIGITS)),
  /** What a sort key names after its time. */
  id: (sk: string) => sk.slice(LIST_TIME_DIGITS + 1),
  /** `BETWEEN` bounds of the sort keys of rows from `from` to `to` (epoch ms, both included). */
  between: (from: number, to: number): readonly [string, string] => [listTime(from), `${listTime(to)}#~`],
  /** The UTC days `from` to `to` touch, newest first: a list's partitions in the order it reads them. */
  days: (from: number, to: number): string[] => {
    const days: string[] = [];
    if (from > to) return days;
    for (let t = Math.floor(to / 86_400_000) * 86_400_000; t >= from - 86_399_999 && t >= 0; t -= 86_400_000)
      days.push(new Date(t).toISOString().slice(0, 10));
    return days;
  },
} as const;

/**
 * A session's row in the session list (`telemetryKeys.sessionList`), kept by the analytics ingest as
 * it writes the session's lines, with what the list shows and filters by: the same numbers the
 * session's `browser` lines give (`start` and `last` are line times).
 */
export interface SessionListRow {
  /** Its first view line's `ts`. */
  readonly start: number;
  /** Its newest line's `ts`. */
  readonly last: number;
  /** How many `view`, `track` and `err` lines it has. */
  readonly pages: number;
  readonly events: number;
  readonly errors: number;
  /** It has a `replay` line. */
  readonly replay?: boolean;
  /** Its first view's. */
  readonly entry: string;
  readonly ch?: string;
  readonly ref?: string;
  readonly country?: string;
  readonly dev?: string;
  readonly br?: string;
  readonly os?: string;
  /** Its latest view's signed-in user. */
  readonly user?: string;
  /**
   * Its first `SESSION_LIST_VIEWS` views, each its time and route (`sessionListView`): which fall
   * in a range, and so which sessions had a view there and when (a session can start before a
   * range). Its route is a hash, as a route can be a thousand characters and the row stays under
   * the 1 KB a write unit covers. `more` when it had views after those.
   */
  readonly views?: ReadonlySet<string>;
  readonly more?: boolean;
  /** Epoch seconds: its start plus the stage's browser log retention. */
  readonly ttl: number;
}

/**
 * How far before the analytics ingest's clock a beacon's line may be: older ones are moved up to it
 * (client clocks are off by anything). So a session's first view line is at most this much before
 * the ingest started the session, the time its list row is keyed by.
 */
export const BEACON_MAX_AGE_MS = 10 * 60_000;

/** Views of a session its list row keeps (`SessionListRow.views`). */
export const SESSION_LIST_VIEWS = 32;

/** A route as `SessionListRow.views` keeps it. */
export const routeHash = (route: string): string => fingerprint([route]);

/** A view as `SessionListRow.views` keeps it: its line's time (base 36), a dot, `routeHash`. */
export const sessionListView = (ts: number, route: string): string =>
  `${Math.max(0, Math.round(ts)).toString(36)}.${routeHash(route)}`;

/** A `SessionListRow.views` entry's time and route hash; undefined for one that isn't one. */
export function parseSessionListView(v: string): { readonly ts: number; readonly route: string } | undefined {
  const m = /^([0-9a-z]{1,12})\.([0-9a-f]{8})$/.exec(v);
  return m ? { ts: Number.parseInt(m[1]!, 36), route: m[2]! } : undefined;
}

/** The `flags#` row's sort key. */
export const FLAGS_SK = 'rules';

/** Dimensions `bd#` rows break sessions down by, and the view line field each comes from. */
export const BROWSER_DIMENSIONS = {
  channel: 'ch',
  referrer: 'ref',
  utm_source: 'us',
  utm_medium: 'um',
  utm_campaign: 'uc',
  country: 'country',
  device: 'dev',
  browser: 'br',
  os: 'os',
} as const;
export type BrowserDimension = keyof typeof BROWSER_DIMENSIONS;

// ---------------------------------------------------------------------------
// Edge traffic (the router's access log)
// ---------------------------------------------------------------------------

/**
 * The fields the router's access log carries (CloudFront standard logging,
 * delivered to `platformNames.edgeLogGroup` as one JSON object per request,
 * every value a string). Enough to count requests and page views per host;
 * never the client's address. Each field costs bytes ingested, but CloudFront
 * includes 750 bytes of log delivery per request, which these stay well under.
 */
export const EDGE_LOG_FIELDS = [
  'timestamp(ms)',
  'x-host-header',
  'cs-method',
  'cs-uri-stem',
  'sc-status',
  'sc-content-type',
  'x-edge-result-type',
] as const;

/** One access log record, as `EDGE_LOG_FIELDS` deliver it. */
export const EdgeLogRecord = Schema.Struct({
  'timestamp(ms)': Schema.String,
  'x-host-header': Schema.String,
  'cs-method': Schema.String,
  'cs-uri-stem': Schema.String,
  'sc-status': Schema.String,
  'sc-content-type': Schema.optional(Schema.String),
  /** `Hit`, `RefreshHit`, `Miss`, … Absent from records before the console showed cache hits. */
  'x-edge-result-type': Schema.optional(Schema.String),
});
export type EdgeLogRecord = typeof EdgeLogRecord.Type;

/**
 * Whether a request loaded a page: a GET answered with an HTML document, or
 * a 304 for a path that names no file (a page the browser had cached, whose
 * revalidation carries no content type). Assets, API calls and errors aren't.
 */
export function isPageView(method: string, uri: string, status: number, contentType: string | undefined) {
  if (method !== 'GET') return false;
  if (status >= 200 && status < 300) return (contentType ?? '').toLowerCase().startsWith('text/html');
  if (status !== 304) return false;
  const last = uri.slice(uri.lastIndexOf('/') + 1);
  return !last.includes('.') || last.endsWith('.html');
}

// ---------------------------------------------------------------------------
// Error fingerprinting (Sentry-style grouping)
// ---------------------------------------------------------------------------

/** Normalize volatile parts (ARNs, ids, numbers, quoted values) so similar errors group together. */
export function normalizeErrorMessage(message: string): string {
  return message
    .replace(/\barn:aws[\w-]*:[^\s"'`,()]+/g, '<arn>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
    .replace(/(["'`]).*?\1/g, '<str>')
    .replace(/\d+/g, '<n>')
    .slice(0, 300);
}

/** First stack frame that is app code (not node internals or node_modules). */
export function topFrame(stack: string | undefined): string {
  if (!stack) return '';
  for (const line of stack.split('\n').slice(1)) {
    const l = line.trim();
    if (!l.startsWith('at ')) continue;
    if (l.includes('node:') || l.includes('node_modules')) continue;
    return l.replace(/:\d+:\d+\)?$/, '').replace(/^at /, '');
  }
  return '';
}

export { fingerprint } from './fingerprint.ts';

export function errorFingerprint(name: string, message: string, stack?: string): string {
  return fingerprint([name, normalizeErrorMessage(message), topFrame(stack)]);
}
