import { expect, it as test } from '@effect/vitest';
import { scaleUtc } from 'd3-scale';
import { fmtMs, fmtUsd } from '#domain/format';
import { formatterFor } from '#domain/series';
import {
  barBudget,
  linearAxis,
  logAxis,
  mergeBuckets,
  tickAnchor,
  tickLabel,
  timeAxis,
  timeDomain,
  timeTicks,
} from './axis.ts';
import { clusterMarkers, geometryOf, labelSpot } from './overlay.ts';

test('a linear axis ends on a round tick just above the data, at most five ticks', () => {
  expect(linearAxis(430).ticks).toEqual([0, 250, 500]);
  expect(linearAxis(600).ticks).toEqual([0, 200, 400, 600]);
  expect(linearAxis(5.5).ticks).toEqual([0, 2, 4, 6]);
  expect(linearAxis(0.58).ticks).toEqual([0, 0.2, 0.4, 0.6]);
  expect(linearAxis(1).ticks).toEqual([0, 0.5, 1]);
  expect(linearAxis(200, { intervals: 2 }).ticks).toEqual([0, 100, 200]);
  for (const max of [1, 3, 7, 13, 99, 101, 999, 1234, 87_654]) {
    const { ticks, domain } = linearAxis(max);
    expect(ticks.length).toBeLessThanOrEqual(5);
    expect(domain[1]).toBeGreaterThanOrEqual(max);
  }
});

test('a count axis never has a fractional tick', () => {
  expect(linearAxis(2, { integer: true }).ticks).toEqual([0, 1, 2]);
  expect(linearAxis(0, { integer: true }).ticks).toEqual([0, 1]);
  expect(linearAxis(7, { integer: true }).ticks).toEqual([0, 2, 4, 6, 8]);
  expect(linearAxis(3, { integer: true, intervals: 2 }).ticks).toEqual([0, 2, 4]);
});

test('a log axis fits the data on 1-2-5 ends, ticked at decades and at ends a decade is far from', () => {
  expect(logAxis(60, 8_600)).toEqual({ domain: [50, 10_000], ticks: [100, 1_000, 10_000] });
  expect(logAxis(200, 9_000)).toEqual({ domain: [200, 10_000], ticks: [200, 1_000, 10_000] });
  // A quiet app's 7ms to 180ms doesn't run down to 1ms.
  expect(logAxis(7, 180)).toEqual({ domain: [5, 200], ticks: [10, 100] });
  expect(logAxis(20, 4_000)).toEqual({ domain: [20, 5_000], ticks: [20, 100, 1_000, 5_000] });
  expect(logAxis(2, 3_000_000)).toEqual({ domain: [2, 5_000_000], ticks: [10, 1_000, 100_000] });
  expect(logAxis(300, 300)).toEqual({ domain: [200, 500], ticks: [200, 500] });
});

const HOUR = 3_600_000;
/** Round times on whole hours of `step`, as a time scale gives them for about `count` ticks. */
const hourly = (domain: readonly [number, number]) => (count: number) => {
  const step =
    [1, 3, 6, 12, 24].map((h) => h * HOUR).find((s) => (domain[1] - domain[0]) / s <= count) ?? 24 * HOUR;
  const out: Date[] = [];
  for (let t = Math.ceil(domain[0] / step) * step; t <= domain[1]; t += step) out.push(new Date(t));
  return out;
};
const clock = (t: number) => new Date(t).toISOString().slice(11, 16);

