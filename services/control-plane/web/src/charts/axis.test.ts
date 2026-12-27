import { describe, expect, it, it as test } from '@effect/vitest';
import { scaleTime, scaleUtc } from 'd3-scale';
import { fmtMs, fmtUsd } from '#domain/format';
import { formatterFor } from '#domain/series';
import { axisTimeFormat, CLOCK_AXIS_MS, timeFormat } from '#domain/time';
import {
  barBudget,
  exactLabel,
  labelPx,
  linearAxis,
  linearRange,
  logAxis,
  mergeBuckets,
  tickLabel,
  timeAxis,
  timeDomain,
} from './axis.ts';
import { geometryOf, markerDots, placeName, PLOT_TOP_PX } from './overlay.ts';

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

test('a linear axis never draws a single interval: one more step than asked where that fits closest', () => {
  // A 2.4s trace on 0.5s steps to 2.5s, not one 2.5s step with no line to read it against.
  expect(linearAxis(2_400).ticks).toEqual([0, 500, 1_000, 1_500, 2_000, 2_500]);
  expect(linearAxis(24, { intervals: 2 }).ticks).toEqual([0, 10, 20, 30]);
  expect(linearAxis(4.5, { intervals: 2 }).ticks).toEqual([0, 2, 4, 6]);
  // Asked for one, it rounds up: an interval's end.
  expect(linearAxis(2_400, { intervals: 1 }).ticks).toEqual([0, 2_500]);
  const tops = Array.from({ length: 2_000 }, (_, i) => 10 ** (-4 + i / 200));
  for (const integer of [false, true]) {
    for (const intervals of [2, 3, 4, 5]) {
      for (const max of tops) {
        const { ticks, domain, step } = linearAxis(max, { integer, intervals });
        const at = `${max} in ${intervals}${integer ? ', whole' : ''}: ${ticks.join(' ')}`;
        expect(ticks.length, at).toBeGreaterThanOrEqual(3);
        expect(ticks.length, at).toBeLessThanOrEqual(intervals + 2);
        expect(domain[1], at).toBeGreaterThanOrEqual(max);
        expect(
          ticks.every((t, i) => Math.abs(t - i * step!) <= step! * 1e-9),
          at,
        ).toBe(true);
        expect(
          ticks.every((t) => !integer || Number.isInteger(t)),
          at,
        ).toBe(true);
      }
    }
  }
});

test('a fitted range never draws a single interval either, and covers its data', () => {
  expect(linearRange(5.5, 9.5).ticks).toEqual([5, 6, 7, 8, 9, 10]);
  for (const intervals of [2, 3, 4]) {
    for (let i = 0; i < 400; i++) {
      const lo = 10 ** (-3 + i / 50);
      for (const spread of [0, 0.01, 0.1, 0.5, 1, 3]) {
        const hi = lo * (1 + spread);
        const { ticks, domain } = linearRange(lo, hi, { intervals });
        const at = `${lo}..${hi} in ${intervals}: ${ticks.join(' ')}`;
        expect(ticks.length, at).toBeGreaterThanOrEqual(3);
        expect(ticks.length, at).toBeLessThanOrEqual(intervals + 2);
        expect(domain[0], at).toBeLessThanOrEqual(lo);
        expect(domain[1], at).toBeGreaterThanOrEqual(hi);
      }
    }
  }
});

