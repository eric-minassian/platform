/**
 * Turning series answers into what charts draw: one formatter per unit,
 * colors that follow the series (never its rank), and the figures a number
 * or table view shows.
 */
import {
  describeQuery,
  type MetricsView,
  type NamedSeriesQuery,
  type SeriesMetric,
  type SeriesQuery,
  type SeriesResponse,
} from '@ericminassian/platform-core';
import { fmtMs, fmtNum, fmtSpan, fmtUsd } from './format.ts';

/** Each metric's name, as the query editor lists it. */
export const METRIC_LABELS: Record<SeriesMetric, string> = {
  requests: 'Requests',
  page_views: 'Page views',
  edge_requests: 'Edge requests',
  latency: 'Latency',
  cold_starts: 'Cold starts',
  jobs: 'Job runs',
  job_duration: 'Job duration',
  custom: 'Custom metric',
  rate_limit: 'Rate limit checks',
  realtime: 'Realtime',
  visitors: 'Visitors',
  sessions: 'Sessions',
  browser_views: 'Browser page views',
  browser_errors: 'Browser errors',
  failed_calls: 'Failed calls',
  vitals: 'Web vitals',
  events: 'Events',
};

/**
 * What a view's chart reads, in words, for its failure ("Couldn't load the requests"): its one
 * query's label, or the metric its queries share, else its series.
 */
export function viewSubject(view: MetricsView): string {
  const [first, ...rest] = view.queries;
  if (first === undefined) return 'series';
  if (rest.length === 0 && first.label) return first.label.toLowerCase();
  if (rest.some((q) => q.metric !== first.metric)) return 'series';
  return first.metric === 'realtime' ? 'realtime measures' : METRIC_LABELS[first.metric].toLowerCase();
}

/**
 * Colors for series that are categories, in their validated order (adjacent
 * pairs stay distinguishable, also for color-blind readers). None is a status
 * hue: red, amber and green mean an outcome (`STATUS_COLORS`), never "the
 * third event".
 */
export const CATEGORICAL = [
  'var(--series-1)',
  'var(--series-2)',
  'var(--series-3)',
  'var(--series-4)',
  'var(--series-5)',
  'var(--series-6)',
] as const;

export const STATUS_COLORS: Record<string, string> = {
  '2xx': 'var(--s2xx)',
  '3xx': 'var(--s3xx)',
  '4xx': 'var(--s4xx)',
  '5xx': 'var(--s5xx)',
  // What went well is the ground the rest stands out from, as 2xx is.
  ok: 'var(--s2xx)',
  allowed: 'var(--s2xx)',
  error: 'var(--s5xx)',
  denied: 'var(--s4xx)',
};

export const PERCENTILE_COLORS: Record<string, string> = {
  p50: 'var(--p50)',
  p75: 'var(--p75)',
  p90: 'var(--p90)',
  p95: 'var(--p95)',
  p99: 'var(--p99)',
};

const formatters = new Map<string, (value: number) => string>();

/** One formatter per unit, the same function each time (charts rebuild when it changes). */
export function formatterFor(unit: string): (value: number) => string {
  let f = formatters.get(unit);
  if (!f) {
    f = makeFormatter(unit);
    formatters.set(unit, f);
  }
  return f;
}

/**
 * A plain number to about three significant figures, so a column of averages
 * reads at one precision: whole from 100 up (874, 1.2K), the rest to three
 * (17.5, 6.55, 0.0523).
 */
const plain = (v: number): string =>
  Math.abs(v) >= 100 ? fmtNum(Math.round(v)) : String(Number(v.toPrecision(3)));

/**
 * Bytes in one of a custom metric's own unit, where that's a size: sizes add up past the unit they're
 * recorded in. By the thousand, as the names say, so an axis's round steps stay round (500 KB, 1 MB).
 */
const BYTES: Readonly<Record<string, number>> = {
  B: 1,
  bytes: 1,
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
};
const SIZES = [
  ['TB', 1e12],
  ['GB', 1e9],
  ['MB', 1e6],
  ['KB', 1e3],
  ['B', 1],
] as const;
/** `145 MB`, `2.8 MB`. */
const fmtSize = (bytes: number): string => {
  const [unit, per] = SIZES.find((size) => Math.abs(bytes) >= size[1]) ?? SIZES[4];
  const size = bytes / per;
  return `${size.toFixed(unit === 'B' || Math.abs(size) >= 10 ? 0 : 1)} ${unit}`;
};
export const bytesIn = (unit: string): number | undefined =>
  Object.hasOwn(BYTES, unit) ? BYTES[unit] : undefined;

