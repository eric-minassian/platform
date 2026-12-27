import type {
  AlertRule,
  BoardChart,
  MetricsView,
  NamedSeriesQuery,
  SeriesQuery,
} from '@ericminassian/platform-core';
import { describe, expect, it } from 'vitest';
import {
  alertDraft,
  aligned,
  changeOf,
  chartId,
  chartTitle,
  comparedSpan,
  comparedTitle,
  comparedView,
  drawsThreshold,
  figureOf,
  hasLegend,
  movedChart,
  namedParts,
  namesOf,
  queryText,
  ruleWatching,
  watchedLines,
} from './board.ts';
import type { ResolvedLine } from './series.ts';
import type { ResolvedView } from './view.ts';

const HOUR = 3_600_000;

const viewOf = (query: SeriesQuery, chart: MetricsView['chart'] = 'line'): MetricsView => ({
  kind: 'metrics',
  chart,
  queries: [{ ...query, id: 'a' } satisfies NamedSeriesQuery],
});
const chartOf = (id: string, view: MetricsView): BoardChart => ({ id, title: id, view });
const line = (values: ReadonlyArray<number | null>, more: Partial<ResolvedLine> = {}): ResolvedLine => ({
  id: 'a:all',
  label: 'all',
  unit: 'count',
  color: 'var(--data)',
  values,
  ...more,
});
const resolved = (lines: ReadonlyArray<ResolvedLine>, more: Partial<ResolvedView> = {}): ResolvedView => ({
  timestamps: (lines[0]?.values ?? []).map((_, i) => i * HOUR),
  stepMs: HOUR,
  lines,
  notes: [],
  errors: [],
  ...more,
});
const ruleOn = (id: string, query: SeriesQuery, more: Partial<AlertRule> = {}): AlertRule => ({
  id,
  app: 'atlas',
  name: id,
  stage: 'prod',
  query,
  condition: { op: 'above', threshold: 3, minutes: 10 },
  missing: 'ok',
  notify: true,
  enabled: true,
  state: 'ok',
  createdBy: 'demo',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...more,
});

const byStatus: SeriesQuery = { metric: 'requests', stat: 'count', groupBy: 'status' };
const byRoute: SeriesQuery = { metric: 'latency', stat: 'p95', groupBy: 'route' };
const runs: SeriesQuery = {
  metric: 'jobs',
  stat: 'count',
  filter: { jobs: ['queue:refresh'] },
  groupBy: 'outcome',
};

describe('what a chart is called', () => {
  it('its series, both of two, or the first and how many more', () => {
    expect(chartTitle(viewOf(byRoute))).toBe('p95 latency by route');
    const several: MetricsView = {
      ...viewOf(byRoute),
      queries: ['a', 'b', 'c'].map((id) => ({ id, metric: 'requests', stat: 'count', label: `Label ${id}` })),
    };
    expect(chartTitle(several)).toBe('Label a and 2 more');
    expect(chartTitle({ ...several, queries: several.queries.slice(0, 2) })).toBe('Label a and Label b');
    expect(chartTitle({ ...viewOf(byStatus), expressions: [{ id: 'e1', expr: 'a / 2' }] })).toBe(
      'a / 2 and requests by status',
    );
  });

  it('its query in a line, with what it is narrowed to', () => {
    expect(queryText(viewOf(byRoute))).toBe('p95(latency) by route');
    expect(queryText(viewOf(runs))).toBe('count(jobs, queue:refresh) by outcome');
    expect(queryText({ ...viewOf(byStatus), expressions: [{ id: 'e1', expr: 'a / 2' }] })).toBe(
      'count(requests) by status + 1 more',
    );
  });

  it('an id from its title, numbered when it is taken', () => {
    expect(chartId('p95 latency, by route', [])).toBe('p95-latency-by-route');
    expect(chartId('Requests', [{ id: 'requests' }, { id: 'requests-2' }])).toBe('requests-3');
    expect(chartId('—', [])).toBe('chart');
  });
});

