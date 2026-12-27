/**
 * Browser analytics from rollups (pure): the `b#`, `bp#`, `bd#`, `be#` and
 * `bx#` rows the telemetry processor writes, as the Analytics, Vitals,
 * Events and Flags endpoints answer them. `service.ts` reads the rows.
 */
import {
  type AnalyticsDimension,
  type AnalyticsPoint,
  type AnalyticsTotals,
  type BreakdownRow,
  type EventSummary,
  RESOLUTION_MS,
  type Resolution,
  SYSTEM_EVENTS,
  telemetryKeys,
  VITALS,
  type Vital,
  type VitalPage,
  vitalShares,
  type VitalSplit,
  type VitalSummary,
  storedHorizonMs,
} from '@ericminassian/platform-core';
import type { AnalyticsRow } from '../repos/telemetry.ts';
import {
  addVitalHist,
  type SeriesRange,
  seriesBuckets,
  VITAL_HIST_LEN,
  vitalHistogramOf,
  vitalPct,
} from '../telemetry/query.ts';

type Item = AnalyticsRow;

/** A row's bucket start, epoch ms, from its sort key (`<iso>` or `<iso>#…`). */
export function rowTime(item: Item): number {
  const sk = item.sk;
  const at = sk.indexOf('#');
  return Date.parse(at === -1 ? sk : sk.slice(0, at));
}

/** A row's key after its time: the page, `<dim>#<value>`, the event or `<flag>#<variant>`. */
const rowKey = (item: Item) => {
  const sk = item.sk;
  return sk.slice(sk.indexOf('#') + 1);
};

type Totals = { -readonly [K in keyof AnalyticsTotals]: AnalyticsTotals[K] };

export const emptyTotals = (): Totals => ({
  visitors: 0,
  views: 0,
  sessions: 0,
  bounces: 0,
  visMs: 0,
  errors: 0,
});

/**
 * Totals of `b#` rows. Bounces are counted when a session starts and taken
 * back later, so a range that starts just after a session did can hold its
 * take-back without its bounce: they're kept between 0 and the sessions.
 */
export function analyticsTotals(items: ReadonlyArray<Item>): AnalyticsTotals {
  const t = emptyTotals();
  let bounces = 0;
  for (const i of items) {
    t.visitors += i.visitors ?? 0;
    t.views += i.views ?? 0;
    t.sessions += i.sessions ?? 0;
    bounces += i.bounces ?? 0;
    t.visMs += i.visMs ?? 0;
    t.errors += i.errors ?? 0;
  }
  return { ...t, bounces: Math.min(Math.max(0, bounces), t.sessions) };
}

/**
 * What `analyticsTotals` adds up, per bucket of `range`, from `b#` rows (summed into coarser buckets).
 * A bucket's bounces are kept within its sessions, as the totals' are.
 */
export function analyticsSeries(items: ReadonlyArray<Item>, range: SeriesRange): AnalyticsPoint[] {
  const { step, times, slot } = seriesBuckets(range);
  const points = times.map((t) => ({
    t: telemetryKeys.time(t),
    visitors: 0,
    views: 0,
    sessions: 0,
    bounces: 0,
    visMs: 0,
  }));
  for (const i of items) {
    const at = slot.get(Math.floor(rowTime(i) / step) * step);
    if (at === undefined) continue;
    const p = points[at]!;
    p.visitors += i.visitors ?? 0;
    p.views += i.views ?? 0;
    p.sessions += i.sessions ?? 0;
    p.bounces += i.bounces ?? 0;
    p.visMs += i.visMs ?? 0;
  }
  return points.map((p) => ({ ...p, bounces: Math.min(Math.max(0, p.bounces), p.sessions) }));
}

/** Rows with a bucket time in `[from, to)`. */
export const rowsIn = (items: ReadonlyArray<Item>, from: number, to: number) =>
  items.filter((i) => {
    const t = rowTime(i);
    return t >= from && t < to;
  });

/**
 * The stored resolution a page, dimension or exposure table reads: hours
 * for up to three days back (no more than 72 buckets per value), days past
 * that or once hourly rows have expired.
 */
export function coarseResolution(from: number, to: number, now: number): '1h' | '1d' {
  return to - from <= 3 * 86_400_000 && from >= now - storedHorizonMs('1h') ? '1h' : '1d';
}

/** The bucket range a coarse read covers: the buckets holding `from` up to `to`, which is exclusive. */
export function coarseBounds(from: number, to: number, res: Resolution): [string, string] {
  const step = RESOLUTION_MS[res];
  return [telemetryKeys.time(Math.floor(from / step) * step), `${telemetryKeys.time(to - 1)}￿`];
}

const byVisitors = (a: BreakdownRow, b: BreakdownRow) =>
  (b.visitors ?? 0) - (a.visitors ?? 0) ||
  (b.sessions ?? 0) - (a.sessions ?? 0) ||
  (b.views ?? 0) - (a.views ?? 0) ||
  a.value.localeCompare(b.value);

