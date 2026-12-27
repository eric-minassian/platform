/**
 * Reads rollups back out of the telemetry table and shapes them into the API
 * DTOs. The mapping functions are pure (unit tested); `TelemetryQuery` does the I/O.
 */
import {
  alertWindow,
  type AppSummary,
  autoQueryResolution,
  bucketStart,
  type CostResponse,
  type CustomMetricPoint,
  type CustomMetricsResponse,
  type CustomMetricStats,
  type DeploymentImpact,
  type ErrorGroup,
  type ErrorStatus,
  flagUsesOfRows,
  type ImpactWindow,
  JobKind,
  type JobStats,
  LATENCY_BUCKETS_MS,
  platformNames,
  telemetryKeys,
  type LimitPoint,
  type LimitsResponse,
  type LimitStats,
  type MetricsPoint,
  type MetricsResponse,
  isSampled,
  MIN_BUCKET_REQUESTS,
  type MinuteTraffic,
  PROD_STAGE,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  durationPercentile,
  percentile,
  percentileMinRequests,
  type Resolution,
  RESOLUTION_MS,
  RESOLUTION_TTL_DAYS,
  type RouteStats,
  type SeriesGroupBy,
  type SeriesQuery,
  type SeriesResponse,
  seriesUnit,
  STATUS_CLASSES,
  sampledResolution,
  type StatusClass,
  type UptimePoint,
  type UsesResponse,
  usesBucket,
  parseNodeId,
  usesOfRows,
  VITAL_SPECS,
  type Vital,
  vitalAttr,
  vitalPercentile,
  widerSampledNote,
  autoResolution,
  keptResolution,
  type DeploymentRecord,
  wentLive,
  wentLiveAt,
} from '@ericminassian/platform-core';
import { absurd, Clock, Context, Duration, Effect, Exit, Layer, Option, Schema } from 'effect';
import { Aws } from '../aws/clients.ts';
import type { Item } from '../aws/dynamodb.ts';
import {
  BrowserEventRow,
  type BrowserRow,
  BrowserRow as BrowserRowSchema,
  CostRow,
  EdgeRow,
  ErrorGroupRow,
  HIST_LEN,
  type Histogram,
  JobRow,
  LimitRow,
  MetricRow,
  pick as pickRow,
  RouteRow,
  type RowSchema,
  type SeriesRow,
  StageRow,
  TelemetryTable,
  UptimeRow,
  VITAL_HIST_LEN,
} from '../repos/telemetry.ts';
import { readUses, type StageCalls } from './uses.ts';

export function histogramOf(row: Histogram): number[] {
  return Array.from({ length: HIST_LEN }, (_, i) => row[`l${i}`] ?? 0);
}

function addHist(into: number[], from: readonly number[]): void {
  for (let i = 0; i < HIST_LEN; i++) into[i] = (into[i] ?? 0) + (from[i] ?? 0);
}

export { VITAL_HIST_LEN };

/** A browser rollup row's histogram of one vital (`vitalAttr` counters). */
export function vitalHistogramOf(row: Partial<BrowserRow>, vital: Vital): number[] {
  return Array.from(
    { length: VITAL_HIST_LEN },
    (_, i) => (row as Readonly<Record<string, number | undefined>>)[vitalAttr(vital, i)] ?? 0,
  );
}

export function addVitalHist(into: number[], from: readonly number[]): void {
  for (let i = 0; i < VITAL_HIST_LEN; i++) into[i] = (into[i] ?? 0) + (from[i] ?? 0);
}

export interface TimeRange {
  from: number;
  to: number;
  res: Resolution;
}

/** The query params that name a range. */
export interface RangeQuery {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly range?: string | undefined;
  readonly res?: string | undefined;
}

/** A range as the stored rows can answer it: in the next resolution up where its own have expired. */
export const storedRange = (range: TimeRange, now: number): TimeRange => ({
  ...range,
  res: keptResolution(range.res, range.from, now),
});

/** Parses `from`/`to` (ISO or epoch ms, or relative like `24h`) and `res` query params. */
export function parseRange(q: RangeQuery, now = Date.now()): TimeRange {
  const parse = (v: string | undefined): number | undefined => {
    if (!v) return undefined;
    if (/^\d+$/.test(v)) return Number(v);
    const t = Date.parse(v);
    return Number.isNaN(t) ? undefined : t;
  };
  const rel = (v: string | undefined): number | undefined => {
    const m = v?.match(/^(\d+)(m|h|d)$/);
    if (!m) return undefined;
    const n = Number(m[1]);
    return n * (m[2] === 'm' ? 60_000 : m[2] === 'h' ? 3_600_000 : 86_400_000);
  };
  const to = parse(q.to) ?? now;
  const from = parse(q.from) ?? to - (rel(q.range) ?? 24 * 3_600_000);
  const res = q.res === '1m' || q.res === '1h' || q.res === '1d' ? q.res : autoResolution(from, to);
  return { from, to, res };
}

/** Dense series: one point per bucket in range (its end exclusive, as `seriesBuckets`), zero-filled. */
export function toMetricsPoints(items: readonly StageRow[], range: TimeRange): MetricsPoint[] {
  const byTs = new Map(items.map((i) => [i.sk, i]));
  const step = RESOLUTION_MS[range.res];
  const points: MetricsPoint[] = [];
  for (let t = bucketStart(range.from, range.res); t < range.to && points.length < 2000; t += step) {
    const ts = telemetryKeys.time(t);
    const i = byTs.get(ts);
    const hist = i ? histogramOf(i) : Array.from({ length: HIST_LEN }, () => 0);
    points.push({
      ts,
      req: i?.req ?? 0,
      s2xx: i?.s2xx ?? 0,
      s3xx: i?.s3xx ?? 0,
      s4xx: i?.s4xx ?? 0,
      s5xx: i?.s5xx ?? 0,
      p50: percentile(hist, 50),
      p95: percentile(hist, 95),
      p99: percentile(hist, 99),
      cold: i?.cold ?? 0,
    });
  }
  return points;
}

/**
 * A stage's busy minutes, as the compute chooser simulates them, and its
 * servers' average INIT (none until a start reported one). Rows written
 * before minute rollups summed handling time (`dur`) get it from their
 * latency histogram: each bucket's requests at its midpoint.
 */
export function toStageTraffic(items: readonly StageRow[]): { minutes: MinuteTraffic[]; initMs?: number } {
  let inits = 0;
  let initMs = 0;
  const minutes: MinuteTraffic[] = [];
  for (const i of items) {
    inits += i.webInits;
    initMs += i.webInitMs;
    const req = i.req;
    if (req <= 0) continue;
    const durMs =
      typeof i.dur === 'number'
        ? i.dur
        : histogramOf(i).reduce((sum, n, b) => sum + n * HIST_MIDPOINTS_MS[b]!, 0);
    minutes.push({ ts: Date.parse(i.sk), req, durMs });
  }
  return { minutes, ...(inits > 0 ? { initMs: Math.round(initMs / inits) } : {}) };
}

/** Each latency bucket's midpoint; the open last one at 1.5× its lower bound. */
const HIST_MIDPOINTS_MS = [...LATENCY_BUCKETS_MS, LATENCY_BUCKETS_MS.at(-1)! * 2].map((upper, b, all) => {
  const lower = b === 0 ? 0 : all[b - 1]!;
  return b === all.length - 1 ? lower * 1.5 : (lower + upper) / 2;
});

/** Sums per-route items across buckets (sk = `<iso>#<METHOD> <route>`). */
export function toRouteStats(items: readonly RouteRow[]): RouteStats[] {
  const acc = new Map<
    string,
    { method: string; route: string; req: number; s4xx: number; s5xx: number; hist: number[] }
  >();
  for (const i of items) {
    const key = i.sk.slice(i.sk.indexOf('#') + 1);
    let a = acc.get(key);
    if (!a) {
      a = {
        method: i.method,
        route: i.route ?? key,
        req: 0,
        s4xx: 0,
        s5xx: 0,
        hist: Array.from({ length: HIST_LEN }, () => 0),
      };
      acc.set(key, a);
    }
    a.req += i.req;
    a.s4xx += i.s4xx;
    a.s5xx += i.s5xx;
    addHist(a.hist, histogramOf(i));
  }
  return [...acc.values()]
    .map((a) => ({
      route: a.route,
      method: a.method,
      req: a.req,
      s4xx: a.s4xx,
      s5xx: a.s5xx,
      p50: percentile(a.hist, 50),
      p95: percentile(a.hist, 95),
    }))
    .toSorted((x, y) => y.req - x.req);
}

/**
 * Whether a job row's kind still exists. Rows of long-running services
 * (`service:<name>`, removed in 0.5.0) stay until their TTL runs out.
 */
