import type { InsightsResponse } from '@ericminassian/platform-core';
import { CATEGORICAL, shadeOf, STATUS_COLORS } from './series.ts';

/** The queries offered to start from. They read the fields the platform's own lines have. */
export const TEMPLATES = [
  {
    name: '5xx and p95 by route',
    chart: false,
    // `status / 500` rounds down to 1 for a 5xx and to 0 for the rest.
    query: `filter t = "req"
| stats count(*) as requests,
        sum(floor(status / 500)) as errors,
        pct(dur, 95) as p95 by method, route
| sort errors desc, requests desc`,
  },
  {
    name: 'Failed runs by job',
    chart: false,
    query: `filter t = "job" and status = "error"
| stats count(*) as failures,
        latest(said) as last_error by kind, name
| sort failures desc`,
  },
  {
    name: 'p95 by route, every 30 minutes',
    chart: true,
    query: `filter t = "req"
| stats pct(dur, 95) as p95 by bin(30m), route`,
  },
] as const;

/** What an answer's column holds: a figure (of ms, where the query computes it from a duration), or text. */
export type ColumnKind = 'count' | 'ms' | 'text';

/** The fields of the platform's lines that are durations, in ms. */
const MS_FIELD = String.raw`(?:dur|ms|start|initMs|lcp|inp|fcp|ttfb)`;

export const columnKinds = (query: string, r: InsightsResponse): ReadonlyArray<ColumnKind> => {
  const ms = new RegExp(String.raw`^(?:pct|avg|min|max|median|stddev)\(\s*${MS_FIELD}\s*[,)]`, 'i');
  const named = new Set(
    [...query.matchAll(/((?:\w+)\([^|]*?\))\s+as\s+(\w+)/gi)]
      .filter(([, expr]) => ms.test(expr!.slice(expr!.search(/\b(pct|avg|min|max|median|stddev)\(/i))))
      .map(([, , name]) => name!),
  );
  return r.columns.map((column, i) => {
    const figures = r.rows.some((row) => row[i] !== null && row[i] !== '');
    if (!figures || r.rows.some((row) => row[i] !== null && !Number.isFinite(Number(row[i] || Number.NaN))))
      return 'text';
    return named.has(column) || ms.test(column) || new RegExp(`^${MS_FIELD}$`).test(column) ? 'ms' : 'count';
  });
};

/** The `plat logs` command that runs the same query, over a window that ends now. */
export const insightsCommand = (
  app: string,
  stage: string,
  query: string,
  range: string | undefined,
): string =>
  [
    'plat logs',
    `--app ${app}`,
    ...(stage === 'prod' ? [] : [`--stage ${stage}`]),
    ...(range === undefined ? [] : [`--since ${range}`]),
    `--insights '${query.replaceAll("'", String.raw`'\''`)}'`,
  ].join(' ');

export interface InsightsChart {
  readonly timestamps: number[];
  readonly stepMs: number;
  readonly series: Array<{ key: string; label: string; color: string; values: Array<number | null> }>;
}

/** The columns a query's `stats … by` groups by: a status is one, though it reads as a figure. */
const groupedBy = (query: string): ReadonlySet<string> => {
  const list = [...query.matchAll(/\bstats\s[^|]*?\sby\s+([^|]+)/gi)].at(-1)?.[1] ?? '';
  return new Set(
    (list.match(/(?:[^,(]|\([^()]*\))+/g) ?? []).map((part) => part.replace(/^.*\sas\s+/is, '').trim()),
  );
};

const isHttpStatus = (status: string) => /^[1-5]\d\d$/.test(status);

/**
 * What a status means, in the colours of the requests by status: `404` as a 4xx, a job's `error` as a
 * failure.
 */
const statusColor = (status: string): string | undefined =>
  STATUS_COLORS[isHttpStatus(status) ? `${status[0]}xx` : status];

/**
 * A `stats … by bin(…)` result as chart series: the bin column is time, the first figure it works
 * out the value, and what else it groups by splits it into series.
 */
export function chartOf(query: string, r: InsightsResponse): InsightsChart | undefined {
  const binCol = r.columns.findIndex((c) => /^bin\(/i.test(c));
  if (binCol < 0 || r.rows.length === 0) return undefined;
  const by = groupedBy(query);
  const valueCol = r.columns.findIndex(
    (c, i) =>
      i !== binCol && !by.has(c) && r.rows.every((row) => row[i] === null || Number.isFinite(Number(row[i]))),
  );
  if (valueCol < 0) return undefined;
  const groupCols = r.columns.flatMap((c, i) => (i !== binCol && by.has(c) ? [i] : []));
  const parse = (s: string | null) => Date.parse(`${(s ?? '').replace(' ', 'T')}Z`);
  const times = [
    ...new Set(r.rows.map((row) => parse(row[binCol] ?? null)).filter(Number.isFinite)),
  ].toSorted((a, b) => a - b);
  if (times.length === 0) return undefined;
  const stepMs = times.length > 1 ? Math.min(...times.slice(1).map((t, i) => t - times[i]!)) : 60_000;
  const index = new Map(times.map((t, i) => [t, i]));
  const byGroup = new Map<string, Array<number | null>>();
  for (const row of r.rows) {
    const key =
      groupCols.length === 0 ? r.columns[valueCol]! : groupCols.map((i) => row[i] ?? '(none)').join(' ');
    const values = byGroup.get(key) ?? times.map(() => null);
    const i = index.get(parse(row[binCol] ?? null));
    if (i !== undefined) values[i] = Number(row[valueCol]);
    byGroup.set(key, values);
  }
  const byStatus = groupCols.length === 1 && r.columns[groupCols[0]!] === 'status';
  const alike = new Map<string, number>();
  const groups = [...byGroup.entries()].slice(0, CATEGORICAL.length);
  // HTTP statuses stand in their own order, a class together; anything else as the result has it.
  if (byStatus && groups.every(([key]) => isHttpStatus(key)))
    groups.sort(([a], [b]) => Number(a) - Number(b));
  const series = groups.map(([key, values], i) => {
    const meant = byStatus ? statusColor(key) : undefined;
    if (meant === undefined) return { key, label: key, color: CATEGORICAL[i]!, values };
    // The statuses of a class are shades of its colour: 500 and 503 are both red, and apart.
    const nth = alike.get(meant) ?? 0;
    alike.set(meant, nth + 1);
    return { key, label: key, color: shadeOf(meant, nth), values };
  });
  return { timestamps: times, stepMs, series };
}