/**
 * A breakdown from rollup rows: `bp#` rows by page (views, time visible, the
 * sessions that began there with their bounces, errors) or
 * entry page (sessions that started there, their bounces), `bd#` rows of one
 * dimension (sessions, visitors, and views and bounces where rows count
 * them). Busiest first, at most `limit`.
 */
export function toBreakdown(
  items: ReadonlyArray<Item>,
  by: AnalyticsDimension,
  limit: number,
): BreakdownRow[] {
  const acc = new Map<string, Record<string, number>>();
  const add = (value: string, fields: Record<string, number>) => {
    const row = acc.get(value) ?? {};
    for (const [k, v] of Object.entries(fields)) row[k] = (row[k] ?? 0) + v;
    acc.set(value, row);
  };
  for (const i of items) {
    if (by === 'page') {
      add((i.route ?? '') || rowKey(i), {
        views: i.views ?? 0,
        visMs: i.visMs ?? 0,
        entries: i.entries ?? 0,
        entryBounces: i.bounces ?? 0,
        errors: i.errors ?? 0,
      });
    } else if (by === 'entry') {
      if ((i.entries ?? 0) > 0 || (i.bounces ?? 0) !== 0)
        add((i.route ?? '') || rowKey(i), { sessions: i.entries ?? 0, bounces: i.bounces ?? 0 });
    } else {
      if ((i.dim ?? '') !== by) continue;
      add(i.value ?? '', {
        sessions: i.sessions ?? 0,
        visitors: i.visitors ?? 0,
        ...(i.views !== undefined ? { views: i.views ?? 0 } : {}),
        ...(i.bounces !== undefined ? { bounces: i.bounces ?? 0 } : {}),
      });
    }
  }
  const counted = new Set([
    'views',
    'visMs',
    'sessions',
    'visitors',
    'bounces',
    'entries',
    'entryBounces',
    'errors',
  ]);
  return [...acc]
    .map(([value, row]) => {
      const out: { -readonly [K in keyof BreakdownRow]: BreakdownRow[K] } = { value };
      for (const [k, v] of Object.entries(row)) if (counted.has(k)) (out as Record<string, unknown>)[k] = v;
      // Bounces taken back from a session started before the range: keep within 0 and the sessions.
      if (out.bounces !== undefined)
        out.bounces = Math.min(Math.max(0, out.bounces), out.sessions ?? out.bounces);
      if (out.entryBounces !== undefined)
        out.entryBounces = Math.min(Math.max(0, out.entryBounces), out.entries ?? 0);
      return out;
    })
    .filter((r) => (r.views ?? 0) + (r.sessions ?? 0) + (r.visitors ?? 0) > 0)
    .toSorted(byVisitors)
    .slice(0, limit);
}

// ---------------------------------------------------------------------------
// Vitals
// ---------------------------------------------------------------------------

export type VitalHistograms = Record<Vital, number[]>;

const emptyHistograms = (): VitalHistograms =>
  Object.fromEntries(
    VITALS.map((v) => [v, Array.from({ length: VITAL_HIST_LEN }, () => 0)]),
  ) as VitalHistograms;

/** Every vital's histogram over some rows. */
export function vitalHistograms(items: ReadonlyArray<Item>): VitalHistograms {
  const h = emptyHistograms();
  for (const i of items) for (const v of VITALS) addVitalHist(h[v], vitalHistogramOf(i, v));
  return h;
}

const p75s = (h: VitalHistograms) =>
  Object.fromEntries(VITALS.map((v) => [v, vitalPct(v, h[v], 75)])) as Record<Vital, number | null>;

const round4 = (x: number) => Math.round(x * 10_000) / 10_000;

/** A vital's good, needs-improvement and poor shares, or undefined when nothing reported it. */
export function vitalSplit(vital: Vital, hist: readonly number[]): VitalSplit | undefined {
  const shares = vitalShares(vital, hist);
  return shares === null
    ? undefined
    : {
        good: round4(shares.good),
        needsImprovement: round4(shares.needsImprovement),
        poor: round4(shares.poor),
      };
}

/** Each vital's count, p75 and good, needs-improvement and poor shares. */
export function vitalSummaries(h: VitalHistograms): VitalSummary[] {
  return VITALS.map((vital) => ({
    vital,
    count: h[vital].reduce((a, b) => a + b, 0),
    p75: vitalPct(vital, h[vital], 75),
    ...(vitalSplit(vital, h[vital]) ?? { good: 0, needsImprovement: 0, poor: 0 }),
  }));
}

/** A page's split by rating and its histogram, for the vitals its loads reported. */
export function vitalSpread(h: VitalHistograms): Required<Pick<VitalPage, 'split' | 'hist'>> {
  const reported = VITALS.filter((v) => h[v].some((n) => n > 0));
  return {
    split: Object.fromEntries(reported.map((v) => [v, vitalSplit(v, h[v])])),
    hist: Object.fromEntries(reported.map((v) => [v, h[v]])),
  };
}