const isJobKind = Schema.is(JobKind);

/**
 * Sums per-job items (sk = `<iso>#<kind>:<name>`). `declared` adds never-run
 * jobs from the manifest.
 */
export function toJobStats(
  items: readonly JobRow[],
  declared: readonly { kind: JobStats['kind']; name: string }[] = [],
): JobStats[] {
  const acc = new Map<
    string,
    {
      kind: JobStats['kind'];
      name: string;
      ok: number;
      error: number;
      hist: number[];
      /** Runs on rows that kept their summed duration, and that sum. */
      timed: number;
      dur: number;
      last: number;
    }
  >();
  const get = (kind: JobStats['kind'], name: string) => {
    const key = `${kind}:${name}`;
    let a = acc.get(key);
    if (!a) {
      a = {
        kind,
        name,
        ok: 0,
        error: 0,
        hist: Array.from({ length: HIST_LEN }, () => 0),
        timed: 0,
        dur: 0,
        last: 0,
      };
      acc.set(key, a);
    }
    return a;
  };
  for (const d of declared) get(d.kind, d.name);
  const listed = new Set(acc.keys());
  for (const i of items) {
    if (!isJobKind(i.kind)) continue;
    const a = get(i.kind, i.name);
    a.ok += i.ok;
    a.error += i.error;
    const hist = histogramOf(i);
    addHist(a.hist, hist);
    if (typeof i.dur === 'number') {
      a.timed += hist.reduce((n, c) => n + c, 0);
      a.dur += i.dur;
    }
    a.last = Math.max(a.last, i.lastRun);
  }
  return [...acc.entries()]
    .filter(([key, a]) => a.ok + a.error > 0 || listed.has(key))
    .map(([, a]) => ({
      kind: a.kind,
      name: a.name,
      ok: a.ok,
      error: a.error,
      // As its chart's bucket reads it: one run's p95 is how long it took.
      p95: durationPercentile(a.hist, 95, a.timed === a.ok + a.error ? a.dur : undefined),
      ...(a.last ? { lastRun: new Date(a.last).toISOString() } : {}),
    }));
}

/** Items of a `<iso>#<name>` series family, by name and then bucket time. */
function byName<R extends { readonly sk: string; readonly name?: string | undefined }>(
  items: readonly R[],
): Map<string, Map<string, R>> {
  const out = new Map<string, Map<string, R>>();
  for (const i of items) {
    const sk = i.sk;
    const at = sk.indexOf('#');
    const name = i.name ?? sk.slice(at + 1);
    const buckets = out.get(name) ?? new Map<string, R>();
    buckets.set(sk.slice(0, at), i);
    out.set(name, buckets);
  }
  return out;
}

/** The bucket start times of `range`, as the telemetry table's ISO keys. */
function bucketTimes(range: TimeRange): string[] {
  const step = RESOLUTION_MS[range.res];
  const times: string[] = [];
  for (let t = bucketStart(range.from, range.res); t < range.to && times.length < 2000; t += step)
    times.push(telemetryKeys.time(t));
  return times;
}

/**
 * Per-metric totals and zero-filled series from custom metric items
 * (sk = `<iso>#<metric>`), by name. The unit is the latest one recorded.
 */
export function toCustomMetricStats(items: readonly MetricRow[], range: TimeRange): CustomMetricStats[] {
  const times = bucketTimes(range);
  return [...byName(items)]
    .map(([name, buckets]) => {
      const points: CustomMetricPoint[] = times.map((ts) => {
        const i = buckets.get(ts);
        return { ts, count: i?.count ?? 0, sum: i?.sum ?? 0 };
      });
      const unit = [...buckets.values()].map((i) => i.unit).findLast((u) => u !== undefined);
      return {
        name,
        ...(typeof unit === 'string' ? { unit } : {}),
        count: points.reduce((a, p) => a + p.count, 0),
        sum: points.reduce((a, p) => a + p.sum, 0),
        points,
      };
    })
    .toSorted((x, y) => x.name.localeCompare(y.name));
}

/**
 * Per-limit totals and zero-filled series from rate limit items
 * (sk = `<iso>#<limit>`), most denied first.
 */
export function toLimitStats(items: readonly LimitRow[], range: TimeRange): LimitStats[] {
  const times = bucketTimes(range);
  return [...byName(items)]
    .map(([name, buckets]) => {
      const points: LimitPoint[] = times.map((ts) => {
        const i = buckets.get(ts);
        return { ts, allowed: i?.allowed ?? 0, denied: i?.denied ?? 0 };
      });
      return {
        name,
        allowed: points.reduce((a, p) => a + p.allowed, 0),
        denied: points.reduce((a, p) => a + p.denied, 0),
        points,
      };
    })
    .toSorted((x, y) => y.denied - x.denied || y.allowed - x.allowed || x.name.localeCompare(y.name));
}

/** Daily edge rollups as page views and requests on each of `days` (UTC day starts), oldest first. */
export function toEdgeDays(
  items: readonly EdgeRow[],
  days: readonly number[],
): { readonly pageViews: number[]; readonly requests: number[] } {
  const slot = new Map(days.map((d, i) => [telemetryKeys.time(d), i]));
  const pageViews = days.map(() => 0);
  const requests = days.map(() => 0);
  for (const i of items) {
    const at = slot.get(i.sk);
    if (at === undefined) continue;
    pageViews[at] = i.pages;
    requests[at] = i.req;
  }
  return { pageViews, requests };
}

export function toErrorGroup(i: ErrorGroupRow): ErrorGroup {
  return {
    fingerprint: i.sk,
    stage: i.stage,
    name: i.name,
    message: i.message,
    source: i.source,
    count: i.count,
    firstSeen: i.firstSeen,
    lastSeen: i.lastSeen,
    status: i.status === 'resolved' || i.status === 'ignored' ? i.status : 'open',
    sample: i.sample,
  };
}

/** Last-hour health summary for an app's prod stage (from 1m buckets). */
export function summarizeHealth(
  points: readonly MetricsPoint[],
  items: readonly StageRow[],
  up: boolean | null,
): NonNullable<AppSummary['health']> {
  const req = points.reduce((a, p) => a + p.req, 0);
  const errors = points.reduce((a, p) => a + p.s5xx, 0);
  const hist = Array.from({ length: HIST_LEN }, () => 0);
  for (const i of items) addHist(hist, histogramOf(i));
  return {
    up,
    reqPerMin: points.length ? Math.round((req / points.length) * 100) / 100 : 0,
    errorRate: req ? errors / req : 0,
    p95: percentile(hist, 95),
  };
}

/**
 * An uptime row as the API shows it (pure). The pinger writes `source`; rows
 * from before it counted traffic have none and were all health checks.
 */
export function toUptimePoint(i: UptimeRow): UptimePoint {
  const ts = i.sk;
  const ok = i.ok;
  return i.source === 'traffic'
    ? { ts, ok, source: 'traffic', req: i.req, s5xx: i.s5xx }
    : { ts, ok, source: 'check', status: i.status, ms: i.ms };
}

// ------------------------------------------------------------------ explorer series

/** A series query's range; `res` may be any of the explorer's resolutions. */
export interface SeriesRange {
  readonly from: number;
  readonly to: number;
  readonly res: QueryResolution;
}

/**
 * Parses `from`/`to`/`range` like `parseRange`; without `res`, picks one for
 * about `TARGET_POINTS` buckets given how far back minute data reaches.
 */
export function parseSeriesRange(
  q: Omit<RangeQuery, 'res'>,
  res: QueryResolution | undefined,
  now: number,
  minuteHorizonMs: number,
): SeriesRange {
  const { from, to } = parseRange(q, now);
  return { from, to, res: res ?? autoQueryResolution(from, to, now, minuteHorizonMs) };
}

/**
 * A series range's bucket starts, oldest first (at most 2,000), and each one's index. A range's
 * end is exclusive: a fixed window ending on a bucket's edge (06:00) has no bucket starting there,
 * which would hold a minute of data at most and read as a drop. One ending mid-bucket ends with
 * that bucket, cut short like the one a moving window's now falls in.
 */
export function seriesBuckets(range: SeriesRange) {
  const step = QUERY_RESOLUTION_MS[range.res];
  const times: number[] = [];
  for (let t = Math.floor(range.from / step) * step; t < range.to && times.length < 2000; t += step)
    times.push(t);
  return { step, times, slot: new Map(times.map((t, i) => [t, i])) };
}

/** The stored rows each resolution is built from: 5m–30m are sums of minute rows, 3h and 6h of hourly ones. */
const STORED_RES: Record<QueryResolution, Resolution> = {
  '1m': '1m',
  '5m': '1m',
  '10m': '1m',
  '15m': '1m',
  '30m': '1m',
  '1h': '1h',
  '3h': '1h',
  '6h': '1h',
  '1d': '1d',
};

