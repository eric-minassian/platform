/**
 * The arithmetic the console's charts share: y ticks on round numbers (whole
 * ones when every value is whole, decades on a log scale, never fewer than
 * three), time ticks every chart of a page agrees on, tick labels without
 * padding zeros and with the digits their step needs, and how many bars a
 * width holds, with buckets merged until they fit.
 */
import { axisTimeFormat, CLOCK_AXIS_MS, timeFormat } from '../domain/time.ts';

/**
 * A bar's slot in CSS px. A bar fills 80% of its slot, so 8px makes every
 * bar at least 6px wide with a gap beside it: narrower ones read as a barcode.
 */
export const BAR_SLOT_PX = 8;
/** About what the y axis's labels take from a chart's width. */
const Y_AXIS_PX = 44;

/** How many bars a chart `width` px wide draws legibly. */
export const barBudget = (width: number): number =>
  Math.max(12, Math.floor((width - Y_AXIS_PX) / BAR_SLOT_PX));

export interface Axis {
  /** The domain, from the first tick to the last. */
  readonly domain: readonly [number, number];
  readonly ticks: readonly number[];
  /** A linear axis's step, which its labels' digits follow (`tickLabel`); none on a log axis. */
  readonly step?: number;
}

/** Intervals a plot `height` px tall is given: one per ~32px, two to four. */
export const intervalsFor = (height: number): number => Math.min(4, Math.max(2, Math.floor(height / 32)));

/**
 * The most intervals a plot `height` px tall holds legibly, at least two: one per 28px, a label's
 * 16px line and the 12px an x axis keeps between labels.
 */
export const roomFor = (height: number): number => Math.max(2, Math.floor(height / 28));

interface Fit {
  readonly step: number;
  readonly start: number;
  readonly n: number;
}

/**
 * The round steps of an axis over `from`..`to` with its first tick at or below `from`: 1, 2 or 5 ×
 * 10ⁿ (and 25, 250… with `quarters`), whole ones only for `integer` data. The one taken spans the
 * data closest, in up to `intervals`, preferring more ticks on a tie. Never a single interval, which
 * draws no line to read the data against: where one step would fit closest, the closest fit in two
 * or more, which may be one more than asked (a 2.4s trace on 0.5s steps to 2.5s, not one 2.5s step),
 * unless only one was asked for.
 */
function fitSteps(
  from: number,
  to: number,
  {
    integer,
    intervals,
    quarters,
    skip,
  }: {
    integer: boolean;
    intervals: number;
    quarters: boolean;
    /** Steps not to take. */
    skip?: ((step: number) => boolean) | undefined;
  },
): Fit | undefined {
  // Whole steps start at 1, however little the data.
  const exponent = Math.max(integer ? 0 : -Infinity, Math.floor(Math.log10((to - from) / intervals)));
  const closest = (least: number, most: number) => {
    let best: Fit | undefined;
    for (let e = exponent - 1; e <= exponent + 2; e++) {
      for (const m of [1, 2, 2.5, 5]) {
        if (m === 2.5 && !(quarters && e >= 1)) continue;
        const step = m * 10 ** e;
        if ((integer && step < 1) || skip?.(step)) continue;
        const start = Math.floor(from / step + 1e-9) * step;
        const n = Math.max(least, Math.ceil((to - start) / step - 1e-9));
        if (n > most) continue;
        if (!best || n * step < best.n * best.step - 1e-9) best = { step, start, n };
      }
    }
    return best;
  };
  const fit = closest(1, intervals);
  return fit !== undefined && fit.n < 2 && intervals > 1 ? (closest(2, intervals + 1) ?? fit) : fit;
}

const axisOf = ({ step, start, n }: Fit): Axis => {
  const ticks = Array.from({ length: n + 1 }, (_, i) => round(start + i * step));
  return { domain: [ticks[0]!, ticks.at(-1)!], ticks, step: round(step) };
};

/**
 * A step of 2.5 thousand, million… (2,500 or 2.5M): every unit here is written a thousand up from
 * there (2.5K, 2.5s, 2.5M), so its labels read "2.5K · 5.0K · 7.5K", a decimal on each.
 */
const thousandsQuarter = (step: number): boolean => {
  const e = Math.round(Math.log10(step / 2.5));
  return e >= 3 && e % 3 === 0 && Math.abs(step / (2.5 * 10 ** e) - 1) < 1e-9;
};

/** How much further than the closest fit a whole step may end: about as close. */
const WHOLE_SLACK = 1.1;

/**
 * A linear axis from 0 up to a round number at or above `max` (`fitSteps`), on 25, 250… too, where
 * they stay whole: 2.5 or 0.25 would put a decimal on every other label. Where the closest fit is a
 * step of 2.5K (`thousandsQuarter`), a whole one (2K, 5K) ending about as close takes its place, with
 * as many intervals or one more where the plot has `room` for it: "0 · 2K · 4K · 6K · 8K · 10K",
 * not "0 · 2.5K · 5.0K · 7.5K · 10.0K". Whole steps only for `integer` data, so a count axis never
 * reads 0.5.
 */
export function linearAxis(
  max: number,
  {
    integer = false,
    intervals = 4,
    room = intervals,
  }: {
    readonly integer?: boolean;
    readonly intervals?: number;
    /** The most intervals the plot holds legibly (`roomFor`), past the `intervals` it's given. */
    readonly room?: number;
  } = {},
): Axis {
  const top = max > 0 && Number.isFinite(max) ? max : 1;
  const fit = fitSteps(0, top, { integer, intervals, quarters: true });
  if (fit !== undefined && thousandsQuarter(fit.step)) {
    const most = Math.max(intervals, Math.min(room, intervals + 1));
    const whole = fitSteps(0, top, { integer, intervals: most, quarters: true, skip: thousandsQuarter });
    if (
      whole !== undefined &&
      whole.n >= fit.n &&
      whole.n <= most &&
      whole.n * whole.step <= fit.n * fit.step * WHOLE_SLACK
    )
      return axisOf(whole);
  }
  return axisOf(fit ?? { step: top, start: 0, n: 1 });
}