function makeFormatter(unit: string): (value: number) => string {
  const bytes = bytesIn(unit);
  if (bytes !== undefined) return (v) => (v === 0 ? `0 ${unit}` : fmtSize(v * bytes));
  switch (unit) {
    case 'ms':
      return fmtMs;
    // Time people spend, not a latency: `1m 46s`, where `ms` would say 106s.
    case 'span':
      return fmtSpan;
    case 'percent':
      return (v) => `${v >= 10 || v === 0 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(2)}%`;
    case 'per_second':
      return (v) => `${plain(v)}/s`;
    case 'per_minute':
      return (v) => `${plain(v)}/min`;
    case 'count':
      return plain;
    case 'usd':
      // A bare `$0` at the axis's foot leaves room for the longer labels above it.
      return (v) => (v === 0 ? '$0' : fmtUsd(v));
    case 'score':
      // CLS: a unitless score, read to two decimals against its 0.1 and 0.25 thresholds.
      return (v) => v.toFixed(v === 0 ? 0 : 2);
    default:
      return (v) => `${plain(v)} ${unit}`;
  }
}

export function unitLabel(unit: string): string {
  switch (unit) {
    case 'ms':
      return 'milliseconds';
    case 'percent':
      return 'percent';
    case 'per_second':
      return 'per second';
    case 'per_minute':
      return 'per minute';
    case 'count':
      return 'count';
    default:
      return unit;
  }
}

/**
 * Requests a bucket's estimate (a percentile, a share of requests) stands on
 * before a line joins it to its neighbours. On fewer it is a dot of its own:
 * a p95 of thirty requests is the second-slowest of them, and a line through
 * such points draws noise as a trend. A p99 needs as many to be drawn at all
 * (`percentileMinRequests`).
 */
export const STEADY_REQUESTS = 100;

/**
 * Whether a sampled series is drawn all as dots: when fewer than half the
 * buckets that saw requests saw `STEADY_REQUESTS`, its steady stretches
 * would be stubs of line among dots (or a lone p99 peak), not a trend.
 */
export function dotsOnly(samples: ReadonlyArray<number | null> | undefined): boolean {
  if (!samples) return false;
  let busy = 0;
  let steady = 0;
  for (const n of samples) {
    if (!n) continue;
    busy++;
    if (n >= STEADY_REQUESTS) steady++;
  }
  return steady * 2 < busy;
}

/** A chart line: a query's series, or an expression's. */
export interface ResolvedLine {
  /** Stable identity: `<query id>:<group key>`, or the expression id. */
  readonly id: string;
  readonly label: string;
  readonly unit: string;
  readonly color: string;
  readonly values: ReadonlyArray<number | null>;
  /** A sampled query's requests behind each value (`SeriesLine.samples`). */
  readonly samples?: ReadonlyArray<number | null> | undefined;
  /** What each bucket added up (`isAdditive`): a count or a sum. */
  readonly additive?: boolean | undefined;
}

/**
 * The lines of one query's answer, colored by what they are: status classes
 * and outcomes by their meaning, percentiles on the grey ramp, everything
 * else by categorical slot in the order the lines first appear. A job is
 * named without its kind (`refresh`, not `queue:refresh`) unless another
 * kind has a job of that name: the Jobs table says which kind each is.
 */
const FIXED_ORDER = ['2xx', '3xx', '4xx', '5xx', 'ok', 'allowed', 'error', 'denied'];

/** An outcome as people say it. */
const OUTCOME_LABELS: Record<string, string> = {
  ok: 'Succeeded',
  error: 'Failed',
  allowed: 'Allowed',
  denied: 'Denied',
};

const jobName = (key: string) => key.slice(key.indexOf(':') + 1);