/**
 * The rows a series reads (`stored`) and the buckets it answers in: a range
 * that starts before the rows it would read expire is answered in the next
 * stored resolution up, and `note` says so.
 */
export function seriesPlan(
  range: SeriesRange,
  now: number,
): { readonly range: SeriesRange; readonly stored: Resolution; readonly note?: string } {
  const wanted = STORED_RES[range.res];
  const stored = keptResolution(wanted, range.from, now);
  if (stored === wanted) return { range, stored };
  const [kept, days] =
    stored === '1h' ? ['minute', RESOLUTION_TTL_DAYS['1m']] : ['hourly', RESOLUTION_TTL_DAYS['1h']];
  return {
    range: { ...range, res: stored },
    stored,
    note: `${kept} data is kept for ${days} days, so this range is in ${stored} buckets`,
  };
}

/** The rollup family a query reads (`telemetryKeys`); none for the CloudWatch metrics. */
export type SeriesFamily = 'stage' | 'route' | 'job' | 'metric' | 'limit' | 'edge' | 'browser' | 'event';

export function seriesFamily(q: SeriesQuery): SeriesFamily | undefined {
  switch (q.metric) {
    case 'requests':
    case 'latency':
    case 'cold_starts':
      return q.filter?.routes?.length || q.groupBy === 'route' ? 'route' : 'stage';
    case 'page_views':
    case 'edge_requests':
      return 'edge';
    case 'jobs':
    case 'job_duration':
      return 'job';
    case 'custom':
      return 'metric';
    case 'rate_limit':
      return 'limit';
    case 'realtime':
      return undefined;
    case 'visitors':
    case 'sessions':
    case 'browser_views':
    case 'browser_errors':
    case 'failed_calls':
    case 'vitals':
      return 'browser';
    case 'events':
      return 'event';
    default:
      return absurd(q.metric);
  }
}

/** Each family's row. */
export const FAMILY_ROW = {
  stage: StageRow,
  route: RouteRow,
  job: JobRow,
  metric: MetricRow,
  limit: LimitRow,
  edge: EdgeRow,
  browser: BrowserRowSchema,
  event: BrowserEventRow,
} as const;

const HIST_ATTRS = Array.from({ length: HIST_LEN }, (_, i) => `l${i}`);
const STATUS_ATTRS = ['req', 's2xx', 's3xx', 's4xx', 's5xx'];

/**
 * The attributes `rowContributions` reads for `q`: a series reads only these
 * (and the keys), so a range of thousands of rows moves and decodes a few
 * attributes of each rather than every one.
 */
export function seriesAttributes(q: SeriesQuery): ReadonlyArray<string> {
  switch (q.metric) {
    case 'requests':
    case 'edge_requests':
      return STATUS_ATTRS;
    case 'page_views':
      return ['pages'];
    case 'latency':
      return HIST_ATTRS;
    case 'cold_starts':
      return ['cold', 'req'];
    case 'jobs':
      return ['kind', 'ok', 'error'];
    case 'job_duration':
      return ['kind', 'dur', ...HIST_ATTRS];
    case 'custom':
      return ['name', 'unit', 'count', 'sum', 'max'];
    case 'rate_limit':
      return ['name', 'allowed', 'denied'];
    case 'realtime':
      return [];
    case 'visitors':
    case 'sessions':
    case 'browser_views':
    case 'browser_errors':
    case 'failed_calls':
      return [BROWSER_COUNTER[q.metric]];
    case 'vitals':
      return q.filter?.vital
        ? Array.from({ length: VITAL_HIST_LEN }, (_, i) => vitalAttr(q.filter!.vital!, i))
        : [];
    case 'events':
      return ['name', 'count'];
    default:
      return absurd(q.metric);
  }
}

const seriesRows = new Map<string, RowSchema<SeriesRow>>();

/** The row a series of `q` decodes: its family's, cut to the attributes it reads. */
function seriesRow(q: SeriesQuery, family: SeriesFamily): RowSchema<SeriesRow> {
  const attributes = seriesAttributes(q);
  const id = `${family}:${attributes.join(',')}`;
  let row = seriesRows.get(id);
  if (!row) {
    const schema = FAMILY_ROW[family] as unknown as Schema.Struct<Schema.Struct.Fields>;
    row = pickRow(
      schema,
      attributes.filter((a) => a in schema.fields),
    ) as unknown as RowSchema<SeriesRow>;
    seriesRows.set(id, row);
  }
  return row;
}

const FAMILY_KEY: Record<SeriesFamily, (app: string, stage: string, res: Resolution) => string> = {
  stage: telemetryKeys.stage,
  route: telemetryKeys.route,
  job: telemetryKeys.job,
  metric: telemetryKeys.metric,
  limit: telemetryKeys.limit,
  edge: telemetryKeys.edge,
  browser: telemetryKeys.browser,
  event: telemetryKeys.browserEvent,
};

/**
 * What rows add up to for one line in one bucket: `num` events that match
 * (the count; for latency, every request), `den` all events in scope (what a
 * percentage divides by), recorded values' `cnt`, `sum` and `max`, the
 * latency histogram, and a vital's (`vhist`, whose buckets are the vital's).
 */
interface Acc {
  num: number;
  den: number;
  cnt: number;
  sum: number;
  max: number | null;
  hist: number[];
  vhist: number[];
}

const emptyAcc = (): Acc => ({
  num: 0,
  den: 0,
  cnt: 0,
  sum: 0,
  max: null,
  hist: Array.from({ length: HIST_LEN }, () => 0),
  vhist: Array.from({ length: VITAL_HIST_LEN }, () => 0),
});

type Contribution = Partial<Omit<Acc, 'hist' | 'vhist'>> & {
  readonly hist?: readonly number[];
  readonly vhist?: readonly number[];
};

function addAcc(into: Acc, c: Contribution): void {
  into.num += c.num ?? 0;
  into.den += c.den ?? 0;
  into.cnt += c.cnt ?? 0;
  into.sum += c.sum ?? 0;
  if (c.max !== undefined && c.max !== null) into.max = into.max === null ? c.max : Math.max(into.max, c.max);
  if (c.hist) addHist(into.hist, c.hist);
  if (c.vhist) addVitalHist(into.vhist, c.vhist);
}

/**
 * A request row's count per status class. Route rows from before November
 * 2026 counted only 4xx and 5xx: the rest of their requests were 2xx.
 */
export function statusCounts(
  i: Pick<SeriesRow, 'req' | 's2xx' | 's3xx' | 's4xx' | 's5xx'>,
): Record<StatusClass, number> {
  const req = i.req ?? 0;
  const s4xx = i.s4xx ?? 0;
  const s5xx = i.s5xx ?? 0;
  const legacy = i.s2xx === undefined && i.s3xx === undefined;
  return {
    '2xx': legacy ? Math.max(0, req - s4xx - s5xx) : (i.s2xx ?? 0),
    '3xx': i.s3xx ?? 0,
    '4xx': s4xx,
    '5xx': s5xx,
  };
}

/** The line key every row of an ungrouped query adds to. */
export const ALL_SERIES = 'all';