/**
 * A linear axis fitted to `lo`..`hi` rather than from 0, for a level whose movement matters more
 * than its size (a vital's p75 around its good bound): the data with a little room either side, on
 * 1, 2 or 5 × 10ⁿ steps (`fitSteps`), never below 0 for data that isn't. Not 25 or 250: off zero
 * they land on figures like 2.25s.
 */
export function linearRange(lo: number, hi: number, { integer = false, intervals = 4 } = {}): Axis {
  const spread = hi - lo;
  // Flat data has no spread to pad by: a tenth of its size each way instead.
  const pad = spread > 0 ? spread * 0.1 : Math.abs(hi) * 0.1 || 1;
  const from = lo >= 0 ? Math.max(0, lo - pad) : lo - pad;
  const to = hi + pad;
  const fit = fitSteps(from, to, { integer, intervals, quarters: false });
  return fit === undefined ? linearAxis(to, { integer, intervals }) : axisOf(fit);
}

/** Floating-point noise off a tick (0.30000000000000004 is 0.3). */
const round = (v: number): number => Number(v.toPrecision(12));

/** The 1, 2 or 5 × 10ⁿ at or below `v`, or at or above it. */
function niceLog(v: number, up: boolean): number {
  const e = Math.floor(Math.log10(v));
  const steps = [1, 2, 5, 10].map((m) => round(m * 10 ** e));
  return up ? steps.find((s) => s >= v - 1e-9)! : steps.findLast((s) => s <= v + 1e-9)!;
}

/**
 * A log axis fitted to `min`..`max` on 1, 2 or 5 × 10ⁿ ends (a quiet app's
 * 7ms to 180ms is 5ms to 200ms, not 1ms to 1s), ticked at whole decades
 * (10ms, 100ms, 1s), every other one past five, and at the ends where they
 * are more than a factor of two from one.
 */
export function logAxis(min: number, max: number): Axis {
  const lo = niceLog(Math.max(min, 1e-3), false);
  let hi = niceLog(Math.max(max, min, 1e-3), true);
  if (hi <= lo) hi = niceLog(lo * 1.01, true);
  const first = Math.ceil(Math.log10(lo) - 1e-9);
  const last = Math.floor(Math.log10(hi) + 1e-9);
  const every = last - first + 1 > 5 ? 2 : 1;
  const decades: number[] = [];
  for (let e = first; e <= last; e += every) decades.push(round(10 ** e));
  if (every > 1) return { domain: [lo, hi], ticks: decades };
  const near = (v: number) => decades.some((d) => Math.abs(Math.log10(v / d)) <= Math.log10(2) + 1e-9);
  const ticks = [...(near(lo) ? [] : [lo]), ...decades, ...(near(hi) ? [] : [hi])];
  return { domain: [lo, hi], ticks };
}

/** Least room between two round times on an x axis, so a wide chart doesn't read as a ruler. */
const TIME_STEP_PX = 56;
/** Least space kept between two labels. */
const TICK_GAP_PX = 12;
/** The most of a plot's width an axis leaves without a label, where its labels can manage it. */
const BARE_SHARE = 0.3;
/**
 * The most a moving window's now keeps bare for its label: past it, now gives way to the round time
 * it crowds out ("12:00 · 18:00", not "12:00 · 22:37"), the window's end being the toolbar's.
 */
const NOW_SHARE = 0.25;
const HOUR = 3_600_000;
/** About how wide a tick label is: tabular figures and letters, narrower colons and spaces. */
export const labelPx = (text: string) => {
  const narrow = text.replace(/[\p{L}\p{N}]/gu, '').length;
  return (text.length - narrow) * 6.8 + narrow * 3.6;
};

/** A time axis's label: its tick, what it reads, and how it sits on the tick. */
export interface TimeTick {
  readonly t: number;
  readonly text: string;
  /** `start` runs right from the tick, `end` left; `middle` is centred on it. */
  readonly anchor: 'start' | 'middle' | 'end';
}

/** How an axis names a time, in the chart's zone. */
export interface TimeNames {
  /** As the scale reads it: "06:00" on a clock, "Dec 4" in dates. */
  readonly clock: (t: number) => string;
  /** Its day: "Dec 4". */
  readonly date: (t: number) => string;
  /** With its day: "Dec 4, 05:10". */
  readonly dated: (t: number) => string;
  /** One key per calendar day. */
  readonly day: (t: number) => string;
  /** Whether it starts a day (a clock reads it as its date). */
  readonly midnight: (t: number) => boolean;
}

/** A label to place: the window's start or end, or one of the scale's round times. */
interface Mark {
  readonly t: number;
  readonly kind: 'start' | 'round' | 'end';
}

interface Placed extends TimeTick {
  readonly kind: Mark['kind'];
  /** It names a day the scale's own reading wouldn't ("Dec 4, 05:10", not "05:10"). */
  readonly dated: boolean;
  /** A time before the first midnight, read as that midnight's eve's ("23:50" before "Dec 5"). */
  readonly eve: boolean;
  readonly left: number;
  readonly right: number;
}

