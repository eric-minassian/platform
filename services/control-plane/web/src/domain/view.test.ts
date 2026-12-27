import { describe, expect, it } from '@effect/vitest';
import type { MetricsView, SeriesResponse } from '@ericminassian/platform-core';
import { countedResolution, plainQuery, resolveView, responsesTo, widened, widenedWords } from './view.ts';

const requests = { id: 'a', metric: 'requests', stat: 'count', label: 'Requests' } as const;
const slow = { id: 'b', metric: 'latency', stat: 'p95' } as const;
const shown = (...queries: MetricsView['queries']): MetricsView => ({
  kind: 'metrics',
  queries,
  chart: 'line',
});
const answer = (value: number): SeriesResponse => ({
  timestamps: ['2026-12-01T00:00:00.000Z', '2026-12-01T00:01:00.000Z'],
  res: '1m',
  unit: 'count',
  series: [{ key: 'all', values: [value, value] }],
});

describe('the buckets under a rule on a count', () => {
  it('are its windows, where a range has neither too few nor too many of them to draw', () => {
    expect(countedResolution('15m', { range: '24h' })).toBe('15m');
    expect(countedResolution('5m', { range: '1h' })).toBe('5m');
    expect(countedResolution('15m', { range: '1h' })).toBeUndefined();
    expect(countedResolution('5m', { range: '24h' })).toBeUndefined();
    expect(countedResolution('15m', { range: '7d' })).toBeUndefined();
  });
});

describe('the counts of an old window', () => {
  const now = Date.parse('2026-12-27T04:30:00.000Z');
  const window = (from: string, to: string) => ({
    from: Date.parse(`2026-${from}:00.000Z`),
    to: Date.parse(`2026-${to}:00.000Z`),
  });

  it('say which whole hours or days they cover, once its minutes or hours have expired', () => {
    expect(widenedWords(window('12-22T04:20', '12-22T04:50'), now, true)).toBe(
      'Minute data is kept for 3 days, so this counts whole hours: Dec 22, 04:00 – 05:00 UTC.',
    );
    expect(widenedWords(window('11-17T03:00', '11-17T06:00'), now, true)).toBe(
      'Hourly data is kept for 35 days, so this counts whole days: Nov 17, 00:00 – Nov 18, 00:00 UTC.',
    );
  });

  it('are its own while those are kept, and where it starts and ends on the hour', () => {
    expect(widened(window('12-25T04:20', '12-25T04:50'), now)).toBeUndefined();
    expect(widened(window('12-22T03:00', '12-22T06:00'), now)).toBeUndefined();
    expect(widened(window('12-20T04:20', '12-22T04:50'), now)).toBeUndefined();
  });
});

describe('a view changed while its answer is held', () => {
  const read = { queries: [requests, slow].map(plainQuery), responses: [answer(1), answer(2)] };

  it('has the answers of the queries it still asks, wherever they are now, and none for a new one', () => {
    expect(responsesTo(shown(requests, slow), read)).toEqual([answer(1), answer(2)]);
    expect(responsesTo(shown(slow), read)).toEqual([answer(2)]);
    expect(responsesTo(shown({ ...slow, stat: 'p99' }, requests), read)).toEqual([undefined, answer(1)]);
    // Its name and whether it's drawn are the view's own: neither asks for anything else.
    expect(responsesTo(shown({ ...requests, label: 'Traffic', hidden: true }), read)).toEqual([answer(1)]);
  });

  it('draws the queries that have answers, and an expression once all it is worked out from has', () => {
    const view = {
      ...shown({ ...slow, stat: 'p99' }, requests),
      expressions: [
        { id: 'e1', expr: 'b / a' },
        { id: 'e2', expr: 'a * 2' },
      ],
    };
    const drawn = resolveView(view, responsesTo(view, read));
    expect(drawn.lines.map((line) => [line.id, line.values])).toEqual([
      ['a:all', [1, 1]],
      ['e2', [2, 2]],
    ]);
    expect(drawn.errors).toEqual([]);
    expect(resolveView({ ...view, expressions: [{ id: 'e1', expr: 'a / c' }] }, []).errors).toEqual([
      'e1: c isn’t a query',
    ]);
  });
});