/** What one rollup row adds to each line it belongs to; a row the filter leaves out adds nothing. */
function rowContributions(
  q: SeriesQuery,
  family: SeriesFamily,
  i: SeriesRow,
): Array<readonly [string, Contribution]> {
  const f = q.filter ?? {};
  const sk = i.sk;
  // `<iso>` for whole-stage rows, `<iso>#<route | kind:name | name>` for the rest.
  const key = family === 'stage' ? '' : sk.slice(sk.indexOf('#') + 1);
  const keep = (list: ReadonlyArray<string> | undefined, value: string) =>
    !list?.length || list.includes(value);
  switch (q.metric) {
    case 'requests': {
      if (!keep(f.routes, key)) return [];
      const counts = statusCounts(i);
      const req = i.req ?? 0;
      if (q.groupBy === 'status')
        return (f.status?.length ? f.status : STATUS_CLASSES).map((c) => [c, { num: counts[c], den: req }]);
      const matching = f.status?.length ? f.status.reduce((a, c) => a + counts[c], 0) : req;
      return [[q.groupBy === 'route' ? key : ALL_SERIES, { num: matching, den: req }]];
    }
    case 'page_views': {
      const pages = i.pages ?? 0;
      return [[ALL_SERIES, { num: pages, den: pages }]];
    }
    case 'edge_requests': {
      const counts = statusCounts(i);
      const req = i.req ?? 0;
      if (q.groupBy === 'status')
        return (f.status?.length ? f.status : STATUS_CLASSES).map((c) => [c, { num: counts[c], den: req }]);
      const matching = f.status?.length ? f.status.reduce((a, c) => a + counts[c], 0) : req;
      return [[ALL_SERIES, { num: matching, den: req }]];
    }
    case 'latency': {
      if (!keep(f.routes, key)) return [];
      const hist = histogramOf(i);
      const n = hist.reduce((a, b) => a + b, 0);
      return [[q.groupBy === 'route' ? key : ALL_SERIES, { num: n, den: n, hist }]];
    }
    case 'cold_starts':
      if (!keep(f.routes, key)) return [];
      return [[ALL_SERIES, { num: i.cold ?? 0, den: i.req ?? 0 }]];
    case 'jobs': {
      if (!isJobKind(i.kind) || !keep(f.jobs, key)) return [];
      const ok = i.ok ?? 0;
      const error = i.error ?? 0;
      const runs = ok + error;
      if (q.groupBy === 'outcome')
        return (f.outcome ? [f.outcome] : ['ok', 'error']).map((o) => [
          o,
          { num: o === 'ok' ? ok : error, den: runs },
        ]);
      const matching = f.outcome === 'ok' ? ok : f.outcome === 'error' ? error : runs;
      return [[q.groupBy === 'job' ? key : ALL_SERIES, { num: matching, den: runs }]];
    }
    case 'job_duration': {
      if (!isJobKind(i.kind) || !keep(f.jobs, key)) return [];
      const hist = histogramOf(i);
      const n = hist.reduce((a, b) => a + b, 0);
      // The runs' summed duration, on rows that keep it: one run's percentiles are its duration.
      const timed = typeof i.dur === 'number' ? { cnt: n, sum: i.dur } : {};
      return [[q.groupBy === 'job' ? key : ALL_SERIES, { num: n, den: n, hist, ...timed }]];
    }
    case 'custom': {
      const name = i.name ?? key;
      if (!keep(f.names, name)) return [];
      const count = i.count ?? 0;
      return [
        [
          q.groupBy === 'name' ? name : ALL_SERIES,
          {
            num: count,
            den: count,
            cnt: count,
            sum: i.sum ?? 0,
            max: typeof i.max === 'number' ? i.max : null,
          },
        ],
      ];
    }
    case 'rate_limit': {
      const name = i.name ?? key;
      if (!keep(f.names, name)) return [];
      const allowed = i.allowed ?? 0;
      const denied = i.denied ?? 0;
      const checks = allowed + denied;
      if (q.groupBy === 'outcome')
        return (f.outcome ? [f.outcome] : ['allowed', 'denied']).map((o) => [
          o,
          { num: o === 'allowed' ? allowed : denied, den: checks },
        ]);
      // A share of checks is the denied share unless the filter says otherwise.
      const pick = f.outcome ?? (q.stat === 'percent' ? 'denied' : undefined);
      const matching = pick === 'allowed' ? allowed : pick === 'denied' ? denied : checks;
      return [[q.groupBy === 'name' ? name : ALL_SERIES, { num: matching, den: checks }]];
    }
    case 'realtime':
      return [];
    case 'visitors':
    case 'sessions':
    case 'browser_views':
    case 'browser_errors':
    case 'failed_calls': {
      const n = i[BROWSER_COUNTER[q.metric]] ?? 0;
      return [[ALL_SERIES, { num: n, den: n }]];
    }
    case 'vitals': {
      if (!f.vital) return [];
      const vhist = vitalHistogramOf(i, f.vital);
      const n = vhist.reduce((a, b) => a + b, 0);
      return [[ALL_SERIES, { num: n, den: n, vhist }]];
    }
    case 'events': {
      const name = i.name ?? key;
      if (!keep(f.names, name)) return [];
      const count = i.count ?? 0;
      return [[q.groupBy === 'name' ? name : ALL_SERIES, { num: count, den: count }]];
    }
    default:
      return absurd(q.metric);
  }
}

/** The `b#` counter each browser count reads. */
const BROWSER_COUNTER = {
  visitors: 'visitors',
  sessions: 'sessions',
  browser_views: 'views',
  browser_errors: 'errors',
  failed_calls: 'calls',
} as const;

/** Six significant digits are plenty for a chart, and keep `33.333333333333336` off the wire. */
const tidy = (v: number): number => Number(v.toPrecision(6));

/**
 * A statistic of what a line's rows add up to over `seconds`. Counts and sums
 * are 0 with nothing behind them; shares, averages, maxima and percentiles
 * are null. `histogram` answers the event count (its buckets go in the
 * response's `histogram`). A vital's percentiles are interpolated in its own
 * buckets; latency's are interpolated inside the bucket holding them.
 */
function statValue(
  a: Acc,
  q: Pick<SeriesQuery, 'stat' | 'metric' | 'filter'>,
  seconds: number,
): number | null {
  const { stat } = q;
  const vital = q.metric === 'vitals' ? q.filter?.vital : undefined;
  // Latency and durations: exact for a lone run whose duration was kept (`cnt` counts the timed
  // ones), else interpolated inside the histogram bucket.
  const pct = (p: number) =>
    vital ? vitalPct(vital, a.vhist, p) : durationPercentile(a.hist, p, a.cnt === a.num ? a.sum : undefined);
  switch (stat) {
    case 'count':
    case 'histogram':
      return a.num;
    case 'rate':
      return tidy(a.num / seconds);
    case 'percent':
      return a.den ? tidy((100 * a.num) / a.den) : null;
    case 'sum':
      return tidy(a.sum);
    case 'avg':
      return a.cnt ? tidy(a.sum / a.cnt) : null;
    case 'max':
      return a.max;
    case 'p50':
      return pct(50);
    case 'p75':
      return pct(75);
    case 'p90':
      return pct(90);
    case 'p95':
      return pct(95);
    case 'p99':
      return pct(99);
    default:
      return absurd(stat);
  }
}

/** A vital's percentile, to a precision its unit shows (whole ms, CLS to three places); null when empty. */
export function vitalPct(vital: Vital, hist: readonly number[], p: number): number | null {
  const v = vitalPercentile(vital, hist, p);
  if (v === null) return null;
  return VITAL_SPECS[vital].unit === 'score' ? Math.round(v * 1000) / 1000 : Math.round(v);
}

/**
 * What a query's values are in: a custom metric's are in its own unit, when every line records the same one.
 */
const unitOf = (q: SeriesQuery, units: ReadonlySet<string | undefined>): string => {
  const [only] = units;
  const own = q.metric === 'custom' && (q.stat === 'sum' || q.stat === 'avg' || q.stat === 'max');
  return own && units.size === 1 && only !== undefined ? only : seriesUnit(q);
};

/** Groups a chart keeps, by volume; the rest are left out with a `note`. */
export const MAX_SERIES_LINES = 10;

const GROUP_NOUN: Record<SeriesGroupBy, string> = {
  status: 'status classes',
  route: 'routes',
  job: 'jobs',
  outcome: 'outcomes',
  name: 'names',
};

/** Status classes and outcomes in their natural order; other groups by volume. */
const NATURAL_ORDER: readonly string[] = [...STATUS_CLASSES, 'ok', 'error', 'allowed', 'denied'];

/**
 * A query's answer from rollup rows of `family` (pure): dense buckets of
 * `range.res` from `range.from` to `range.to`, oldest first, one line per
 * group (the top `MAX_SERIES_LINES` by volume) or one `all` line. Rows are
 * summed into coarser buckets, histograms included, so 5-minute buckets are
 * built from minute rows. A sampled query (`isSampled`: a latency
 * percentile, a share of requests) of a quiet app is answered in wider
 * buckets (`sampledResolution`, with a `note`), left out of a bucket with
 * too few requests (`MIN_BUCKET_REQUESTS`, `percentileMinRequests`), and
 * says each bucket's requests (`samples`).
 */
