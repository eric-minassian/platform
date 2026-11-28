/**
 * The Logs Insights queries behind filtered analytics, vital elements, event
 * props, funnels, retention, sessions and experiment results, and what their
 * rows mean (pure). Every value reaches a query only through a check here
 * and `str` (insights.ts): the client never sends query text.
 *
 * Queries read the stage's `browser` log group (and `web`, `worker` for
 * server `track`, `exposure` and `req` lines). Per-session and per-user
 * numbers are two `stats` stages: the first groups lines by session or user
 * with `if()` counters, the second adds those up, so a result is a few rows
 * whatever the traffic. Those that answer one row per unit (funnels,
 * retention) sample units past `MAX_ROWS`: sessions by their `sb` bucket,
 * signed-in users by their hash's first hex digit.
 */
import {
  type AnalyticsDimension,
  type AnalyticsFilters,
  type AnalyticsPoint,
  type AnalyticsStep,
  type AnalyticsTotals,
  type BreakdownRow,
  type Experiment,
  type FunnelResponse,
  type FunnelWithin,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  type RetentionPeriod,
  type RetentionResponse,
  SAMPLE_BUCKETS,
  type SessionFilters,
  type SessionSummary,
  telemetryKeys,
  VITAL_SPECS,
  VITALS,
  type Vital,
  type VitalSummary,
} from '@ericminassian/platform-core';
import type { VariantCounts } from '../experiments.ts';
import { insightsTime, type Row, str } from '../insights.ts';

/** Insights answers at most this many rows. */
export const MAX_ROWS = 10_000;
/** Rows a sampled query aims for, under `MAX_ROWS` with room for chance. */
const SAMPLE_TARGET = 9_000;
/** Past any line's time: a `min()` over lines that don't count. */
const BIG = 9_999_999_999_999;

const TELEMETRY = '`_p` = 1';
const UNQUOTABLE = /["\\\p{Cc}\u2028\u2029]/u;

const timeBounds = (from: number, to: number) =>
  `toMillis(@timestamp) >= ${Math.floor(from)} and toMillis(@timestamp) <= ${Math.ceil(to)}`;

const list = (values: ReadonlyArray<string>) => `[${values.map(str).join(', ')}]`;
const join = (lines: ReadonlyArray<string>) => lines.join('\n| ');
const n = (v: string | undefined) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};

// ---------------------------------------------------------------------------
// Values and filters
// ---------------------------------------------------------------------------

/** The view line field each dimension reads. */
export const DIMENSION_FIELD: Record<AnalyticsDimension, string> = {
  page: 'route',
  entry: 'entry',
  channel: 'ch',
  referrer: 'ref',
  utm_source: 'us',
  utm_medium: 'um',
  utm_campaign: 'uc',
  country: 'country',
  device: 'dev',
  browser: 'br',
  os: 'os',
};

/** Dimensions `leave` lines carry too, so vitals filter by them. */
export const VITAL_DIMENSIONS: ReadonlyArray<AnalyticsDimension> = [
  'page',
  'country',
  'device',
  'browser',
  'os',
];

/** Why a dimension value can't be queried, or undefined. */
export function checkValue(dim: AnalyticsDimension, value: string): string | undefined {
  if (!value || value.length > 300 || UNQUOTABLE.test(value))
    return `${dim} ${JSON.stringify(value)} isn't a value to filter by`;
  if ((dim === 'page' || dim === 'entry') && !value.startsWith('/'))
    return `${dim} must be a page path like /board`;
  return undefined;
}

/** Why filters can't be queried, or undefined. */
export function checkFilters(
  filters: AnalyticsFilters | undefined,
  allowed?: ReadonlyArray<AnalyticsDimension>,
) {
  for (const f of filters ?? []) {
    if (allowed && !allowed.includes(f.dim))
      return `this view filters by ${allowed.join(', ')}, not ${f.dim}`;
    const problem = checkValue(f.dim, f.value);
    if (problem) return problem;
  }
  return undefined;
}

