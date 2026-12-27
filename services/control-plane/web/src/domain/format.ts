import { timeFormat } from './time.ts';

export const fmtNum = (n: number | null | undefined): string =>
  n === null || n === undefined
    ? '—'
    : Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);

/** A count to the last one: `48,210`, where `fmtNum` would say 48.2K. */
export const fmtCount = (n: number): string => n.toLocaleString('en-US');

/** How many of something, as `fmtNum` has it: `1 run`, `48.2K runs`. */
export const plural = (n: number, one: string, many = `${one}s`): string =>
  `${fmtNum(n)} ${n === 1 ? one : many}`;

/** The same to the last one, as `fmtCount` has it: `48,210 documents`. */
export const counted = (n: number, one: string, many = `${one}s`): string =>
  `${fmtCount(n)} ${n === 1 ? one : many}`;

export const fmtMs = (n: number | null | undefined): string =>
  n === null || n === undefined
    ? '—'
    : n >= 1000
      ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}s`
      : `${Math.round(n)}ms`;

/**
 * A share as a percentage, one rule everywhere: two significant figures under
 * 1% (0.57%, 0.04%), one decimal under 10% (2.9%, 4.0%), whole percents above
 * (30%). Zero is `0%`. `digits` fixes the decimals instead, for uptime, where
 * 99.95% and 99.5% differ; a share too small for them reads `<0.01%`, never a
 * zero that isn't one.
 */
export const fmtPct = (n: number | null | undefined, digits?: number): string => {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  if (n === 0) return '0%';
  const pct = n * 100;
  if (digits !== undefined) {
    const least = 10 ** -digits;
    return Math.abs(pct) < least / 2 ? `<${least.toFixed(digits)}%` : `${pct.toFixed(digits)}%`;
  }
  const abs = Math.abs(pct);
  // A trailing ".0" stays ("4.0%"), so a column of shares under 10% keeps one precision.
  return `${abs < 1 ? pct.toPrecision(2) : abs < 10 ? pct.toFixed(1) : pct.toFixed(0)}%`;
};

/** Dollars, with their cents under $100, so the parts of a month's bill add up as they read. */
export const fmtUsd = (n: number | null | undefined): string =>
  n === null || n === undefined ? '—' : `$${n < 100 ? n.toFixed(2) : n.toFixed(0)}`;

/** A monthly estimate, which for a quiet server can be a fraction of a cent. */
export const fmtUsdEstimate = (n: number): string => (n > 0 && n < 0.01 ? '< $0.01' : fmtUsd(n));

/** A cost to the figure its column needs: a tenth of a cent where the whole of it is a few dollars. */
export const costFormat = (total: number): ((usd: number) => string) => {
  const digits = total < 10 ? 3 : 2;
  const least = 10 ** -digits;
  return (usd) => (usd > 0 && usd < least / 2 ? `<$${least.toFixed(digits)}` : `$${usd.toFixed(digits)}`);
};

/** The month a moment is in, as a bill's are: AWS's days are UTC's. */
export const monthName = (ms: number, length: 'long' | 'short' = 'long'): string =>
  new Intl.DateTimeFormat('en-US', { month: length, timeZone: 'UTC' }).format(ms);

export const fmtBytes = (n: number): string => {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
};

/** `5m ago`, or "just now". */
export function relTime(iso: string | undefined): string {
  if (!iso) return '—';
  const diff = Date.now() - Date.parse(iso);
  // Every time shown this way is past; one ahead of the browser's clock (skew with AWS, or the
  // demo's minute buckets) is the latest thing there is.
  if (diff < 5000) return 'just now';
  const s = Math.round(diff / 1000);
  const m = Math.round(s / 60);
  const h = Math.round(m / 60);
  return `${s < 60 ? `${s}s` : m < 60 ? `${m}m` : h < 24 ? `${h}h` : `${Math.round(h / 24)}d`} ago`;
}

/** An age in a narrow column, without its "ago": `5m`, or "now". */
export const relShort = (iso: string | undefined): string =>
  relTime(iso)
    .replace(/ ago$/, '')
    .replace(/^just /, '');

/**
 * How precisely a moment is told: `second` for a list's rows and a title ("Dec 3, 15:43:58"),
 * `minute` where seconds don't matter ("Dec 3, 15:43"), `ms` for a trace's start
 * ("Dec 3, 15:43:58.753").
 */
export type Precision = 'minute' | 'second' | 'ms';

const PRECISION: Record<Precision, Intl.DateTimeFormatOptions> = {
  minute: { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' },
  second: { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' },
  ms: {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
  },
};

/**
 * The console's one way to tell a moment with its date, at a `precision`, on its 24-hour clock in
 * the reader's zone or UTC (their setting). Made once per view, called per row. Tables and headers
 * show it in tabular sans (`.tabular`): mono is for log lines, ids and code.
 */
export const momentFormat = (
  utc: boolean,
  precision: Precision = 'second',
): ((value: string | number) => string) => timeFormat(utc, PRECISION[precision]);

/**
 * A moment in a list's column of them: today's by the time alone ("15:43:58"), an earlier day's
 * with its date first ("Dec 2, 23:10:01"), so a day's list doesn't repeat its date down every row.
 * `full` is the moment with its date, for its title and a screen reader.
 */
export interface ListMoment {
  readonly day: string | undefined;
  readonly time: string;
  readonly full: string;
}

/**
 * The console's one way to tell a list's moments (`ListMoment`), at a `precision` (`ms` for log
 * lines), in the reader's zone or UTC. Made once per view.
 */
export const listMomentFormat = (
  utc: boolean,
  precision: Precision = 'second',
): ((value: string | number) => ListMoment) => {
  const day = listDayFormat(utc);
  const time = timeFormat(utc, {
    hour: '2-digit',
    minute: '2-digit',
    ...(precision === 'minute' ? {} : { second: '2-digit' }),
    ...(precision === 'ms' ? { fractionalSecondDigits: 3 } : {}),
  });
  const full = momentFormat(utc, precision);
  return (value) => ({ day: day(value), time: time(value), full: full(value) });
};

/**
 * A moment's day as a list heads it ("Dec 2"), or `undefined` for today's, in the reader's zone or
 * UTC. Made once per view.
 */
export const listDayFormat = (utc: boolean): ((value: string | number) => string | undefined) => {
  const day = timeFormat(utc, { month: 'short', day: 'numeric' });
  const today = day(Date.now());
  return (value) => {
    const date = day(value);
    return date === today ? undefined : date;
  };
};

/**
 * A moment's day as a head over that day's rows: "Today", "Yesterday", "Tue, Dec 1", with its year when it's
 * another.
 */
export const dayHeadFormat = (
  utc: boolean,
  now: number = Date.now(),
): ((value: string | number) => string) => {
  const day = timeFormat(utc, { weekday: 'short', month: 'short', day: 'numeric' });
  const dated = timeFormat(utc, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const year = timeFormat(utc, { year: 'numeric' });
  const today = dated(now);
  const yesterday = dated(now - 86_400_000);
  return (value) => {
    const date = dated(value);
    return date === today
      ? 'Today'
      : date === yesterday
        ? 'Yesterday'
        : year(value) === year(now)
          ? day(value)
          : date;
  };
};

/** A moment to the second in the reader's zone, for a title's tooltip where the setting isn't read. */
export const fmtDateTime = (iso: string | number): string => momentFormat(false)(iso);

/** A deployment's or a session's id as the console shows it: its last 8 characters. */
export const shortId = (id: string | undefined): string => (id ? id.slice(-8) : '—');

/**
 * A trace id as the console shows it: its first 8 characters, where W3C puts its random part.
 * Anything that isn't a long hex id (a mistyped link) is shown whole, so "nope-trace" isn't cut
 * to "nope-tra".
 */
export const shortTraceId = (id: string): string => (/^[0-9a-f]{16,}$/i.test(id) ? id.slice(0, 8) : id);

/** Whoever a session was: the app's hashed user id, or one browser, by its session. */
export const visitorName = (sid: string, user?: string): string =>
  user === undefined ? `Visitor ${sid.slice(0, 4)}` : `User ${user.slice(0, 8)}`;

/** A span of time the way a person says it: 45s, 1m 20s, 2h 5m. */
export function fmtSpan(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

/** The same for a column of them, which reads down in line: 45s, 1m 05s, 2h 00m. */
export function fmtSpanPadded(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** What a figure, a chip or a badge says about its subject: good, worth a look, bad, news, or nothing. */
export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'muted';

/**
 * A moment in a record of things done (a deployment, a flag's change, "set 6h ago by demo"): the
 * last day's by how long ago, an earlier one by its date and minute. Made once per view.
 */
export const agoFormat = (utc: boolean): ((iso: string) => string) => {
  const full = momentFormat(utc, 'minute');
  return (iso) => (Date.now() - Date.parse(iso) < 86_400_000 ? relTime(iso) : full(iso));
};

/** Names in a sentence: "routes", "routes and jobs", "routes, jobs and events". */
export const inSentence = (names: ReadonlyArray<string>): string =>
  names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