export function toSeriesResponse(
  items: readonly SeriesRow[],
  q: SeriesQuery,
  family: SeriesFamily,
  asked: SeriesRange,
  note?: string,
): SeriesResponse {
  const sampled = isSampled(q);
  const range = sampled
    ? {
        ...asked,
        res: sampledResolution(
          asked.res,
          (res) => requestCounts(items, q, family, { ...asked, res }),
          MIN_BUCKET_REQUESTS,
        ),
      }
    : asked;
  const { step, times, slot } = seriesBuckets(range);

  const groups = new Map<string, { total: Acc; buckets: Array<Acc | undefined>; unit?: string }>();
  const group = (key: string) => {
    let g = groups.get(key);
    if (!g) {
      g = { total: emptyAcc(), buckets: Array.from({ length: times.length }, () => undefined) };
      groups.set(key, g);
    }
    return g;
  };
  for (const i of items) {
    const sk = i.sk;
    const at = sk.indexOf('#');
    const ts = Date.parse(at === -1 ? sk : sk.slice(0, at));
    const index = slot.get(Math.floor(ts / step) * step);
    if (index === undefined) continue;
    for (const [key, c] of rowContributions(q, family, i)) {
      const g = group(key);
      addAcc(g.total, c);
      addAcc((g.buckets[index] ??= emptyAcc()), c);
      if (typeof i.unit === 'string') g.unit = i.unit;
    }
  }

  const notes = note ? [note] : [];
  if (range.res !== asked.res) notes.push(widerSampledNote(range.res));
  let keys: string[];
  if (!q.groupBy) {
    group(ALL_SERIES);
    keys = [ALL_SERIES];
  } else {
    const dim = q.groupBy;
    const present = [...groups].filter(([, g]) =>
      dim === 'status' || dim === 'outcome' || q.stat !== 'percent' ? g.total.num > 0 : g.total.den > 0,
    );
    const weight = (a: Acc) => (q.stat === 'sum' ? Math.abs(a.sum) : a.num);
    keys = present
      .toSorted(([ka, a], [kb, b]) =>
        dim === 'status' || dim === 'outcome'
          ? NATURAL_ORDER.indexOf(ka) - NATURAL_ORDER.indexOf(kb)
          : weight(b.total) - weight(a.total) || b.total.den - a.total.den || ka.localeCompare(kb),
      )
      .map(([k]) => k);
    if (keys.length > MAX_SERIES_LINES) {
      notes.push(`showing the top ${MAX_SERIES_LINES} of ${keys.length} ${GROUP_NOUN[dim]}`);
      keys = keys.slice(0, MAX_SERIES_LINES);
    }
  }

  const seconds = step / 1000;
  const empty = emptyAcc();
  // A sampled statistic is plotted only where a bucket has the requests behind it (`den`: requests).
  const fewest = !sampled
    ? 0
    : q.stat === 'percent'
      ? MIN_BUCKET_REQUESTS
      : percentileMinRequests(Number(q.stat.slice(1)));
  const series = keys.map((key) => {
    const buckets = groups.get(key)!.buckets.map((b) => b ?? empty);
    return {
      key,
      values: buckets.map((b) => (b.den < fewest ? null : statValue(b, q, seconds))),
      ...(sampled ? { samples: buckets.map((b) => b.den) } : {}),
    };
  });
  return {
    res: range.res,
    timestamps: times.map((t) => telemetryKeys.time(t)),
    unit: unitOf(q, new Set(keys.map((k) => groups.get(k)!.unit))),
    series,
    ...(q.stat === 'histogram'
      ? {
          histogram: times.map((_, index) => {
            const merged = emptyAcc();
            for (const k of keys) {
              const b = groups.get(k)!.buckets[index];
              if (b) addAcc(merged, b);
            }
            return q.metric === 'vitals' ? merged.vhist : merged.hist;
          }),
        }
      : {}),
    ...(notes.length ? { note: notes.join('; ') } : {}),
  };
}

/** Each bucket's requests behind a sampled query, its groups together: what its estimates stand on. */
function requestCounts(
  items: readonly SeriesRow[],
  q: SeriesQuery,
  family: SeriesFamily,
  range: SeriesRange,
) {
  const { step, times, slot } = seriesBuckets(range);
  const counts = times.map(() => 0);
  const { groupBy: _, ...ungrouped } = q;
  for (const i of items) {
    const sk = i.sk;
    const at = sk.indexOf('#');
    const index = slot.get(Math.floor(Date.parse(at === -1 ? sk : sk.slice(0, at)) / step) * step);
    if (index === undefined) continue;
    for (const [, c] of rowContributions(ungrouped, family, i)) counts[index]! += c.den ?? 0;
  }
  return counts;
}

/**
 * The query's statistic over the whole of `from`..`to` (`to` excluded), as an
 * alert rule reads it: the window's counts, shares and merged histogram, not
 * an average of its buckets. Null when nothing is behind a share, average,
 * maximum or percentile.
 */
export function windowValue(
  items: readonly SeriesRow[],
  q: SeriesQuery,
  family: SeriesFamily,
  from: number,
  to: number,
): number | null {
  const acc = emptyAcc();
  const { groupBy: _, ...ungrouped } = q;
  for (const i of items) {
    const sk = i.sk;
    const at = sk.indexOf('#');
    const ts = Date.parse(at === -1 ? sk : sk.slice(0, at));
    if (ts < from || ts >= to) continue;
    for (const [, c] of rowContributions(ungrouped, family, i)) addAcc(acc, c);
  }
  return statValue(acc, q, (to - from) / 1000);
}

/**
 * The query at each whole minute of `from`..`to` (`to` excluded) as an alert rule with a window of
 * `minutes` checks it then (`alertWindow`): what it would have fired on, and when. Rows are minute rollups.
 */
export function toRuleChecks(
  items: readonly SeriesRow[],
  q: SeriesQuery,
  family: SeriesFamily,
  o: { readonly minutes: number; readonly from: number; readonly to: number },
): SeriesResponse {
  const { groupBy: _, ...ungrouped } = q;
  const byMinute = new Map<number, Acc>();
  const units = new Set<string | undefined>();
  for (const i of items) {
    if (typeof i.unit === 'string') units.add(i.unit);
    const at = i.sk.indexOf('#');
    const minute = Math.floor(Date.parse(at === -1 ? i.sk : i.sk.slice(0, at)) / MINUTE) * MINUTE;
    const acc = byMinute.get(minute) ?? emptyAcc();
    for (const [, c] of rowContributions(ungrouped, family, i)) addAcc(acc, c);
    byMinute.set(minute, acc);
  }
  const times: number[] = [];
  for (let t = Math.ceil(o.from / MINUTE) * MINUTE; t < o.to; t += MINUTE) times.push(t);
  return {
    res: '1m',
    timestamps: times.map((t) => telemetryKeys.time(t)),
    unit: unitOf(q, units),
    series: [
      {
        key: ALL_SERIES,
        values: times.map((t) => {
          const { from, to } = alertWindow(t, o.minutes);
          const acc = emptyAcc();
          for (let m = from; m < to; m += MINUTE) {
            const minute = byMinute.get(m);
            if (minute !== undefined) addAcc(acc, minute);
          }
          return statValue(acc, q, o.minutes * 60);
        }),
      },
    ],
  };
}

// ------------------------------------------------------------------ I/O

/** The sort keys of a range's rows: from its first bucket's start up to, not including, its end. */
const isoRange = (r: TimeRange): [string, string] => [
  telemetryKeys.time(bucketStart(r.from, r.res)),
  `${telemetryKeys.time(r.to - 1)}\uffff`,
];

/**
 * Rows a series reads at most. A day of 10-minute buckets of 20 routes is
 * 28,800 minute rows (about 6 MB, a second of reads).
 */
const SERIES_MAX_ROWS = 100_000;

/** Which of a stage's calls, and what's known of when it began to count them. */
export interface UsesOf {
  /** Only the calls from and to this part, and those to it over time. */
  readonly node?: string | undefined;
  /** With `node`: of those over time, this part's alone. */
  readonly caller?: string | undefined;
  /** `countsUsesSince`. */
  readonly since?: number | undefined;
}

/** The first SDK whose request and job lines tally the calls they made (`uses.ts`). */
export const USES_SDK_VERSION = '0.15.0';

/** A deployment's part in what a stage counts. */
type Served = Pick<DeploymentRecord, 'status' | 'finishedAt' | 'sdk'>;

/**
 * When a stage began to tally its calls (epoch ms), from its deployments, newest first (pure). Undefined when
 * none of them is known to have been live before that without doing so.
 */
export function countsUsesSince(deployments: ReadonlyArray<Served>): number | undefined {
  const served = deployments.filter(wentLive);
  const last = served[served.findIndex((d) => !countsUses(d.sdk)) - 1];
  return last && wentLiveAt(last);
}

/** Whether an app built with SDK `version` writes tallies (pure). */
export function countsUses(version: string | undefined): boolean {
  const parse = (v: string) => v.split('-')[0]!.split('.').map(Number);
  const [live, min] = [parse(version ?? ''), parse(USES_SDK_VERSION)];
  if (live.length !== 3 || live.some((n) => !Number.isInteger(n))) return false;
  const at = live.findIndex((n, i) => n !== min[i]);
  return at === -1 || live[at]! > min[at]!;
}

/**
 * What the edge answered for a stage, and for each of its public stores, over some `v#` rows; for
 * `node`, when it's a store, by row too (pure).
 */
