/**
 * The metrics board's own rules: the figure a chart leads with, the alert rule that watches it and
 * the rule it could start, what it draws when two deployments are compared, and how the saved list
 * of charts changes as they're added and arranged.
 */
import {
  type AlertRule,
  BOARD_MAX_CHARTS,
  type BoardChart,
  checkSeriesQuery,
  describeQuery,
  type MetricsView,
  type NamedSeriesQuery,
  type SeriesFilter,
  type SeriesGroupBy,
  type SeriesMetric,
  type SeriesQuery,
} from '@ericminassian/platform-core';
import { fmtCount, fmtNum } from './format.ts';
import type { DeployPair } from './markers.ts';
import { sentenceCase } from './metrics.ts';
import { bytesIn, formatterFor, isAdditive, type ResolvedLine } from './series.ts';
import { plainQuery, type ResolvedView } from './view.ts';

const shownQueries = (view: MetricsView) => view.queries.filter((q) => !q.hidden);
const shownExpressions = (view: MetricsView) => (view.expressions ?? []).filter((e) => !e.hidden);

/** What a chart is called while nobody has named it: its one series, else each of its lines. */
export function chartTitle(view: MetricsView): string {
  const names = [
    // An expression by its text keeps its letters as they are: `a / b`.
    ...shownExpressions(view).map((e) => (e.label === undefined ? e.expr : sentenceCase(e.label))),
    ...shownQueries(view).map((q, i) => {
      const name = q.label ?? describeQuery(q);
      return i === 0 && shownExpressions(view).length === 0 ? sentenceCase(name) : name;
    }),
  ];
  return (names.length <= 2 ? names.join(' and ') : `${names[0]} and ${names.length - 1} more`).slice(0, 80);
}

/** The identifiers a view's queries keep to, as its title writes them: a job by its name alone. */
export const namesOf = (view: MetricsView): ReadonlyArray<string> =>
  view.queries.flatMap(({ filter }) => [
    ...(filter?.names ?? []),
    ...(filter?.routes ?? []),
    ...(filter?.jobs ?? []).map((job) => job.slice(job.indexOf(':') + 1)),
  ]);