/** Filters as conditions on a line's fields: values of one dimension are alternatives, dimensions all hold. */
export function filterConditions(filters: AnalyticsFilters | undefined): string[] {
  const byDim = new Map<AnalyticsDimension, string[]>();
  for (const f of filters ?? []) byDim.set(f.dim, [...(byDim.get(f.dim) ?? []), f.value]);
  return [...byDim].map(([dim, values]) =>
    values.length === 1
      ? `${DIMENSION_FIELD[dim]} = ${str(values[0]!)}`
      : `${DIMENSION_FIELD[dim]} in ${list(values)}`,
  );
}

/** Why a funnel step or retention event can't be queried, or undefined. */
export function checkStep(step: AnalyticsStep): string | undefined {
  if (step.kind === 'event')
    return /^\$?[a-zA-Z][a-zA-Z0-9._:-]{0,63}$/.test(step.name)
      ? undefined
      : `event ${JSON.stringify(step.name)} isn't an event name`;
  return checkValue('page', step.route);
}

/** A step as a line condition: a `track` of the event, or a view of the page. */
export const stepCondition = (step: AnalyticsStep) =>
  step.kind === 'event'
    ? `(t = "track" and name = ${str(step.name)})`
    : `(t = "view" and route = ${str(step.route)})`;

/** Session ids as the ingest makes them. */
export const SID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
/** A user hash (`fingerprint([sub])`). */
export const USER_PATTERN = /^[0-9a-f]{8}$/;

// ---------------------------------------------------------------------------
// Sampling
// ---------------------------------------------------------------------------

/**
 * How much of a query to keep so it answers about `SAMPLE_TARGET` of its
 * `rows`: a number of `sb` buckets (sessions) or hex digits (user hashes).
 */
export function sampleShare(
  rows: number,
  unit: 'session' | 'user',
): { readonly keep: number; readonly share: number } {
  const of = unit === 'session' ? SAMPLE_BUCKETS : 16;
  const keep = Math.max(1, Math.min(of, Math.floor((of * SAMPLE_TARGET) / Math.max(rows, 1))));
  return { keep, share: keep / of };
}

/** The condition keeping a sample: sessions by bucket (after the first stage), users by hash. */
export const userSample = (keep: number) =>
  keep >= 16 ? undefined : `user like /^[${keep === 1 ? '0' : `0-${(keep - 1).toString(16)}`}]/`;

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

/**
 * A filtered summary per bucket of `step` ms (a session counts in the bucket
 * it started in). A session counts when any of its lines matches each filter
 * (a referrer or UTM tag is on its first view, its country on every line); a
 * page filter counts only that page's views, time and errors, and sessions
 * that viewed it. Visitors are those first seen that day (`nv`), as rollups
 * count them.
 */
export function summaryQuery(o: {
  readonly filters: AnalyticsFilters;
  readonly from: number;
  readonly to: number;
  readonly step: number;
}): string {
  const pages = o.filters.filter((f) => f.dim === 'page').map((f) => f.value);
  const onPage = pages.length ? ` and route in ${list(pages)}` : '';
  const session = filterConditions(o.filters.filter((f) => f.dim !== 'page'));
  const flags = session.map((c, i) => `if(${c}, 1, 0) as m${i}`);
  return join([
    `filter ${timeBounds(o.from, o.to)} and ${TELEMETRY} and t in ["view", "leave", "track", "err"] and ispresent(sid)`,
    [
      'fields',
      [
        `if(t = "view"${onPage}, 1, 0) as pv`,
        `if(t = "view" and n = 1${onPage}, 1, 0) as st`,
        `if(t = "view", toMillis(@timestamp), ${BIG}) as vt`,
        'if(ispresent(nv), 1, 0) as nvf',
        'if(ispresent(unb.entry), 1, 0) as ub',
        `if(t = "leave"${onPage}, ms, 0) as vm`,
        `if(t = "err"${onPage}, 1, 0) as er`,
        ...flags,
      ].join(', '),
    ].join(' '),
    // Each stage names its own fields: Insights refuses an alias a stage before it defined, and
    // one that is also a field of the lines (`vis`, `entry`) is a cycle.
    `stats sum(pv) as s_views, max(st) as s_started, min(vt) as s_start, max(nvf) as s_visitor, max(ub) as s_unbounced, sum(vm) as s_vis, sum(er) as s_errors${session.map((_, i) => `, max(m${i}) as k${i}`).join('')} by sid`,
    `filter s_views > 0${session.map((_, i) => ` and k${i} = 1`).join('')}`,
    `fields floor(s_start / ${o.step}) * ${o.step} as bucket, s_started * (1 - s_unbounced) as s_bounced`,
    'stats count(*) as sessions, sum(s_views) as views, sum(s_visitor) as visitors, sum(s_bounced) as bounces, sum(s_vis) as visMs, sum(s_errors) as errors by bucket',
  ]);
}

