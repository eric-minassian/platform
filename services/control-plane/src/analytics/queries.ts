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
  canNarrowTo,
  EVENT_VALUE_MAX_CHARS,
  type EventWhere,
  type Experiment,
  type FunnelResponse,
  type FunnelWithin,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  RETENTION_PERIOD_MS,
  type RetentionPeriod,
  type RetentionResponse,
  SAMPLE_BUCKETS,
  SESSION_LIST_VIEWS,
  type SessionFilters,
  type SessionSummary,
  telemetryKeys,
  VITAL_SPECS,
  VITALS,
  type Vital,
  type VitalPage,
  type VitalSplit,
  UNQUOTABLE,
  type VitalSummary,
} from '@ericminassian/platform-core';
import type { VariantCounts } from '../experiments.ts';
import { insightsTime, type Row, str, timeBounds } from '../insights.ts';

/** Insights answers at most this many rows. */
export const MAX_ROWS = 10_000;
/** Rows a sampled query aims for, under `MAX_ROWS` with room for chance. */
const SAMPLE_TARGET = 9_000;
/** Past any line's time: a `min()` over lines that don't count. */
const BIG = 9_999_999_999_999;

const TELEMETRY = '`_p` = 1';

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
  const series = times.map((t) => ({
    t: telemetryKeys.time(t),
    visitors: 0,
    views: 0,
    sessions: 0,
    bounces: 0,
    visMs: 0,
  }));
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
    series[at]!.bounces += n(r.bounces);
    series[at]!.visMs += n(r.visMs);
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
 * counts; p75 per bucket; views, p75 and those counts by page; and views and p75 by device. Insights'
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
  const rated = `fields ${VITALS.flatMap((v) => [`if(${v} <= ${VITAL_SPECS[v].good}, 1, 0) as ${v}_good`, `if(${v} > ${VITAL_SPECS[v].poor}, 1, 0) as ${v}_poor`]).join(', ')}`;
  const counts = (v: Vital) => `count(${v}) as ${v}_n, sum(${v}_good) as ${v}_g, sum(${v}_poor) as ${v}_p`;
  return {
    totals: join([
      where,
      rated,
      `stats ${VITALS.map((v) => `${counts(v)}, pct(${v}, 75) as ${v}_p75`).join(', ')}`,
    ]),
    series: join([where, `stats ${p75} by bin(${o.res}) as bucket`]),
    pages: join([
      where,
      views,
      rated,
      `stats sum(isView) as views, ${p75}, ${VITALS.map(counts).join(', ')} by route`,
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

/** A vital's good, needs-improvement and poor shares, from its counts. */
function splitOf(row: Row | undefined, vital: Vital): VitalSplit {
  const count = n(row?.[`${vital}_n`]);
  const good = n(row?.[`${vital}_g`]);
  const poor = n(row?.[`${vital}_p`]);
  const share = (x: number) => (count ? Math.round((x / count) * 10_000) / 10_000 : 0);
  return { good: share(good), needsImprovement: share(count - good - poor), poor: share(poor) };
}

export function vitalSummariesOf(row: Row | undefined): VitalSummary[] {
  return VITALS.map((vital) => {
    const count = n(row?.[`${vital}_n`]);
    return {
      vital,
      count,
      p75: count ? vitalValue(vital, row?.[`${vital}_p75`]) : null,
      ...splitOf(row, vital),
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

export const vitalPagesOf = (rows: ReadonlyArray<Row>): VitalPage[] =>
  rows
    .filter((r) => r.route)
    .map((r) => ({
      route: r.route!,
      views: n(r.views),
      ...p75Fields(r),
      split: Object.fromEntries(VITALS.filter((v) => n(r[`${v}_n`]) > 0).map((v) => [v, splitOf(r, v)])),
    }));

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

/**
 * The page's slowest visits by one vital, worst first. TTFB and FCP are on the view's line, the rest
 * on its leave's. A session that left the page slowly twice answers twice, so more than are shown
 * are read and `vitalVisitsOf` keeps each session's worst.
 */
export function vitalVisitsQuery(o: {
  readonly vital: Vital;
  readonly route: string;
  readonly filters: AnalyticsFilters;
  readonly from: number;
  readonly to: number;
  readonly limit: number;
}): string {
  const line = o.vital === 'ttfb' || o.vital === 'fcp' ? 'view' : 'leave';
  return join([
    `filter ${[
      timeBounds(o.from, o.to),
      TELEMETRY,
      `t = ${str(line)}`,
      `route = ${str(o.route)}`,
      `ispresent(${o.vital})`,
      'ispresent(sid)',
      ...filterConditions(o.filters.filter((f) => f.dim !== 'page')),
    ].join(' and ')}`,
    `fields toMillis(@timestamp) as at, sid, user, country, dev, br, ${o.vital} as worst`,
    'sort worst desc',
    `limit ${o.limit * 5}`,
  ]);
}

export function vitalVisitsOf(vital: Vital, rows: ReadonlyArray<Row>, limit: number) {
  const seen = new Set<string>();
  return rows
    .flatMap((r) => {
      const value = vitalValue(vital, r.worst);
      if (!r.sid || value === null || seen.has(r.sid)) return [];
      seen.add(r.sid);
      return [
        {
          sid: r.sid,
          ts: new Date(n(r.at)).toISOString(),
          value,
          ...(r.user ? { user: r.user } : {}),
          ...(r.country ? { country: r.country } : {}),
          ...(r.dev ? { dev: r.dev } : {}),
          ...(r.br ? { br: r.br } : {}),
        },
      ];
    })
    .slice(0, limit);
}

// ---------------------------------------------------------------------------
// Event props
// ---------------------------------------------------------------------------

/** Prop names a query can name: `props.<name>` is the field Insights finds in the line's JSON. */
export const PROP_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Who a `track` line is from: the signed-in user, else the session (as an experiment's units are). */
const PERSON = 'coalesce(user, sid) as person';

/** How many did each event. Rollups count events; this counts who did them. */
export const eventUsersQuery = (o: { readonly from: number; readonly to: number }): string =>
  join([
    `filter ${timeBounds(o.from, o.to)} and ${TELEMETRY} and t = "track" and ispresent(name)`,
    `fields ${PERSON}`,
    'stats countDistinct(person) as people by name',
    'sort people desc',
    'limit 1000',
  ]);

export const eventUsersOf = (rows: ReadonlyArray<Row>) =>
  rows.filter((r) => r.name).map((r) => ({ name: r.name!, users: n(r.people) }));

/** An event's commonest values of a prop drawn apart; the rest are one. */
export const EVENT_GROUPS = 3;

/** Why an event can't be narrowed to a prop's value, or undefined. */
export function checkWhere(where: EventWhere | undefined): string | undefined {
  if (where === undefined) return undefined;
  if (!PROP_PATTERN.test(where.prop))
    return 'where.prop must be 1-64 letters, digits and underscores, starting with a letter';
  return canNarrowTo(where.value)
    ? undefined
    : `where.value must be at most ${EVENT_VALUE_MAX_CHARS} characters, without quotes, backslashes or line breaks`;
}

/**
 * One event over the window and per bucket of it, narrowed to a prop's value; and by the values of a
 * prop. A value is compared as text (`concat`), as `eventPropsQuery` answers it, whatever its type.
 */
export function eventSeriesQueries(o: {
  readonly name: string;
  readonly by?: string | undefined;
  readonly where?: EventWhere | undefined;
  readonly from: number;
  readonly to: number;
  readonly res: QueryResolution;
}): { readonly totals: string; readonly series: string; readonly groups: string | undefined } {
  if (o.by !== undefined && !PROP_PATTERN.test(o.by)) throw new Error(`invalid prop ${o.by}`);
  const problem = checkWhere(o.where);
  if (problem !== undefined) throw new Error(problem);
  const lines = [
    `filter ${timeBounds(o.from, o.to)} and ${TELEMETRY} and t = "track" and name = ${str(o.name)}`,
    ...(o.where === undefined
      ? []
      : [`fields concat(props.${o.where.prop}, "") as wanted`, `filter wanted = ${str(o.where.value)}`]),
  ];
  return {
    totals: join([...lines, `fields ${PERSON}`, 'stats count(*) as hits, countDistinct(person) as people']),
    series: join([
      ...lines,
      `fields ${PERSON}`,
      `stats count(*) as hits, countDistinct(person) as people by bin(${o.res}) as bucket`,
    ]),
    groups:
      o.by === undefined
        ? undefined
        : join([
            ...lines,
            `fields props.${o.by} as value`,
            `stats count(*) as hits by bin(${o.res}) as bucket, value`,
            'sort hits desc',
            `limit ${MAX_ROWS}`,
          ]),
  };
}

/** `eventSeriesQueries`' rows on `times`: the commonest values apart, then the lines without the prop. */
export function eventSeriesOf(
  rows: {
    readonly totals: ReadonlyArray<Row>;
    readonly series: ReadonlyArray<Row>;
    readonly groups: ReadonlyArray<Row> | undefined;
  },
  times: ReadonlyArray<number>,
  res: QueryResolution,
) {
  const step = QUERY_RESOLUTION_MS[res];
  const bucketOf = (r: Row) => Math.floor(insightsTime(r.bucket) / step) * step;
  const byTime = new Map(rows.series.map((r) => [bucketOf(r), r]));
  const sums = new Map<string | null, number>();
  const split = new Map<number, Map<string | null, number>>();
  for (const r of rows.groups ?? []) {
    // A line without the prop has no `value` in its row.
    const value = r.value === undefined || r.value === '' ? null : r.value;
    sums.set(value, (sums.get(value) ?? 0) + n(r.hits));
    const at = split.get(bucketOf(r)) ?? new Map<string | null, number>();
    at.set(value, (at.get(value) ?? 0) + n(r.hits));
    split.set(bucketOf(r), at);
  }
  const none = sums.get(null);
  const groups = [
    ...[...sums]
      .filter(([value]) => value !== null)
      .toSorted((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
      .slice(0, EVENT_GROUPS),
    ...(none === undefined ? [] : [[null, none] as const]),
  ].map(([value, count]) => ({ value, count }));
  return {
    count: n(rows.totals[0]?.hits),
    users: n(rows.totals[0]?.people),
    ...(rows.groups === undefined ? {} : { groups }),
    series: times.map((t) => ({
      t: telemetryKeys.time(t),
      count: n(byTime.get(t)?.hits),
      users: n(byTime.get(t)?.people),
      ...(rows.groups === undefined
        ? {}
        : { groups: groups.map(({ value }) => split.get(t)?.get(value) ?? 0) }),
    })),
  };
}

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
/** The newest of them, answered whole. */
export const EVENT_LINES_SHOWN = 30;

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

/** Weeks start on Monday (1970-01-05), days at 00:00 UTC. */
export const PERIOD_ORIGIN: Record<RetentionPeriod, number> = { day: 0, week: 4 * 86_400_000 };

export const periodOf = (ts: number, period: RetentionPeriod) =>
  Math.floor((ts - PERIOD_ORIGIN[period]) / RETENTION_PERIOD_MS[period]);
export const periodStart = (index: number, period: RetentionPeriod) =>
  index * RETENTION_PERIOD_MS[period] + PERIOD_ORIGIN[period];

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
    `fields floor((toMillis(@timestamp) - ${PERIOD_ORIGIN[o.period]}) / ${RETENTION_PERIOD_MS[o.period]}) as period, if(${start}, 1, 0) as s, if(${back}, 1, 0) as r`,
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

/** The pages the listed sessions saw, oldest first: `sessionPath` of each. */
export const sessionPathsQuery = (o: {
  readonly sids: ReadonlyArray<string>;
  readonly from: number;
  readonly to: number;
}) =>
  join([
    `filter ${timeBounds(o.from, o.to)} and ${TELEMETRY} and t = "view" and sid in ${list(o.sids)}`,
    'fields sid, route',
    'sort @timestamp asc',
    `limit ${MAX_ROWS}`,
  ]);

/** The routes a session saw in order, as a list shows them: one seen again straight after itself is one. */
export const sessionPath = (routes: ReadonlyArray<string>): string[] =>
  routes.filter((route, i) => route !== routes[i - 1]).slice(0, SESSION_LIST_VIEWS);

/** Session rows from `sessionsQuery`, `sessionCountsQuery` and `sessionPathsQuery`, newest first. */
export function sessionsOf(
  views: ReadonlyArray<Row>,
  counts: ReadonlyArray<Row>,
  paths: ReadonlyArray<Row> = [],
): SessionSummary[] {
  const extra = new Map(counts.map((r) => [r.sid ?? '', r]));
  const seen = new Map<string, string[]>();
  for (const { sid, route } of paths) {
    if (!sid || !route) continue;
    const routes = seen.get(sid) ?? [];
    routes.push(route);
    seen.set(sid, routes);
  }
  return views
    .filter((r) => r.sid)
    .map((r) => {
      const c = extra.get(r.sid!);
      const routes = seen.get(r.sid!);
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
        ...(routes === undefined ? {} : { path: sessionPath(routes) }),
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