describe('the figure', () => {
  it('adds a count up, and says how many of the runs failed', () => {
    expect(
      figureOf(viewOf({ metric: 'requests', stat: 'count' }), resolved([line([600, null, 1_100])]), 3 * HOUR),
    ).toEqual({ value: '1,700', unit: 'requests', raw: 1_700 });
    const outcomes = [line([40, 50], { id: 'a:ok' }), line([1, 2], { id: 'a:error' })];
    expect(figureOf(viewOf(runs, 'bar'), resolved(outcomes), 2 * HOUR)).toEqual({
      value: '3',
      unit: 'failed of 93',
      raw: 3,
    });
  });

  it('adds sizes up past the unit they are recorded in', () => {
    const bytes = viewOf({ metric: 'custom', stat: 'sum', filter: { names: ['feed_bytes'] } });
    expect(figureOf(bytes, resolved([line([90_000, 58_000], { unit: 'KB' })]), 2 * HOUR)).toMatchObject({
      value: '148',
      unit: 'MB',
    });
  });

  it('weighs a level by the requests behind it, and names the highest of several', () => {
    const lines = [
      line([100, 400], { id: 'a:/a', label: 'GET /a', unit: 'ms', samples: [300, 100] }),
      line([90, 90], { id: 'a:/b', label: 'GET /b', unit: 'ms', samples: [10, 10] }),
    ];
    expect(figureOf(viewOf(byRoute), resolved(lines), 2 * HOUR)).toEqual({
      value: '175ms',
      unit: 'average',
      of: 'GET /a',
      raw: 175,
    });
  });

  it('is left out where no one number is the chart’s', () => {
    const two: MetricsView = {
      ...viewOf(byStatus),
      queries: [
        { id: 'a', metric: 'requests', stat: 'count' },
        { id: 'b', metric: 'jobs', stat: 'count' },
      ],
    };
    expect(figureOf(two, resolved([line([1])]), HOUR)).toBeUndefined();
    // A sum over the largest groups alone isn't the total.
    expect(
      figureOf(viewOf(byStatus), resolved([line([1])], { notes: ['showing the top 10 of 14'] }), HOUR),
    ).toBeUndefined();
    expect(figureOf(viewOf(byRoute, 'heatmap'), resolved([line([1])]), HOUR)).toBeUndefined();
  });
});

describe('the rule on a chart', () => {
  const failed: SeriesQuery = {
    metric: 'jobs',
    stat: 'count',
    filter: { jobs: ['queue:refresh'], outcome: 'error' },
  };

  it('is the one that watches a line it draws, a firing one first, never a paused one', () => {
    const quiet = ruleOn('quiet', failed);
    const firing = ruleOn('firing', failed, { state: 'alarm' });
    expect(ruleWatching(viewOf(runs), [quiet, firing])?.id).toBe('firing');
    expect(ruleWatching(viewOf(runs), [{ ...firing, enabled: false }, quiet])?.id).toBe('quiet');
    expect(ruleWatching(viewOf(byRoute), [quiet, firing])).toBeUndefined();
    const elsewhere = { ...failed, filter: { jobs: ['cron:digest'], outcome: 'error' as const } };
    expect(ruleWatching(viewOf(runs), [ruleOn('other', elsewhere)])).toBeUndefined();
  });

  it('can be on one of the lines a chart keeps to', () => {
    const search = ruleOn('search', {
      metric: 'latency',
      stat: 'p95',
      filter: { routes: ['GET /api/search'] },
    });
    const kept = (...routes: ReadonlyArray<string>) => viewOf({ ...byRoute, filter: { routes } });
    expect(ruleWatching(kept('GET /api/search', 'GET /api/sources'), [search])?.id).toBe('search');
    expect(ruleWatching(kept('GET /api/sources'), [search])).toBeUndefined();
  });

  it('can be a share of what it counts, whose threshold has no place on its axis', () => {
    const share = ruleOn('share', { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } });
    expect(ruleWatching(viewOf(byStatus), [share])?.id).toBe('share');
    expect(drawsThreshold(viewOf(byStatus), share)).toBe(false);
    expect(drawsThreshold(viewOf(runs), ruleOn('runs', failed))).toBe(true);
  });

  it('puts the lines it watches first, under the threshold they are held to', () => {
    expect(watchedLines(viewOf(runs), ruleOn('runs', failed))).toEqual(['a:error']);
    const search = { metric: 'latency', stat: 'p95', filter: { routes: ['GET /api/search'] } } as const;
    expect(watchedLines(viewOf(byRoute), ruleOn('search', search))).toEqual(['a:GET /api/search']);
    expect(watchedLines(viewOf(byRoute), ruleOn('runs', failed))).toEqual([]);
  });

  it('starts from what is worth an alert in a split chart, and not from what no rule can watch', () => {
    expect(alertDraft(viewOf(byStatus))).toEqual({
      metric: 'requests',
      stat: 'percent',
      filter: { status: ['5xx'] },
    });
    expect(alertDraft(viewOf(runs))).toEqual(failed);
    expect(alertDraft(viewOf(byRoute))).toEqual({ metric: 'latency', stat: 'p95' });
    const otherStage: MetricsView = {
      ...viewOf(byRoute),
      queries: [{ ...byRoute, id: 'a', stage: 'pr-41' }],
    };
    expect(alertDraft(otherStage)).toBeUndefined();
  });
});