/** A filtered summary's rows as totals and points on `times` (bucket starts of `step`). */
export function summaryOf(
  rows: ReadonlyArray<Row>,
  times: ReadonlyArray<number>,
  step: number,
): { readonly totals: AnalyticsTotals; readonly series: AnalyticsPoint[] } {
  const slot = new Map(times.map((t, i) => [t, i]));
  const series = times.map((t) => ({ t: telemetryKeys.time(t), visitors: 0, views: 0, sessions: 0 }));
  const totals = { visitors: 0, views: 0, sessions: 0, bounces: 0, visMs: 0, errors: 0 };
  for (const r of rows) {
    totals.visitors += n(r.visitors);
    totals.views += n(r.views);
    totals.sessions += n(r.sessions);
    totals.bounces += n(r.bounces);
    totals.visMs += n(r.visMs);
    totals.errors += n(r.errors);
    const at = slot.get(Math.floor(n(r.bucket) / step) * step);
    if (at === undefined) continue;
    series[at]!.visitors += n(r.visitors);
    series[at]!.views += n(r.views);
    series[at]!.sessions += n(r.sessions);
  }
  return { totals, series };
}

// ---------------------------------------------------------------------------
// Breakdown
// ---------------------------------------------------------------------------

/**
 * A filtered breakdown: the views that match, by the dimension's value, with
 * their sessions and visitors (distinct). Referrers and UTM tags are on a
 * session's first view, so filtering pages by them counts the pages those
 * sessions landed on.
 */
export function breakdownQuery(o: {
  readonly by: AnalyticsDimension;
  readonly filters: AnalyticsFilters;
  readonly from: number;
  readonly to: number;
  readonly limit: number;
}): string {
  const field = DIMENSION_FIELD[o.by];
  return join([
    `filter ${[timeBounds(o.from, o.to), TELEMETRY, 't = "view"', `ispresent(${field})`, ...filterConditions(o.filters)].join(' and ')}`,
    // A field is named in `fields` first: `by` takes an alias only for expressions in the docs.
    `fields ${field} as value`,
    'stats count(*) as views, countDistinct(sid) as sessions, countDistinct(vis) as visitors by value',
    'sort visitors desc',
    `limit ${Math.min(Math.max(1, o.limit), MAX_ROWS)}`,
  ]);
}

export const breakdownOf = (rows: ReadonlyArray<Row>): BreakdownRow[] =>
  rows
    .filter((r) => r.value)
    .map((r) => ({ value: r.value!, visitors: n(r.visitors), sessions: n(r.sessions), views: n(r.views) }));

// ---------------------------------------------------------------------------
// Vitals
// ---------------------------------------------------------------------------

/** Lines that report vitals (views: TTFB and FCP; leaves: LCP, INP and CLS) that match the filters. */
const vitalLines = (filters: AnalyticsFilters, from: number, to: number) =>
  `filter ${[timeBounds(from, to), TELEMETRY, 't in ["view", "leave"]', ...filterConditions(filters)].join(' and ')}`;

/**
 * A filtered Vitals page: each vital's count, p75 and its good and poor
 * counts; p75 per bucket; and views and p75 by page and by device. Insights'
 * `pct` is exact where rollups interpolate within a bucket.
 */
