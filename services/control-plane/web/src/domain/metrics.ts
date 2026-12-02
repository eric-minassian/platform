/**
 * The Metrics explorer's own rules: the view a bare link opens, the `plat
 * metrics` command that answers a query, and how a bucket size reads.
 */
import type { MetricsView, NamedSeriesQuery } from '@ericminassian/platform-core';

/** What the explorer shows without a `view` in its URL: requests by status class. */
export const DEFAULT_VIEW: MetricsView = {
  kind: 'metrics',
  queries: [{ id: 'a', metric: 'requests', stat: 'count', groupBy: 'status' }],
  chart: 'bar',
};

const shellQuote = (s: string) => (/^[\w:./@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** The `plat metrics` command that answers the same query. */
export function cliCommand(
  app: string,
  stage: string,
  q: NamedSeriesQuery,
  range: string | undefined,
): string {
  const f = q.filter ?? {};
  const filters = [
    ...(f.routes ?? []).map((v) => `route=${v}`),
    ...(f.status ?? []).map((v) => `status=${v}`),
    ...(f.jobs ?? []).map((v) => `job=${v}`),
    ...(f.names ?? []).map((v) => `name=${v}`),
    ...(f.outcome ? [`outcome=${f.outcome}`] : []),
    ...(f.measure ? [`measure=${f.measure}`] : []),
    ...(f.vital ? [`vital=${f.vital}`] : []),
  ];
  return [
    'plat metrics',
    '--app',
    app,
    ...(stage !== 'prod' || q.stage ? ['--stage', q.stage ?? stage] : []),
    '--metric',
    q.metric,
    '--stat',
    q.stat,
    ...filters.flatMap((v) => ['--filter', shellQuote(v)]),
    ...(q.groupBy ? ['--by', q.groupBy] : []),
    ...(range ? ['--since', range] : []),
    '--json',
  ].join(' ');
}

/** A bucket size as the explorer names it: "5-minute buckets", "Hourly buckets". */
export function bucketLabel(ms: number): string {
  if (ms < 3_600_000) return `${ms / 60_000}-minute buckets`;
  if (ms === 3_600_000) return 'Hourly buckets';
  if (ms < 86_400_000) return `${ms / 3_600_000}-hour buckets`;
  return 'Daily buckets';
}

/** Sentence case for a query's description, leaving a statistic's own case ("p75 LCP", not "P75 LCP"). */
export const sentenceCase = (text: string): string =>
  /^p\d/.test(text) ? text : text.charAt(0).toUpperCase() + text.slice(1);