test('time ticks label both ends of the window and round times between, the same whatever the buckets', () => {
  const now = Date.UTC(2026, 10, 28, 17, 43);
  const ends = [now - 24 * HOUR, now] as const;
  const ticks = (domain: readonly [number, number], width: number) =>
    timeTicks({ domain, ends, width, round: (n) => hourly(domain)(n).map(Number), label: clock }).map(clock);
  // 30-minute bars run 17:30 to 18:00; 10-minute lines 17:40 to 17:50.
  const bars = [Date.UTC(2026, 10, 27, 17, 30), Date.UTC(2026, 10, 28, 18, 0)] as const;
  const lines = [Date.UTC(2026, 10, 27, 17, 40), Date.UTC(2026, 10, 28, 17, 50)] as const;
  expect(ticks(bars, 406)).toEqual(['17:43', '00:00', '06:00', '12:00', '17:43']);
  expect(ticks(lines, 406)).toEqual(ticks(bars, 406));
  // A narrow chart keeps both ends and what fits between them, a label's width clear of the ends
  // (00:00 and 12:00 would sit ~18px from them); a wide one takes more.
  expect(ticks(bars, 246)).toEqual(['17:43', '06:00', '17:43']);
  expect(ticks(lines, 246)).toEqual(ticks(bars, 246));
  expect(ticks(bars, 150)).toEqual(['17:43', '17:43']);
  // A week labelled by date takes days, not noons that would name each date twice; Nov 22's
  // midnight sits too close to the start's label, so the start gives way rather than leave a hole
  // ("11-21, 11-23").
  const week = [now - 7 * 24 * HOUR, now] as const;
  const day = (t: number) => new Date(t).toISOString().slice(5, 10);
  const halfDays = (count: number) => {
    const step = count >= 14 ? 12 * HOUR : 24 * HOUR;
    const out: number[] = [];
    for (let t = Math.ceil(week[0] / step) * step; t <= week[1]; t += step) out.push(t);
    return out;
  };
  expect(timeTicks({ domain: week, ends: week, width: 1100, round: halfDays, label: day }).map(day)).toEqual([
    '11-22',
    '11-23',
    '11-24',
    '11-25',
    '11-26',
    '11-27',
    '11-28',
  ]);
  expect(ticks(bars, 876)).toEqual([
    '17:43',
    '21:00',
    '00:00',
    '03:00',
    '06:00',
    '09:00',
    '12:00',
    '15:00',
    '17:43',
  ]);
});

test("a month of days opens on its first round day, not the start's date with a hole after it", () => {
  const DAY = 24 * HOUR;
  const now = Date.UTC(2026, 10, 29, 0, 25);
  const domain = [Date.UTC(2026, 9, 30), Date.UTC(2026, 10, 30)] as const;
  const x = scaleUtc().domain(domain.map((t) => new Date(t)));
  const axis = timeAxis({
    domain,
    stepMs: DAY,
    window: { from: now - 30 * DAY, to: now },
    width: 1100,
    utc: true,
    ticks: (count) => x.ticks(count),
  });
  // Not "Oct 30, Nov 3, Nov 5…": Nov 1 stays, centred on its day.
  expect(axis.ticks.values.slice(0, 3).map((d) => axis.ticks.format(d))).toEqual(['Nov 1', 'Nov 3', 'Nov 5']);
  expect(axis.tickLabels.anchor({ value: axis.ticks.values[0] })).toBe('middle');
  // Nor "…Nov 23, Nov 25, Nov 29": Nov 27 sits too close to the end's label, which gives way to it.
  expect(axis.ticks.values.slice(-3).map((d) => axis.ticks.format(d))).toEqual([
    'Nov 23',
    'Nov 25',
    'Nov 27',
  ]);
  expect(axis.tickLabels.anchor({ value: axis.ticks.values.at(-1) })).toBe('middle');
});

test("the window's end keeps its label when the round time it pushed out leaves no hole", () => {
  const now = Date.UTC(2026, 10, 28, 17, 43);
  const domain = [now - 24 * HOUR, now] as const;
  const round = (n: number) => hourly(domain)(n).map(Number);
  // At 600px, 3-hourly: 15:00 sits within a label's width of 17:43, and 12:00 to 17:43 is a hole.
  expect(timeTicks({ domain, ends: domain, width: 600, round, label: clock }).map(clock)).toEqual([
    '17:43',
    '21:00',
    '00:00',
    '03:00',
    '06:00',
    '09:00',
    '12:00',
    '15:00',
  ]);
  // At 406px, 6-hourly: 18:00 would crowd 20:10, and 12:00 to 20:10 is less than a step and a half.
  const later = Date.UTC(2026, 10, 28, 20, 10);
  const day = [later - 24 * HOUR, later] as const;
  expect(
    timeTicks({
      domain: day,
      ends: day,
      width: 406,
      round: (n) => hourly(day)(n).map(Number),
      label: clock,
    }).map(clock),
  ).toEqual(['00:00', '06:00', '12:00', '20:10']);
  expect(tickAnchor([1, 2, 3], 3, 1, 4)).toBe('middle');
});

