import { describe, expect, it } from '@effect/vitest';
import type { LogStatsResponse } from '@ericminassian/platform-core';
import { scaleUtc } from 'd3-scale';
import { countedLines, histogramArgs } from '../features/logs/Histogram.ts';
import { insightsArgs } from '../features/logs/Insights.ts';
import { timeAxis, timeDomain } from './axis.ts';
import {
  BREACH_COLOR,
  bucketTitle,
  described,
  partOf,
  readout,
  referenceItems,
  type TimeChartArgs,
  topsOf,
} from './TimeChart.ts';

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
    const drawn = { noun: 'Lines', utc: true, markers: [] };
    const args = histogramArgs(countedLines({ now, value: stats }), {
      ...drawn,
      window: { from: now - 24 * HOUR, to: now },
    });
    // Not "23:30", the bucket's end in the future, with the bucket drawn whole.
    expect(axisLabels(args).at(-1)).toBe('23:14');
    expect(partOf(args).cut).toBe(48);
    expect(bucketTitle(args)(at('2026-12-03T23:00:00Z'))).toBe('Dec 3, 23:00 – 23:14, so far');
    // A fixed window that ended mid-bucket, read later: cut short.
    const fixed = histogramArgs(countedLines({ now: now + HOUR, value: stats }), {
      ...drawn,
      window: { from: at('2026-12-02T23:00:00Z'), to: now },
    });
    expect(bucketTitle(fixed)(at('2026-12-03T23:00:00Z'))).toBe('Dec 3, 23:00 – 23:14');
  });
});

