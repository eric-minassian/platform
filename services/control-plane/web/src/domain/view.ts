/**
 * An explorer view's pure parts: which bucket size its queries share, the
 * query the series endpoint takes, and the lines a set of answers draws
 * (queries' series and expressions evaluated per bucket).
 */
import {
  autoQueryResolution,
  type MetricsView,
  MIN_BUCKET_REQUESTS,
  type NamedSeriesQuery,
  percentileMinRequests,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  RESOLUTION_TTL_DAYS,
  type SeriesQuery,
  type SeriesResponse,
} from '@ericminassian/platform-core';
import { evalExpr, ExprError, exprRefs, parseExpr } from './expr.ts';
import { colorSlots, dotsOnly, linesOf, type ResolvedLine, STEADY_REQUESTS } from './series.ts';
import { DEFAULT_RANGE, rangeMs, resolveWindow, type TimeSearch } from './time.ts';

const MINUTE_HORIZON_MS = RESOLUTION_TTL_DAYS['1m'] * 86_400_000;

/**
 * Buckets a chart of the window draws at most. Every chart of a range takes
 * the same ones, bars or lines, on the Overview or in Metrics, wide or
 * narrow (30 minutes for 24 hours, 3 hours for a week): a series peaks at
 * the same value wherever it's drawn, charts of one page share their reads,
 * and the narrowest chart's bars are still about 5px wide.
 */
export const CHART_BUCKETS = 60;

/**
 * The resolution every query of a view asks for, so their buckets line up
 * for expressions: `CHART_BUCKETS`, or `maxPoints` for a smaller chart (a
 * table's sparklines).
 */
export function viewResolution(
  time: TimeSearch,
  now = Date.now(),
  maxPoints = CHART_BUCKETS,
): QueryResolution {
  const w = resolveWindow(time, now);
  return autoQueryResolution(w.from, w.to, now, MINUTE_HORIZON_MS, maxPoints);
}

/** A query without the view-only fields, as the series endpoint takes it. */
export function plainQuery(q: NamedSeriesQuery): SeriesQuery {
  return {
    metric: q.metric,
    stat: q.stat,
    ...(q.filter ? { filter: q.filter } : {}),
    ...(q.groupBy ? { groupBy: q.groupBy } : {}),
    ...(q.stage ? { stage: q.stage } : {}),
  };
}

export interface ResolvedView {
  readonly timestamps: readonly number[];
  readonly stepMs: number;
  readonly lines: readonly ResolvedLine[];
  readonly histogram?: { readonly query: NamedSeriesQuery; readonly response: SeriesResponse } | undefined;
  readonly notes: readonly string[];
  readonly errors: readonly string[];
}

/**
 * Lines for the view's visible queries and expressions, aligned on the first
 * answer's buckets. `now` is the window's end: the bucket it falls in is
 * still counting, so its few requests so far aren't worth a note.
 */
