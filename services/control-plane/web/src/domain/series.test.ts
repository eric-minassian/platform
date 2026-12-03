import { describe, expect, it } from '@effect/vitest';
import type { NamedSeriesQuery, SeriesResponse } from '@ericminassian/platform-core';
import { CATEGORICAL, colorSlots, linesOf, STATUS_COLORS } from './series.ts';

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

  it('failures split by job keep categorical colors, so the jobs can be told apart', () => {
    const byJob: NamedSeriesQuery = {
      id: 'a',
      metric: 'jobs',
      stat: 'count',
      filter: { outcome: 'error' },
      groupBy: 'job',
    };
    expect(colorsOf(byJob, answer('queue:refresh', 'cron:digest'))).toEqual([CATEGORICAL[0], CATEGORICAL[1]]);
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
