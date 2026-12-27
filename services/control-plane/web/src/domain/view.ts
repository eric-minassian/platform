/**
 * An explorer view's pure parts: which bucket size its queries share, the
 * query the series endpoint takes, and the lines a set of answers draws
 * (queries' series and expressions evaluated per bucket).
 */
import {
  autoQueryResolution,
  autoResolution,
  countedRange,
  type MetricsView,
  MIN_BUCKET_REQUESTS,
  type NamedSeriesQuery,
  percentileMinRequests,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  RESOLUTION_TTL_DAYS,
  storedHorizonMs,
  type SeriesQuery,
  type SeriesResponse,
} from '@ericminassian/platform-core';
import { Equal } from 'effect';
import { evalExpr, ExprError, exprRefs, parseExpr } from './expr.ts';
import { CATEGORICAL, colorSlots, dotsOnly, linesOf, type ResolvedLine, STEADY_REQUESTS } from './series.ts';
import { DEFAULT_RANGE, describeTime, rangeMs, resolveWindow, type TimeSearch } from './time.ts';

const MINUTE_HORIZON_MS = storedHorizonMs('1m');

/**
 * Buckets a chart of the window draws at most. Every chart of a range takes
 * the same ones, bars or lines, on the Overview or in Metrics, wide or
 * narrow (30 minutes for 24 hours, 3 hours for a week): a series peaks at
 * the same value wherever it's drawn, charts of one page share their reads,
 * and the narrowest chart's bars are still about 5px wide. One under a rule on a count is the
 * exception (`countedResolution`).
 */
export const CHART_BUCKETS = 60;

/** The fewest and most of a rule's windows that make a chart: a day of 15 minutes is 96. */
const COUNTED_BUCKETS = { least: 12, most: 100 };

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

/**
 * The buckets a chart is read in under a rule on a count, whose threshold is only true of bars as
 * long as its window: "3 in 15 min" says nothing about half an hour's. Undefined where the range
 * makes too few or too many of them, and then the threshold isn't drawn.
 */
export function countedResolution(window: QueryResolution, time: TimeSearch): QueryResolution | undefined {
  const now = Date.now();
  const { from, to } = resolveWindow(time, now);
  const buckets = (to - from) / QUERY_RESOLUTION_MS[window];
  const kept = window === '1h' || from >= now - MINUTE_HORIZON_MS;
  return kept && buckets >= COUNTED_BUCKETS.least && buckets <= COUNTED_BUCKETS.most ? window : undefined;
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

/**
 * The answer each of a view's queries has. The answer held while a changed view's own is read is to
 * other queries: those of them it still asks keep theirs, and a new one has none.
 */
export function responsesTo(
  view: MetricsView,
  read: {
    readonly queries: readonly SeriesQuery[];
    readonly responses: readonly SeriesResponse[];
  },
): ReadonlyArray<SeriesResponse | undefined> {
  return view.queries.map((q) => {
    const asked = plainQuery(q);
    return read.responses[read.queries.findIndex((query) => Equal.equals(query, asked))];
  });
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
 * answer's buckets; one without an answer yet has none. `now` is the window's end: the bucket it falls in is
 * still counting, so its few requests so far aren't worth a note.
 */
export function resolveView(
  view: MetricsView,
  responses: ReadonlyArray<SeriesResponse | undefined>,
  now = Number.POSITIVE_INFINITY,
): ResolvedView {
  const first = responses.find((response) => response !== undefined);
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
      const missing = refs.filter((r) => !view.queries.some((q) => q.id === r));
      if (missing.length)
        throw new ExprError(
          `${missing.join(', ')} ${missing.length > 1 ? 'aren’t queries' : 'isn’t a query'}`,
        );
      if (refs.some((r) => !byId.has(r))) continue;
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
  // Two queries split alike have lines of one name: each says which query it's of.
  const names = new Map<string, number>();
  for (const { label } of lines) names.set(label, (names.get(label) ?? 0) + 1);
  const named = lines.map((line) =>
    names.get(line.label) === 1 ? line : { ...line, label: `${line.label} (${line.id.split(':')[0]})` },
  );
  const [only] = lines;
  const grey = view.chart === 'bar' ? 'var(--data)' : 'var(--data-strong)';
  return {
    timestamps,
    stepMs,
    // A series alone needs no hue to be told from another: it's a volume or a level, in the data's grey.
    lines:
      only !== undefined && lines.length === 1 && view.queries.every((q) => q.groupBy === undefined)
        ? [{ ...only, color: CATEGORICAL.some((c) => c === only.color) ? grey : only.color }]
        : named,
    histogram,
    notes: [...notes],
    errors,
  };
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
      ? ['too few requests for a line']
      : someDots
        ? [`dots: under ${STEADY_REQUESTS} requests`]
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
 * What the counts of an old window cover: the whole hours or days it touches, once its finer rows have
 * expired. Undefined while they're kept, or where it starts and ends on those.
 */
export const widened = (
  window: { readonly from: number; readonly to: number },
  now: number,
): ReturnType<typeof countedRange> | undefined => {
  const counted = countedRange(window, now);
  const minute = QUERY_RESOLUTION_MS['1m'];
  return counted.res === autoResolution(window.from, window.to) ||
    (window.from - counted.from < minute && counted.to - window.to < minute)
    ? undefined
    : counted;
};

/** `widened` in words, for beside the counts. */
export const widenedWords = (
  window: { readonly from: number; readonly to: number },
  now: number,
  utc: boolean,
): string | undefined => {
  const counted = widened(window, now);
  if (counted === undefined) return undefined;
  const [kept, days, unit] =
    counted.res === '1h'
      ? ['Minute', RESOLUTION_TTL_DAYS['1m'], 'hours']
      : ['Hourly', RESOLUTION_TTL_DAYS['1h'], 'days'];
  return `${kept} data is kept for ${days} days, so this counts whole ${unit}: ${describeTime(counted, utc)}.`;
};

/**
 * The bucket size every query of a view asks for. A moving window's depends on its span alone, so
 * it needs no clock; a fixed one's is measured from its end.
 */
export const resolutionOf = (time: TimeSearch, maxPoints?: number): QueryResolution =>
  viewResolution(time, time.to ?? 0, maxPoints);