export function linesOf(
  query: NamedSeriesQuery,
  response: SeriesResponse,
  nextSlot: () => string,
): ResolvedLine[] {
  const base = query.label ?? describeQuery(query);
  // Status classes and outcomes keep one order, so a stack always reads bottom to top the same way.
  const ordered =
    query.groupBy === 'status' || query.groupBy === 'outcome'
      ? response.series.toSorted((a, b) => FIXED_ORDER.indexOf(a.key) - FIXED_ORDER.indexOf(b.key))
      : response.series;
  const named = (key: string) =>
    query.groupBy === 'job' && ordered.filter((o) => jobName(o.key) === jobName(key)).length === 1
      ? jobName(key)
      : query.groupBy === 'outcome'
        ? (OUTCOME_LABELS[key] ?? key)
        : key;
  const grouped = query.groupBy !== undefined;
  const kept = outcomeOf(query);
  const keptColor = kept === undefined ? undefined : STATUS_COLORS[kept];
  return ordered.map((s, i) => {
    const color =
      (grouped && (query.groupBy === 'status' || query.groupBy === 'outcome')
        ? STATUS_COLORS[s.key]
        : undefined) ??
      (keptColor === undefined ? undefined : grouped ? shadeOf(keptColor, i) : keptColor) ??
      (!grouped &&
      PERCENTILE_COLORS[query.stat] &&
      (query.metric === 'latency' || query.metric === 'job_duration')
        ? PERCENTILE_COLORS[query.stat]
        : undefined) ??
      nextSlot();
    return {
      id: `${query.id}:${s.key}`,
      label: grouped ? named(s.key) : base,
      unit: response.unit,
      color,
      values: s.values,
      samples: s.samples,
      additive: isAdditive(query),
    };
  });
}

/**
 * The one outcome a query keeps, so its line is drawn in that outcome's color: a count of failed
 * runs or realtime errors is red, not "the first series". A query grouped by something else (failed
 * runs by job) draws its lines in shades of that color (`shadeOf`), so it still reads as failures.
 */
function outcomeOf(query: NamedSeriesQuery): string | undefined {
  const { filter } = query;
  if (filter === undefined) return undefined;
  if (filter.outcome !== undefined) return filter.outcome;
  if (filter.status?.length === 1) return filter.status[0];
  return query.metric === 'realtime' && filter.measure === 'errors' ? 'error' : undefined;
}

/**
 * The `i`th shade of an outcome's color, for its lines split by another dimension: the color itself,
 * then lighter and darker by turns (towards the surface, then the heading's ink), so neighbors in a
 * stack stay apart in either theme.
 */
export function shadeOf(base: string, i: number): string {
  const shades = [
    base,
    `color-mix(in srgb, ${base} 62%, var(--surface))`,
    `color-mix(in srgb, ${base} 68%, var(--heading))`,
    // No further than this: a dark theme's surface is black, and a light one's heading nearly so.
    `color-mix(in srgb, ${base} 42%, var(--surface))`,
    `color-mix(in srgb, ${base} 48%, var(--heading))`,
  ];
  return shades[i % shades.length]!;
}

/** A slot allocator for one chart: each call hands out the next categorical color. */
export function colorSlots(): () => string {
  let i = 0;
  return () => CATEGORICAL[i++ % CATEGORICAL.length]!;
}

/** Whether a statistic adds up over time (a total means something) or is a level (average it). */
export const isAdditive = (q: Pick<SeriesQuery, 'stat'>): boolean => q.stat === 'count' || q.stat === 'sum';

export interface LineSummary {
  readonly total: number | null;
  readonly avg: number | null;
  readonly min: number | null;
  readonly max: number | null;
  readonly last: number | null;
}

/**
 * A line's figures over the window. The buckets from `over` on are partial (still counting, or cut
 * short by the window's end), so their values are part of a bucket's: they'd read as its lowest and
 * latest, and a percentile of their first few requests as anything. They count in the total, and in
 * an `additive` line's max, which a part of a bucket can only fall short of.
 */
export function summarize(
  values: ReadonlyArray<number | null>,
  { over = values.length, additive = false }: { readonly over?: number; readonly additive?: boolean } = {},
): LineSummary {
  const numbers = (vs: ReadonlyArray<number | null>) =>
    vs.filter((v): v is number => v !== null && Number.isFinite(v));
  const all = numbers(values);
  if (all.length === 0) return { total: null, avg: null, min: null, max: null, last: null };
  const settled = numbers(values.slice(0, over));
  // A window of one partial bucket has nothing else to go by.
  const whole = settled.length > 0 ? settled : all;
  const total = all.reduce((a, b) => a + b, 0);
  return {
    total,
    avg: whole.reduce((a, b) => a + b, 0) / whole.length,
    min: Math.min(...whole),
    max: Math.max(...(additive ? all : whole)),
    last: whole.at(-1) ?? null,
  };
}