export function resolveView(
  view: MetricsView,
  responses: readonly SeriesResponse[],
  now = Number.POSITIVE_INFINITY,
): ResolvedView {
  const first = responses[0];
  const timestamps = first ? first.timestamps.map((t) => Date.parse(t)) : [];
  const stepMs = first ? QUERY_RESOLUTION_MS[first.res] : 60_000;
  const nextSlot = colorSlots();
  const lines: ResolvedLine[] = [];
  const byId = new Map<string, ResolvedLine[]>();
  const notes = new Set<string>();
  const errors: string[] = [];
  const shown: Array<{ query: NamedSeriesQuery; lines: readonly ResolvedLine[] }> = [];
  let histogram: ResolvedView['histogram'];
  view.queries.forEach((q, i) => {
    const response = responses[i];
    if (!response) return;
    if (response.note) notes.add(response.note);
    if (q.stat === 'histogram' && response.histogram && !histogram) histogram = { query: q, response };
    // Answers of other lengths (a coarser fallback) are aligned by timestamp.
    const index = new Map(response.timestamps.map((t, j) => [Date.parse(t), j]));
    const aligned = (values: ReadonlyArray<number | null>) =>
      timestamps.map((t) => {
        const j = index.get(t);
        return j === undefined ? null : (values[j] ?? null);
      });
    const qLines = linesOf(q, response, nextSlot).map((l) => ({
      ...l,
      values: aligned(l.values),
      samples: l.samples && aligned(l.samples),
    }));
    byId.set(q.id, qLines);
    if (!q.hidden && q.stat !== 'histogram') {
      lines.push(...qLines);
      shown.push({ query: q, lines: qLines });
    }
  });
  // The bucket still counting is left out of what the notes say about the rest.
  const over = timestamps.filter((t) => t + stepMs <= now).length;
  const settled = shown.map(({ query, lines: ls }) => ({
    query,
    lines: ls.map((l) => ({
      ...l,
      values: l.values.slice(0, over),
      samples: l.samples?.slice(0, over),
    })),
  }));
  for (const note of sampledNotes(settled, view.chart === 'line' || view.chart === 'area')) notes.add(note);
  for (const e of view.expressions ?? []) {
    try {
      const expr = parseExpr(e.expr);
      const refs = [...exprRefs(expr)];
      const missing = refs.filter((r) => !byId.has(r));
      if (missing.length)
        throw new ExprError(
          `${missing.join(', ')} ${missing.length > 1 ? "aren't queries" : "isn't a query"}`,
        );
      // A grouped query stands for the sum of its groups.
      const units = new Set(refs.map((r) => byId.get(r)![0]?.unit).filter(Boolean));
      const values = timestamps.map((_, t) => {
        const scope = new Map<string, number | null>();
        for (const r of refs) {
          const parts = byId.get(r)!.map((l) => l.values[t] ?? null);
          const present = parts.filter((v): v is number => v !== null);
          scope.set(r, present.length ? present.reduce((a, b) => a + b, 0) : null);
        }
        return evalExpr(expr, scope);
      });
      if (!e.hidden) {
        lines.push({
          id: e.id,
          label: e.label ?? e.expr,
          // An expression's unit is its inputs' when they share one; a ratio of counts is a plain number.
          unit: units.size === 1 && !/[*/]/.test(e.expr) ? [...units][0]! : 'count',
          color: nextSlot(),
          values,
        });
      }
    } catch (error) {
      errors.push(`${e.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { timestamps, stepMs, lines, histogram, notes: [...notes], errors };
}

/**
 * What sampled queries' lines leave out or draw apart, for the chart's
 * notes: buckets on too few requests for a steady line are dots
 * (`STEADY_REQUESTS`), every bucket when most are (`dotsOnly`), and a p99 is
 * drawn only where a bucket has the requests for one.
 */
function sampledNotes(
  shown: ReadonlyArray<{ query: NamedSeriesQuery; lines: readonly ResolvedLine[] }>,
  /** Whether the chart joins values (a line or an area), so that a lone one is a dot. */
  joins: boolean,
): string[] {
  const few = (n: number | null | undefined, below: number) =>
    n !== null && n !== undefined && n > 0 && n < below;
  const sampled = shown.flatMap(({ lines }) =>
    lines.filter((l) => l.samples && l.values.some((v) => v !== null)),
  );
  const allDots = joins && sampled.length > 0 && sampled.every((l) => dotsOnly(l.samples));
  const someDots =
    joins && sampled.some((l) => l.values.some((v, i) => v !== null && few(l.samples?.[i], STEADY_REQUESTS)));
  // Percentiles that need more than any estimate (a p99), left out of buckets with fewer.
  const dropped = shown.flatMap(({ query, lines }) => {
    const p = /^p(\d+)$/.exec(query.stat)?.[1];
    const needs = p === undefined ? 0 : percentileMinRequests(Number(p));
    return needs > MIN_BUCKET_REQUESTS &&
      lines.some((l) => l.values.some((v, i) => v === null && few(l.samples?.[i], needs)))
      ? [{ name: `p${p}`, needs }]
      : [];
  });
  const names = [...new Set(dropped.map((d) => d.name))].join(' and ');
  return [
    ...(allDots
      ? ['too few requests for a line: each bucket is a dot']
      : someDots
        ? [`dots: buckets under ${STEADY_REQUESTS} requests`]
        : []),
    ...(dropped.length
      ? [`${names} only in buckets with ${Math.max(...dropped.map((d) => d.needs))}+ requests`]
      : []),
  ];
}

/** The window a chart draws: a fixed one as it is, a moving one ending when its answer was read. */
export const drawnWindow = (time: TimeSearch, at: number): { readonly from: number; readonly to: number } =>
  time.from !== undefined && time.to !== undefined
    ? { from: time.from, to: time.to }
    : { from: at - (rangeMs(time.range ?? DEFAULT_RANGE) ?? 86_400_000), to: at };

/**
 * The bucket size every query of a view asks for. A moving window's depends on its span alone, so
 * it needs no clock; a fixed one's is measured from its end.
 */
export const resolutionOf = (time: TimeSearch, maxPoints?: number): QueryResolution =>
  viewResolution(time, time.to ?? 0, maxPoints);