/**
 * An x axis's labels: round times on an even step (`round(count)`, a time
 * scale's ticks for about `count` of them, at least `TIME_STEP_PX` apart or a
 * fifth of a narrower plot), with the window's ends (`ends`) where they help.
 * Every chart on a page agrees, being spaced on the window, not on its own
 * buckets. Two invariants
 * hold whatever the zone, width, range or now:
 *
 * 1. Read left to right, every label names the right moment. A clock's label
 *    belongs to the day the last date before it named, so a label on a day
 *    no label has named yet carries its date ("Dec 4, 05:10"); a midnight
 *    reads as its date ("Dec 4"). Across days, the first label is dated, or
 *    else every label before the first date is on the eve of that date, which
 *    is a midnight's ("23:50 · 23:55 · Dec 5"): where the dated opener would
 *    leave the eve without a label, its times read that way.
 * 2. At most `BARE_SHARE` of the width goes without a label: an axis that
 *    would leave more takes another step, its ends, or a dated opening round
 *    time, whichever leaves least, and failing those opens on its start, dated,
 *    or takes round times as close as their labels allow. The width is the
 *    plot's, which may run past the window's ends by a bucket each way.
 *
 * Within those: labels never touch (`TICK_GAP_PX`), and an axis of two labels
 * gives way to one of three or more that fits: "Dec 4, 12:00 · Dec 5, 02:52"
 * reads thin where "Dec 4, 06:00 · 12:00 · 18:00 · Dec 5, 02:52" fits. Then,
 * beside one unlike the scale's (an end's, a dated one), they keep half the
 * scale's usual gap where that leaves the width covered, or the pair reads as
 * one crowded label ("03:30 03:33"). Then the finest step, then the ends. A `moving` window (now) always
 * ends on its now; its start is labelled only where nothing else covers the
 * plot, the round times reading better than now less the range. A fixed
 * window's start opens the axis unless it
 * reads like its end on the clock ("17:43 … 17:43"). An end that reads like a
 * round time (a bucket's edge, "01:00") is labelled only on the step, or the
 * scale reads uneven ("01:00, 06:00, 09:00"). A moving window's now gives way
 * to the round time it crowds where keeping it leaves more than `NOW_SHARE`
 * bare and giving way doesn't. Labelled in `dates` (a window
 * of days), only round times are labelled: an end would only name its day.
 * A round time's label is centred on its tick, or runs inwards from it near
 * an edge where `inward` (a date or a quarter of a day; a dated opener and a
 * midnight's date too).
 * `domain` is the plot's extent and `width` its pixels.
 */