/** Each vital's p75 per bucket of `range`, from `b#` rows. */
export function vitalSeries(items: ReadonlyArray<Item>, range: SeriesRange) {
  const { step, times, slot } = seriesBuckets(range);
  const buckets = times.map(() => emptyHistograms());
  for (const i of items) {
    const at = slot.get(Math.floor(rowTime(i) / step) * step);
    if (at === undefined) continue;
    for (const v of VITALS) addVitalHist(buckets[at]![v], vitalHistogramOf(i, v));
  }
  return times.map((t, at) => ({ t: telemetryKeys.time(t), ...p75s(buckets[at]!) }));
}

/** Views and each vital's p75 and spread by page (`bp#` rows), most viewed first. */
export function vitalPages(items: ReadonlyArray<Item>, limit: number): VitalPage[] {
  const pages = new Map<string, { views: number; rows: Item[] }>();
  for (const i of items) {
    const route = (i.route ?? '') || rowKey(i);
    const p = pages.get(route) ?? { views: 0, rows: [] };
    p.views += i.views ?? 0;
    p.rows.push(i);
    pages.set(route, p);
  }
  return [...pages]
    .map(([route, p]) => {
      const h = vitalHistograms(p.rows);
      return { route, views: p.views, ...p75s(h), ...vitalSpread(h) };
    })
    .filter((p) => p.views > 0 || VITALS.some((v) => p[v] !== null))
    .toSorted((a, b) => b.views - a.views || a.route.localeCompare(b.route))
    .slice(0, limit);
}

/** Views and each vital's p75 by device (`bd#` device rows). */
export function vitalDevices(items: ReadonlyArray<Item>) {
  const devices = new Map<string, { views: number; rows: Item[] }>();
  for (const i of items) {
    if ((i.dim ?? '') !== 'device') continue;
    const d = devices.get(i.value ?? '') ?? { views: 0, rows: [] };
    d.views += i.views ?? 0;
    d.rows.push(i);
    devices.set(i.value ?? '', d);
  }
  return [...devices]
    .map(([device, d]) => ({ device, views: d.views, ...p75s(vitalHistograms(d.rows)) }))
    .toSorted((a, b) => b.views - a.views || a.device.localeCompare(b.device));
}

// ---------------------------------------------------------------------------
// Events and exposures
// ---------------------------------------------------------------------------

/**
 * Events from `be#` rows: each name's count now and in the previous period,
 * and counts per bucket. Declared events that didn't happen are listed with
 * zeros; ones the live deployment no longer declares keep their counts.
 */
export function toEvents(
  current: ReadonlyArray<Item>,
  previous: ReadonlyArray<Item>,
  declared: ReadonlyArray<string>,
  range: SeriesRange,
): { events: EventSummary[]; series: Array<{ t: string; counts: Record<string, number> }> } {
  const nameOf = (i: Item) => (i.name ?? '') || rowKey(i);
  const known = new Set<string>([...declared, ...SYSTEM_EVENTS]);
  const counts = new Map<string, { count: number; previous: number }>();
  const entry = (name: string) => {
    const e = counts.get(name) ?? { count: 0, previous: 0 };
    counts.set(name, e);
    return e;
  };
  for (const name of declared) entry(name);
  for (const i of current) entry(nameOf(i)).count += i.count ?? 0;
  for (const i of previous) entry(nameOf(i)).previous += i.count ?? 0;
  const { step, times, slot } = seriesBuckets(range);
  const series = times.map((t) => ({ t: telemetryKeys.time(t), counts: {} as Record<string, number> }));
  for (const i of current) {
    const at = slot.get(Math.floor(rowTime(i) / step) * step);
    if (at === undefined) continue;
    const c = series[at]!.counts;
    c[nameOf(i)] = (c[nameOf(i)] ?? 0) + (i.count ?? 0);
  }
  return {
    events: [...counts]
      .filter(([name, e]) => e.count > 0 || e.previous > 0 || declared.includes(name))
      .map(([name, e]) => ({ name, count: e.count, previous: e.previous, declared: known.has(name) }))
      .toSorted((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    series,
  };
}

/**
 * Exposures by flag and variant from hourly `bx#` rows: each hour's from the one holding `from` up to `to`.
 */
export function exposuresByFlag(
  items: ReadonlyArray<Item>,
  from: number,
  to: number,
): Map<string, Record<string, number[]>> {
  const step = RESOLUTION_MS['1h'];
  const first = Math.floor(from / step);
  const hours = Math.floor((to - 1) / step) - first + 1;
  const out = new Map<string, Record<string, number[]>>();
  for (const i of items) {
    const flag = i.flag ?? '';
    const variant = i.variant ?? '';
    const hour = Math.floor(rowTime(i) / step) - first;
    if (!flag || !variant || hour < 0 || hour >= hours) continue;
    const byVariant = out.get(flag) ?? {};
    const counts = (byVariant[variant] ??= Array.from({ length: hours }, () => 0));
    counts[hour] = (counts[hour] ?? 0) + (i.count ?? 0);
    out.set(flag, byVariant);
  }
  return out;
}