test('an end on a round time less than a step from the next gives way, so the scale reads evenly', () => {
  // Hourly buckets with no window to chart (the edge floor's): their ends are round hours.
  const axis = (domain: readonly [number, number], width: number) => {
    const x = scaleUtc().domain(domain.map((t) => new Date(t)));
    const a = timeAxis({
      domain,
      stepMs: HOUR,
      window: undefined,
      width,
      utc: true,
      ticks: (n) => x.ticks(n),
    });
    return a.ticks.values.map((d) => a.ticks.format(d));
  };
  const hours = [Date.UTC(2026, 10, 28, 1), Date.UTC(2026, 10, 29, 2)] as const;
  // Not "01:00, 03:00, 06:00… 00:00, 02:00".
  expect(axis(hours, 1050)).toEqual(['03:00', '06:00', '09:00', '12:00', '15:00', '18:00', '21:00', '00:00']);
  // An hour on, not "02:00, 06:00": the first day's 03:00 isn't the end's, a day later, named alike.
  const later = [Date.UTC(2026, 10, 28, 2), Date.UTC(2026, 10, 29, 3)] as const;
  expect(axis(later, 1050)).toEqual([
    '03:00',
    '06:00',
    '09:00',
    '12:00',
    '15:00',
    '18:00',
    '21:00',
    '00:00',
    '03:00',
  ]);
  // An end a whole step from the next keeps its label.
  const even = [Date.UTC(2026, 10, 28, 0), Date.UTC(2026, 10, 29, 0)] as const;
  expect(axis(even, 1050)).toEqual([
    '00:00',
    '03:00',
    '06:00',
    '09:00',
    '12:00',
    '15:00',
    '18:00',
    '21:00',
    '00:00',
  ]);
});

test("the axis ends on the window's end even when the last bucket stops short of it", () => {
  const now = Date.UTC(2026, 10, 28, 20, 10);
  const window = { from: now - 24 * HOUR, to: now };
  const half = 30 * 60_000;
  // The API's clock is behind the page's: its last 30-minute bucket is 19:30 to 20:00.
  const short = [Date.UTC(2026, 10, 27, 20, 0), Date.UTC(2026, 10, 28, 20, 0)] as const;
  const domain = timeDomain(short, half, window);
  expect(domain).toEqual([short[0], now]);
  const ticks = timeTicks({
    domain,
    ends: [window.from, window.to],
    width: 406,
    round: (n) => hourly(domain)(n).map(Number),
    label: clock,
  }).map(clock);
  // 00:00 is under a step from the start: the start's label gives way to it.
  expect(ticks).toEqual(['00:00', '06:00', '12:00', '20:10']);
  // Buckets past the window's end keep their extent; buckets of another range keep theirs.
  const long = [Date.UTC(2026, 10, 27, 20, 0), Date.UTC(2026, 10, 28, 20, 30)] as const;
  expect(timeDomain(long, half, window)).toEqual(long);
  expect(timeDomain(long, half, { from: now - 7 * 24 * HOUR, to: now })).toEqual(long);
});

test("the start's time label runs right from its tick and the last left, inside the plot", () => {
  expect(tickAnchor([1, 2, 3], 1)).toBe('start');
  expect(tickAnchor([1, 2, 3], 2)).toBe('middle');
  expect(tickAnchor([1, 2, 3], 3)).toBe('end');
  expect(tickAnchor([1], 1)).toBe('start');
  // A round time that opens the axis, the start's label having given way, is centred.
  expect(tickAnchor([2, 3], 2, 1)).toBe('middle');
});

test('tick labels drop padding zeros', () => {
  expect(tickLabel(fmtMs)(1_000)).toBe('1s');
  expect(tickLabel(fmtMs)(10_000)).toBe('10s');
  expect(tickLabel(fmtMs)(250)).toBe('250ms');
  expect(tickLabel(formatterFor('percent'))(6)).toBe('6%');
  expect(tickLabel(formatterFor('percent'))(0.5)).toBe('0.5%');
  expect(tickLabel(fmtUsd)(2)).toBe('$2');
  expect(tickLabel(fmtUsd)(0.2)).toBe('$0.20');
});

test('dense counts merge into round, wider buckets that keep their totals', () => {
  const MIN = 60_000;
  const start = Date.UTC(2026, 10, 28, 0, 0);
  const timestamps = Array.from({ length: 144 }, (_, i) => start + i * 10 * MIN);
  const values = [timestamps.map((_, i) => i % 3), timestamps.map(() => null)];
  const merged = mergeBuckets({ timestamps, stepMs: 10 * MIN, values }, 80);
  expect(merged.stepMs).toBe(20 * MIN);
  expect(merged.timestamps).toHaveLength(72);
  expect(merged.timestamps.every((t) => t % (20 * MIN) === 0)).toBe(true);
  const sum = (v: ReadonlyArray<number | null>) => v.reduce<number>((n, x) => n + (x ?? 0), 0);
  expect(sum(merged.values[0]!)).toBe(sum(values[0]!));
  expect(merged.values[1]!.every((v) => v === null)).toBe(true);
  expect(mergeBuckets({ timestamps, stepMs: 10 * MIN, values }, 200).timestamps).toBe(timestamps);
});