export function vitalsQueries(o: {
  readonly filters: AnalyticsFilters;
  readonly from: number;
  readonly to: number;
  readonly res: QueryResolution;
  readonly limit: number;
}): { readonly totals: string; readonly series: string; readonly pages: string; readonly devices: string } {
  const where = vitalLines(o.filters, o.from, o.to);
  // `p75_lcp`, not `lcp`: an alias that names the field it reads is a cycle to Insights.
  const p75 = VITALS.map((v) => `pct(${v}, 75) as p75_${v}`).join(', ');
  const views = 'fields if(t = "view", 1, 0) as isView';
  return {
    totals: join([
      where,
      `fields ${VITALS.flatMap((v) => [`if(${v} <= ${VITAL_SPECS[v].good}, 1, 0) as ${v}_good`, `if(${v} > ${VITAL_SPECS[v].poor}, 1, 0) as ${v}_poor`]).join(', ')}`,
      `stats ${VITALS.map((v) => `count(${v}) as ${v}_n, pct(${v}, 75) as ${v}_p75, sum(${v}_good) as ${v}_g, sum(${v}_poor) as ${v}_p`).join(', ')}`,
    ]),
    series: join([where, `stats ${p75} by bin(${o.res}) as bucket`]),
    pages: join([
      where,
      views,
      `stats sum(isView) as views, ${p75} by route`,
      'sort views desc',
      `limit ${o.limit}`,
    ]),
    devices: join([
      where,
      'filter ispresent(dev)',
      views,
      `stats sum(isView) as views, ${p75} by dev`,
      'sort views desc',
    ]),
  };
}

const vitalValue = (vital: Vital, v: string | undefined): number | null => {
  if (v === undefined || v === '') return null;
  const x = Number(v);
  if (!Number.isFinite(x)) return null;
  return VITAL_SPECS[vital].unit === 'score' ? Math.round(x * 1000) / 1000 : Math.round(x);
};

const p75Fields = (r: Row) =>
  Object.fromEntries(VITALS.map((v) => [v, vitalValue(v, r[`p75_${v}`])])) as Record<Vital, number | null>;

export function vitalSummariesOf(row: Row | undefined): VitalSummary[] {
  return VITALS.map((vital) => {
    const count = n(row?.[`${vital}_n`]);
    const good = n(row?.[`${vital}_g`]);
    const poor = n(row?.[`${vital}_p`]);
    const share = (x: number) => (count ? Math.round((x / count) * 10_000) / 10_000 : 0);
    return {
      vital,
      count,
      p75: count ? vitalValue(vital, row?.[`${vital}_p75`]) : null,
      good: share(good),
      needsImprovement: count ? Math.round(((count - good - poor) / count) * 10_000) / 10_000 : 0,
      poor: share(poor),
    };
  });
}

export function vitalSeriesOf(rows: ReadonlyArray<Row>, times: ReadonlyArray<number>, res: QueryResolution) {
  const step = QUERY_RESOLUTION_MS[res];
  const byTime = new Map(rows.map((r) => [Math.floor(insightsTime(r.bucket) / step) * step, r]));
  return times.map((t) => {
    const r = byTime.get(t);
    return { t: telemetryKeys.time(t), ...(r ? p75Fields(r) : p75Fields({})) };
  });
}

export const vitalPagesOf = (rows: ReadonlyArray<Row>) =>
  rows.filter((r) => r.route).map((r) => ({ route: r.route!, views: n(r.views), ...p75Fields(r) }));

export const vitalDevicesOf = (rows: ReadonlyArray<Row>) =>
  rows.filter((r) => r.dev).map((r) => ({ device: r.dev!, views: n(r.views), ...p75Fields(r) }));

/** The elements (LCP, CLS) and interactions (INP) behind poor values, most often first. */
export function vitalElementsQuery(o: {
  readonly vital: 'lcp' | 'inp' | 'cls';
  readonly from: number;
  readonly to: number;
  readonly limit: number;
}): string {
  const el = `${o.vital}El`;
  return join([
    `filter ${timeBounds(o.from, o.to)} and ${TELEMETRY} and t = "leave" and ${o.vital} > ${VITAL_SPECS[o.vital].poor} and ispresent(${el})`,
    `fields ${el} as element`,
    // `hits`, not `n`: view lines have an `n` of their own.
    `stats count(*) as hits, pct(${o.vital}, 75) as p75 by element, route`,
    'sort hits desc',
    `limit ${o.limit}`,
  ]);
}

export const vitalElementsOf = (vital: 'lcp' | 'inp' | 'cls', rows: ReadonlyArray<Row>) =>
  rows
    .filter((r) => r.element)
    .map((r) => ({
      element: r.element!,
      route: r.route ?? '',
      count: n(r.hits),
      p75: vitalValue(vital, r.p75) ?? 0,
    }));