export function timeTicks({
  domain,
  ends,
  width,
  round: roundTicks,
  names,
  dates = false,
  inward = false,
  moving = false,
}: {
  domain: readonly [number, number];
  ends: readonly [number, number];
  width: number;
  round: (count: number) => readonly number[];
  names: TimeNames;
  dates?: boolean;
  inward?: boolean;
  moving?: boolean;
}): TimeTick[] {
  const from = Math.max(ends[0], domain[0]);
  const to = Math.min(ends[1], domain[1]);
  if (!(to > from) || !(width > 0)) return [];
  // Where a time sits on the plot, which draws the whole domain: from before the window's start
  // where the first bucket began before it (an alert rule's 15-minute windows draw an hour as 75
  // minutes), to past its end where the last bucket still runs.
  const px = (t: number) => ((t - domain[0]) / (domain[1] - domain[0])) * width;
  // Round times are labelled from the plot's start, which they name as truly as the window's, up to
  // the window's end: never a time after now.
  const lo = domain[0];
  // Each candidate below names the same few times again: once each.
  const once = <A>(f: (t: number) => A) => {
    const seen = new Map<number, A>();
    return (t: number): A => {
      if (!seen.has(t)) seen.set(t, f(t));
      return seen.get(t)!;
    };
  };
  const clock = once(names.clock);
  const day = once(names.day);
  const midnight = once(names.midnight);
  const date = once(names.date);
  const dated = once(names.dated);
  const widths = new Map<string, number>();
  const textPx = (text: string) => {
    if (!widths.has(text)) widths.set(text, labelPx(text));
    return widths.get(text)!;
  };
  // Invariant 1: each label names the day the last one left it to guess, where they differ. With
  // `eve`, the times before the first midnight are its eve's, where they all are: its date names
  // where their day ends.
  const texts = (marks: readonly Mark[], eve: boolean) => {
    if (dates) return marks.map((m) => ({ text: clock(m.t), dated: false, eve: false }));
    let named = day(lo) === day(to) ? day(to) : undefined;
    const boundary = eve && named === undefined ? marks.find((m) => midnight(m.t))?.t : undefined;
    const eveDay = boundary === undefined ? undefined : day(boundary - 1);
    if (boundary !== undefined && marks.every((m) => m.t >= boundary || day(m.t) === eveDay)) named = eveDay;
    return marks.map(({ t }) => {
      if (midnight(t)) {
        named = day(t);
        return { text: date(t), dated: false, eve: false };
      }
      if (day(t) === named) return { text: clock(t), dated: false, eve: named === eveDay };
      named = day(t);
      return { text: dated(t), dated: true, eve: false };
    });
  };
  // Each label's box, or undefined for a round time whose label can't sit inside the plot.
  const place = (marks: readonly Mark[], eve: boolean): Array<Placed | undefined> => {
    const named = texts(marks, eve);
    return marks.map((mark, i) => {
      const { text, dated: isDated, eve: onEve } = named[i]!;
      const x = px(mark.t);
      const w = textPx(text);
      const at = (anchor: TimeTick['anchor'], left: number): Placed => ({
        t: mark.t,
        text,
        anchor,
        kind: mark.kind,
        dated: isDated,
        eve: onEve,
        left,
        right: left + w,
      });
      if (mark.kind === 'start') return at('start', x);
      if (mark.kind === 'end') return at('end', x - w);
      // An opener names the left of the plot: dated, a midnight's date, or the eve's first time.
      if (x - w / 2 < 0)
        return i === 0 && (inward || isDated || onEve || midnight(mark.t)) ? at('start', x) : undefined;
      // A closer, a midnight's date too: where now gave way just past one, it names the last day.
      if (x + w / 2 > width)
        return i === marks.length - 1 && (inward || midnight(mark.t)) ? at('end', x - w) : undefined;
      return at('middle', x - w / 2);
    });
  };
  /**
   * The labels `marks` leave once every pair keeps `gap`: a round time gives way to an end beside
   * it, and of two round times the dated one (an opener whose day made it long) gives way, the next
   * taking its date, or with `keepDated` the plain one beside it (`pushed`), where the next would
   * only crowd the one after in turn; of two alike, the one whose going leaves less bare. Undefined
   * where the ends themselves crowd. `eve` reads the times before the first midnight as its eve's.
   */
  const settle = (
    initial: readonly Mark[],
    gap: number,
    keepDated: boolean,
    eve: boolean,
  ): { ps: Placed[]; pushed: boolean } | undefined => {
    let marks = initial;
    let pushed = false;
    for (;;) {
      const placed = place(marks, eve);
      const out = placed.indexOf(undefined);
      if (out >= 0) {
        marks = marks.toSpliced(out, 1);
        continue;
      }
      const ps = placed as Placed[];
      const i = ps.findIndex((p, k) => k > 0 && p.left - ps[k - 1]!.right < gap);
      if (i < 0) return { ps, pushed };
      const [a, b] = [ps[i - 1]!, ps[i]!];
      if (a.kind !== 'round' && b.kind !== 'round') return undefined;
      let drop: number;
      if (b.kind !== 'round') drop = i - 1;
      else if (a.kind !== 'round') drop = i;
      else if (a.dated !== b.dated) {
        drop = b.dated !== keepDated ? i : i - 1;
        pushed ||= keepDated;
      }
      // Of two alike, the one whose going leaves the shorter stretch bare.
      else drop = (ps[i + 1]?.left ?? width) - a.right <= b.left - (ps[i - 2]?.right ?? 0) ? i : i - 1;
      marks = marks.toSpliced(drop, 1);
    }
  };
  // The steps the scale may take, finest first: their round times inside the window, and the gap
  // between two of their labels.
  const plainPx = textPx(clock(to));
  // A phone's plot takes round times closer, five to its width: a week on a month's axis, say.
  const least = Math.min(TIME_STEP_PX, width / 5);
  const most = Math.floor(width / least) + 2;
  type Step = {
    inner: readonly number[];
    on: ReadonlySet<number>;
    usual: number | undefined;
    /** The time between two of its round times. */
    every: number;
  };
  /** The steps whose round times sit at least `apartPx` apart. */
  const stepsAt = (apartPx: number): Step[] => {
    const counts = Math.floor(width / apartPx) + 2;
    const steps: Step[] = [];
    for (let count = counts; count >= 1; count--) {
      const ticked = roundTicks(count);
      const spaced = ticked
        .slice(1)
        .map((t, i) => px(t) - px(ticked[i]!))
        .toSorted((x, y) => x - y);
      if ((spaced[Math.floor(spaced.length / 2)] ?? Infinity) < apartPx) continue;
      // A step whose times are mostly far enough apart, with a pair too close, loses one of the two
      // rather than the step: a day that skips an hour makes 00:00 to 06:00 five, a month's start can
      // fall a day after a week's. Either may go, as two steps: first the one opening a day stays (the
      // midnight, the 1st), then the other, where its label fits and the opener's, by an end, wouldn't.
      for (const opener of [true, false]) {
        const all: number[] = [];
        for (const t of ticked) {
          const before = all.at(-1);
          if (before === undefined || px(t) - px(before) >= apartPx) all.push(t);
          else if ((day(t) !== day(before)) === opener) all[all.length - 1] = t;
        }
        const inner = all.filter((t) => t > lo && t < to);
        // Round times finer than the labels name (noon and midnight in dates) would name one day twice.
        if (inner.some((t, i) => i > 0 && clock(t) === clock(inner[i - 1]!))) continue;
        if (steps.some((s) => s.inner.join() === inner.join())) continue;
        const apart = all
          .slice(1)
          .map((t, i) => px(t) - px(all[i]!))
          .toSorted((x, y) => x - y);
        const stepPx = apart[Math.floor(apart.length / 2)];
        const every = all
          .slice(1)
          .map((t, i) => t - all[i]!)
          .toSorted((x, y) => x - y)[Math.floor((all.length - 1) / 2)];
        steps.push({
          inner,
          on: new Set(all),
          usual: stepPx === undefined ? undefined : stepPx - plainPx,
          every: every ?? Infinity,
        });
      }
    }
    if (steps.length === 0) steps.push({ inner: [], on: new Set(), usual: undefined, every: Infinity });
    return steps;
  };
  let steps = stepsAt(least);
  // An end that reads like a round time: the finest scale's.
  const grid = new Set(roundTicks(most));
  // Read on the scale's terms: a midnight's date, else its time.
  const plain = (t: number) => (midnight(t) ? date(t) : clock(t));
  const alike = plain(from) === plain(to);
  type Choice = {
    ps: Placed[];
    /** The widest stretch without a label, as a share of the width. */
    bare: number;
    /** How far `bare` goes past the share allowed. */
    over: number;
    crowded: number;
    /** The least gap kept beside a label unlike the scale's, on its step. */
    edge: number;
    /** Its step's time between two round times. */
    every: number;
    /** It opens on a midnight, its step's round times before it unlabelled ("Dec 5 · 00:05" from 23:47). */
    bareEve: boolean;
    fine: number;
    end: number;
    start: number;
  };
  let best: Choice | undefined;
  /** Two labels or fewer: a dated opener and now, say, with the day between them unnamed. */
  const thin = (c: Choice) => c.ps.length <= 2;
  /** Covers the plot without crowding or leaving the eve unnamed: a coarser step can't do better. */
  const good = (c: Pick<Choice, 'over' | 'crowded' | 'bareEve'>) =>
    c.over === 0 && c.crowded === 0 && !c.bareEve;
  const better = (a: Choice, b: Choice) => {
    if (Math.abs(a.over - b.over) > 1e-6) return a.over < b.over;
    if (thin(a) !== thin(b)) return thin(b);
    if (a.crowded !== b.crowded) return a.crowded < b.crowded;
    if (a.bareEve !== b.bareEve) return b.bareEve;
    for (const k of ['fine', 'end', 'start'] as const) if (a[k] !== b[k]) return a[k] > b[k];
    return a.ps.length > b.ps.length;
  };
  // Dated first; the eve's only where the dated readings before it leave the eve without a label,
  // even closer than `edge`, and before a dated opener's keeping its place costs a midnight's date,
  // or after, where its place cost a plain neighbour ("Dec 3, 12:00 · Dec 4" without 18:00).
  const READINGS = [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ] as const;
  // `opening`: every choice left too much of the plot bare, so each opens on the window's start,
  // dated. `nowless`: a moving window's now isn't labelled, and leaves at most `NOW_SHARE` bare.
  // The best so far, after.
  const search = (opening: boolean, nowless = false): Choice | undefined => {
    const share = nowless ? NOW_SHARE : BARE_SHARE;
    for (const step of steps) {
      // Beside a label unlike the scale's, half its usual gap, at most a plain label's width (with no
      // scale to go by, that).
      const edge = Math.min(plainPx, Math.max(TICK_GAP_PX, (step.usual ?? Infinity) / 2));
      const onStep = (t: number) => !grid.has(t) || step.on.has(t);
      const starts = opening ? [true] : dates || moving || alike || !onStep(from) ? [false] : [true, false];
      const endings = dates || nowless ? [false] : moving ? [true] : onStep(to) ? [true, false] : [false];
      const judge = (ps: Placed[]): Omit<Choice, 'fine' | 'end' | 'start'> => {
        // Invariant 2: the widest stretch of the plot without a label.
        const edges = [0, ...ps.flatMap((p) => [p.left, p.right]), width];
        let bare = 0;
        for (let i = 0; i < edges.length; i += 2) bare = Math.max(bare, edges[i + 1]! - edges[i]!);
        const first = ps[0];
        return {
          ps,
          bare: bare / width,
          over: Math.max(0, bare / width - share),
          crowded: ps.filter((p, i) => i > 0 && p.left - ps[i - 1]!.right < edge - 1e-9).length,
          edge,
          every: step.every,
          bareEve:
            first !== undefined && first.kind === 'round' && midnight(first.t) && step.inner[0]! < first.t,
        };
      };
      for (const start of starts)
        for (const end of endings) {
          const marks: Mark[] = [
            ...(start ? [{ t: from, kind: 'start' as const }] : []),
            ...step.inner.map((t) => ({ t, kind: 'round' as const })),
            ...(end ? [{ t: to, kind: 'end' as const }] : []),
          ];
          let eveNamed = false;
          let pushed = false;
          for (const [keepDated, eve] of READINGS) {
            if (eve && eveNamed && !pushed) continue;
            const spaced = settle(marks, edge, keepDated, eve);
            const judged = spaced && judge(spaced.ps);
            // Closer than `edge` only where that covers more of the plot.
            const close = judged?.over === 0 ? undefined : settle(marks, TICK_GAP_PX, keepDated, eve);
            for (const choice of [judged, close && judge(close.ps)]) {
              if (choice === undefined) continue;
              const full: Choice = {
                ...choice,
                fine: step.inner.length,
                end: choice.ps.at(-1)?.kind === 'end' ? 1 : 0,
                start: choice.ps[0]?.kind === 'start' ? 1 : 0,
              };
              if (best === undefined || better(full, best)) best = full;
              if (!eve) eveNamed ||= !choice.bareEve;
            }
            // A dated opener that kept its place by pushing out its neighbour: the eve's reading may
            // keep both (`better` takes it only for more labels).
            pushed ||= !eve && spaced?.pushed === true && judged !== undefined && good(judged);
            if (judged !== undefined && good(judged) && !pushed) break;
          }
        }
      if (best !== undefined && good(best) && !thin(best)) break;
    }
    return best;
  };
  search(false);
  // A narrow plot whose round times all sit too far in (a zone at :45 past the hour, a 7-day phone
  // chart) opens on its start's date and time rather than leave its left side bare.
  if (best !== undefined && best.over > 0) search(true);
  // Failing that, round times as close as their labels allow: a phone's hour drawn as 90 minutes
  // (an alert rule's half-hour windows) on quarter hours 48px apart, not two labels and a gap.
  const closest = plainPx + TICK_GAP_PX;
  if (best !== undefined && best.over > 0 && closest < least) {
    steps = stepsAt(closest);
    search(false);
    if (best.over > 0) search(true);
  }
  // Now gives way to the round time its label crowds out (it would sit closer to the last one left
  // than `edge`) where keeping it leaves more than `NOW_SHARE` bare, giving way doesn't, and no
  // label is lost; on hours, where its minutes are finer than the scale reads. An hour's chart is
  // watched for its latest minutes: there, now keeps its label.
  if (moving && !dates && best !== undefined && best.bare > NOW_SHARE) {
    const kept = best;
    const now = kept.ps.at(-1);
    // As it reads: dated where no label names its day ("Dec 4, 00:59").
    const nowPx = now?.kind === 'end' ? now.right - now.left : textPx(clock(to));
    best = undefined;
    const nowless = search(false, true);
    const last = nowless?.ps.at(-1);
    best =
      nowless !== undefined &&
      last !== undefined &&
      last.right + nowless.edge > px(to) - nowPx &&
      nowless.every >= HOUR &&
      nowless.over === 0 &&
      nowless.crowded <= kept.crowded &&
      nowless.ps.length >= kept.ps.length
        ? nowless
        : kept;
  }
  return (best?.ps ?? []).map(({ t, text, anchor }) => ({ t, text, anchor }));
}

