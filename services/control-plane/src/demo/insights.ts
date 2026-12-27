/**
 * The demo's answers to a member's Logs Insights query: `stats` over the stage's requests or, for a
 * query that filters to jobs, over its runs, grouped, binned, named and sorted as the query says;
 * and any other query's lines.
 */
import {
  type InsightsResponse,
  type LogFilters,
  type LogLine,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
} from '@ericminassian/platform-core';
import { bucketTraffic, type DemoApp, type DemoRoute, type MinuteRoute, pct, sumMinutes } from './data.ts';
import { jobTraceSummaries } from './jobs.ts';
import { buckets, type Window } from './observe.ts';

const iso = (ms: number) => new Date(ms).toISOString();

/** A column the query asks for: what it computes, and what it's called. */
interface Column {
  readonly expr: string;
  readonly name: string;
}

/** `a, pct(dur, 95) as p95` as columns: a comma inside brackets doesn't split. */
const columnsOf = (list: string): ReadonlyArray<Column> =>
  (list.match(/(?:[^,(]|\([^()]*(?:\([^()]*\)[^()]*)*\))+/g) ?? []).map((part) => {
    const [, expr, name] = /^\s*(.+?)(?:\s+as\s+(\w+))?\s*$/s.exec(part) ?? [];
    return { expr: expr ?? part.trim(), name: name ?? expr ?? part.trim() };
  });

const DAY = 86_400_000;
const BINS: Record<string, number> = { m: 60_000, h: 3_600_000, d: DAY };

/** What a field splits a group's requests into, and the classes it counts as each. */
const PARTS = {
  status: [
    { value: '200', counts: ['s2xx'] },
    { value: '304', counts: ['s3xx'] },
    { value: '404', counts: ['s4xx'] },
    { value: '500', counts: ['s5xx'] },
  ],
  level: [
    { value: 'info', counts: ['s2xx', 's3xx', 's4xx'] },
    { value: 'error', counts: ['s5xx'] },
  ],
} as const;
const isPart = (expr: string): expr is keyof typeof PARTS => expr in PARTS;

/** What one group's requests answer for a column. */
const ofRequests = (expr: string, m: MinuteRoute): string => {
  const quantile = /^pct\(dur, *(\d+)\)$/.exec(expr);
  if (quantile !== null) return String(pct(m.hist, Number(quantile[1])) ?? '');
  if (/status/.test(expr)) return String(m.s5xx);
  return String(m.req);
};

const timestamp = (t: number) => iso(t).replace('T', ' ').slice(0, 23);

/** The rows as `sort a desc, b desc` and `limit n` leave them. */
const arranged = (
  query: string,
  columns: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>,
) => {
  const by = (/\|\s*sort\s+([^|]+)/i.exec(query)?.[1] ?? '')
    .split(',')
    .map((part) => /^\s*(.+?)(?:\s+(asc|desc))?\s*$/i.exec(part))
    .flatMap((m) => {
      const at = m === null ? -1 : columns.indexOf(m[1]!);
      return at < 0 ? [] : [{ at, sign: m![2]?.toLowerCase() === 'desc' ? -1 : 1 }];
    });
  const limit = Number(/\|\s*limit\s+(\d+)/i.exec(query)?.[1] ?? 1_000);
  return rows
    .toSorted((x, y) => {
      for (const { at, sign } of by) {
        const [a, b] = [x[at]!, y[at]!];
        const order =
          a !== '' && b !== '' && Number.isFinite(Number(a) - Number(b))
            ? Number(a) - Number(b)
            : a.localeCompare(b);
        if (order !== 0) return order * sign;
      }
      return 0;
    })
    .slice(0, limit);
};

const requestStats = (
  app: DemoApp,
  stage: string,
  w: Window,
  now: number,
  asked: ReadonlyArray<Column>,
  by: ReadonlyArray<Column>,
) => {
  const bin = by.map((c) => /^bin\((\d+)([mhd])\)$/.exec(c.expr)).find((m) => m !== null);
  const step = bin === undefined ? undefined : Number(bin[1]) * BINS[bin[2]!]!;
  // A bin's traffic is summed from the finest buckets the demo makes that fill it.
  const res: QueryResolution =
    step === undefined
      ? w.to - w.from <= 14 * DAY
        ? '1h'
        : '1d'
      : step < 3_600_000
        ? '5m'
        : step < DAY
          ? '1h'
          : '1d';
  const split = by.map((c) => c.expr).filter((expr) => expr === 'route' || expr === 'method');
  const byKey = new Map<string, Array<DemoRoute>>();
  for (const r of app.routes) {
    const key = split.map((expr) => r[expr]).join(' ');
    byKey.set(key, [...(byKey.get(key) ?? []), r]);
  }
  const groups = [...byKey.values()];
  // A status is a group's requests of its class, all by the code the demo's lines have for it.
  const part = by.map((c) => c.expr).find(isPart);
  const parts = part === undefined ? [undefined] : PARTS[part];
  const starts = buckets(w, res).filter((t) => t < now);
  const bins = new Map<number, Array<number>>();
  for (const t of starts) {
    const key = step === undefined ? w.from : Math.floor(t / step) * step;
    bins.set(key, [...(bins.get(key) ?? []), t]);
  }
  return [...bins].flatMap(([at, inside]) =>
    groups.flatMap((routes) => {
      const m = sumMinutes(inside.map((t) => bucketTraffic(app, routes, t, QUERY_RESOLUTION_MS[res], stage)));
      return parts.flatMap((each) => {
        const of =
          each === undefined ? m : { ...m, req: each.counts.reduce((n, counted) => n + m[counted], 0) };
        if (of.req === 0) return [];
        const key = (c: Column) =>
          c.expr === 'route' || c.expr === 'method'
            ? routes[0]![c.expr]
            : c.expr === part
              ? (each?.value ?? '')
              : c.expr.startsWith('bin(')
                ? timestamp(at)
                : '';
        return [[...by.map(key), ...asked.map((c) => ofRequests(c.expr, of))]];
      });
    }),
  );
};

const jobStats = (
  app: DemoApp,
  stage: string,
  w: Window,
  query: string,
  asked: ReadonlyArray<Column>,
  by: ReadonlyArray<Column>,
) => {
  const runs = jobTraceSummaries(
    app,
    stage,
    w,
    {
      f: { kind: 'job', ...(/status\s*=\s*"error"/.test(query) ? { outcome: 'error' as const } : {}) },
      terms: [],
    },
    10_000,
    [],
  );
  const groups = new Map<string, Array<(typeof runs)[number]>>();
  for (const run of runs) groups.set(run.name, [...(groups.get(run.name) ?? []), run]);
  return [...groups].map(([name, of]) => {
    const [kind = '', job = ''] = name.split(' ');
    const newest = of.toSorted((a, b) => b.ts.localeCompare(a.ts))[0]!;
    return [
      ...by.map((c) => (c.expr === 'kind' ? kind : c.expr === 'name' ? job : name)),
      ...asked.map((c) => (c.expr === 'latest(said)' ? (newest.said ?? '') : String(of.length))),
    ];
  });
};

export const insightsAnswer = (
  app: DemoApp,
  stage: string,
  query: string,
  w: Window,
  now: number,
  linesOf: (o: { readonly limit: number; readonly f?: LogFilters }) => ReadonlyArray<LogLine>,
): InsightsResponse => {
  const [, stats, grouped] = /\bstats\s+([^|]+?)(?:\s+by\s+([^|]+))?\s*(?:\||$)/i.exec(query) ?? [];
  if (stats === undefined) {
    const limit = Number(/\|\s*limit\s+(\d+)/i.exec(query)?.[1] ?? 100);
    const lines = linesOf({
      limit: Math.min(limit, 1_000),
      ...(/level\s*=\s*"error"/.test(query) ? { f: { levels: ['error' as const] } } : {}),
    });
    return {
      columns: ['@timestamp', '@logStream', '@message'],
      rows: lines.map((l) => [timestamp(Date.parse(l.ts)), l.stream, l.message]),
      recordsMatched: lines.length,
      recordsScanned: 5_400,
      bytesScanned: 1_830_000,
    };
  }
  const asked = columnsOf(stats);
  const by = grouped === undefined ? [] : columnsOf(grouped);
  const columns = [...by, ...asked].map((c) => c.name);
  const jobs = /\bt\s*=\s*"job"/.test(query);
  const rows = jobs ? jobStats(app, stage, w, query, asked, by) : requestStats(app, stage, w, now, asked, by);
  const all = sumMinutes(
    buckets(w, '1h').map((t) => bucketTraffic(app, app.routes, t, QUERY_RESOLUTION_MS['1h'], stage)),
  );
  // A request writes a few lines, near 220 bytes each.
  const recordsScanned = all.req * 4;
  return {
    columns,
    rows: arranged(query, columns, rows),
    recordsMatched: jobs ? rows.length : all.req,
    recordsScanned,
    bytesScanned: recordsScanned * 220,
  };
};