describe('a Logs Insights query by the hour', () => {
  it('has its last hour still counting, like every chart', () => {
    const now = at('2026-12-03T23:14:00Z');
    const read = {
      query: 'stats count(*) as n by bin(1h)',
      now,
      took: 900,
      value: {
        columns: ['bin(1h)', 'n'],
        rows: ['21', '22', '23'].map((hour) => [`2026-12-03 ${hour}:00:00.000`, '40']),
        recordsMatched: 120,
        recordsScanned: 120,
        bytesScanned: 4_000,
      },
    };
    const args = insightsArgs(read, { time: { range: '24h' }, utc: true })!;
    expect(partOf(args).cut).toBe(2);
    expect(bucketTitle(args)(at('2026-12-03T23:00:00Z'))).toBe('23:00 – 23:14, so far');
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

describe("a reference line's name", () => {
  const now = at('2026-12-03T00:00:00Z');
  /** A day of hours at `level`, with a line across them. */
  const across = (level: number, over: Partial<TimeChartArgs>): TimeChartArgs => ({
    ...chart({
      first: now - 24 * HOUR,
      count: 24,
      stepMs: HOUR,
      window: { from: now - 24 * HOUR, to: now },
      now,
    }),
    series: [{ key: 'a', label: 'a', color: 'red', values: Array.from({ length: 24 }, () => level) }],
    height: 180,
    ...over,
  });

  it("is on the line where the data leaves room, and in the legend where it doesn't", () => {
    const threshold = { value: 600, label: 'Search is slow ·' };
    const calm = across(200, { threshold, unit: 'ms' });
    expect(referenceItems(calm)).toEqual([]);
    // Bars well past the line cover both its ends, above and under it.
    const covered = across(1_200, { threshold, unit: 'ms', kind: 'bar' });
    expect(referenceItems(covered).map((item) => item.label)).toEqual(['Search is slow · 600ms']);
  });

  it("names its value as it was given, in the chart's unit, and what a count is over", () => {
    const named = (value: number, label: string, unit: string, per?: string) =>
      referenceItems(
        across(value * 2 || 1, {
          threshold: { value, label, ...(per === undefined ? {} : { per }) },
          unit,
          kind: 'bar',
        }),
      ).map((item) => item.label);
    // The rule editor's preview at 49.5: not "Threshold 50%".
    expect(named(49.5, 'Threshold', 'percent')).toEqual(['Threshold 49.5%']);
    expect(named(2_500, 'Good up to', 'ms')).toEqual(['Good up to 2.5s']);
    expect(named(3_000, 'Turns on at', 'per_minute')).toEqual(['Turns on at 3K/min']);
    expect(named(3, 'Imports failing ·', 'count', 'in 5 min')).toEqual(['Imports failing · 3 in 5 min']);
  });

  it('keeps clear of the other lines: two close together name one where they are', () => {
    const args = across(100, {
      unit: 'ms',
      kind: 'line',
      height: 120,
      guides: [
        { value: 480, label: 'Good up to' },
        { value: 500, label: 'Poor above' },
      ],
      minTop: 600,
    });
    expect(referenceItems(args)).toEqual([]);
    // Along the data, over, under and at both ends: no room for either.
    expect(referenceItems({ ...args, series: covering(args) })).toHaveLength(2);
  });
});

/** Series that run over the whole plot. */
const covering = (args: TimeChartArgs): TimeChartArgs['series'] =>
  Array.from({ length: 14 }, (_, i) => ({
    key: `s${i}`,
    label: `s${i}`,
    color: 'red',
    values: args.timestamps.map(() => 40 * (i + 1)),
  }));

describe('what a chart says it shows', () => {
  it("lists its reference lines and the window's deployments after its name", () => {
    const now = at('2026-12-03T00:00:00Z');
    const base = chart({
      first: now - 6 * HOUR,
      count: 6,
      stepMs: HOUR,
      window: { from: now - 6 * HOUR, to: now },
      now,
    });
    const said = described({
      ...base,
      ariaLabel: 'Requests over time',
      unit: 'ms',
      threshold: { value: 600, label: 'Search is slow ·' },
      markers: [
        { ts: now - 48 * HOUR, label: 'aaaaaaaa', detail: 'Deployed aaaaaaaa' },
        { ts: at('2026-12-02T20:12:00Z'), label: 'tasgq7dp', detail: 'Deployed tasgq7dp · Fix search' },
      ],
    });
    expect(said).toContain('Requests over time');
    expect(said).toContain('Search is slow · 600ms');
    expect(said).toContain('Deployed tasgq7dp · Fix search, Dec 2, 20:12 UTC');
    expect(said).not.toContain('aaaaaaaa');
  });
});

describe("a bucket's readout", () => {
  const first = at('2026-12-02T00:00:00Z');
  const base = chart({
    first,
    count: 2,
    stepMs: HOUR,
    window: { from: first, to: first + 2 * HOUR },
    now: first + 5 * HOUR,
  });
  const of = (key: string, label: string, values: ReadonlyArray<number | null>) => ({
    key,
    label,
    color: `var(--${key})`,
    values: [...values],
  });
  const said = (args: TimeChartArgs, start = first) =>
    readout(args, start).rows.map((row) => `${row.label} ${row.value}`);

  it('names a bar past its threshold for what it is, in its colour', () => {
    const args: TimeChartArgs = {
      ...base,
      series: [of('n', 'Within', [16, 2])],
      threshold: { value: 3, label: 'Fires above' },
      breach: 'above',
      breachLabel: 'Would fire',
    };
    expect(readout(args, first).rows[0]).toMatchObject({
      label: 'Would fire',
      value: '16',
      color: BREACH_COLOR,
    });
    expect(readout(args, first + HOUR).rows[0]).toMatchObject({ label: 'Within', value: '2' });
  });

  it('gives a stack its total, or its whole to the series named for it', () => {
    const series = [of('errors', 'Errors', [1, 0]), of('rest', 'Rows', [659, 3])];
    expect(said({ ...base, series })).toEqual(['Errors 1', 'Rows 659', 'Total 660']);
    expect(said({ ...base, series, whole: 'rest', topFirst: true })).toEqual(['Rows 660', 'Errors 1']);
  });

  it('never calls a small cost nothing', () => {
    const series = [of('a', 'Lambda', [0.004, 0]), of('b', 'S3', [0.0002, 0])];
    expect(said({ ...base, series, unit: 'usd' })).toEqual(['Lambda $0.004', 'S3 <$0.001', 'Total $0.004']);
  });
});

describe("the lines along a stacked area's tops", () => {
  it('ends each series on the ones before it, negatives apart, and keeps a gap', () => {
    const rows = (values: ReadonlyArray<number | null>) =>
      values.map((v, i) => ({ t: new Date(at('2026-12-02T00:00:00Z') + i * HOUR), v }));
    const tops = topsOf([rows([1, 2, null, 3]), rows([4, null, 5, -1]), rows([1, 1, 1, -2])]);
    expect(tops.map((row) => row.v)).toEqual([1, 2, null, 3, 5, null, 5, -1, 6, 3, 6, -3]);
  });
});