export function toEdgeHits(rows: ReadonlyArray<Item>, node?: string): UsesResponse['edge'] {
  const asked = node === undefined ? undefined : parseNodeId(node);
  const n = (v: unknown) => (typeof v === 'number' ? v : 0);
  const stores = new Map<string, { requests: number; hits: number }>();
  let requests = 0;
  let hits = 0;
  for (const row of rows) {
    requests += n(row.req);
    hits += n(row.hits);
    for (const [attribute, value] of Object.entries(row)) {
      const [, figure, store] = /^(store|storehit):(.+)$/.exec(attribute) ?? [];
      if (!store) continue;
      const at = stores.get(store) ?? { requests: 0, hits: 0 };
      if (figure === 'store') at.requests += n(value);
      else at.hits += n(value);
      stores.set(store, at);
    }
  }
  return {
    requests,
    hits,
    stores: [...stores].map(([store, at]) => ({ store, ...at })).toSorted((a, b) => b.requests - a.requests),
    ...(asked?.kind === 'store'
      ? {
          buckets: rows
            .map((row) => ({
              time: String(row['sk']),
              requests: n(row[`store:${asked.name}`]),
              hits: n(row[`storehit:${asked.name}`]),
            }))
            .filter((bucket) => bucket.requests > 0),
        }
      : {}),
  };
}

/** A cost's services by day (pure): undefined while no day says. */
export function toCostServices(
  rows: ReadonlyArray<CostRow>,
  month: string,
): CostResponse['services'] | undefined {
  if (!rows.some((r) => r.services)) return undefined;
  const all = new Set(rows.flatMap((r) => Object.keys(r.services ?? {})));
  return [...all]
    .map((service) => {
      const usd = rows.map((r) => r.services?.[service] ?? 0);
      const toDate = rows.reduce((n, r, i) => (r.sk.startsWith(month) ? n + usd[i]! : n), 0);
      return { service, usd, monthToDateUsd: Math.round(toDate * 10_000) / 10_000 };
    })
    .toSorted(
      (a, b) =>
        b.monthToDateUsd - a.monthToDateUsd ||
        b.usd.reduce((x, y) => x + y, 0) - a.usd.reduce((x, y) => x + y, 0),
    );
}

/** Minutes compared on each side of a deployment going live. */
const IMPACT_MINUTES = 60;
/** Routes an impact lists, and new errors. */
const IMPACT_ROUTES = 10;
const IMPACT_ERRORS = 20;

const MINUTE = 60_000;
const HOUR = 3_600_000;

/**
 * What to compare for a deployment live from `from` until `until` (or still, at `now`): the same
 * length of time on either side of it, whole buckets only (pure). Minute rows last three days;
 * after that, the whole hours next to the one it went live in. None when it was live for less than
 * a bucket, or when it's too long ago for either.
 */
export function impactWindows(
  live: { readonly from: number; readonly until?: number | undefined },
  now: number,
): { readonly minutes: number; readonly before: TimeRange; readonly after: TimeRange } | undefined {
  const end = Math.min(live.until ?? now, now);
  const kept = (from: number, res: Resolution) => now - from < RESOLUTION_TTL_DAYS[res] * 86_400_000;
  const start = Math.ceil(live.from / MINUTE) * MINUTE;
  if (kept(start - IMPACT_MINUTES * MINUTE, '1m')) {
    const minutes = Math.min(IMPACT_MINUTES, Math.floor((end - start) / MINUTE));
    if (minutes < 1) return undefined;
    const at = Math.floor(live.from / MINUTE) * MINUTE;
    return {
      minutes,
      before: { from: at - minutes * MINUTE, to: at, res: '1m' },
      after: { from: start, to: start + minutes * MINUTE, res: '1m' },
    };
  }
  const next = Math.ceil(live.from / HOUR) * HOUR;
  if (next + HOUR > end || !kept(next - 2 * HOUR, '1h')) return undefined;
  const hour = Math.floor(live.from / HOUR) * HOUR;
  return {
    minutes: 60,
    before: { from: hour - HOUR, to: hour, res: '1h' },
    after: { from: next, to: next + HOUR, res: '1h' },
  };
}

const NO_REQUESTS = { requests: 0, s5xx: 0, p95: null };

const impactWindow = (rows: ReadonlyArray<StageRow>, range: TimeRange): ImpactWindow => {
  const hist = Array.from({ length: HIST_LEN }, () => 0);
  for (const row of rows) addHist(hist, histogramOf(row));
  return {
    from: new Date(range.from).toISOString(),
    to: new Date(range.to).toISOString(),
    requests: rows.reduce((n, r) => n + r.req, 0),
    s5xx: rows.reduce((n, r) => n + r.s5xx, 0),
    p95: percentile(hist, 95),
  };
};

/**
 * Routes by how much worse they got (pure): the change in the share of 5xx first, then in p95. One
 * with too few requests on either side to have a p95 is ranked by its 5xx alone.
 */
export function impactRoutes(
  before: ReadonlyArray<RouteStats>,
  after: ReadonlyArray<RouteStats>,
): DeploymentImpact['routes'] {
  const figures = (r: RouteStats | undefined) =>
    r ? { requests: r.req, s5xx: r.s5xx, p95: r.req >= MIN_BUCKET_REQUESTS ? r.p95 : null } : NO_REQUESTS;
  const id = (r: RouteStats) => `${r.method} ${r.route}`;
  const was = new Map(before.map((r) => [id(r), r]));
  const is = new Map(after.map((r) => [id(r), r]));
  const failing = (f: { readonly requests: number; readonly s5xx: number }) =>
    f.s5xx / Math.max(1, f.requests);
  return [...new Map([...was, ...is])]
    .map(([key, { method, route }]) => {
      const sides = { before: figures(was.get(key)), after: figures(is.get(key)) };
      const slower =
        sides.before.p95 === null || sides.after.p95 === null ? 0 : sides.after.p95 - sides.before.p95;
      return { method, route, ...sides, slower, failing: failing(sides.after) - failing(sides.before) };
    })
    .filter((r) => r.failing !== 0 || r.slower !== 0)
    .toSorted((a, b) => b.failing - a.failing || b.slower - a.slower)
    .slice(0, IMPACT_ROUTES)
    .map(({ slower: _slower, failing: _failing, ...route }) => route);
}

/** Cost items: pk `cost#<app>` (or `cost#_total`), sk `YYYY-MM-DD`, written by the cost job. */
export const costKey = (app: string) => `cost#${app}`;

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export class TelemetryQuery extends Context.Service<
  TelemetryQuery,
  {
    metrics(app: string, stage: string, range: TimeRange): Effect.Effect<MetricsResponse>;
    /** The explorer's query over `range`, from rollups (not `realtime`). */
    series(app: string, stage: string, query: SeriesQuery, range: SeriesRange): Effect.Effect<SeriesResponse>;
    /**
     * The query as a rule with a window of `minutes` checks it at each minute of `from`..`to`
     * (`toRuleChecks`).
     */
    ruleChecks(
      app: string,
      stage: string,
      query: SeriesQuery,
      range: { readonly minutes: number; readonly from: number; readonly to: number },
    ): Effect.Effect<SeriesResponse>;
    /** The query's statistic over the whole of `from`..`to` (`windowValue`), from minute rollups. */
    seriesWindow(
      app: string,
      stage: string,
      query: SeriesQuery,
      from: number,
      to: number,
    ): Effect.Effect<number | null>;
    /** Prod's requests in each of the last 24 hours, oldest first (the current hour last). */
    traffic(app: string): Effect.Effect<ReadonlyArray<number>>;
    /**
     * The first UTC day (`YYYY-MM-DD`) the router's access log counted: when its
     * log group was created. None without one (`plat dev`) or when it can't be read.
     */
    readonly edgeCountingSince: Effect.Effect<Option.Option<string>>;
    /** The stage's page views and edge requests on each of `days` (UTC day starts, oldest first). */
    edgeDays(
      app: string,
      stage: string,
      days: readonly number[],
    ): Effect.Effect<{ readonly pageViews: number[]; readonly requests: number[] }>;
    routes(app: string, stage: string, range: TimeRange): Effect.Effect<ReadonlyArray<RouteStats>>;
    /** `declared` adds the manifest's jobs that never ran. */
    jobs(
      app: string,
      stage: string,
      range: TimeRange,
      declared: ReadonlyArray<{ kind: JobStats['kind']; name: string }>,
    ): Effect.Effect<ReadonlyArray<JobStats>>;
    /** `Metrics.count`/`value` series per name, at 1h or 1d. */
    customMetrics(app: string, stage: string, range: TimeRange): Effect.Effect<CustomMetricsResponse>;
    /** Rate limit checks per limit, at 1h or 1d. */
    limits(app: string, stage: string, range: TimeRange): Effect.Effect<LimitsResponse>;
    /** Most recently seen first. */
    errors(app: string, stage: string): Effect.Effect<ReadonlyArray<ErrorGroup>>;
    /** One error group; none when the stage has no group with that fingerprint. */
    error(app: string, stage: string, fingerprint: string): Effect.Effect<Option.Option<ErrorGroup>>;
    /** Triage from the console (the one write the API makes here); false when there's no such group. */
    setErrorStatus(
      app: string,
      stage: string,
      fingerprint: string,
      status: ErrorStatus,
    ): Effect.Effect<boolean>;
    uptime(app: string, stage: string, range: TimeRange): Effect.Effect<ReadonlyArray<UptimePoint>>;
    /** The stage's newest uptime row: the pinger's memory of how it last knew the stage was up. */
    lastUptime(app: string, stage: string): Effect.Effect<Option.Option<UptimePoint>>;
    /**
     * What called what over the minutes or hours `range` touches (`readUses`), kept 35 days, and what the
     * edge answered.
     */
    uses(
      app: string,
      stage: string,
      range: Pick<TimeRange, 'from' | 'to'>,
      sdk: string | undefined,
      of?: UsesOf,
    ): Effect.Effect<UsesResponse>;
    /**
     * Figures on either side of a deployment that was live from `live.from`; `first`: nothing was before it.
     */
    impact(
      app: string,
      stage: string,
      live: { readonly from: number; readonly until?: number | undefined; readonly first: boolean },
    ): Effect.Effect<DeploymentImpact>;
    /** Daily cost over the last `days` days (default 35). */
    cost(app: string, days?: number): Effect.Effect<CostResponse>;
    /** Last-hour health of an app's prod stage. */
    health(app: string, up: boolean | null): Effect.Effect<NonNullable<AppSummary['health']>>;
    /** The stage's busy minutes in `from`..`to` (`toStageTraffic`), from its minute rollups. */
    stageTraffic(
      app: string,
      stage: string,
      from: number,
      to: number,
    ): Effect.Effect<{ readonly minutes: ReadonlyArray<MinuteTraffic>; readonly initMs?: number }>;
  }