/** Tick labels: 11px, in the axis text color rather than TanStack's faded default (10px on a narrow chart). */
export const TICK_LABELS = { fontSize: 11, opacity: 1 } as const;

/** Every chart's paint: hairline gridlines, and labels in the secondary text colour. */
export const CHART_THEME = {
  grid: 'var(--chart-grid)',
  muted: 'var(--text-2)',
  foreground: 'var(--text-2)',
} as const;

/**
 * Gridlines in the `--chart-grid` hairline as it is: TanStack fades its grid group to 11%, which
 * would all but hide a colour that is already faint.
 */
export const GRID = { stroke: 'var(--chart-grid)', strokeOpacity: 1, strokeWidth: 1 } as const;

/** A value axis: its labels beside the gridlines, with no line or tick stubs of its own. */
export const valueAxis = <T>(ticks: {
  readonly values: readonly T[];
  readonly format: (value: T) => string;
}) => ({
  line: false,
  ticks: { ...ticks, line: false as const },
  tickLabels: TICK_LABELS,
});

const DAY = 86_400_000;

/**
 * Past a day and a half on a clock, round times every six hours at the least: a quarter of a day
 * reads at a glance ("Dec 2, 06:00, 12:00, 18:00, Dec 3"), every third hour of two days doesn't.
 */
