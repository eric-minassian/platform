import { describe, expect, it } from '@effect/vitest';
import type { LogStatsResponse } from '@ericminassian/platform-core';
import { scaleUtc } from 'd3-scale';
import { volumeArgs } from '../features/logs/Facets.ts';
import { timeAxis, timeDomain } from './axis.ts';
import { bucketTitle, partOf, referenceItem, type TimeChartArgs } from './TimeChart.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (iso: string) => Date.parse(iso);

/** A bar chart of `count` buckets of `stepMs` from `first`, over `window`, read at `now`. */
const chart = (options: {
  readonly first: number;
  readonly count: number;
  readonly stepMs: number;
  readonly window: { readonly from: number; readonly to: number };
  readonly now: number;
}): TimeChartArgs => ({
  timestamps: Array.from({ length: options.count }, (_, i) => options.first + i * options.stepMs),
  stepMs: options.stepMs,
  series: [{ key: 'n', label: 'Requests', color: 'var(--chart-1)', values: Array(options.count).fill(5) }],
  kind: 'bar',
  unit: 'count',
  log: false,
  height: 200,
  ariaLabel: 'Requests',
  markers: [],
  utc: true,
  window: options.window,
  now: options.now,
  zoomable: true,
});

/** The x axis's tick labels, as a chart `width` px wide draws them. */
const axisLabels = (args: TimeChartArgs, width = 1100) => {
  const first = args.timestamps[0]!;
  const domain = timeDomain([first, args.timestamps.at(-1)! + args.stepMs], args.stepMs, args.window);
  const x = scaleUtc().domain(domain.map((t) => new Date(t)));
  const axis = timeAxis({
    domain,
    stepMs: args.stepMs,
    window: args.window,
    width,
    utc: true,
    ticks: (n) => x.ticks(n),
  });
  return axis.ticks.values.map((d) => axis.ticks.format(d));
};

describe('the partial bucket', () => {
  it("a moving window's last bucket is still counting: hatched, and its tooltip says so", () => {
    const now = at('2026-12-03T23:14:00Z');
    const args = chart({
      first: at('2026-12-02T23:00:00Z'),
      count: 49,
      stepMs: 30 * MIN,
      window: { from: now - 24 * HOUR, to: now },
      now,
    });
    expect(partOf(args).cut).toBe(48);
    const title = bucketTitle(args);
    expect(title(at('2026-12-03T23:00:00Z'))).toBe('Dec 3, 23:00 – 23:14, so far');
    expect(title(at('2026-12-03T22:30:00Z'))).toBe('Dec 3, 22:30 – 23:00');
    expect(axisLabels(args).at(-1)).toBe('23:14');
  });

  it('a window that ended mid-bucket before it was read cut that bucket short: never "so far"', () => {
    // Dec 2 09:30 – Dec 3 06:47, read sixteen hours later.
    const window = { from: at('2026-12-02T09:30:00Z'), to: at('2026-12-03T06:47:00Z') };
    const args = chart({
      first: window.from,
      count: 43,
      stepMs: 30 * MIN,
      window,
      now: window.to + 16 * HOUR,
    });
    expect(partOf(args).cut).toBe(42);
    expect(bucketTitle(args)(at('2026-12-03T06:30:00Z'))).toBe('Dec 3, 06:30 – 06:47');
  });

  it('a window still running (it ends later than now) has its bucket at now still counting', () => {
    const now = at('2026-12-03T10:10:00Z');
    const args = chart({
      first: at('2026-12-03T08:00:00Z'),
      count: 3,
      stepMs: HOUR,
      window: { from: at('2026-12-03T08:00:00Z'), to: at('2026-12-03T12:00:00Z') },
      now,
    });
    expect(partOf(args).cut).toBe(2);
    expect(bucketTitle(args)(at('2026-12-03T10:00:00Z'))).toBe('10:00 – 10:10, so far');
  });

  it('a minute\'s bucket seconds in reads as its start alone, not "23:53 – 23:53"', () => {
    const now = at('2026-12-03T23:53:10Z');
    const args = chart({
      first: now - 60 * MIN - 10_000,
      count: 61,
      stepMs: MIN,
      window: { from: now - HOUR, to: now },
      now,
    });
    expect(bucketTitle(args)(at('2026-12-03T23:53:00Z'))).toBe('23:53, so far');
  });

  it('the Logs volume ends on now and has its last bucket still counting, like every chart', () => {
    const now = at('2026-12-03T23:14:00Z');
    const timestamps = Array.from({ length: 49 }, (_, i) =>
      new Date(at('2026-12-02T23:00:00Z') + i * 30 * MIN).toISOString(),
    );
    const counts = timestamps.map(() => 12);
    const stats: LogStatsResponse = {
      res: '30m',
      timestamps,
      levels: { error: counts, warn: counts, info: counts, debug: counts, system: counts },
      total: 12 * 5 * 49,
      facets: { level: [], stream: [], route: [], status: [], rev: [] },
    };
    const args = volumeArgs(stats, { now, time: { range: '24h' }, utc: true, markers: [] });
    expect(args.window).toEqual({ from: now - 24 * HOUR, to: now });
    // Not "23:30", the bucket's end in the future, with the bucket drawn whole.
    expect(axisLabels(args).at(-1)).toBe('23:14');
    expect(partOf(args).cut).toBe(48);
    expect(bucketTitle(args)(at('2026-12-03T23:00:00Z'))).toBe('Dec 3, 23:00 – 23:14, so far');
    // A fixed window that ended mid-bucket, read later: cut short.
    const fixed = volumeArgs(stats, {
      now: now + HOUR,
      time: { from: at('2026-12-02T23:00:00Z'), to: now },
      utc: true,
      markers: [],
    });
    expect(bucketTitle(fixed)(at('2026-12-03T23:00:00Z'))).toBe('Dec 3, 23:00 – 23:14');
  });
});