>()('@ericminassian/platform-control-plane/TelemetryQuery') {
  static readonly layer: Layer.Layer<TelemetryQuery, never, Aws | TelemetryTable> = Layer.effect(
    TelemetryQuery,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const telemetry = yield* TelemetryTable;

      /**
       * Rows of a rollup partition between two sort keys (at most 20,000 unless `limit` says),
       * with only `attributes` (and the keys) when given.
       */
      const queryRange = <A>(
        row: RowSchema<A>,
        pk: string,
        fromSk: string,
        toSk: string,
        options: { readonly limit?: number; readonly attributes?: ReadonlyArray<string> } = {},
      ) =>
        telemetry.range(row, pk, fromSk, toSk, {
          limit: options.limit ?? 20_000,
          ...(options.attributes ? { attributes: options.attributes } : {}),
        });

      const metrics = Effect.fn('TelemetryQuery.metrics')(function* (
        app: string,
        stage: string,
        asked: TimeRange,
      ) {
        const range = storedRange(asked, yield* Clock.currentTimeMillis);
        const [a, b] = isoRange(range);
        const items = yield* queryRange(StageRow, telemetryKeys.stage(app, stage, range.res), a, b);
        return {
          app,
          stage,
          res: range.res,
          points: toMetricsPoints(items, range),
        } satisfies MetricsResponse;
      }, Effect.orDie);

      /** The rollup family a query reads; realtime queries are answered from CloudWatch. */
      const familyOf = (query: SeriesQuery) => {
        const family = seriesFamily(query);
        return family
          ? Effect.succeed(family)
          : Effect.die(new Error(`${query.metric} is read from CloudWatch, not the rollups`));
      };

      const readSeries = Effect.fn('TelemetryQuery.series')(function* (
        app: string,
        stage: string,
        query: SeriesQuery,
        requested: SeriesRange,
      ) {
        const family = yield* familyOf(query);
        const plan = seriesPlan(requested, yield* Clock.currentTimeMillis);
        const step = QUERY_RESOLUTION_MS[plan.range.res];
        const items = yield* queryRange(
          seriesRow(query, family),
          FAMILY_KEY[family](app, stage, plan.stored),
          telemetryKeys.time(Math.floor(plan.range.from / step) * step),
          `${telemetryKeys.time(plan.range.to - 1)}\uffff`,
          { limit: SERIES_MAX_ROWS, attributes: seriesAttributes(query) },
        );
        const cut =
          items.length >= SERIES_MAX_ROWS
            ? `the range has more than ${SERIES_MAX_ROWS} rows, so its newest buckets are missing: narrow the range or filter`
            : undefined;
        const note = [plan.note, cut].filter(Boolean).join('; ');
        return toSeriesResponse(items, query, family, plan.range, note || undefined);
      }, Effect.orDie);

      const ruleChecks = Effect.fn('TelemetryQuery.ruleChecks')(function* (
        app: string,
        stage: string,
        query: SeriesQuery,
        range: { readonly minutes: number; readonly from: number; readonly to: number },
      ) {
        const family = yield* familyOf(query);
        const items = yield* queryRange(
          seriesRow(query, family),
          FAMILY_KEY[family](app, stage, '1m'),
          telemetryKeys.time(alertWindow(range.from, range.minutes).from),
          `${telemetryKeys.time(alertWindow(range.to, range.minutes).to)}\uffff`,
          { limit: SERIES_MAX_ROWS, attributes: seriesAttributes(query) },
        );
        return toRuleChecks(items, query, family, range);
      }, Effect.orDie);

      const seriesWindow = Effect.fn('TelemetryQuery.seriesWindow')(function* (
        app: string,
        stage: string,
        query: SeriesQuery,
        from: number,
        to: number,
      ) {
        const family = yield* familyOf(query);
        const items = yield* queryRange(
          seriesRow(query, family),
          FAMILY_KEY[family](app, stage, '1m'),
          telemetryKeys.time(from),
          `${telemetryKeys.time(to - 1)}\uffff`,
          { attributes: seriesAttributes(query) },
        );
        return windowValue(items, query, family, from, to);
      }, Effect.orDie);

      const traffic = Effect.fn('TelemetryQuery.traffic')(function* (app: string) {
        const now = yield* Clock.currentTimeMillis;
        const range: TimeRange = { from: bucketStart(now, '1h') - 23 * 3_600_000, to: now, res: '1h' };
        const [a, b] = isoRange(range);
        const items = yield* queryRange(StageRow, telemetryKeys.stage(app, PROD_STAGE, '1h'), a, b);
        return toMetricsPoints(items, range).map((p) => p.req);
      }, Effect.orDie);

      const routes = Effect.fn('TelemetryQuery.routes')(function* (
        app: string,
        stage: string,
        asked: TimeRange,
      ) {
        const range = storedRange(asked, yield* Clock.currentTimeMillis);
        const [a, b] = isoRange(range);
        return toRouteStats(yield* queryRange(RouteRow, telemetryKeys.route(app, stage, range.res), a, b));
      }, Effect.orDie);

      const jobs = Effect.fn('TelemetryQuery.jobs')(function* (
        app: string,
        stage: string,
        asked: TimeRange,
        declared: ReadonlyArray<{ kind: JobStats['kind']; name: string }>,
      ) {
        const range = storedRange(asked, yield* Clock.currentTimeMillis);
        const [a, b] = isoRange(range);
        return toJobStats(
          yield* queryRange(JobRow, telemetryKeys.job(app, stage, range.res), a, b),
          declared,
        );
      }, Effect.orDie);

      const customMetrics = Effect.fn('TelemetryQuery.customMetrics')(function* (
        app: string,
        stage: string,
        asked: TimeRange,
      ) {
        const range = storedRange(asked, yield* Clock.currentTimeMillis);
        const [a, b] = isoRange(range);
        const items = yield* queryRange(MetricRow, telemetryKeys.metric(app, stage, range.res), a, b);
        return {
          app,
          stage,
          res: range.res,
          metrics: toCustomMetricStats(items, range),
        } satisfies CustomMetricsResponse;
      }, Effect.orDie);

      const limits = Effect.fn('TelemetryQuery.limits')(function* (
        app: string,
        stage: string,
        asked: TimeRange,
      ) {
        const range = storedRange(asked, yield* Clock.currentTimeMillis);
        const [a, b] = isoRange(range);
        const items = yield* queryRange(LimitRow, telemetryKeys.limit(app, stage, range.res), a, b);
        return { app, stage, res: range.res, limits: toLimitStats(items, range) } satisfies LimitsResponse;
      }, Effect.orDie);

      const errors = Effect.fn('TelemetryQuery.errors')(function* (app: string, stage: string) {
        const rows = yield* telemetry.partition(ErrorGroupRow, telemetryKeys.errors(app, stage));
        return rows.map(toErrorGroup).toSorted((x, y) => y.lastSeen.localeCompare(x.lastSeen));
      }, Effect.orDie);

      const error = Effect.fn('TelemetryQuery.error')(function* (
        app: string,
        stage: string,
        fingerprint: string,
      ) {
        const row = yield* telemetry.get(ErrorGroupRow, telemetryKeys.errors(app, stage), fingerprint);
        return Option.map(row, toErrorGroup);
      }, Effect.orDie);

      const setErrorStatus = Effect.fn('TelemetryQuery.setErrorStatus')(function* (
        app: string,
        stage: string,
        fingerprint: string,
        status: ErrorStatus,
      ) {
        return yield* telemetry
          .update({
            Key: { pk: telemetryKeys.errors(app, stage), sk: fingerprint },
            UpdateExpression: 'SET #s = :s',
            ConditionExpression: 'attribute_exists(pk)',
            ExpressionAttributeNames: { '#s': 'status' },
            ExpressionAttributeValues: { ':s': status },
          })
          .pipe(
            Effect.as(true),
            Effect.catchTag('ConditionFailed', () => Effect.succeed(false)),
          );
      }, Effect.orDie);

      const uptime = Effect.fn('TelemetryQuery.uptime')(function* (
        app: string,
        stage: string,
        range: TimeRange,
      ) {
        const items = yield* queryRange(
          UptimeRow,
          telemetryKeys.uptime(app, stage),
          telemetryKeys.time(range.from),
          `${telemetryKeys.time(range.to)}\uffff`,
        );
        return items.map(toUptimePoint);
      }, Effect.orDie);

      const lastUptime = Effect.fn('TelemetryQuery.lastUptime')(function* (app: string, stage: string) {
        const [last] = yield* telemetry.partition(UptimeRow, telemetryKeys.uptime(app, stage), {
          newestFirst: true,
          limit: 1,
        });
        return Option.map(Option.fromNullishOr(last), toUptimePoint);
      }, Effect.orDie);

      const cost = Effect.fn('TelemetryQuery.cost')(function* (app: string, days = 35) {
        const now = yield* Clock.currentTimeMillis;
        const today = day(now);
        const items = yield* queryRange(CostRow, costKey(app), day(now - days * 86_400_000), today);
        const series = items.map((i) => ({ date: i.sk, usd: i.usd }));
        const month = today.slice(0, 7);
        const monthToDateUsd = series.filter((d) => d.date.startsWith(month)).reduce((a, d) => a + d.usd, 0);
        const services = toCostServices(items, month);
        return {
          app,
          currency: 'USD',
          days: series,
          monthToDateUsd: Math.round(monthToDateUsd * 100) / 100,
          ...(services ? { services } : {}),
        } satisfies CostResponse;
      }, Effect.orDie);

      const uses = Effect.fn('TelemetryQuery.uses')(function* (
        app: string,
        stage: string,
        { from, to }: Pick<TimeRange, 'from' | 'to'>,
        sdk: string | undefined,
        { node, caller, since }: UsesOf = {},
      ) {
        const read: StageCalls = yield* readUses(telemetry, app, stage, { from, to });
        const counting = Math.max(since ?? 0, read.kept ?? 0);
        const all = usesOfRows(read.calls);
        const flags = flagUsesOfRows(read.calls);
        return {
          app,
          stage,
          from: telemetryKeys.time(read.from),
          to: telemetryKeys.time(read.to),
          res: read.res,
          sdk: {
            ...(sdk ? { live: sdk } : {}),
            min: USES_SDK_VERSION,
            counts: countsUses(sdk),
            ...(counting > read.from ? { since: telemetryKeys.time(counting) } : {}),
          },
          uses: node === undefined ? all : all.filter((use) => use.from === node || use.to === node),
          flags: node === undefined ? flags : flags.filter((use) => use.from === node),
          ...(node === undefined
            ? {}
            : {
                buckets: read.calls
                  .map((row) => usesBucket(String(row['sk']), row, node, caller))
                  .filter((bucket) => bucket.reads > 0 || bucket.writes > 0),
              }),
          edge: toEdgeHits(read.edge, node),
        } satisfies UsesResponse;
      }, Effect.orDie);

      const impact = Effect.fn('TelemetryQuery.impact')(function* (
        app: string,
        stage: string,
        live: { readonly from: number; readonly until?: number | undefined; readonly first: boolean },
      ) {
        const now = yield* Clock.currentTimeMillis;
        const side = Effect.fnUntraced(function* (range: TimeRange) {
          const [a, b] = isoRange(range);
          return yield* Effect.all(
            [
              queryRange(StageRow, telemetryKeys.stage(app, stage, range.res), a, b),
              queryRange(RouteRow, telemetryKeys.route(app, stage, range.res), a, b),
            ],
            { concurrency: 'unbounded' },
          );
        });
        const windows = impactWindows(live, now);
        const [before, after, groups] = yield* Effect.all(
          [
            windows && !live.first ? side(windows.before) : Effect.undefined,
            windows ? side(windows.after) : Effect.undefined,
            errors(app, stage),
          ],
          { concurrency: 'unbounded' },
        );
        return {
          minutes: windows?.minutes ?? IMPACT_MINUTES,
          before: windows && before ? impactWindow(before[0], windows.before) : null,
          after: windows && after ? impactWindow(after[0], windows.after) : null,
          routes: before && after ? impactRoutes(toRouteStats(before[1]), toRouteStats(after[1])) : [],
          newErrors: groups
            .filter((g) => {
              const first = Date.parse(g.firstSeen);
              return first >= live.from && first < (live.until ?? now);
            })
            .toSorted((a, b) => b.count - a.count)
            .slice(0, IMPACT_ERRORS)
            .map(({ fingerprint, name, message, count }) => ({ fingerprint, name, message, count })),
        } satisfies DeploymentImpact;
      }, Effect.orDie);

      const health = Effect.fn('TelemetryQuery.health')(function* (app: string, up: boolean | null) {
        const now = yield* Clock.currentTimeMillis;
        const range: TimeRange = { from: now - 3_600_000, to: now, res: '1m' };
        const [a, b] = isoRange(range);
        const items = yield* queryRange(StageRow, telemetryKeys.stage(app, 'prod', '1m'), a, b);
        return summarizeHealth(toMetricsPoints(items, range), items, up);
      }, Effect.orDie);

      const stageTraffic = Effect.fn('TelemetryQuery.stageTraffic')(function* (
        app: string,
        stage: string,
        from: number,
        to: number,
      ) {
        const [a, b] = isoRange({ from, to, res: '1m' });
        return toStageTraffic(yield* queryRange(StageRow, telemetryKeys.stage(app, stage, '1m'), a, b));
      }, Effect.orDie);

      const edgeDays = Effect.fn('TelemetryQuery.edgeDays')(function* (
        app: string,
        stage: string,
        days: readonly number[],
      ) {
        if (days.length === 0) return toEdgeDays([], days);
        const items = yield* queryRange(
          EdgeRow,
          telemetryKeys.edge(app, stage, '1d'),
          telemetryKeys.time(days[0]!),
          telemetryKeys.time(days.at(-1)!),
        );
        return toEdgeDays(items, days);
      }, Effect.orDie);

      // A log group's creation never changes, so once found it's kept for the process's life.
      const edgeCountingSince = yield* Effect.cachedWithTTL(
        aws.logs
          .send((m) => new m.DescribeLogGroupsCommand({ logGroupNamePrefix: platformNames.edgeLogGroup }))
          .pipe(
            Effect.map((res) => {
              const created = res.logGroups?.find(
                (g) => g.logGroupName === platformNames.edgeLogGroup,
              )?.creationTime;
              return created
                ? Option.some(new Date(created).toISOString().slice(0, 10))
                : Option.none<string>();
            }),
            Effect.orElseSucceed(() => Option.none<string>()),
          ),
        (exit) => (Exit.isSuccess(exit) && Option.isSome(exit.value) ? Duration.infinity : Duration.zero),
      );

      return TelemetryQuery.of({
        edgeCountingSince,
        edgeDays,
        stageTraffic,
        metrics,
        series: readSeries,
        ruleChecks,
        seriesWindow,
        traffic,
        routes,
        jobs,
        customMetrics,
        limits,
        errors,
        error,
        setErrorStatus,
        uptime,
        lastUptime,
        uses,
        impact,
        cost,
        health,
      });
    }),
  );
}
