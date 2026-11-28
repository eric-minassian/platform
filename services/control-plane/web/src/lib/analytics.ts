/**
 * What the analytics pages share: the names of dimensions and vitals, how a
 * vital's value and rating read, filters as URL state (clicking a row adds
 * one, on the dimension it belongs to), funnel steps as text, and the
 * figures that come out of a summary.
 */
import {
  type AnalyticsDimension,
  type AnalyticsFilter,
  type AnalyticsFilters,
  type AnalyticsStep,
  type AnalyticsTotals,
  type RetentionPeriod,
  type Vital,
  VITAL_SPECS,
  type VitalRating,
  vitalRating,
} from '@ericminassian/platform-core';
import type { Tone } from '../components/page.tsx';
import { fmtNum, fmtPct } from '../format.ts';
import type { AtLeast } from './time.ts';

declare module '@tanstack/react-router' {
  interface HistoryState {
    /**
     * Whether the session a link opens was recorded, from a list that knows: its page draws the
     * matching layout (replay beside the timeline, or the timeline alone) from the first frame.
     */
    readonly replay?: boolean | undefined;
  }
}

export const DIMENSION_LABELS: Record<AnalyticsDimension, string> = {
  page: 'Page',
  entry: 'Entry page',
  channel: 'Channel',
  referrer: 'Referrer',
  utm_source: 'UTM source',
  utm_medium: 'UTM medium',
  utm_campaign: 'UTM campaign',
  country: 'Country',
  device: 'Device',
  browser: 'Browser',
  os: 'OS',
};

/** The filters with `f` added: one value per dimension, so a click on a filtered value takes it off. */
export function toggleFilter(filters: AnalyticsFilters, f: AnalyticsFilter): AnalyticsFilters {
  const same = filters.find((x) => x.dim === f.dim);
  const rest = filters.filter((x) => x.dim !== f.dim);
  return same?.value === f.value ? rest : [...rest, f];
}

export const withoutFilter = (filters: AnalyticsFilters, dim: AnalyticsDimension): AnalyticsFilters =>
  filters.filter((x) => x.dim !== dim);

/** The URL's `f`, left out when empty. */
export const filterSearch = (filters: AnalyticsFilters): AnalyticsFilters | undefined =>
  filters.length ? filters : undefined;

// ---------------------------------------------------------------------------
// Figures
// ---------------------------------------------------------------------------

export const bounceRate = (t: Pick<AnalyticsTotals, 'bounces' | 'sessions'>): number | null =>
  t.sessions ? t.bounces / t.sessions : null;

/** The average session's visible time, ms. */
export const sessionTime = (t: Pick<AnalyticsTotals, 'visMs' | 'sessions'>): number | null =>
  t.sessions ? t.visMs / t.sessions : null;