test('a narrow chart has room for fewer bars, each at least 6px wide', () => {
  expect(barBudget(450)).toBe(50);
  expect(barBudget(1_000)).toBe(119);
  // 80% of a slot is the bar.
  expect(((450 - 44) / barBudget(450)) * 0.8).toBeGreaterThanOrEqual(6);
});

test('a rate merges to its busiest bucket, every series from that one bucket', () => {
  const MIN = 60_000;
  const start = Date.UTC(2026, 10, 28, 0, 0);
  const timestamps = Array.from({ length: 10 }, (_, i) => start + i * MIN);
  const allowed = [1, 2, 3, 4, 50, 1, 2, 3, 4, 5];
  const blocked = [0, 0, 0, 0, 10, 0, 0, 9, 0, 0];
  const merged = mergeBuckets({ timestamps, stepMs: MIN, values: [allowed, blocked] }, 2, 'peak');
  expect(merged.stepMs).toBe(5 * MIN);
  expect(merged.values).toEqual([
    [50, 3],
    [10, 9],
  ]);
});

test('deployment labels that would collide merge into one, each keeping its line', () => {
  const plot = { x: 40, width: 400 };
  const map = (ms: number) => 40 + ms;
  const marker = (ts: number) => ({ ts, label: `c${ts}`.padEnd(7, '0'), detail: `Deployed ${ts}` });
  const clusters = clusterMarkers([marker(100), marker(120), marker(300)], map, plot);
  expect(clusters.map((c) => c.text)).toEqual(['2 deploys', 'c300000']);
  expect(clusters[0]!.xs).toEqual([140, 160]);
  // A label near the edge stays inside the plot.
  const [edge] = clusterMarkers([marker(398)], map, plot);
  expect(edge!.left + edge!.width).toBeLessThanOrEqual(plot.x + plot.width);
});

test("a reference line's label moves off a series running along the line", () => {
  const plot = { x: 40, y: 0, width: 400, height: 200 };
  const geometry = { plot, map: (ms: number) => 40 + ms, mapY: (v: number) => 200 - v };
  const ts = Array.from({ length: 21 }, (_, i) => i * 20);
  // Under the line on the left, just over it on the right, where the label would go first.
  const values = [ts.map((t) => (t < 200 ? 50 : 102))];
  expect(labelSpot(100, 'Good 2.5s', geometry, { ts, values, filled: false })).toEqual({
    side: 'left',
    top: 83,
  });
  // Clear of it, the label stays at the right end, above the line.
  const low = [ts.map(() => 50)];
  expect(labelSpot(100, 'Good 2.5s', geometry, { ts, values: low, filled: false })).toEqual({
    side: 'right',
    top: 83,
  });
  // Bars fill up from the baseline: those stopping just under the line leave the room above it.
  const bars = [ts.map((t) => (t > 300 ? 95 : 10))];
  expect(labelSpot(100, 'Good 2.5s', geometry, { ts, values: bars, filled: true })).toEqual({
    side: 'right',
    top: 83,
  });
});

test("a render's scene gives the plot, its domains and the scales' mapping both ways", () => {
  const time = scaleUtc()
    .domain([new Date(0), new Date(60_000)])
    .range([40, 440]);
  const scale = (id: string, domain: readonly [Date, Date] | readonly [number, number]) => ({
    id,
    type: id === 'x' ? 'utc' : 'linear',
    domain,
    map: (value: unknown) => (value instanceof Date ? time(value) : 200 - Number(value)),
    invert: (px: number) => time.invert(px),
    ticks: [],
    bandwidth: 0,
  });
  const chart = { x: 40, y: 10, width: 400, height: 190 };
  const geometry = geometryOf({
    chart,
    scales: { x: scale('x', [new Date(0), new Date(60_000)]), y: scale('y', [0, 100]) },
  });
  expect(geometry?.plot).toEqual(chart);
  expect(geometry?.domain).toEqual([0, 60_000]);
  expect(geometry?.yDomain).toEqual([0, 100]);
  expect(geometry?.map(30_000)).toBe(240);
  expect(geometry?.invert(240)).toBe(30_000);
  expect(geometry?.mapY(50)).toBe(150);
  // Before the scene has both scales there's nothing to paint against.
  expect(geometryOf({ chart, scales: { x: scale('x', [new Date(0), new Date(60_000)]) } })).toBeUndefined();
});
