import { describe, expect, it } from '@effect/vitest';
import type { NamedSeriesQuery, SeriesResponse } from '@ericminassian/platform-core';
import {
  CATEGORICAL,
  colorSlots,
  linesOf,
  STATUS_COLORS,
  shadeOf,
  summarize,
  viewSubject,
} from './series.ts';

const answer = (...keys: string[]): SeriesResponse => ({
  timestamps: ['2026-12-01T00:00:00.000Z'],
  res: '1m',
  unit: 'count',
  series: keys.map((key) => ({ key, values: [1] })),
});

const colorsOf = (query: NamedSeriesQuery, response: SeriesResponse) =>
  linesOf(query, response, colorSlots()).map((l) => l.color);

describe('series colors', () => {
  it('a line of failures alone is drawn in the failure color', () => {
    const failed: NamedSeriesQuery = { id: 'a', metric: 'jobs', stat: 'count', filter: { outcome: 'error' } };
    expect(colorsOf(failed, answer('all'))).toEqual([STATUS_COLORS.error]);
    const errors: NamedSeriesQuery = {
      id: 'a',
      metric: 'realtime',
      stat: 'sum',
      filter: { measure: 'errors' },
    };
    expect(colorsOf(errors, answer('all'))).toEqual([STATUS_COLORS.error]);
    const fives: NamedSeriesQuery = {
      id: 'a',
      metric: 'requests',
      stat: 'count',
      filter: { status: ['5xx'] },
    };
    expect(colorsOf(fives, answer('all'))).toEqual([STATUS_COLORS['5xx']]);
  });

  it('failures split by job are shades of the failure color, each job its own', () => {
    const byJob: NamedSeriesQuery = {
      id: 'a',
      metric: 'jobs',
      stat: 'count',
      filter: { outcome: 'error' },
      groupBy: 'job',
    };
    const colors = colorsOf(byJob, answer('queue:refresh', 'cron:digest', 'event:sync'));
    expect(colors).toEqual([0, 1, 2].map((i) => shadeOf(STATUS_COLORS.error!, i)));
    expect(colors[0]).toBe(STATUS_COLORS.error);
    expect(new Set(colors).size).toBe(3);
    for (const c of colors) expect(c).toContain(STATUS_COLORS.error);
  });

  it('a measure that is not a failure takes the next categorical color', () => {
    const events: NamedSeriesQuery = {
      id: 'a',
      metric: 'realtime',
      stat: 'sum',
      filter: { measure: 'events' },
    };
    expect(colorsOf(events, answer('all'))).toEqual([CATEGORICAL[0]]);
  });
});

describe('a line summed up', () => {
  it('leaves the partial bucket out of its average, min and latest, but not its total', () => {
    // Three buckets that are over, and one a minute into its half hour.
    const counts = [410, 520, 450, 16];
    expect(summarize(counts, { over: 3, additive: true })).toEqual({
      total: 1396,
      avg: 460,
      min: 410,
      max: 520,
      last: 450,
    });
    // A level's partial bucket stands on its first few requests: not its max either.
    expect(summarize([120, 140, 130, 900], { over: 3 }).max).toBe(140);
    // A count's partial bucket can only fall short of the whole: when it's the most, it's the max.
    expect(summarize([4, 5, 9], { over: 2, additive: true }).max).toBe(9);
  });

  it('goes by the partial bucket when it is all there is', () => {
    expect(summarize([null, 7], { over: 1 })).toMatchObject({ min: 7, last: 7, total: 7 });
    expect(summarize([3, null, 5])).toMatchObject({ avg: 4, min: 3, last: 5 });
  });
});

describe('a chart names what it reads', () => {
  const view = (...queries: NamedSeriesQuery[]) => ({ kind: 'metrics', queries, chart: 'line' }) as const;
  const q = (id: string, metric: NamedSeriesQuery['metric'], label?: string): NamedSeriesQuery => ({
    id,
    metric,
    stat: 'count',
    ...(label === undefined ? {} : { label }),
  });

  it("by its one query's label, else the metric its queries share", () => {
    expect(viewSubject(view(q('a', 'jobs', 'Failed runs')))).toBe('failed runs');
    expect(viewSubject(view(q('a', 'requests')))).toBe('requests');
    expect(viewSubject(view(q('a', 'requests', '2xx'), q('b', 'requests', '5xx')))).toBe('requests');
    expect(viewSubject(view(q('a', 'realtime', 'Events'), q('b', 'realtime', 'Publishes')))).toBe(
      'realtime measures',
    );
  });

  it('as series when its queries read different metrics, or none', () => {
    expect(viewSubject(view(q('a', 'requests'), q('b', 'latency')))).toBe('series');
    expect(viewSubject(view())).toBe('series');
  });
});