/** `1h 4m`, `3m 12s`, `42s`: a span of time people spend, not a latency. */
export function fmtSpan(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** `+0:12`, `+12:03`, `+1:02:03`: an offset into a session. */
export function fmtOffset(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

/**
 * What a result says about how it was answered: from raw lines (where the
 * page's other numbers come from rollups), and on a sample of sessions.
 */
export function sourceNote(source: 'rollups' | 'insights' | undefined, sampled: number | undefined): string {
  const fromLogs = source === 'insights';
  if (sampled === undefined || sampled >= 1) return fromLogs ? 'Read from logs' : '';
  const share = `${fmtPct(sampled, sampled < 0.1 ? 1 : 0)} of sessions`;
  return fromLogs ? `Read from logs, sampled at ${share}` : `Sampled at ${share}`;
}

/** The bucket length of a `res` (`1m`, `1h`, `1d`, or minutes such as `15m`), ms. */
export function resMs(res: string): number {
  const m = /^(\d+)([mhd])$/.exec(res);
  if (!m) return 3_600_000;
  return Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 'm' | 'h' | 'd'];
}

/** `hour` for `1h`: a bucket in words, for "per hour". */
export function bucketWord(res: string): string {
  const ms = resMs(res);
  if (ms === 60_000) return 'minute';
  if (ms === 3_600_000) return 'hour';
  if (ms === 86_400_000) return 'day';
  return ms % 3_600_000 === 0 ? `${ms / 3_600_000} hours` : `${Math.round(ms / 60_000)} minutes`;
}

// ---------------------------------------------------------------------------
// Vitals
// ---------------------------------------------------------------------------

export const VITAL_LABELS: Record<Vital, string> = {
  lcp: 'LCP',
  inp: 'INP',
  cls: 'CLS',
  fcp: 'FCP',
  ttfb: 'TTFB',
};

export const VITAL_NAMES: Record<Vital, string> = {
  lcp: 'Largest Contentful Paint',
  inp: 'Interaction to Next Paint',
  cls: 'Cumulative Layout Shift',
  fcp: 'First Contentful Paint',
  ttfb: 'Time to First Byte',
};

/** What each vital measures, in a line. */
export const VITAL_ABOUT: Record<Vital, string> = {
  lcp: 'How long the largest element took to render',
  inp: 'How long the page took to respond to an interaction',
  cls: 'How much the layout moved while loading',
  fcp: 'How long until anything rendered',
  ttfb: 'How long until the first byte of the page arrived',
};

/**
 * A vital's value in its unit, as the console writes durations (`fmtMs`) but to
 * the hundredth of a second, where Google's bounds fall: `2.41s`, `180ms`, `0.08`.
 * A value just past a bound keeps the digits that show it's past (`2.503s`, not
 * a `2.50s` rated "needs improvement" beside "good up to 2.5s").
 */
export function fmtVital(vital: Vital, value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const spec = VITAL_SPECS[vital];
  if (spec.unit === 'score' && value < 0.01 && value > 0) return '< 0.01';
  // The unit it's written in (seconds from one up), and the digits it's written to.
  const { per, unit, digits } =
    spec.unit === 'score'
      ? { per: 1, unit: '', digits: 2 }
      : value >= 1000
        ? { per: 1000, unit: 's', digits: 2 }
        : { per: 1, unit: 'ms', digits: 0 };
  const scaled = value / per;
  let d = digits;
  const hidesBound = (b: number) => scaled > b / per && Number(scaled.toFixed(d)) <= b / per;
  while (d < digits + 3 && (hidesBound(spec.good) || hidesBound(spec.poor))) d++;
  return `${scaled.toFixed(d)}${unit}`;
}

/** An axis tick's shorter form, and a bound's: `2.5s`, `200ms`, `0.1`. */
export function fmtVitalTick(vital: Vital): (value: number) => string {
  if (VITAL_SPECS[vital].unit === 'score') return (v) => (v === 0 ? '0' : v.toFixed(v < 0.1 ? 2 : 1));
  return (v) =>
    v === 0 ? '0' : v >= 1000 ? `${(v / 1000).toFixed(v % 1000 ? 1 : 0)}s` : `${Math.round(v)}ms`;
}

export const RATING_TONE: Record<VitalRating, Tone> = {
  good: 'ok',
  'needs-improvement': 'warn',
  poor: 'bad',
};

export const RATING_LABEL: Record<VitalRating, string> = {
  good: 'Good',
  'needs-improvement': 'Needs improvement',
  poor: 'Poor',
};

/** The rating of a value, or none without one. */
export const ratingOf = (vital: Vital, value: number | null | undefined): VitalRating | undefined =>
  value === null || value === undefined ? undefined : vitalRating(vital, value);

/** Where a vital's ratings change, in words: `good up to 2.5s, poor above 4s`. */
export const thresholdsOf = (vital: Vital): string =>
  `good up to ${fmtVitalTick(vital)(VITAL_SPECS[vital].good)}, poor above ${fmtVitalTick(vital)(VITAL_SPECS[vital].poor)}`;

// ---------------------------------------------------------------------------
// Steps (funnels, retention, experiment goals)
// ---------------------------------------------------------------------------

/** `event:list.shared` or `page:/board`: a step as a select's value. */
export const stepKey = (s: AnalyticsStep): string =>
  s.kind === 'event' ? `event:${s.name}` : `page:${s.route}`;

export function stepOf(key: string): AnalyticsStep | undefined {
  if (key.startsWith('event:') && key.length > 6) return { kind: 'event', name: key.slice(6) };
  if (key.startsWith('page:/')) return { kind: 'page', route: key.slice(5) };
  return undefined;
}

/** How a step reads: `list.shared`, or `Viewed /board`. */
export const stepLabel = (s: AnalyticsStep): string => (s.kind === 'event' ? s.name : `Viewed ${s.route}`);

/**
 * The least a retention view reads (the API's own defaults: a day's window
 * holds one weekly cohort), and the spans the time picker offers it.
 */
export const RETENTION_SPANS: Record<RetentionPeriod, AtLeast> = {
  week: { range: '56d', presets: ['56d', '84d'], reason: 'Retention reads at least 8 weeks.' },
  day: { range: '14d', presets: ['14d', '30d'], reason: 'Daily retention reads at least 14 days.' },
};

// ---------------------------------------------------------------------------
// Places
// ---------------------------------------------------------------------------

let regions: Intl.DisplayNames | undefined;

/** `Germany` for `DE`; the code itself when the browser doesn't know it. */
export function countryName(code: string): string {
  if (!/^[A-Z]{2}$/.test(code)) return code;
  try {
    regions ??= new Intl.DisplayNames(undefined, { type: 'region' });
    return regions.of(code) ?? code;
  } catch {
    return code;
  }
}

/** The country's flag, from its two letters as regional indicator symbols. */
export function countryFlag(code: string): string {
  if (!/^[A-Z]{2}$/.test(code)) return '';
  return String.fromCodePoint(0x1f1e6 + code.charCodeAt(0) - 65, 0x1f1e6 + code.charCodeAt(1) - 65);
}

/** `1.2k visitors`: a count with its noun, singular for one. */
export const countOf = (n: number, one: string, many: string): string =>
  `${fmtNum(n)} ${n === 1 ? one : many}`;