const QUARTERS_FROM_MS = 1.5 * DAY;

/** Whether buckets spanning `extent` chart the page's `window`: they start and end near its ends. */
function coversWindow(
  extent: readonly [number, number],
  stepMs: number,
  window: { readonly from: number; readonly to: number } | undefined,
): window is { readonly from: number; readonly to: number } {
  const [first, last] = extent;
  // Within two buckets or 2% of the span: the API's clock and the page's needn't agree to the second.
  const slack = Math.max(2 * stepMs, (last - first) * 0.02);
  return (
    window !== undefined && Math.abs(window.from - first) <= slack && Math.abs(window.to - last) <= slack
  );
}

/**
 * The span a time chart's x scale draws: its buckets' `extent`, widened to
 * the page's `window` when they chart it, so the axis always ends on the
 * window's end, even when the last bucket stops short of it (the API's clock
 * behind the page's) rather than at that bucket's round edge.
 */
export function timeDomain(
  extent: readonly [number, number],
  stepMs: number,
  window: { readonly from: number; readonly to: number } | undefined,
): [number, number] {
  const [first, last] = extent;
  return coversWindow(extent, stepMs, window)
    ? [Math.min(first, window.from), Math.max(last, window.to)]
    : [first, last];
}

/** A local date's number of days since 1 January 1970, whatever the zone's hours that day. */
const dayNumber = (d: Date) => Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY);

/**
 * A local scale's round days, every other one counted from 1 January 1970 as a UTC scale's are.
 * d3 counts a zone's by the day of the month (…Dec 27, 29, 31, Jan 1, 3…): a month of 31 days
 * leaves one day between two labels, and the 3 days that taking either out leaves is too wide a
 * gap on a phone's week. Other steps pass as they are.
 */
function everyOtherDay(times: readonly Date[], domain: readonly [number, number]): readonly Date[] {
  const midnight = (d: Date) => d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0;
  const apart = times.slice(1).map((d, i) => dayNumber(d) - dayNumber(times[i]!));
  if (!times.every(midnight) || !apart.includes(2) || apart.some((n) => n !== 1 && n !== 2)) return times;
  const first = times[0]!;
  const days: Date[] = [];
  for (let k = -1; ; k++) {
    const d = new Date(first.getFullYear(), first.getMonth(), first.getDate() + k);
    if (d.getTime() > domain[1]) return days;
    if (d.getTime() >= domain[0] && dayNumber(d) % 2 === 0) days.push(d);
  }
}

/**
 * Every time chart's x axis: `timeTicks` over the plot's `domain`
 * (`timeDomain`), labelled by the span's format, its ends the page's `window`
 * when the buckets chart it, else the buckets' own. Day buckets are named
 * under their middles: at a day's start its date would sit on the edge of the
 * day before. `width` is the chart's, measured. A `moving` window always ends
 * on its now.
 */
