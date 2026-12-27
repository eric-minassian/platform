/**
 * The console's one time model. Every page that shows data over time reads
 * the same URL state: a relative range (`?range=24h`, "the last 24 hours",
 * which moves with now) or an absolute window (`?from=&to=`, epoch ms, what
 * a zoom or a custom range sets). The API takes either form, so a relative
 * range is sent as is and the server applies its own clock.
 */
import type { RetentionPeriod } from '@ericminassian/platform-core';
import { Schema } from 'effect';

export const DEFAULT_RANGE = '24h';

/** A page's window, as its address says it. */
export const TimeSearch = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});
export type TimeSearch = typeof TimeSearch.Type;

export const RANGE_PATTERN = /^(\d{1,3})(m|h|d)$/;

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

export function rangeMs(range: string): number | undefined {
  const m = RANGE_PATTERN.exec(range);
  if (!m) return undefined;
  return Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS];
}

export const RANGE_PRESETS: ReadonlyArray<{ readonly value: string; readonly label: string }> = [
  { value: '15m', label: 'Last 15 minutes' },
  { value: '1h', label: 'Last hour' },
  { value: '3h', label: 'Last 3 hours' },
  { value: '6h', label: 'Last 6 hours' },
  { value: '12h', label: 'Last 12 hours' },
  { value: '24h', label: 'Last 24 hours' },
  { value: '2d', label: 'Last 2 days' },
  { value: '7d', label: 'Last 7 days' },
  { value: '14d', label: 'Last 14 days' },
  { value: '30d', label: 'Last 30 days' },
];

export interface TimeWindow {
  readonly from: number;
  readonly to: number;
  /** Set when the window moves with now. */
  readonly relative?: string;
}

export function resolveWindow(search: TimeSearch, now: number): TimeWindow {
  if (search.from !== undefined && search.to !== undefined) return { from: search.from, to: search.to };
  const range = search.range ?? DEFAULT_RANGE;
  return { from: now - (rangeMs(range) ?? 86_400_000), to: now, relative: range };
}

/** The search that zooms into `from`..`to` (Back returns to the previous window). */
export function zoomTo(from: number, to: number): TimeSearch {
  const a = Math.round(Math.min(from, to));
  const b = Math.round(Math.max(from, to));
  return { from: a, to: Math.max(b, a + 60_000), range: undefined };
}

/** The window twice as wide around the same center, or the relative range that covers it. */
export function zoomOut(window: TimeWindow): TimeSearch {
  const span = window.to - window.from;
  const center = (window.from + window.to) / 2;
  return zoomTo(center - span, center + span);
}

/**
 * Times read on a 24-hour clock everywhere, whatever the locale: logs, traces
 * and axes line up, and a column of times keeps one width without AM/PM.
 */
export function timeFormat(
  utc: boolean,
  options: Intl.DateTimeFormatOptions,
): (ms: number | string | Date) => string {
  const format = new Intl.DateTimeFormat(undefined, {
    hourCycle: 'h23',
    ...options,
    ...(utc ? { timeZone: 'UTC' } : {}),
  });
  return (value) => format.format(typeof value === 'object' ? value : new Date(value));
}

/** "Last 24 hours", or the absolute window as dates and times. */
export function describeTime(search: TimeSearch, utc: boolean): string {
  if (search.from !== undefined && search.to !== undefined) {
    // The same day in the zone the label is written in (UTC when that's on), not the browser's.
    const date = timeFormat(utc, { year: 'numeric', month: 'numeric', day: 'numeric' });
    const sameDay = date(search.from) === date(search.to);
    const day = timeFormat(utc, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const time = timeFormat(utc, { hour: '2-digit', minute: '2-digit' });
    return `${day(search.from)} – ${sameDay ? time(search.to) : day(search.to)}${utc ? ' UTC' : ''}`;
  }
  return rangeLabel(search.range ?? DEFAULT_RANGE);
}

/** `describeTime` where it follows a heading's words: "last 24 hours". */
export const rangeNote = (search: TimeSearch, utc: boolean): string =>
  describeTime(search, utc).replace(/^Last /, 'last ');

const UNIT_WORDS = { m: 'minute', h: 'hour', d: 'day' } as const;

/** Whole weeks past four read as weeks: `56d` is eight weeks, `28d` stays days. */
const weeksOf = (days: number): number | undefined => (days > 28 && days % 7 === 0 ? days / 7 : undefined);

/** A relative range in words: a preset's label, or "Last 8 weeks" for `56d`. */
export function rangeLabel(range: string): string {
  const preset = RANGE_PRESETS.find((p) => p.value === range);
  if (preset) return preset.label;
  const m = RANGE_PATTERN.exec(range);
  if (!m) return `Last ${range}`;
  const n = Number(m[1]);
  const unit = m[2] as keyof typeof UNIT_WORDS;
  const weeks = unit === 'd' ? weeksOf(n) : undefined;
  if (weeks !== undefined) return `Last ${weeks} weeks`;
  return n === 1 ? `Last ${UNIT_WORDS[unit]}` : `Last ${n} ${UNIT_WORDS[unit]}s`;
}

/** A relative range in a few characters: `24h`, or `8w` for `56d`. */
export function rangeShort(range: string): string {
  const m = RANGE_PATTERN.exec(range);
  const weeks = m?.[2] === 'd' ? weeksOf(Number(m[1])) : undefined;
  return weeks === undefined ? range : `${weeks}w`;
}

/** The longest span an axis labels by time of day (its midnights by date); longer ones read in dates. */
export const CLOCK_AXIS_MS = 3 * 86_400_000;

/** Axis ticks: time of day within three days, dates beyond. */
export function axisTimeFormat(spanMs: number, utc: boolean): (value: Date) => string {
  return spanMs <= CLOCK_AXIS_MS
    ? timeFormat(utc, { hour: '2-digit', minute: '2-digit' })
    : timeFormat(utc, { month: 'short', day: 'numeric' });
}

/**
 * A bucket's label in a tooltip: its start, with the date when the chart's `from` and `to` (its
 * end, exclusive) fall on different days, whatever the span between: an hour across midnight's
 * "23:30" and "00:30" are on two days.
 */
export function bucketFormat(from: number, to: number, utc: boolean): (value: Date | number) => string {
  const day = timeFormat(utc, { year: 'numeric', month: 'numeric', day: 'numeric' });
  return day(from) === day(Math.max(from, to - 1))
    ? timeFormat(utc, { hour: '2-digit', minute: '2-digit' })
    : timeFormat(utc, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** The window Speed reads, whatever the page's: a p75 needs more loads than a quiet page has in a day. */
export const SPEED_SPAN = '7d';

/**
 * The window a retention view reads, as a relative range (the API's own
 * defaults: a day's window holds one weekly cohort).
 */
export const RETENTION_SPANS: Record<RetentionPeriod, string> = { week: '56d', day: '14d' };
