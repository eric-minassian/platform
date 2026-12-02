export const fmtNum = (n: number | null | undefined): string =>
  n === null || n === undefined
    ? '—'
    : Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);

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
 * 99.95% and 99.5% differ.
 */
export const fmtPct = (n: number | null | undefined, digits?: number): string => {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  if (n === 0) return '0%';
  const pct = n * 100;
  if (digits !== undefined) return `${pct.toFixed(digits)}%`;
  const abs = Math.abs(pct);
  // A trailing ".0" stays ("4.0%"), so a column of shares under 10% keeps one precision.
  return `${abs < 1 ? pct.toPrecision(2) : abs < 10 ? pct.toFixed(1) : pct.toFixed(0)}%`;
};

/**
 * The decimals for a column of shares, so its figures line up: those `fmtPct` gives its smallest
 * non-zero share (2 under 1%, 1 under 10%, else 0). Zero still reads `0%`.
 */
export function pctDigits(shares: readonly number[]): number {
  const smallest = Math.min(...shares.filter((n) => n > 0).map((n) => n * 100));
  return smallest < 1 ? 2 : smallest < 10 ? 1 : 0;
}

export const fmtUsd = (n: number | null | undefined): string =>
  n === null || n === undefined ? '—' : `$${n < 10 ? n.toFixed(2) : n.toFixed(0)}`;

/** A monthly estimate, which for a quiet server can be a fraction of a cent. */
export const fmtUsdEstimate = (n: number): string => (n > 0 && n < 0.01 ? '< $0.01' : fmtUsd(n));

/** Always to the cent: for estimates shown as parts and their sum, which must visibly add up. */
export const fmtUsdCents = (n: number): string => `$${n.toFixed(2)}`;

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

/** A moment with its date, on the console's 24-hour clock (`lib/time.ts`). */
export const fmtDateTime = (iso: string | number): string =>
  new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

export const shortId = (id: string | undefined): string => (id ? id.slice(-8) : '—');

/** A span of time the way a person says it: 45s, 1m 20s, 2h 5m. */
export function fmtSpan(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

export function duration(start?: string, end?: string): string {
  if (!start || !end) return '—';
  return fmtMs(Date.parse(end) - Date.parse(start));
}

/** What a figure, a chip or a badge says about its subject: good, worth a look, bad, news, or nothing. */
export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'muted';