/** Words split at the names among them, each a word of its own: "Sum of " and "items_indexed". */
export function namedParts(
  text: string,
  names: ReadonlyArray<string>,
): ReadonlyArray<{ readonly text: string; readonly name: boolean }> {
  const listed = [...new Set(names)]
    .filter((name) => name !== '')
    // The longest first, so `items` isn't found in `items_indexed`.
    .toSorted((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`));
  if (listed.length === 0) return [{ text, name: false }];
  return text
    .split(new RegExp(String.raw`(?<![\w-])(${listed.join('|')})(?![\w-])`))
    .flatMap((part, i) => (part === '' ? [] : [{ text: part, name: i % 2 === 1 }]));
}

/** A chart's queries as one line of text, under the editor: `p95(latency) by route`. */
export function queryText(view: MetricsView): string {
  const one = (q: NamedSeriesQuery) => {
    const f = q.filter ?? {};
    const picked = [
      ...(f.names ?? []),
      ...(f.routes ?? []),
      ...(f.jobs ?? []),
      ...(f.status ?? []),
      ...[f.outcome, f.measure, f.vital].filter((v) => v !== undefined),
    ];
    return `${q.stat}(${[q.metric, ...picked].join(', ')})${q.groupBy === undefined ? '' : ` by ${q.groupBy}`}`;
  };
  const [first, ...rest] = [...shownQueries(view).map(one), ...shownExpressions(view).map((e) => e.expr)];
  return `${first ?? ''}${rest.length === 0 ? '' : ` + ${rest.length} more`}`;
}

/**
 * Whether a chart's lines need naming before they're read: more than one can come of it, or its
 * estimates may leave buckets out and say so. Known from the query alone, so the legend's line is
 * there or not from the first paint.
 */
export function hasLegend(view: MetricsView): boolean {
  if (view.chart === 'heatmap') return false;
  const queries = shownQueries(view);
  return (
    queries.length + shownExpressions(view).length > 1 ||
    queries.some(
      (q) =>
        q.groupBy !== undefined ||
        q.metric === 'latency' ||
        (q.metric === 'requests' && q.stat === 'percent'),
    )
  );
}

// ---------------------------------------------------------------------------
// The figure
// ---------------------------------------------------------------------------

/** What each metric counts, one and many. */
const COUNTED: Partial<Record<SeriesMetric, readonly [one: string, many: string]>> = {
  requests: ['request', 'requests'],
  page_views: ['page view', 'page views'],
  edge_requests: ['request', 'requests'],
  cold_starts: ['cold start', 'cold starts'],
  jobs: ['run', 'runs'],
  rate_limit: ['check', 'checks'],
  visitors: ['visitor', 'visitors'],
  sessions: ['session', 'sessions'],
  browser_views: ['page view', 'page views'],
  browser_errors: ['error', 'errors'],
  failed_calls: ['failed call', 'failed calls'],
  events: ['event', 'events'],
};

const MEASURED: Record<string, readonly [one: string, many: string]> = {
  events: ['message', 'messages'],
  publishes: ['publish request', 'publish requests'],
  subscribes: ['subscription', 'subscriptions'],
  errors: ['error', 'errors'],
};

export interface Figure {
  readonly value: string;
  /** What the value is of: "requests", "failed of 1,700", "average". */
  readonly unit: string;
  /** Of which line, when the chart has several and this is one's: `GET /api/search`. */
  readonly of?: string | undefined;
  /** A size with its unit, which another window's can differ in: "32 MB" beside "980 KB". */
  readonly size?: string | undefined;
  /** The number behind it, to set one window's against another's. */
  readonly raw: number;
}

/** A figure to the last one while it's short enough to read whole: 1,700, then 43.5K. */
const counted = (n: number): string =>
  Math.abs(n) < 10_000 ? fmtCount(Math.round(n * 100) / 100) : fmtNum(n);

const numbers = (values: ReadonlyArray<number | null | undefined>) =>
  values.filter((v): v is number => v !== null && v !== undefined && Number.isFinite(v));

const sum = (values: ReadonlyArray<number | null>) => numbers(values).reduce((a, b) => a + b, 0);

/** The unit the values carry themselves, when it's a custom metric's own ("KB"). */
const ownUnit = (unit: string) =>
  ['count', 'ms', 'percent', 'per_second', 'per_minute', 'usd', 'score'].includes(unit) ? undefined : unit;

/**
 * A level over the window: its buckets weighed by the requests behind each where they're known (so a
 * share is the window's own share), else their plain average, without the bucket still counting.
 */
function levelOf(line: ResolvedLine, over: number): number | null {
  const { values, samples } = line;
  if (samples !== undefined) {
    let weight = 0;
    let total = 0;
    values.forEach((v, i) => {
      const n = samples[i] ?? 0;
      if (v === null || n === 0) return;
      weight += n;
      total += v * n;
    });
    return weight === 0 ? null : total / weight;
  }
  const settled = numbers(values.slice(0, over));
  const all = settled.length > 0 ? settled : numbers(values);
  return all.length === 0 ? null : all.reduce((a, b) => a + b, 0) / all.length;
}

/** Whether a chart leads with a number, as far as its view tells before it's read (`figureOf`). */
export const leadsWithFigure = (view: MetricsView): boolean =>
  view.chart !== 'heatmap' && shownQueries(view).length + shownExpressions(view).length === 1;

/**
 * The number a chart leads with: what its window adds up to, or a level's average. None for a chart
 * of several queries, where no one number is the chart's, nor for a sum over only the largest groups.
 */
export function figureOf(view: MetricsView, resolved: ResolvedView, at: number): Figure | undefined {
  const queries = shownQueries(view);
  const { lines } = resolved;
  if (lines.length === 0 || !leadsWithFigure(view)) return undefined;
  const over = resolved.timestamps.filter((t) => t + resolved.stepMs <= at).length;
  const q = queries[0];
  if (q !== undefined && isAdditive(q)) {
    if (resolved.notes.some((note) => note.includes('showing the top'))) return undefined;
    const total = lines.reduce((n, line) => n + sum(line.values), 0);
    if (q.groupBy === 'outcome' && q.filter?.outcome === undefined) {
      const [key, word] = q.metric === 'jobs' ? ['error', 'failed'] : ['denied', 'denied'];
      const bad = lines.filter((line) => line.id.endsWith(`:${key}`)).reduce((n, l) => n + sum(l.values), 0);
      return { value: counted(bad), unit: `${word} of ${counted(total)}`, raw: bad };
    }
    const unit = ownUnit(lines[0]!.unit);
    if (unit !== undefined && bytesIn(unit) !== undefined) {
      const size = formatterFor(unit)(total);
      const [value = '', of = ''] = size.split(' ');
      return { value, unit: of, size, raw: total };
    }
    const words = q.metric === 'realtime' ? MEASURED[q.filter?.measure ?? 'events'] : COUNTED[q.metric];
    const noun = words === undefined ? 'in total' : total === 1 ? words[0] : words[1];
    const subset =
      q.filter?.outcome === 'error'
        ? 'failed '
        : q.filter?.outcome === undefined
          ? ''
          : `${q.filter.outcome} `;
    return { value: counted(total), unit: unit ?? `${subset}${noun}`, raw: total };
  }
  // The highest of a level's lines, named when there are others.
  const levels = lines.flatMap((line) => {
    const level =
      q?.stat === 'max' ? Math.max(...numbers(line.values), Number.NEGATIVE_INFINITY) : levelOf(line, over);
    return level === null || !Number.isFinite(level) ? [] : [{ line, level }];
  });
  const top = levels.toSorted((a, b) => b.level - a.level)[0];
  if (top === undefined) return undefined;
  return {
    value: formatterFor(top.line.unit)(top.level),
    unit: q?.stat === 'max' ? 'highest' : 'average',
    ...(q?.groupBy === undefined ? {} : { of: top.line.label }),
    raw: top.level,
  };
}

// ---------------------------------------------------------------------------
// Alert rules
// ---------------------------------------------------------------------------

/** The filter each grouping splits: a chart by route has a line for each `routes` value. */
const GROUP_FILTER: Record<SeriesGroupBy, keyof SeriesFilter> = {
  status: 'status',
  route: 'routes',
  job: 'jobs',
  outcome: 'outcome',
  name: 'names',
};

const filterKeys = ['routes', 'status', 'jobs', 'names', 'outcome', 'measure', 'vital'] as const;

const sorted = (value: unknown) =>
  JSON.stringify(
    Array.isArray(value) ? value.map(String).toSorted((a, b) => a.localeCompare(b)) : (value ?? []),
  );

/**
 * Whether a chart's query draws what a rule watches: the same series, or one of the lines it's split into.
 */
const drawsWatched = (q: NamedSeriesQuery, rule: SeriesQuery): boolean =>
  q.metric === rule.metric &&
  q.stat === rule.stat &&
  q.stage === undefined &&
  filterKeys.every((key) => {
    const own = q.filter?.[key];
    const watched = rule.filter?.[key];
    if (sorted(own) === sorted(watched)) return true;
    if (q.groupBy === undefined || GROUP_FILTER[q.groupBy] !== key || watched === undefined) return false;
    const lines: ReadonlyArray<unknown> = Array.isArray(own) ? own : [];
    return own === undefined || (Array.isArray(watched) && watched.every((value) => lines.includes(value)));
  });

/** Whether a chart counts requests by status under a rule on the share of some of them: 5xx in its bars. */
const holdsShare = (q: NamedSeriesQuery, rule: SeriesQuery): boolean =>
  q.groupBy === 'status' &&
  q.stat === 'count' &&
  rule.stat === 'percent' &&
  drawsWatched({ ...q, stat: 'percent' }, rule);

/** Whether a rule's threshold is one of the values a chart draws, and not a share of them. */
export const drawsThreshold = (view: MetricsView, rule: AlertRule): boolean =>
  shownQueries(view).some((q) => drawsWatched(q, rule.query));

/**
 * The lines of a split chart that a rule watches (`ResolvedLine.id`). They go first, at a stack's
 * foot: only there do they stand on the axis the rule's threshold is drawn on.
 */
export const watchedLines = (view: MetricsView, rule: AlertRule): ReadonlyArray<string> =>
  shownQueries(view).flatMap((q) => {
    const keys =
      q.groupBy !== undefined && drawsWatched(q, rule.query)
        ? (rule.query.filter?.[GROUP_FILTER[q.groupBy]] ?? [])
        : [];
    return (typeof keys === 'string' ? [keys] : keys).map((key) => `${q.id}:${key}`);
  });

/** The rule that watches what a chart draws, a firing one first; paused rules watch nothing. */
export function ruleWatching(view: MetricsView, rules: ReadonlyArray<AlertRule>): AlertRule | undefined {
  const watching = rules.filter(
    (rule) =>
      rule.enabled &&
      shownQueries(view).some((q) => drawsWatched(q, rule.query) || holdsShare(q, rule.query)),
  );
  return watching.find((rule) => rule.state === 'alarm') ?? watching[0];
}

/**
 * The one series a rule started from a chart would watch: the chart's own, or, where it's split,
 * what's worth an alert in it (failed runs, the share of 5xx), else the whole. Undefined when no
 * rule can watch it.
 */
export function alertDraft(view: MetricsView): SeriesQuery | undefined {
  const first = shownQueries(view)[0] ?? view.queries[0];
  if (first === undefined || first.stage !== undefined) return undefined;
  const { groupBy, ...whole } = plainQuery(first);
  const draft: SeriesQuery =
    whole.stat === 'histogram'
      ? { ...whole, stat: 'p95' }
      : groupBy === 'status' && whole.metric === 'requests' && whole.filter?.status === undefined
        ? { ...whole, stat: 'percent', filter: { ...whole.filter, status: ['5xx'] } }
        : groupBy === 'outcome' && whole.filter?.outcome === undefined
          ? { ...whole, filter: { ...whole.filter, outcome: whole.metric === 'jobs' ? 'error' : 'denied' } }
          : whole;
  return checkSeriesQuery(draft, { alert: true }) === undefined ? draft : undefined;
}

// ---------------------------------------------------------------------------
// Two deployments
// ---------------------------------------------------------------------------

/** How long after each deployment Compare draws. */
export const COMPARED_MS = 3 * 3_600_000;

/** How much of both deployments there is to compare at `now`: up to three hours of each. */
export const comparedSpan = ({ live, before }: DeployPair, now: number): number =>
  Math.max(0, Math.min(COMPARED_MS, now - live.ts, live.ts - before.ts));

/**
 * A custom metric's unit comes with what it recorded, so a window it recorded nothing in is read as
 * a bare count: its line takes the unit the other window's has.
 */
const inUnitsOf = (view: ResolvedView, other: ResolvedView): ResolvedView => ({
  ...view,
  lines: view.lines.map((line) => {
    const known = other.lines.find((o) => o.id === line.id)?.unit;
    return known === undefined || line.values.some((v) => v !== null && v !== 0)
      ? line
      : { ...line, unit: known };
  }),
});

/**
 * Two answers over each deployment's first hours, the earlier one moved to start where the later one
 * does: bucket for bucket from the first whole one after each went live, and only the buckets both
 * have finished, so their figures add up the same length of time.
 */
export function aligned(
  { live, before }: DeployPair,
  now: { readonly view: ResolvedView; readonly at: number },
  then: { readonly view: ResolvedView },
): { readonly now: ResolvedView; readonly before: ResolvedView } {
  const { stepMs } = now.view;
  const since = (view: ResolvedView, from: number, until: number) => {
    const first = view.timestamps.findIndex((t) => t >= from);
    const over = view.timestamps.filter((t) => t >= from && t + stepMs <= until).length;
    return { first: Math.max(0, first), over };
  };
  const a = since(now.view, live.ts, Math.min(now.at, live.ts + COMPARED_MS));
  const b = since(then.view, before.ts, Math.min(live.ts, before.ts + COMPARED_MS));
  const over = Math.min(a.over, b.over);
  const cut = (view: ResolvedView, first: number): ResolvedView => ({
    ...view,
    timestamps: now.view.timestamps.slice(a.first, a.first + over),
    lines: view.lines.map((line) => ({
      ...line,
      values: line.values.slice(first, first + over),
      samples: line.samples?.slice(first, first + over),
    })),
  });
  return {
    now: cut(inUnitsOf(now.view, then.view), a.first),
    before: cut(inUnitsOf(then.view, now.view), b.first),
  };
}

/**
 * What a chart draws when two deployments are compared: each of its series whole, since two sets of
 * split lines over each other can't be told apart. The line a rule watches stands for its chart
 * (`GET /api/search`, of the p95 by route); runs and checks by outcome keep the ones that failed,
 * and a distribution its p95.
 */
export function comparedView(view: MetricsView, rule?: SeriesQuery): MetricsView {
  const { threshold: _drop, ...rest } = view;
  return {
    ...rest,
    chart: 'line',
    queries: view.queries.map(({ groupBy, ...q }) => {
      if (q.stat === 'histogram') return { ...q, stat: 'p95' };
      if (groupBy !== undefined && rule?.filter !== undefined && drawsWatched({ ...q, groupBy }, rule))
        return { ...q, filter: rule.filter };
      if (groupBy === 'outcome' && q.filter?.outcome === undefined)
        return { ...q, filter: { ...q.filter, outcome: q.metric === 'jobs' ? 'error' : 'denied' } };
      // Every custom metric at once has no whole: they aren't in one unit.
      return groupBy === 'name' && q.metric === 'custom' && !q.filter?.names?.length ? { ...q, groupBy } : q;
    }),
  };
}

/** A compared chart's name: its own, or what's left of it where only one of its lines is compared. */
export const comparedTitle = (chart: BoardChart, view: MetricsView): string =>
  chart.view.queries.some((q, i) => q.groupBy !== undefined && view.queries[i]?.groupBy === undefined)
    ? chartTitle(view)
    : chart.title;

/** Whether more of it is worse, so a rise from one deployment to the next is one to look at. */
export function higherIsWorse(q: NamedSeriesQuery | undefined): boolean {
  if (q === undefined) return false;
  const { metric, filter } = q;
  return (
    metric === 'latency' ||
    metric === 'job_duration' ||
    metric === 'vitals' ||
    metric === 'cold_starts' ||
    metric === 'browser_errors' ||
    metric === 'failed_calls' ||
    filter?.outcome === 'error' ||
    filter?.outcome === 'denied' ||
    (filter?.status?.length !== undefined &&
      filter.status.length > 0 &&
      filter.status.every((s) => s === '4xx' || s === '5xx')) ||
    filter?.measure === 'errors'
  );
}

/** A rise past this share, in what's worse when higher, is a regression. */
const REGRESSION = 0.08;

/**
 * One figure against another: the change in words when it's one a percentage tells well, and whether it's for
 * the worse.
 */
export function changeOf(
  now: number,
  before: number,
  worse: boolean,
): { readonly text?: string | undefined; readonly bad: boolean } {
  if (before === 0) return { bad: worse && now > 0 };
  const change = (now - before) / Math.abs(before);
  const percent = Math.round(change * 100);
  return {
    ...(Math.abs(percent) > 300
      ? {}
      : { text: `${percent < 0 ? '−' : percent > 0 ? '+' : ''}${Math.abs(percent)}%` }),
    bad: worse && change > REGRESSION,
  };
}

// ---------------------------------------------------------------------------
// Adding and arranging
// ---------------------------------------------------------------------------

/** An id for a new chart: its title as a slug, numbered when another chart has it. */
export function chartId(title: string, charts: ReadonlyArray<Pick<BoardChart, 'id'>>): string {
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 34)
      .replace(/^-+|-+$/g, '') || 'chart';
  const taken = new Set(charts.map((c) => c.id));
  if (!taken.has(slug)) return slug;
  for (let n = 2; ; n++) if (!taken.has(`${slug}-${n}`)) return `${slug}-${n}`;
}

export const isFull = (charts: ReadonlyArray<unknown>): boolean => charts.length >= BOARD_MAX_CHARTS;

/** The charts with one moved `by` places, as far as the board goes. */
export function movedChart(
  charts: ReadonlyArray<BoardChart>,
  id: string,
  by: number,
): ReadonlyArray<BoardChart> {
  const from = charts.findIndex((c) => c.id === id);
  if (from === -1) return charts;
  const to = Math.min(charts.length - 1, Math.max(0, from + by));
  const next = charts.filter((c) => c.id !== id);
  return [...next.slice(0, to), charts[from]!, ...next.slice(to)];
}

/** The charts with one changed. */
export const changedChart = (
  charts: ReadonlyArray<BoardChart>,
  id: string,
  change: (chart: BoardChart) => BoardChart,
): ReadonlyArray<BoardChart> => charts.map((c) => (c.id === id ? change(c) : c));