describe('comparing two deployments', () => {
  it('covers up to three hours, no more than either has run', () => {
    const before = { id: 'dep_a', ts: 0 };
    const pair = (ts: number) => ({ live: { id: 'dep_b', ts }, before });
    expect(comparedSpan(pair(10 * HOUR), 20 * HOUR)).toBe(3 * HOUR);
    expect(comparedSpan(pair(2 * HOUR), 20 * HOUR)).toBe(2 * HOUR);
    expect(comparedSpan(pair(10 * HOUR), 10.5 * HOUR)).toBe(HOUR / 2);
  });

  it('lays the earlier hours over the later ones, bucket for bucket, as far as both have finished', () => {
    const at = (from: number, values: ReadonlyArray<number>): ResolvedView => ({
      ...resolved([line(values)]),
      timestamps: values.map((_, i) => from + i * HOUR),
    });
    const { now, before } = aligned(
      { live: { id: 'dep_b', ts: 10.5 * HOUR }, before: { id: 'dep_a', ts: HOUR } },
      { view: at(10 * HOUR, [9, 1, 2, 3]), at: 13.2 * HOUR },
      { view: at(HOUR, [4, 5, 6]) },
    );
    // The bucket the deployment landed in is half the one before's, and the last is still counting.
    expect(now.timestamps).toEqual([11 * HOUR, 12 * HOUR]);
    expect(now.lines[0]?.values).toEqual([1, 2]);
    expect(before.timestamps).toEqual(now.timestamps);
    expect(before.lines[0]?.values).toEqual([4, 5]);
  });

  it('reads a custom metric in one unit, though a window recorded none of it to say which', () => {
    const over = (values: ReadonlyArray<number>, unit: string) => ({
      view: resolved([line(values, { unit })]),
      at: 12 * HOUR,
    });
    const pair = { live: { id: 'dep_b', ts: 0 }, before: { id: 'dep_a', ts: -3 * HOUR } };
    const none = over([0, 0], 'count');
    const some = { view: { ...over([400, 1600], 'KB').view, timestamps: [-3 * HOUR, -2 * HOUR] } };
    const { now, before } = aligned(pair, none, some);
    const view = viewOf({ metric: 'custom', stat: 'sum', filter: { names: ['feed_bytes'] } });
    expect(figureOf(view, now, 12 * HOUR)).toEqual({ value: '0', unit: 'KB', size: '0 KB', raw: 0 });
    expect(figureOf(view, before, 12 * HOUR)?.size).toBe('2.0 MB');
    // What it did record keeps its own.
    expect(aligned(pair, over([3, 4], 'count'), some).now.lines[0]?.unit).toBe('count');
  });

  it('draws each series whole, the line its rule watches, or the runs that failed', () => {
    const search: SeriesQuery = { metric: 'latency', stat: 'p95', filter: { routes: ['GET /api/search'] } };
    expect(comparedView(viewOf(byStatus, 'bar'))).toEqual(viewOf({ metric: 'requests', stat: 'count' }));
    expect(comparedView(viewOf(byRoute), search).queries[0]).toEqual({ ...search, id: 'a' });
    expect(comparedView(viewOf(runs, 'bar')).queries[0]?.filter).toEqual({
      jobs: ['queue:refresh'],
      outcome: 'error',
    });
  });

  it('is titled by what is left of a chart that was split', () => {
    const split = chartOf('Requests by status', viewOf(byStatus));
    expect(comparedTitle(split, comparedView(split.view))).toBe('Requests');
    const whole = chartOf('Mine', viewOf({ metric: 'requests', stat: 'count' }));
    expect(comparedTitle(whole, comparedView(whole.view))).toBe('Mine');
  });

  it('calls a rise in what is worse when higher a regression, past a tenth or so', () => {
    expect(changeOf(120, 100, true)).toEqual({ text: '+20%', bad: true });
    expect(changeOf(105, 100, true)).toEqual({ text: '+5%', bad: false });
    expect(changeOf(50, 100, true)).toEqual({ text: '−50%', bad: false });
    expect(changeOf(120, 100, false).bad).toBe(false);
    // No share of nothing, nor of so little that it reads as noise.
    expect(changeOf(4, 0, true)).toEqual({ bad: true });
    expect(changeOf(900, 100, true)).toEqual({ bad: true });
  });
});