// ---------------------------------------------------------------------------
// Event props
// ---------------------------------------------------------------------------

/** Prop names a query can name: `props.<name>` is the field Insights finds in the line's JSON. */
export const PROP_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** One event's counts by one prop's values, from the browser's and the server's `track` lines. */
export function eventPropsQuery(o: {
  readonly name: string;
  readonly prop: string;
  readonly from: number;
  readonly to: number;
  readonly limit: number;
}): string {
  if (!PROP_PATTERN.test(o.prop)) throw new Error(`invalid prop ${o.prop}`);
  const field = `props.${o.prop}`;
  return join([
    `filter ${timeBounds(o.from, o.to)} and ${TELEMETRY} and t = "track" and name = ${str(o.name)} and ispresent(${field})`,
    `fields ${field} as value`,
    'stats count(*) as hits by value',
    'sort hits desc',
    `limit ${o.limit}`,
  ]);
}

export const eventPropsOf = (rows: ReadonlyArray<Row>) =>
  rows.filter((r) => r.value !== undefined).map((r) => ({ value: r.value!, count: n(r.hits) }));

/** One event's lines looked at for the props they carry. */
export const EVENT_LINES_SEEN = 500;

/**
 * One event's latest lines, whole: Insights can count a prop's values but
 * not list a JSON object's keys, so the props are read off the lines.
 */
export function eventLinesQuery(o: {
  readonly name: string;
  readonly from: number;
  readonly to: number;
}): string {
  return join([
    `filter ${timeBounds(o.from, o.to)} and ${TELEMETRY} and t = "track" and name = ${str(o.name)}`,
    'fields @message',
    'sort @timestamp desc',
    `limit ${EVENT_LINES_SEEN}`,
  ]);
}

/** The props of an event's lines (`props` of each `track`), most often first, then by name. */
export function eventPropNamesOf(
  lines: ReadonlyArray<{ readonly props?: Readonly<Record<string, unknown>> | undefined }>,
): Array<{ prop: string; count: number }> {
  const counts = new Map<string, number>();
  for (const line of lines)
    for (const prop of Object.keys(line.props ?? {}))
      if (PROP_PATTERN.test(prop)) counts.set(prop, (counts.get(prop) ?? 0) + 1);
  return [...counts]
    .map(([prop, count]) => ({ prop, count }))
    .toSorted((a, b) => b.count - a.count || a.prop.localeCompare(b.prop));
}

// ---------------------------------------------------------------------------
// Funnels
// ---------------------------------------------------------------------------

export const FUNNEL_WINDOW_MS: Record<Exclude<FunnelWithin, 'session'>, number> = {
  '1h': 3_600_000,
  '1d': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
};

/**
 * One row per unit (session, or signed-in user) that did the first step,
 * with each step's first and last time. `count` instead answers how many
 * units that is (to size a sample). `keep` samples: `sb` buckets of
 * sessions, or hex digits of user hashes.
 */
export function funnelQuery(o: {
  readonly steps: ReadonlyArray<AnalyticsStep>;
  readonly unit: 'session' | 'user';
  readonly from: number;
  readonly to: number;
  readonly keep?: number | undefined;
  readonly count?: boolean;
}): string {
  const field = o.unit === 'session' ? 'sid' : 'user';
  const conds = o.steps.map(stepCondition);
  const sampleUsers = o.unit === 'user' && o.keep !== undefined ? userSample(o.keep) : undefined;
  const stage = [
    `filter ${[timeBounds(o.from, o.to), TELEMETRY, `ispresent(${field})`, `(${conds.join(' or ')})`, ...(sampleUsers ? [sampleUsers] : [])].join(' and ')}`,
    `fields ${conds.flatMap((c, i) => [`if(${c}, toMillis(@timestamp), ${BIG}) as f${i}`, `if(${c}, toMillis(@timestamp), 0) as l${i}`]).join(', ')}${o.unit === 'session' ? ', if(ispresent(sb), sb, -1) as sbk' : ''}`,
    `stats ${conds.map((_, i) => `min(f${i}) as a${i}, max(l${i}) as b${i}`).join(', ')}${o.unit === 'session' ? ', max(sbk) as s' : ''} by ${field}`,
    `filter a0 < ${BIG}${o.unit === 'session' && o.keep !== undefined && o.keep < SAMPLE_BUCKETS ? ` and s >= 0 and s < ${o.keep}` : ''}`,
  ];
  return join(o.count ? [...stage, 'stats count(*) as units'] : [...stage, `limit ${MAX_ROWS}`]);
}