export function timeAxis({
  domain,
  stepMs,
  window,
  width,
  utc,
  ticks,
  moving = false,
}: {
  domain: readonly [number, number];
  stepMs: number;
  window: { readonly from: number; readonly to: number } | undefined;
  width: number | undefined;
  utc: boolean;
  /** The x scale's own round times for about `count` ticks. */
  ticks: (count: number) => readonly Date[];
  /** The window moves with now: its end's label is now's, and never gives way. */
  moving?: boolean;
}) {
  const [first, last] = domain;
  const shift = stepMs >= DAY ? stepMs / 2 : 0;
  const clock = axisTimeFormat(last - first, utc);
  const midnight = clock(new Date(utc ? Date.UTC(2000, 0, 1) : new Date(2000, 0, 1).getTime()));
  // `axisTimeFormat`'s dates: every label a day's. A midnight's date may run inwards from its tick
  // near an end; a day bucket's, named under its middle, would then sit over the next day.
  const dates = last - first > CLOCK_AXIS_MS;
  const names: TimeNames = {
    clock: (t) => clock(new Date(t)),
    date: timeFormat(utc, { month: 'short', day: 'numeric' }),
    dated: timeFormat(utc, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
    day: timeFormat(utc, { year: 'numeric', month: 'numeric', day: 'numeric' }),
    midnight: (t) => !dates && clock(new Date(t)) === midnight,
  };
  const ends: [number, number] = coversWindow(domain, stepMs, window)
    ? [window.from, window.to]
    : [first + shift, last - shift];
  // Minutes into the day, on the chart's clock.
  const ofDay = (t: number) => {
    const d = new Date(t);
    return utc ? d.getUTCHours() * 60 + d.getUTCMinutes() : d.getHours() * 60 + d.getMinutes();
  };
  // Two days or so on a clock: quarters of a day, or halves where those crowd (a phone), or days.
  const quarters = !dates && last - first > QUARTERS_FROM_MS;
  const roundTimes = (count: number) => {
    const scaled = ticks(count);
    const times = (utc ? scaled : everyOtherDay(scaled, domain)).map((t) => t.getTime() + shift);
    return quarters ? times.filter((t) => ofDay(t) % (6 * 60) === 0) : times;
  };
  const ticked = timeTicks({
    domain,
    ends,
    // Less a y axis's labels, not the measured plot, so charts side by side pick the same ticks.
    width: (width || 600) - Y_AXIS_PX,
    round: roundTimes,
    names,
    dates,
    // A round time near an end may run inwards from its tick: a date, or a quarter of a day on a clock.
    inward: (dates || quarters) && shift === 0,
    moving,
  });
  const at = new Map(ticked.map((tick) => [tick.t, tick]));
  return {
    // The time axis keeps its baseline, a shade darker than the gridlines; no tick stubs.
    line: { stroke: 'var(--chart-axis)', strokeOpacity: 1 },
    ticks: {
      values: ticked.map((tick) => new Date(tick.t)),
      format: (value: Date) => at.get(value.getTime())?.text ?? names.clock(value.getTime()),
      line: false as const,
    },
    tickLabels: {
      ...TICK_LABELS,
      // `timeTicks` spaced them already; thinning would drop an end.
      thin: false,
      // Clear of the deployments' dots on the axis (`markerDots`).
      dy: 3,
      anchor: ({ value }: { value: unknown }) => at.get((value as Date).getTime())?.anchor ?? 'middle',
    },
  };
}

/** The decimals `x` is written to: 2 for 0.25, 0 for 250. */
const decimalsOf = (x: number): number => {
  let d = 0;
  while (d < 12 && !Number.isInteger(round(x * 10 ** d))) d++;
  return d;
};

/**
 * `text`, which a formatter printed for `value`, with its figure written to the decimals `step`
 * needs, in the unit the formatter chose: that's read off the figure it printed (1.3 for 1250 is in
 * thousands, seconds or K), so 1250 on 250 steps reads 1.25. A figure rounded to nothing (0.00 for
 * 0.004) is in the value's own unit.
 */
const toStep = (text: string, value: number, step: number): string => {
  const figure = /\d+(?:\.(\d+))?/.exec(text);
  if (figure === null) return text;
  const shown = Number(figure[0]);
  const per = shown === 0 ? 1 : 10 ** Math.round(Math.log10(Math.abs(value) / shown));
  const digits = Math.max(figure[1]?.length ?? 0, decimalsOf(step / per));
  const at = figure.index;
  return text.slice(0, at) + (Math.abs(value) / per).toFixed(digits) + text.slice(at + figure[0].length);
};

/** A label without padding zeros: `1s` for `1.0s`, `0.5%` for `0.50%`; dollars keep their cents unless they're 00. */
const trimmed = (text: string): string =>
  text.startsWith('$')
    ? text.replace(/\.00(?=\D*$)/, '')
    : text.replace(/(\.\d*?)0+(?=\D*$)/, '$1').replace(/\.(?=\D*$)/, '');

const FIGURE = /\d+(?:\.(\d+))?/;

/**
 * Labels written to one precision, the most any of them needs ("0.085, 0.090, 0.095, 0.100"), where
 * they're all in one unit; where the formatter moved to another between them ("750ms", "1s"), each
 * keeps its own, as a number in a sentence would.
 */
const evened = (labels: ReadonlyMap<number, string>): ReadonlyMap<number, string> => {
  const parts = [...labels].flatMap(([value, text]) => {
    const figure = FIGURE.exec(text);
    return figure === null || value === 0 ? [] : [{ value, text, figure }];
  });
  // The text around the figure, sign aside: the unit it's in ("#ms", "$#", "#K").
  const unitOf = ({ text, figure }: (typeof parts)[number]) =>
    `${text.slice(0, figure.index).replace(/^[-−]/, '')}#${text.slice(figure.index + figure[0].length)}`;
  if (new Set(parts.map(unitOf)).size !== 1) return labels;
  const digits = Math.max(0, ...parts.map((p) => p.figure[1]?.length ?? 0));
  const out = new Map(labels);
  for (const p of parts) {
    const at = p.figure.index;
    out.set(
      p.value,
      p.text.slice(0, at) + Number(p.figure[0]).toFixed(digits) + p.text.slice(at + p.figure[0].length),
    );
  }
  return out;
};

/**
 * A value formatter for ticks: the same text without padding zeros, `1s` for
 * `1.0s` and `0.5%` for `0.50%` (dollars keep their cents unless they're 00).
 * Given a linear axis's `step`, each figure keeps the decimals the step needs:
 * a formatter rounds a figure for reading on its own (a CLS of 0.09, 1.3s),
 * which on 0.002 steps prints 0.09 twice, and 1.25s as 1.3s. Given its
 * `ticks` too, they're written to one precision (`evened`): "0.090, 0.095,
 * 0.100", not "0.09, 0.095, 0.1".
 */
export function tickLabel(
  format: (value: number) => string,
  step?: number,
  ticks?: readonly number[],
): (value: number) => string {
  const one = (value: number) => {
    // Zero needs no unit, and with one ("0ms" under "1s") an axis reads in two.
    if (value === 0) return '0';
    return trimmed(step === undefined ? format(value) : toStep(format(value), value, step));
  };
  if (ticks === undefined) return one;
  const axis = evened(new Map(ticks.map((t) => [t, one(t)])));
  return (value) => axis.get(value) ?? one(value);
}

/**
 * `value` as it was given, in the unit `format` writes it in: a threshold of 99.5 reads "99.5%",
 * where a formatter rounding for a column prints "100%", and 2,500ms "2.5s". Its figure keeps every
 * digit the value has, and no padding zeros (dollars keep their cents); a figure in thousands that
 * would need more than the formatter gave it is written out whole ("1,234", not "1.234K").
 */
export function exactLabel(format: (value: number) => string, value: number): string {
  const text = format(value);
  const figure = FIGURE.exec(text);
  if (figure === null || value === 0) return trimmed(text);
  const shown = Number(figure[0]);
  // The unit the formatter chose, read off its figure as `toStep` does: 1.2 for 1,234 is in thousands.
  const per = shown === 0 ? 1 : 10 ** Math.round(Math.log10(Math.abs(value) / shown));
  const exact = round(Math.abs(value) / per);
  const given = figure[1]?.length ?? 0;
  const at = figure.index;
  const after = text.slice(at + figure[0].length);
  const digits = decimalsOf(exact);
  if (digits > given && per >= 1_000 && /^[KMBT]/.test(after))
    return text.slice(0, at) + Math.abs(value).toLocaleString('en') + after.slice(1);
  // Cents come in pairs: $12.50, not $12.5.
  const cents = text.startsWith('$') && digits > 0 ? 2 : 0;
  return trimmed(text.slice(0, at) + exact.toFixed(Math.max(given, digits, cents)) + after);
}

const MINUTE = 60_000;
/** Bucket sizes merged buckets may take: round ones, so a bar still starts on the hour or a clean minute. */
const MERGED_STEPS = [1, 2, 5, 10, 15, 20, 30, 60, 120, 180, 360, 720, 1440, 2880, 10_080].map(
  (m) => m * MINUTE,
);

export interface Buckets {
  readonly timestamps: readonly number[];
  readonly stepMs: number;
  readonly values: ReadonlyArray<ReadonlyArray<number | null>>;
}

/**
 * Buckets merged into wider ones until at most `max` are left: the coarsest
 * an endpoint can't serve itself, such as minutes into 5-minute bars. Merged
 * buckets start on multiples of their size. Counts are summed; a rate takes
 * its `peak`, the source bucket whose series add up to the most, so a busy
 * minute held up against a per-minute threshold isn't averaged away.
 */
export function mergeBuckets(buckets: Buckets, max: number, how: 'sum' | 'peak' | 'low' = 'sum'): Buckets {
  const { timestamps, stepMs } = buckets;
  if (timestamps.length <= max) return buckets;
  const first = timestamps[0] ?? 0;
  const last = timestamps.at(-1) ?? first;
  const step = MERGED_STEPS.find(
    (s) => s > stepMs && s % stepMs === 0 && Math.floor(last / s) - Math.floor(first / s) + 1 <= max,
  );
  if (step === undefined) return buckets;
  const starts: number[] = [];
  const slot = new Map<number, number>();
  for (const t of timestamps) {
    const start = Math.floor(t / step) * step;
    if (!slot.has(start)) {
      slot.set(start, starts.length);
      starts.push(start);
    }
  }
  if (how !== 'sum') {
    // Per merged bucket, the source bucket with the highest total (or the lowest of those with any
    // value): its values, series by series.
    const best: Array<{ i: number; total: number } | undefined> = starts.map(() => undefined);
    timestamps.forEach((t, i) => {
      if (how === 'low' && buckets.values.every((s) => (s[i] ?? null) === null)) return;
      const j = slot.get(Math.floor(t / step) * step)!;
      const total = buckets.values.reduce((n, s) => n + (Number.isFinite(s[i]) ? (s[i] ?? 0) : 0), 0);
      if (!best[j] || (how === 'peak' ? total > best[j].total : total < best[j].total))
        best[j] = { i, total };
    });
    const values = buckets.values.map((series) =>
      best.map((b) => (b === undefined ? null : (series[b.i] ?? null))),
    );
    return { timestamps: starts, stepMs: step, values };
  }
  const values = buckets.values.map((series) => {
    const sums: Array<number | null> = starts.map(() => null);
    series.forEach((v, i) => {
      const t = timestamps[i];
      if (t === undefined || v === null || !Number.isFinite(v)) return;
      const j = slot.get(Math.floor(t / step) * step)!;
      sums[j] = (sums[j] ?? 0) + v;
    });
    return sums;
  });
  return { timestamps: starts, stepMs: step, values };
}