describe("a title's identifiers", () => {
  it('are the names its queries keep to, whole words of it', () => {
    const view = viewOf({ metric: 'custom', stat: 'sum', filter: { names: ['items', 'items_indexed'] } });
    expect(namesOf(view)).toEqual(['items', 'items_indexed']);
    expect(namedParts('Sum of items_indexed', namesOf(view))).toEqual([
      { text: 'Sum of ', name: false },
      { text: 'items_indexed', name: true },
    ]);
    expect(namedParts('Reitemsing, by items', ['items'])).toEqual([
      { text: 'Reitemsing, by ', name: false },
      { text: 'items', name: true },
    ]);
    // A job by its name, as its title has it, and a route's slashes and braces as they are.
    expect(namesOf(viewOf(runs))).toEqual(['refresh']);
    expect(namedParts('p95 of GET /a/{id}', ['GET /a/{id}']).at(-1)).toEqual({
      text: 'GET /a/{id}',
      name: true,
    });
    expect(namedParts('Mine', [])).toEqual([{ text: 'Mine', name: false }]);
  });
});

describe('arranging', () => {
  it('moves a chart as far as the board goes', () => {
    const charts = ['a', 'b', 'c'].map((id) => chartOf(id, viewOf(byStatus)));
    const ids = (id: string, by: number) => movedChart(charts, id, by).map((c) => c.id);
    expect(ids('a', 1)).toEqual(['b', 'a', 'c']);
    expect(ids('c', -5)).toEqual(['c', 'a', 'b']);
    expect(ids('nope', 1)).toEqual(['a', 'b', 'c']);
  });

  it('keeps a line for the legend of whatever may need one', () => {
    expect(hasLegend(viewOf(byStatus))).toBe(true);
    expect(hasLegend(viewOf({ metric: 'latency', stat: 'p95' }))).toBe(true);
    expect(hasLegend(viewOf({ metric: 'requests', stat: 'count' }))).toBe(false);
    expect(hasLegend(viewOf({ metric: 'latency', stat: 'histogram' }, 'heatmap'))).toBe(false);
  });
});