/**
 * A funnel from its unit rows: each unit's first step is its first time,
 * and each next step the first time after the previous one that the step's
 * first and last times tell (the first if it's later, else the last), within
 * `windowMs` of the first step when given. Median ms between steps.
 */
export function funnelOf(
  rows: ReadonlyArray<Row>,
  steps: ReadonlyArray<AnalyticsStep>,
  o: {
    readonly unit: 'session' | 'user';
    readonly windowMs?: number | undefined;
    readonly sampled?: number | undefined;
  },
): FunnelResponse {
  const counts = steps.map(() => 0);
  const gaps: number[][] = steps.map(() => []);
  for (const r of rows) {
    const first = n(r.a0);
    if (!(first > 0 && first < BIG)) continue;
    counts[0]! += 1;
    let at = first;
    for (let i = 1; i < steps.length; i++) {
      const lo = n(r[`a${i}`]);
      const hi = n(r[`b${i}`]);
      const next = lo >= at && lo < BIG ? lo : hi >= at && hi > 0 ? hi : undefined;
      if (next === undefined || (o.windowMs !== undefined && next - first > o.windowMs)) break;
      counts[i]! += 1;
      gaps[i]!.push(next - at);
      at = next;
    }
  }
  const median = (xs: number[]) => {
    if (!xs.length) return null;
    const s = xs.toSorted((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return Math.round(s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2);
  };
  return {
    unit: o.unit,
    steps: steps.map((step, i) => ({
      step,
      count: counts[i]!,
      conversion: counts[0] ? Math.round((counts[i]! / counts[0]) * 10_000) / 10_000 : 0,
      medianMs: i === 0 ? null : median(gaps[i]!),
    })),
    ...(o.sampled !== undefined && o.sampled < 1 ? { sampled: o.sampled } : {}),
  };
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

export const PERIOD_MS: Record<RetentionPeriod, number> = { day: 86_400_000, week: 7 * 86_400_000 };
/** Weeks start on Monday (1970-01-05), days at 00:00 UTC. */
export const PERIOD_ORIGIN: Record<RetentionPeriod, number> = { day: 0, week: 4 * 86_400_000 };

export const periodOf = (ts: number, period: RetentionPeriod) =>
  Math.floor((ts - PERIOD_ORIGIN[period]) / PERIOD_MS[period]);
export const periodStart = (index: number, period: RetentionPeriod) =>
  index * PERIOD_MS[period] + PERIOD_ORIGIN[period];

/**
 * One row per signed-in user and period they were active in: whether they
 * did `start` and `return` then. `count` answers how many rows that is.
 */
export function retentionQuery(o: {
  readonly period: RetentionPeriod;
  readonly start: AnalyticsStep | undefined;
  readonly return: AnalyticsStep | undefined;
  readonly from: number;
  readonly to: number;
  readonly keep?: number | undefined;
  readonly count?: boolean;
}): string {
  const anyView = '(t = "view")';
  const start = o.start ? stepCondition(o.start) : anyView;
  const back = o.return ? stepCondition(o.return) : anyView;
  const sample = o.keep !== undefined ? userSample(o.keep) : undefined;
  const stage = [
    `filter ${[timeBounds(o.from, o.to), TELEMETRY, 'ispresent(user)', `(${start} or ${back})`, ...(sample ? [sample] : [])].join(' and ')}`,
    `fields floor((toMillis(@timestamp) - ${PERIOD_ORIGIN[o.period]}) / ${PERIOD_MS[o.period]}) as period, if(${start}, 1, 0) as s, if(${back}, 1, 0) as r`,
    'stats max(s) as started, max(r) as returned by user, period',
  ];
  return join(o.count ? [...stage, 'stats count(*) as rows'] : [...stage, `limit ${MAX_ROWS}`]);
}

/** Cohorts from the rows of `retentionQuery`, one per period from `from`'s to `to`'s. */
export function retentionOf(
  rows: ReadonlyArray<Row>,
  o: {
    readonly period: RetentionPeriod;
    readonly from: number;
    readonly to: number;
    readonly sampled?: number | undefined;
  },
): RetentionResponse {
  const first = periodOf(o.from, o.period);
  const last = periodOf(o.to, o.period);
  const users = new Map<string, { cohort: number; returned: Set<number> }>();
  const starts = new Map<string, number>();
  for (const r of rows) {
    if (!r.user || n(r.started) !== 1) continue;
    const p = n(r.period);
    starts.set(r.user, Math.min(starts.get(r.user) ?? Number.POSITIVE_INFINITY, p));
  }
  for (const [user, cohort] of starts) users.set(user, { cohort, returned: new Set() });
  for (const r of rows) {
    const u = r.user ? users.get(r.user) : undefined;
    const p = n(r.period);
    if (u && n(r.returned) === 1 && p > u.cohort) u.returned.add(p);
  }
  const cohorts = [];
  for (let p = first; p <= last; p++) {
    const members = [...users.values()].filter((u) => u.cohort === p);
    cohorts.push({
      start: new Date(periodStart(p, o.period)).toISOString(),
      size: members.length,
      returned: Array.from({ length: last - p + 1 }, (_, i) =>
        i === 0 ? members.length : members.filter((u) => u.returned.has(p + i)).length,
      ),
    });
  }
  return {
    period: o.period,
    cohorts,
    ...(o.sampled !== undefined && o.sampled < 1 ? { sampled: o.sampled } : {}),
  };
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/**
 * What a session's views say of it: its first view's (a user can sign in on a later one, so
 * theirs is the last view's).
 */
const SESSION_FIELDS = ['entry', 'ch', 'ref', 'country', 'dev', 'br', 'os', 'user'] as const;

/** Sessions a list shows at most: their ids go into the follow-up query (10,000 characters at most). */
export const MAX_SESSIONS = 100;

/**
 * Sessions with a view in the range, newest first: what their views say
 * (entry page, channel, referrer, where and on what, the user) and how many
 * pages. `sids` limits it to those sessions.
 */
export function sessionsQuery(o: {
  readonly filters?: SessionFilters | undefined;
  readonly sids?: ReadonlyArray<string> | undefined;
  readonly from: number;
  readonly to: number;
  readonly limit: number;
}): string {
  const f = o.filters ?? {};
  const conds = [
    timeBounds(o.from, o.to),
    TELEMETRY,
    't = "view"',
    'ispresent(sid)',
    ...(o.sids ? [`sid in ${list(o.sids)}`] : []),
    ...(f.user ? [`user = ${str(f.user)}`] : []),
    ...(f.country ? [`country = ${str(f.country)}`] : []),
    ...(f.device ? [`dev = ${str(f.device)}`] : []),
  ];
  return join([
    `filter ${conds.join(' and ')}`,
    ...(f.page ? [`fields if(route = ${str(f.page)}, 1, 0) as hit`] : []),
    // `s_entry`, not `entry`: an alias that names the field it reads is a cycle to Insights.
    `stats min(toMillis(@timestamp)) as s_start, max(toMillis(@timestamp)) as s_last, count(*) as s_pages${f.page ? ', sum(hit) as s_hits' : ''}, ${SESSION_FIELDS.map((k) => `${k === 'user' ? 'latest' : 'earliest'}(${k}) as s_${k}`).join(', ')} by sid`,
    ...(f.page ? ['filter s_hits > 0'] : []),
    'sort s_start desc',
    `limit ${Math.min(Math.max(1, o.limit), MAX_SESSIONS)}`,
  ]);
}

/** The sessions with a browser error (or a replay chunk) in the range, newest first. */
export function sessionsWithQuery(o: {
  readonly kind: 'err' | 'replay';
  readonly from: number;
  readonly to: number;
  readonly limit: number;
}): string {
  return join([
    `filter ${timeBounds(o.from, o.to)} and ${TELEMETRY} and t = ${str(o.kind)} and ispresent(sid)`,
    'stats max(toMillis(@timestamp)) as last by sid',
    'sort last desc',
    `limit ${Math.min(Math.max(1, o.limit), MAX_SESSIONS * 5)}`,
  ]);
}

/** Errors, events and replay chunks of the listed sessions, and their last line. */
export function sessionCountsQuery(o: {
  readonly sids: ReadonlyArray<string>;
  readonly from: number;
  readonly to: number;
}) {
  return join([
    `filter ${timeBounds(o.from, o.to)} and ${TELEMETRY} and sid in ${list(o.sids)}`,
    'fields if(t = "err", 1, 0) as e, if(t = "track", 1, 0) as k, if(t = "replay", 1, 0) as r',
    'stats sum(e) as errors, sum(k) as events, sum(r) as replays, max(toMillis(@timestamp)) as last by sid',
  ]);
}

/** Session rows from `sessionsQuery` and `sessionCountsQuery`, newest first. */
export function sessionsOf(views: ReadonlyArray<Row>, counts: ReadonlyArray<Row>): SessionSummary[] {
  const extra = new Map(counts.map((r) => [r.sid ?? '', r]));
  return views
    .filter((r) => r.sid)
    .map((r) => {
      const c = extra.get(r.sid!);
      const start = n(r.s_start);
      const end = Math.max(n(r.s_last), n(c?.last));
      const opt = (k: Exclude<(typeof SESSION_FIELDS)[number], 'entry'>) =>
        r[`s_${k}`] ? { [k]: r[`s_${k}`] } : {};
      return {
        sid: r.sid!,
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        durationMs: Math.max(0, end - start),
        pages: n(r.s_pages),
        entry: r.s_entry ?? '',
        ...opt('ch'),
        ...opt('ref'),
        ...opt('country'),
        ...opt('dev'),
        ...opt('br'),
        ...opt('os'),
        ...opt('user'),
        errors: n(c?.errors),
        events: n(c?.events),
        replay: n(c?.replays) > 0,
      };
    })
    .toSorted((a, b) => b.start.localeCompare(a.start));
}

/** Every line of one session: the browser's, and the server's requests that carried its id. */
export const sessionLinesQuery = (sid: string, from: number, to: number) =>
  join([
    `filter ${timeBounds(from, to)} and ${TELEMETRY} and sid = ${str(sid)}`,
    'fields @timestamp, @message, @log',
    'sort @timestamp asc',
    `limit ${MAX_ROWS}`,
  ]);

// ---------------------------------------------------------------------------
// Experiments
// ---------------------------------------------------------------------------

/**
 * Units exposed to each variant (by its index in `variants`) since the
 * experiment started, and those that reached the goal after their first
 * exposure. A unit is the signed-in user, else the session. Units exposed to
 * more than one variant (an override changed) are left out.
 */
export function experimentQuery(o: {
  readonly experiment: Pick<Experiment, 'flag' | 'goal' | 'variants'>;
  readonly from: number;
  readonly to: number;
}): string {
  const { flag, goal, variants } = o.experiment;
  const index = `case(${variants.map((v, i) => `variant = ${str(v)}, ${i}`).join(', ')}, -1)`;
  return join([
    `filter ${timeBounds(o.from, o.to)} and ${TELEMETRY} and ((t = "exposure" and flag = ${str(flag)}) or ${stepCondition(goal)})`,
    `fields coalesce(user, sid) as u, ${index} as vi`,
    'filter ispresent(u)',
    `fields if(t = "exposure", toMillis(@timestamp), ${BIG}) as xs, if(t = "exposure", 0, toMillis(@timestamp)) as gs, if(t = "exposure", vi, -1) as hv, if(t = "exposure", vi, 99) as lv`,
    'stats min(xs) as first, max(gs) as goal, max(hv) as hi, min(lv) as lo by u',
    `filter first < ${BIG} and hi = lo and hi >= 0`,
    'fields if(goal > first, 1, 0) as conv',
    'stats count(*) as exposed, sum(conv) as converted by hi',
  ]);
}

export function experimentCountsOf(rows: ReadonlyArray<Row>, variants: ReadonlyArray<string>) {
  const out: Record<string, VariantCounts> = {};
  for (const r of rows) {
    const v = variants[n(r.hi)];
    if (v !== undefined) out[v] = { exposed: n(r.exposed), converted: n(r.converted) };
  }
  return out;
}