test('a count axis never has a fractional tick', () => {
  expect(linearAxis(2, { integer: true }).ticks).toEqual([0, 1, 2]);
  expect(linearAxis(0, { integer: true }).ticks).toEqual([0, 1, 2]);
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

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Runs `f` with the process in `zone`, as a browser there would. */
const inZone = <A>(zone: string, f: () => A): A => {
  const saved = process.env.TZ;
  process.env.TZ = zone;
  try {
    return f();
  } finally {
    process.env.TZ = saved;
  }
};

/**
 * A chart's x axis as the console draws it in `zone` (UTC as the console's UTC setting, else the
 * browser's own zone): buckets of `stepMs` over `window`, or `extent` without one.
 */
const axisIn = (
  zone: string,
  options: {
    readonly window?: { readonly from: number; readonly to: number };
    readonly extent?: readonly [number, number];
    readonly stepMs: number;
    readonly width: number;
    readonly moving?: boolean;
  },
) =>
  inZone(zone, () => {
    const { window, stepMs, width, moving = false } = options;
    const extent =
      options.extent ??
      ([
        Math.floor(window!.from / stepMs) * stepMs,
        // As the API answers: the buckets that have begun by the window's end.
        Math.floor((window!.to - 1) / stepMs) * stepMs + stepMs,
      ] as const);
    const domain = timeDomain(extent, stepMs, window);
    const utc = zone === 'UTC';
    const x = (utc ? scaleUtc() : scaleTime()).domain(domain.map((t) => new Date(t)));
    const a = timeAxis({ domain, stepMs, window, width, utc, ticks: (n) => x.ticks(n), moving });
    const ticks = a.ticks.values.map((d) => ({
      t: d.getTime(),
      text: a.ticks.format(d),
      anchor: a.tickLabels.anchor({ value: d }),
    }));
    // What a reader of the axis goes by: the zone's names for a time, and the plot the labels sit on.
    const clock = axisTimeFormat(domain[1] - domain[0], utc);
    const names = {
      clock: (t: number) => clock(new Date(t)),
      midnight: clock(new Date(2000, 0, 1)),
      date: timeFormat(utc, { month: 'short', day: 'numeric' }),
      dated: timeFormat(utc, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
      day: timeFormat(utc, { year: 'numeric', month: 'numeric', day: 'numeric' }),
      dates: domain[1] - domain[0] > CLOCK_AXIS_MS,
    };
    const ends = window ?? { from: extent[0], to: extent[1] };
    const from = Math.max(ends.from, domain[0]);
    const to = Math.min(ends.to, domain[1]);
    // The plot draws the whole domain, which may start a bucket before the window and end after now.
    return { ticks, labels: ticks.map((tick) => tick.text), names, from, to, domain, plot: width - 44 };
  });

type Drawn = ReturnType<typeof axisIn>;

/**
 * Where the axis misleads, read as a person reads it, left to right: a time belongs to the day
 * the last date before it named (the window's own day if it has only one; before the first date,
 * that date's eve, where it's a midnight's: "23:50 · 23:55 · Dec 5"), a date alone is that day's
 * midnight on a clock, and every label must name its tick's moment.
 */
const misread = ({ ticks, names, domain, to }: Drawn): string[] => {
  const wrong: string[] = [];
  let named = names.day(domain[0]) === names.day(to) ? names.day(to) : undefined;
  const midnight = (t: number, text: string) => text === names.date(t) && names.clock(t) === names.midnight;
  const first = ticks.find(({ t, text }) => text === names.dated(t) || midnight(t, text));
  if (named === undefined && !names.dates && first !== undefined && midnight(first.t, first.text))
    named = names.day(first.t - 1);
  for (const { t, text } of ticks) {
    if (names.dates) {
      if (text !== names.date(t)) wrong.push(`${text} isn't ${names.date(t)}`);
      continue;
    }
    if (text === names.dated(t)) named = names.day(t);
    else if (midnight(t, text)) named = names.day(t);
    else if (text !== names.clock(t)) wrong.push(`${text} isn't ${names.dated(t)}`);
    else if (named !== names.day(t)) wrong.push(`${text} reads as another day's, not ${names.dated(t)}'s`);
  }
  return wrong;
};

/** Each label's left and right edge on the plot, as it's anchored to its tick. */
const boxes = ({ ticks, domain, plot }: Drawn) =>
  ticks.map(({ t, text, anchor }) => {
    const x = ((t - domain[0]) / (domain[1] - domain[0])) * plot;
    const w = labelPx(text);
    const left = anchor === 'start' ? x : anchor === 'end' ? x - w : x - w / 2;
    return { text, left, right: left + w };
  });

/**
 * The widest stretch of the plot with no label over it, as a share of its width; with `toNow`, of
 * the plot up to the window's end (a bucket still counting may run past it, where no label goes).
 */
const bare = (drawn: Drawn, toNow = false) => {
  const { domain, to, plot } = drawn;
  const end = toNow ? ((to - domain[0]) / (domain[1] - domain[0])) * plot : plot;
  const edges = [0, ...boxes(drawn).flatMap((b) => [b.left, b.right]), end];
  let most = 0;
  for (let i = 0; i < edges.length; i += 2) most = Math.max(most, edges[i + 1]! - edges[i]!);
  return most / drawn.plot;
};

/**
 * A moving window ends on its now, or now gave way to the round time it crowded (its label would
 * sit closer to the last one than a label's width), on hours, with at most a quarter of the plot
 * left bare.
 */
const endsOnNow = (drawn: Drawn) => {
  const last = drawn.ticks.at(-1);
  if (last === undefined) return false;
  if (last.t === drawn.to && last.anchor === 'end') return true;
  // Dated, its longest form ("Dec 4, 00:59").
  const now = labelPx(drawn.names.dated(drawn.to));
  const right = boxes(drawn).at(-1)!.right;
  const { domain, to, plot } = drawn;
  const nowX = ((to - domain[0]) / (domain[1] - domain[0])) * plot;
  // On the hour, as the zone reads it: "18:00", or a midnight's date.
  const onHours = last.text.endsWith(':00') || last.text === drawn.names.date(last.t);
  return onHours && bare(drawn) <= 0.25 && right + now > nowX - now;
};

/** Labels that leave the plot or sit closer than the least gap to the one before. */
const crowded = (drawn: Drawn) =>
  boxes(drawn).flatMap((b, i, all) => {
    const out = b.left < -0.5 || b.right > drawn.plot + 0.5 ? [`${b.text} leaves the plot`] : [];
    const prev = all[i - 1];
    return prev && b.left - prev.right < 12 - 0.5 ? [...out, `${prev.text} · ${b.text}`] : out;
  });

const ZONES = ['UTC', 'America/Los_Angeles', 'Asia/Tokyo', 'Asia/Kolkata', 'Asia/Kathmandu'];
/**
 * A chart's width: a phone's narrowest plots (Speed's, 275px now its bounds are named inside the
 * plot; 324 as most draw at 390), a desktop's narrowest cards (333) and its wide ones.
 */
const WIDTHS = [278, 300, 324, 333, 390, 700, 1100];
/**
 * The most of the plot left bare. Below 333px a two-day window has a phase (its now at 06:37,
 * say) where no labels fit closer than its date and time take: up to a third goes bare there.
 */
const barest = (width: number) => (width < 333 ? 0.35 : 0.3);
/** A range and the buckets the API charts it in. */
const RANGES: ReadonlyArray<readonly [string, number, number]> = [
  ['1h', HOUR, MIN],
  ['24h', DAY, 30 * MIN],
  ['2d', 2 * DAY, HOUR],
  ['7d', 7 * DAY, 3 * HOUR],
  ['7d of days', 7 * DAY, DAY],
  ['30d', 30 * DAY, DAY],
];
/**
 * Nows around local midnights and through their days: just before and after one, and later on.
 * Dec 4 by default; others where a month or a zone's clock turns: a month after one of 31 days
 * (Jan 1–6, Aug 1–6), and the days the US's clocks change.
 */
const nowsIn = (zone: string, days: ReadonlyArray<readonly [number, number]> = [[11, 4]]) =>
  days.flatMap(([month, day]) => {
    const midnight = inZone(zone, () => new Date(2026, month, day).getTime());
    return [
      -50 * MIN,
      -7 * MIN,
      7 * MIN,
      55 * MIN,
      5 * HOUR + 10 * MIN,
      12 * HOUR + 44 * MIN,
      19 * HOUR + 3 * MIN,
    ].map((d) => midnight + d);
  });
const TURNS: ReadonlyArray<readonly [number, number]> = [
  [11, 4],
  [0, 1],
  [0, 4],
  [7, 1],
  [7, 5],
  [2, 8],
  [10, 1],
];

describe('a time axis, in any zone, width, range or now', () => {
  for (const zone of ZONES) {
    it(`reads right and covers its plot: ${zone}`, () => {
      const failures: string[] = [];
      const check = (what: string, drawn: Drawn, moving: boolean) => {
        const say = (problem: string) => failures.push(`${what}: ${drawn.labels.join(' · ')}: ${problem}`);
        for (const m of misread(drawn)) say(m);
        for (const c of crowded(drawn)) say(c);
        if (bare(drawn) > barest(drawn.plot + 44)) say(`${Math.round(bare(drawn) * 100)}% bare`);
        if (moving && !drawn.names.dates && !endsOnNow(drawn)) say("doesn't end on now");
      };
      for (const now of nowsIn(zone, TURNS))
        for (const [range, span, stepMs] of RANGES)
          for (const width of WIDTHS) {
            const window = { from: now - span, to: now };
            check(
              `${range} to ${new Date(now).toISOString()} at ${width}px`,
              axisIn(zone, { window, stepMs, width, moving: true }),
              true,
            );
          }
      // Windows that ended: zoomed in, across a midnight, inside a day, a few days.
      for (const now of nowsIn(zone).slice(1, 5))
        for (const [span, stepMs, back] of [
          [20 * HOUR + 17 * MIN, 30 * MIN, 16 * HOUR],
          [2 * HOUR + 30 * MIN, MIN, HOUR],
          [4 * HOUR, 5 * MIN, 9 * HOUR],
          [60 * HOUR, HOUR, 2 * HOUR],
          [5 * DAY, 3 * HOUR, 3 * HOUR],
        ] as const)
          for (const width of WIDTHS) {
            const window = { from: now - back - span, to: now - back };
            check(
              `${new Date(window.from).toISOString()} to ${new Date(window.to).toISOString()} at ${width}px`,
              axisIn(zone, { window, stepMs, width }),
              false,
            );
          }
      expect(failures).toEqual([]);
    }, 60_000);
  }

  it("a phone's week, every other hour of a year in Los Angeles and Tokyo", () => {
    const failures: string[] = [];
    for (const zone of ['America/Los_Angeles', 'Asia/Tokyo'])
      for (let now = Date.UTC(2026, 0, 1, 0, 37); now < Date.UTC(2027, 0, 1); now += 2 * HOUR) {
        const drawn = axisIn(zone, {
          window: { from: now - 7 * DAY, to: now },
          stepMs: 3 * HOUR,
          width: 390,
          moving: true,
        });
        const problems = [
          ...misread(drawn),
          ...crowded(drawn),
          ...(bare(drawn) > 0.3 ? [`${Math.round(bare(drawn) * 100)}% bare`] : []),
        ];
        if (problems.length > 0)
          failures.push(
            `${zone} ${new Date(now).toISOString()}: ${drawn.labels.join(' · ')}: ${problems.join(', ')}`,
          );
      }
    expect(failures).toEqual([]);
  }, 60_000);
});

describe('a time axis, as the critic read it', () => {
  it("a zone's every other day runs evenly across a month's end, not by the day of the month", () => {
    // Not "Dec 28" alone: d3 counts a zone's days by the day of the month (…29, 31, 1…), and one
    // short gap cost the whole step.
    const at = (iso: string) => {
      const now = inZone('America/Los_Angeles', () => new Date(iso).getTime());
      return axisIn('America/Los_Angeles', {
        window: { from: now - 7 * DAY, to: now },
        stepMs: 3 * HOUR,
        width: 390,
        moving: true,
      }).labels;
    };
    // The plot opens on the bucket before the window (Dec 24, 22:00): Dec 25's midnight is on it.
    expect(at('2027-01-01T00:37')).toEqual(['Dec 25', 'Dec 27', 'Dec 29', 'Dec 31']);
    expect(at('2027-01-04T00:37')).toEqual(['Dec 29', 'Dec 31', 'Jan 2', 'Jan 4']);
    expect(at('2027-02-01T00:37')).toEqual(['Jan 26', 'Jan 28', 'Jan 30', 'Feb 1']);
  });

  it("a phone's plot keeps a label near its start in Tokyo and Kathmandu", () => {
    const drawn = (zone: string, iso: string, span: number, stepMs: number) => {
      const now = inZone(zone, () => new Date(iso).getTime());
      return axisIn(zone, { window: { from: now - span, to: now }, stepMs, width: 324, moving: true });
    };
    // Not "Dec 4 · Dec 5, 01:52", the left 41% bare.
    const tokyo = drawn('Asia/Tokyo', '2026-12-05T01:52', 2 * DAY, HOUR);
    expect(tokyo.labels).toEqual(['Dec 3, 12:00', 'Dec 4', 'Dec 5, 01:52']);
    // Not "Dec 4, 12:00 · 22:37", the left 42% bare: the midnight's date runs right from its tick.
    // Nor "… 12:00 · 22:37", 12:00 to now bare: now gives way to 18:00.
    const kathmandu = drawn('Asia/Kathmandu', '2026-12-04T22:37', DAY, 30 * MIN);
    expect(kathmandu.labels).toEqual(['Dec 4', '06:00', '12:00', '18:00']);
    for (const axis of [tokyo, kathmandu]) expect(bare(axis)).toBeLessThanOrEqual(0.3);
  });

  it("a phone's day just past midnight keeps its six-hour step rather than read thin", () => {
    // Not "Dec 4, 12:00 · Dec 5, 02:52": Dec 5's midnight sits too near now for both to be named
    // ("Dec 5" and "02:52" would overlap), so now carries the date and the step stays.
    const kathmandu = inZone('Asia/Kathmandu', () => new Date('2026-12-05T02:52').getTime());
    const day = { from: kathmandu - DAY, to: kathmandu };
    for (const width of [324, 342])
      expect(axisIn('Asia/Kathmandu', { window: day, stepMs: 30 * MIN, width, moving: true }).labels).toEqual(
        ['Dec 4, 06:00', '12:00', '18:00', 'Dec 5, 02:52'],
      );
    // Wherever three or more labels fit a phone's day, it gets them.
    for (const zone of ZONES)
      for (let now = Date.UTC(2026, 11, 4, 0, 7); now < Date.UTC(2026, 11, 5, 0, 7); now += 13 * MIN) {
        const drawn = axisIn(zone, {
          window: { from: now - DAY, to: now },
          stepMs: 30 * MIN,
          width: 324,
          moving: true,
        });
        expect(
          drawn.labels.length,
          `${zone} ${new Date(now).toISOString()}: ${drawn.labels.join(' · ')}`,
        ).toBeGreaterThan(2);
      }
  });

  it('an end on a day no label has named carries its date: two days in Los Angeles at 05:10', () => {
    const now = Date.parse('2026-12-04T13:10:00Z');
    const window = { from: now - 2 * DAY, to: now };
    // Not "Dec 2, 12:00 · Dec 3 · 12:00 · 05:10": 05:10 is Dec 4's.
    for (const width of [333, 390])
      expect(axisIn('America/Los_Angeles', { window, stepMs: HOUR, width, moving: true }).labels).toEqual([
        'Dec 2, 12:00',
        'Dec 3',
        '12:00',
        'Dec 4, 05:10',
      ]);
    // Where Dec 4's midnight fits beside now, it names the day instead.
    expect(axisIn('America/Los_Angeles', { window, stepMs: HOUR, width: 1100, moving: true }).labels).toEqual(
      ['Dec 2, 06:00', '12:00', '18:00', 'Dec 3', '06:00', '12:00', '18:00', 'Dec 4', '05:10'],
    );
  });

  it("a day's chart opens near its start, not at a midnight halfway across", () => {
    // The alert rule's chart: not "Dec 4 · 03:00 · 06:00 · 09:00 · 12:46", its left half bare.
    const now = Date.parse('2026-12-04T12:46:00Z');
    const window = { from: now - DAY, to: now };
    const rule = axisIn('UTC', { window, stepMs: 15 * MIN, width: 636, moving: true });
    expect(rule.labels).toEqual([
      'Dec 3, 15:00',
      '18:00',
      '21:00',
      'Dec 4',
      '03:00',
      '06:00',
      '09:00',
      '12:46',
    ]);
    // The phone's vitals: not "Dec 4 · 12:44" alone.
    const phone = Date.parse('2026-12-04T12:44:00Z');
    for (const width of [300, 326])
      expect(
        axisIn('UTC', { window: { from: phone - DAY, to: phone }, stepMs: 30 * MIN, width, moving: true })
          .labels,
      ).toEqual(['Dec 3, 18:00', 'Dec 4', '06:00', '12:44']);
  });

  it("a narrow plot's eve reads as its first midnight's where a dated opener would push out its neighbour", () => {
    // Not "Dec 3, 12:00 · Dec 4 · 09:35", 18:00 giving way to the date: Dec 4 says where Dec 3 ends.
    const morning = Date.parse('2026-12-04T09:35:00Z');
    const narrow = axisIn('UTC', {
      window: { from: morning - DAY, to: morning },
      stepMs: 30 * MIN,
      width: 275,
      moving: true,
    });
    expect(narrow.labels).toEqual(['12:00', '18:00', 'Dec 4', '09:35']);
    expect(misread(narrow)).toEqual([]);
    // A dated opener too near the edge for its label centred runs right from its tick.
    const early = Date.parse('2026-12-04T04:15:00Z');
    const dated = axisIn('UTC', {
      window: { from: early - DAY, to: early },
      stepMs: 30 * MIN,
      width: 275,
      moving: true,
    });
    expect(dated.labels).toEqual(['Dec 3, 06:00', '18:00', 'Dec 4, 04:15']);
    expect(dated.ticks.map((t) => t.anchor)).toEqual(['start', 'middle', 'end']);
  });

  it('just past midnight, an hour names its eve: a dated opener, or its times before the date', () => {
    const at = (iso: string, width: number) => {
      const now = inZone('Etc/GMT+6', () => new Date(iso).getTime());
      return axisIn('Etc/GMT+6', { window: { from: now - HOUR, to: now }, stepMs: MIN, width, moving: true });
    };
    // 1024's metrics at 00:47: not "Dec 5 · 00:05 · … · 00:47", the first 13 minutes unlabelled.
    expect(at('2026-12-05T00:47', 858).labels.slice(0, 4)).toEqual(['23:50', '23:55', 'Dec 5', '00:05']);
    // Where the date fits beside them, the opener carries it.
    expect(at('2026-12-05T00:47', 1098).labels.slice(0, 4)).toEqual([
      'Dec 4, 23:50',
      '23:55',
      'Dec 5',
      '00:05',
    ]);
    // A phone's quarter hours: not "Dec 5 · 00:15 · 00:42".
    expect(at('2026-12-05T00:42', 324).labels).toEqual(['23:45', 'Dec 5', '00:15', '00:42']);
    // Wherever the eve holds a quarter hour, a label names a time in it.
    for (const zone of ZONES)
      for (const width of [324, 342, 366, 694, 858, 1098]) {
        const midnight = inZone(zone, () => new Date(2026, 11, 5).getTime());
        for (let now = midnight + 16 * MIN; now <= midnight + 44 * MIN; now += MIN) {
          const drawn = axisIn(zone, {
            window: { from: now - HOUR, to: now },
            stepMs: MIN,
            width,
            moving: true,
          });
          const where = `${zone} ${new Date(now).toISOString()} at ${width}px: ${drawn.labels.join(' · ')}`;
          expect(drawn.ticks[0]!.t, where).toBeLessThan(midnight);
          expect(misread(drawn), where).toEqual([]);
        }
      }
  });

  it("a phone's day leaves at most a quarter bare: now gives way to the round time it crowds", () => {
    const at = (zone: string, iso: string, width: number) => {
      const now = inZone(zone, () => new Date(iso).getTime());
      return axisIn(zone, { window: { from: now - DAY, to: now }, stepMs: 30 * MIN, width, moving: true });
    };
    // Los Angeles evenings: not "Dec 4 · 06:00 · 12:00 · 22:37", 12:00 to now bare.
    expect(at('America/Los_Angeles', '2026-12-04T22:37', 324).labels).toEqual([
      'Dec 4',
      '06:00',
      '12:00',
      '18:00',
    ]);
    // Tokyo afternoons: not "Dec 5 · 06:00 · 15:39", the eve bare.
    expect(at('Asia/Tokyo', '2026-12-05T15:39', 291).labels).toEqual(['18:00', 'Dec 5', '06:00', '15:39']);
    for (const zone of ZONES)
      for (const width of [291, 300, 324, 333, 342, 366]) {
        const midnight = inZone(zone, () => new Date(2026, 11, 4).getTime());
        for (let now = midnight + 7 * MIN; now < midnight + DAY; now += 13 * MIN) {
          const drawn = axisIn(zone, {
            window: { from: now - DAY, to: now },
            stepMs: 30 * MIN,
            width,
            moving: true,
          });
          expect(
            bare(drawn),
            `${zone} ${new Date(now).toISOString()} at ${width}px: ${drawn.labels.join(' · ')}`,
          ).toBeLessThanOrEqual(0.25);
        }
      }
    // An hour's chart is watched for its latest minutes: there, now keeps its label.
    const late = Date.parse('2026-12-03T23:10:00Z');
    expect(
      axisIn('UTC', { window: { from: late - HOUR, to: late }, stepMs: MIN, width: 324, moving: true })
        .labels,
    ).toEqual(['22:15', '22:30', '22:45', '23:10']);
  });

  it("a phone's day just past midnight names its last day: where now gives way, the midnight's date stays", () => {
    // Marquesas at 01:12: not "Dec 4, 06:00 · 12:00 · 18:00", the right quarter bare and Dec 5 unnamed.
    const marquesas = inZone('Pacific/Marquesas', () => new Date('2026-12-05T01:12').getTime());
    for (const width of [346, 366])
      expect(
        axisIn('Pacific/Marquesas', {
          window: { from: marquesas - DAY, to: marquesas },
          stepMs: 30 * MIN,
          width,
          moving: true,
        }).labels,
      ).toEqual(['Dec 4, 06:00', '12:00', '18:00', 'Dec 5']);
    // In the hours after a midnight, the last label is on now's day: now, or the midnight's date.
    for (const zone of [...ZONES, 'Pacific/Marquesas', 'Etc/GMT+10', 'Pacific/Chatham', 'Pacific/Kiritimati'])
      for (const width of [291, 300, 324, 334, 342, 346, 366]) {
        const midnight = inZone(zone, () => new Date(2026, 11, 5).getTime());
        for (let now = midnight + 7 * MIN; now < midnight + 3 * HOUR; now += 7 * MIN) {
          const drawn = axisIn(zone, {
            window: { from: now - DAY, to: now },
            stepMs: 30 * MIN,
            width,
            moving: true,
          });
          const where = `${zone} ${new Date(now).toISOString()} at ${width}px: ${drawn.labels.join(' · ')}`;
          expect(drawn.names.day(drawn.ticks.at(-1)!.t), where).toBe(drawn.names.day(drawn.to));
          expect(misread(drawn), where).toEqual([]);
          expect(crowded(drawn), where).toEqual([]);
        }
      }
  });

  it("an alert rule's hour labels its plot from the start, its first window opening before the hour", () => {
    const now = Date.parse('2026-12-05T10:44:00Z');
    const rule = (stepMs: number, width: number) =>
      axisIn('UTC', { window: { from: now - HOUR, to: now }, stepMs, width, moving: true });
    // 15-minute windows draw the hour as 75 minutes: not "10:00 · 10:15 · 10:30 · 10:44", the left 37% bare.
    expect(rule(15 * MIN, 656).labels).toEqual(['09:45', '10:00', '10:15', '10:30', '10:44']);
    // Half-hour windows on a phone draw 90 minutes: quarter hours as close as their labels allow.
    expect(rule(30 * MIN, 334).labels).toEqual(['09:45', '10:00', '10:15', '10:44']);
    // Every window a rule may take, in every zone: the plot up to now is covered.
    for (const zone of ZONES)
      for (const minutes of [1, 5, 10, 15, 30, 60])
        for (const width of [334, 346, 420, 656]) {
          const start = inZone(zone, () => new Date(2026, 11, 5, 10).getTime());
          for (let at = start; at < start + 2 * HOUR; at += 7 * MIN) {
            const drawn = axisIn(zone, {
              window: { from: at - HOUR, to: at },
              stepMs: minutes * MIN,
              width,
              moving: true,
            });
            const where = `${zone} ${minutes}m ${new Date(at).toISOString()} at ${width}px: ${drawn.labels.join(' · ')}`;
            expect(bare(drawn, true), where).toBeLessThanOrEqual(0.3);
            expect(misread(drawn), where).toEqual([]);
            expect(crowded(drawn), where).toEqual([]);
          }
        }
  });
});

describe('a time axis', () => {
  it('a moving window ends on now; the round time crowding it gives way', () => {
    const now = Date.parse('2026-12-04T00:58:00Z');
    const hour = { from: now - HOUR, to: now };
    expect(axisIn('UTC', { window: hour, stepMs: MIN, width: 1100, moving: true }).labels.slice(-2)).toEqual([
      '00:50',
      '00:58',
    ]);
    // 03:30 would sit clear of 03:33 but read as one crowded label with it ("03:30 03:33").
    const odd = Date.parse('2026-12-04T03:33:00Z');
    for (const width of [953, 1009, 1116])
      expect(
        axisIn('UTC', {
          window: { from: odd - HOUR, to: odd },
          stepMs: MIN,
          width,
          moving: true,
        }).labels.slice(-2),
      ).toEqual(['03:25', '03:33']);
  });

  it("a window that ended opens on its start, with the day; a day's ends alike name only the end", () => {
    const past = { from: Date.parse('2026-12-02T09:30:00Z'), to: Date.parse('2026-12-03T06:47:00Z') };
    const drawn = axisIn('UTC', { window: past, stepMs: 30 * MIN, width: 1100 });
    expect(drawn.labels).toEqual([
      'Dec 2, 09:30',
      '12:00',
      '15:00',
      '18:00',
      '21:00',
      'Dec 3',
      '03:00',
      '06:47',
    ]);
    expect(drawn.ticks[0]!.anchor).toBe('start');
    // "Nov 27, 17:43 … 17:43" would read as one time twice; Nov 28 says where the eve's 18:00 ends.
    const now = Date.parse('2026-11-28T17:43:00Z');
    expect(
      axisIn('UTC', { window: { from: now - DAY, to: now }, stepMs: 30 * MIN, width: 450 }).labels,
    ).toEqual(['18:00', 'Nov 28', '06:00', '12:00', '17:43']);
    // Within one day, no label needs a date.
    const hour = Date.parse('2026-12-03T14:30:00Z');
    expect(
      axisIn('UTC', {
        window: { from: hour - HOUR, to: hour },
        stepMs: MIN,
        width: 1100,
        moving: true,
      }).labels.join(' '),
    ).not.toContain('Dec');
  });

  it('an end that reads like a round time is labelled only on the step, so the scale reads evenly', () => {
    // The edge floor's hourly buckets, with no window: not "Nov 28, 01:00 · 06:00 · 09:00".
    const axis = (extent: readonly [number, number]) =>
      axisIn('UTC', { extent, stepMs: HOUR, width: 1050 }).labels;
    expect(axis([Date.UTC(2026, 10, 28, 1), Date.UTC(2026, 10, 29, 2)])).toEqual([
      'Nov 28, 03:00',
      '06:00',
      '09:00',
      '12:00',
      '15:00',
      '18:00',
      '21:00',
      'Nov 29',
    ]);
    expect(axis([Date.UTC(2026, 10, 28, 0), Date.UTC(2026, 10, 29, 0)])).toEqual([
      'Nov 28',
      '03:00',
      '06:00',
      '09:00',
      '12:00',
      '15:00',
      '18:00',
      '21:00',
      'Nov 29',
    ]);
  });

  it('days read as dates: every one on a week, every other on a month, round days only', () => {
    const now = Date.parse('2026-12-03T22:04:00Z');
    const week = { from: now - 7 * DAY, to: now };
    const days = ['Nov 27', 'Nov 28', 'Nov 29', 'Nov 30', 'Dec 1', 'Dec 2', 'Dec 3'];
    for (const stepMs of [HOUR, 3 * HOUR])
      for (const width of [800, 1100])
        expect(axisIn('UTC', { window: week, stepMs, width, moving: true }).labels).toEqual(days);
    // Nov 27's midnight is too near the plot's edge for its date centred: it runs right from its tick.
    const byHour = axisIn('UTC', { window: week, stepMs: HOUR, width: 1100, moving: true });
    expect(byHour.ticks.slice(0, 2).map((t) => t.anchor)).toEqual(['start', 'middle']);
    // A month opens on its first round day, not on the start's date with a hole after it.
    const month = axisIn('UTC', {
      window: { from: Date.parse('2026-10-30T00:25:00Z'), to: Date.parse('2026-11-29T00:25:00Z') },
      stepMs: DAY,
      width: 1100,
      moving: true,
    });
    expect(month.labels.slice(0, 3)).toEqual(['Nov 1', 'Nov 3', 'Nov 5']);
    expect(month.labels.at(-1)).toBe('Nov 27');
  });
});

test("the axis ends on the window's end even when the last bucket stops short of it", () => {
  const now = Date.UTC(2026, 10, 28, 20, 10);
  const window = { from: now - DAY, to: now };
  const half = 30 * MIN;
  // The API's clock is behind the page's: its last 30-minute bucket is 19:30 to 20:00.
  const short = [Date.UTC(2026, 10, 27, 20, 0), Date.UTC(2026, 10, 28, 20, 0)] as const;
  expect(timeDomain(short, half, window)).toEqual([short[0], now]);
  expect(axisIn('UTC', { window, extent: short, stepMs: half, width: 450, moving: true }).labels.at(-1)).toBe(
    '20:10',
  );
  // Buckets past the window's end keep their extent; buckets of another range keep theirs.
  const long = [Date.UTC(2026, 10, 27, 20, 0), Date.UTC(2026, 10, 28, 20, 30)] as const;
  expect(timeDomain(long, half, window)).toEqual(long);
  expect(timeDomain(long, half, { from: now - 7 * DAY, to: now })).toEqual(long);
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

test("a linear axis's labels carry the digits its step needs, in the formatter's own unit", () => {
  const labels = (axis: ReturnType<typeof linearAxis>, format: (v: number) => string) =>
    axis.ticks.map(tickLabel(format, axis.step, axis.ticks));
  const score = formatterFor('score');
  // A CLS on 0.05 steps, and fitted close around its good bound on 0.002 ones: one precision each.
  expect(labels(linearAxis(0.15), score)).toEqual(['0', '0.05', '0.10', '0.15']);
  expect(labels(linearRange(0.093, 0.099), score)).toEqual(['0.092', '0.094', '0.096', '0.098', '0.100']);
  // Not "0.085 · 0.09 · 0.095 · 0.1 · 0.105".
  expect(labels(linearRange(0.088, 0.103), score)).toEqual(['0.085', '0.090', '0.095', '0.100', '0.105']);
  // Seconds and milliseconds, thousands, shares: each in the unit its formatter picked. Where the
  // unit changes along the axis, each label keeps its natural form ("750ms", "1s", "1.25s").
  expect(labels(linearAxis(1_200, { intervals: 5 }), fmtMs)).toEqual([
    '0',
    '250ms',
    '500ms',
    '750ms',
    '1s',
    '1.25s',
  ]);
  expect(labels(linearAxis(2.4, { intervals: 5 }), fmtMs)).toEqual([
    '0',
    '0.5ms',
    '1.0ms',
    '1.5ms',
    '2.0ms',
    '2.5ms',
  ]);
  expect(labels(linearAxis(12_400, { intervals: 5, integer: true }), formatterFor('count'))).toEqual([
    '0',
    '2.5K',
    '5.0K',
    '7.5K',
    '10.0K',
    '12.5K',
  ]);
  // A step of 2.5K writes a decimal on every label: a whole one ending about as close takes its
  // place, with one interval more where the plot has room. Not "0 · 2.5K · 5.0K · 7.5K · 10.0K".
  const count = formatterFor('count');
  expect(labels(linearAxis(9_100, { room: 6 }), count)).toEqual(['0', '2K', '4K', '6K', '8K', '10K']);
  expect(labels(linearAxis(7_000), count)).toEqual(['0', '2K', '4K', '6K', '8K']);
  expect(labels(linearAxis(4_600, { room: 6 }), count)).toEqual(['0', '1K', '2K', '3K', '4K', '5K']);
  expect(labels(linearAxis(9_100, { room: 6 }), fmtMs)).toEqual(['0', '2s', '4s', '6s', '8s', '10s']);
  // Without the room, or where a whole step would end much further out, the quarters stay.
  expect(labels(linearAxis(9_100), count)).toEqual(['0', '2.5K', '5.0K', '7.5K', '10.0K']);
  for (let i = 0; i < 2_000; i++) {
    const max = 10 ** (i / 250);
    for (const intervals of [2, 3, 4])
      for (const room of [intervals, intervals + 1, 6]) {
        const axis = linearAxis(max, { intervals, room });
        const at = `${max} in ${intervals} (room ${room}): ${axis.ticks.join(' ')}`;
        expect(axis.ticks.length, at).toBeLessThanOrEqual(
          Math.max(intervals, Math.min(room, intervals + 1)) + 2,
        );
        expect(axis.domain[1], at).toBeGreaterThanOrEqual(max);
      }
  }
  expect(labels(linearRange(10.2, 11.7), formatterFor('percent'))).toEqual([
    '10.0%',
    '10.5%',
    '11.0%',
    '11.5%',
    '12.0%',
  ]);
  expect(labels(linearAxis(0.012), formatterFor('percent'))).toEqual(['0', '0.005%', '0.010%', '0.015%']);
  // Whole steps stay whole; dollars that all need cents show them.
  expect(labels(linearAxis(600), formatterFor('count'))).toEqual(['0', '200', '400', '600']);
  expect(labels(linearAxis(1.4), fmtUsd)).toEqual(['0', '$0.50', '$1.00', '$1.50']);
  // Without a step (a log axis) the formatter's own rounding stands.
  expect(tickLabel(fmtMs)(1_250)).toBe('1.3s');
  // Every linear axis, in every unit a chart draws, labels each tick once.
  for (const unit of ['ms', 'percent', 'per_second', 'count', 'usd', 'score', 'req']) {
    const format = formatterFor(unit);
    for (let i = 0; i < 1_200; i++) {
      const lo = 10 ** (-3 + i / 150);
      for (const axis of [
        linearAxis(lo),
        linearAxis(lo, { intervals: 2 }),
        linearRange(lo, lo * 1.05),
        linearRange(lo, lo * 1.5),
      ]) {
        const text = labels(axis, format);
        const at = `${unit}: ${text.join(' · ')}`;
        expect(new Set(text).size, at).toBe(text.length);
        // One precision per axis, where its labels share a unit (750ms · 1s keeps each its own).
        const shown = text.filter((t) => t !== '0');
        const decimals = new Set(shown.map((t) => /\d+(?:\.(\d+))?/.exec(t)?.[1]?.length ?? 0));
        const units = new Set(shown.map((t) => t.replace(/[\d.]+/, '#')));
        expect(units.size === 1 ? decimals.size : 1, at).toBe(1);
      }
    }
  }
});

test("a reference's value reads as it was given, in the chart's unit", () => {
  const exact = (unit: string, value: number) => exactLabel(formatterFor(unit), value);
  // Not "100%", the formatter's rounding for a column.
  expect(exact('percent', 99.5)).toBe('99.5%');
  expect(exact('percent', 99.95)).toBe('99.95%');
  expect(exact('percent', 0.123)).toBe('0.123%');
  // A value's 0 keeps its unit, unlike a tick's.
  expect(exact('percent', 0)).toBe('0%');
  expect(exact('ms', 2_500)).toBe('2.5s');
  expect(exact('ms', 4_000)).toBe('4s');
  expect(exact('ms', 12_500)).toBe('12.5s');
  expect(exact('ms', 600)).toBe('600ms');
  expect(exact('score', 0.1)).toBe('0.1');
  expect(exact('count', 3)).toBe('3');
  expect(exact('per_minute', 3_000)).toBe('3K/min');
  expect(exact('per_minute', 78.5)).toBe('78.5/min');
  // Thousands that need more digits than the formatter gave are written out whole.
  expect(exact('count', 1_234)).toBe('1,234');
  expect(exact('per_minute', 12_345)).toBe('12,345/min');
  expect(exact('usd', 12.5)).toBe('$12.50');
  expect(exact('usd', 12)).toBe('$12');
});

test('dense counts merge into round, wider buckets that keep their totals', () => {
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

test('deployments too close to tell apart share a dot, each keeping its line', () => {
  const map = (ms: number) => 40 + ms;
  const marker = (ts: number) => ({ ts, label: `d${ts}`, detail: `Deployed d${ts}` });
  const dots = markerDots([marker(300), marker(100), marker(108)], map);
  expect(dots.map((dot) => dot.markers.map((m) => m.label))).toEqual([['d100', 'd108'], ['d300']]);
  expect(dots[0]).toMatchObject({ xs: [140, 148], x: 144 });
  // The dot two share stands between them, nearer the one before: it shares that one's too.
  expect(markerDots([marker(100), marker(113), marker(114)], map)).toHaveLength(1);
  expect(markerDots([], map)).toEqual([]);
});

test("a reference line's name takes the first end of its line that's clear, over it and then under", () => {
  const plot = { width: 400, height: 150 };
  const name = (drawn: Parameters<typeof placeName>[3], y = 60) => placeName('Threshold 1s', y, plot, drawn);
  const box = (x0: number, x1: number, y0: number, y1: number) => ({ x0, x1, y0, y1 });
  const free = name([])!;
  expect(free).toMatchObject({ x1: 400 });
  expect(free.y1).toBeLessThan(60);
  const right = box(300, 400, 0, 59);
  const left = box(0, 100, 0, 59);
  expect(name([right])!.x0).toBeLessThan(10);
  expect(name([right])!.y0).toBe(free.y0);
  const under = name([right, left])!;
  expect(under.x1).toBe(400);
  expect(under.y0).toBeGreaterThan(60);
  expect(name([box(0, 400, 0, 59), box(0, 400, 61, 150)])).toBeUndefined();
  // It takes the end that fewer deployments' lines run through, its own when they're as many.
  const line = (x: number) => box(x - 2, x + 2, 0, 150);
  const past = (...xs: ReadonlyArray<number>) =>
    placeName('Threshold 1s', 60, plot, [box(0, 400, 61, 150)], xs.map(line));
  expect(past(350)).toEqual(name([right]));
  expect(past(350, 30)).toEqual(free);
  expect(past(350, 390, 30)).toEqual(name([right]));
  // At the top it still fits in the room above the plot; at the bottom there's none under.
  expect(name([], 6)!.y0).toBeGreaterThanOrEqual(-PLOT_TOP_PX);
  expect(name([box(0, 400, 100, 148)], 149)).toBeUndefined();
  expect(placeName('A name far too long for the plot it is on'.repeat(3), 60, plot, [])).toBeUndefined();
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
