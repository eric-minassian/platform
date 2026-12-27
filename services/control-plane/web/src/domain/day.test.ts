import { describe, expect, it } from '@effect/vitest';
import { LATENCY_BUCKETS_MS, type SeriesResponse, type UptimePoint } from '@ericminassian/platform-core';
import { answerTimes, comparisonOf, DAY_MS, dayBefore, daySeries } from './day.ts';

const NOW = Date.parse('2026-12-20T12:10:00.000Z');
const HALF = 1_800_000;
const HOUR = 3_600_000;
const timestamps = [0, 1, 2].map((i) => new Date(NOW - 10 * 60_000 + (i - 2) * HALF).toISOString());

const series = (rest: Partial<SeriesResponse>): SeriesResponse => ({
  res: '30m',
  timestamps,
  unit: 'count',
  series: [],
  ...rest,
});
/** A histogram with `n` requests in the bucket up to `ms`. */
const hist = (ms: number, n: number) =>
  Array.from({ length: LATENCY_BUCKETS_MS.length + 1 }, (_, i) => (LATENCY_BUCKETS_MS[i] === ms ? n : 0));

const day = daySeries(
  series({
    series: [
      { key: '2xx', values: [90, null, 40] },
      { key: '4xx', values: [6, null, 10] },
      { key: '5xx', values: [4, null, 0] },
    ],
  }),
  series({ histogram: [hist(100, 100), hist(100, 0), hist(250, 50)] }),
);

describe('a day by half hour', () => {
  it('splits the requests by whether they failed, with no rate where there were none', () => {
    expect(day.requests).toEqual([100, 0, 50]);
    expect(day.answered).toEqual([96, 0, 50]);
    expect(day.failed).toEqual([4, 0, 0]);
    // In percent, as a chart of the unit takes it.
    expect(day.rate).toEqual([4, null, 0]);
    expect(day.p95[1]).toBeNull();
    expect(day.p95[2]).toBeGreaterThan(day.p95[0]!);
  });

  it('takes how long a check waited, and a typical request where traffic stood in for checks', () => {
    const at = (i: number, minutes: number) =>
      new Date(Date.parse(timestamps[i]!) + minutes * 60_000).toISOString();
    const check = (i: number, minutes: number, ms: number, ok = true): UptimePoint => ({
      ts: at(i, minutes),
      ok,
      source: 'check',
      status: ok ? 200 : 0,
      ms,
    });
    const times = answerTimes(
      [
        check(1, 0, 40),
        check(1, 5, 60),
        check(1, 10, 50),
        // One nobody answered took no time to answer.
        check(1, 15, 10_000, false),
        { ts: at(2, 0), ok: true, source: 'traffic', req: 50, s5xx: 0 },
      ],
      day,
    );
    expect(times).toEqual([day.p50[0], 50, day.p50[2]]);
  });
});

describe('what a day is told against', () => {
  it('the day before, which stays the same through a half hour', () => {
    const { from, to } = dayBefore(NOW);
    expect(to! - from!).toBe(DAY_MS);
    expect(NOW - to!).toBeGreaterThanOrEqual(DAY_MS);
    expect(dayBefore(NOW + 5 * 60_000)).toEqual({ from, to });
    expect(dayBefore(NOW + HALF).to).toBe(to! + HALF);
  });

  it('nothing but its age for a stage made in it, and nothing where half the day before is missing', () => {
    const made = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
    expect(comparisonOf(made(6), NOW)).toBe('created');
    expect(comparisonOf(made(30), NOW)).toBeUndefined();
    expect(comparisonOf(made(49), NOW)).toBe('day');
  });
});