describe("a bucket's day in its tooltip", () => {
  it("is named when the window's ends fall on two days, whatever its span", () => {
    // An hour across midnight.
    const now = at('2026-12-03T00:20:00Z');
    const args = chart({
      first: at('2026-12-02T23:20:00Z'),
      count: 13,
      stepMs: 5 * MIN,
      window: { from: now - HOUR, to: now },
      now,
    });
    expect(bucketTitle(args)(at('2026-12-02T23:55:00Z'))).toBe('Dec 2, 23:55 – 00:00');
  });

  it('is left out when the window is within one day, a window ending at midnight too', () => {
    const now = at('2026-12-03T16:00:00Z');
    const day = chart({
      first: at('2026-12-03T10:00:00Z'),
      count: 6,
      stepMs: HOUR,
      window: { from: now - 6 * HOUR, to: now },
      now,
    });
    expect(bucketTitle(day)(at('2026-12-03T11:00:00Z'))).toBe('11:00 – 12:00');
    const evening = chart({
      first: at('2026-12-02T18:00:00Z'),
      count: 6,
      stepMs: HOUR,
      window: { from: at('2026-12-02T18:00:00Z'), to: at('2026-12-03T00:00:00Z') },
      now,
    });
    expect(bucketTitle(evening)(at('2026-12-02T23:00:00Z'))).toBe('23:00 – 00:00');
  });
});

describe("a reference line's legend entry", () => {
  it("names its value as it was given, in the chart's unit", () => {
    // The rule editor's preview at 99.5: not "Threshold 100%".
    expect(referenceItem({ value: 99.5, label: 'Threshold' }, 'percent').label).toBe('Threshold 99.5%');
    expect(referenceItem({ value: 0, label: 'Threshold' }, 'percent').label).toBe('Threshold 0%');
    expect(referenceItem({ value: 2_500, label: 'Good ≤' }, 'ms').label).toBe('Good ≤ 2.5s');
    expect(referenceItem({ value: 3_000, label: 'Turns on at' }, 'per_minute').label).toBe(
      'Turns on at 3K/min',
    );
  });
});
