/**
 * The arithmetic the console's charts share: y ticks on round numbers (whole
 * ones when every value is whole, decades on a log scale, never more than
 * five), time ticks every chart of a page agrees on, tick labels without
 * padding zeros, and how many bars a width holds, with buckets merged until
 * they fit.
 */
import { axisTimeFormat } from '../domain/time.ts';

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
}

/** Intervals a plot `height` px tall has room for: one per ~32px, two to four. */
export const intervalsFor = (height: number): number => Math.min(4, Math.max(2, Math.floor(height / 32)));

/**
 * A linear axis from 0 up to a round number at or above `max`, on a step of
 * 1, 2 or 5 × 10ⁿ (or 25, 250…): the step whose last tick sits closest above
 * the data within `intervals`, preferring more ticks on a tie. Whole steps
 * only for `integer` data, so a count axis never reads 0.5.
 */
export function linearAxis(max: number, { integer = false, intervals = 4 } = {}): Axis {
  const top = max > 0 && Number.isFinite(max) ? max : 1;
  const exponent = Math.floor(Math.log10(top / intervals));
  let best: { step: number; n: number } | undefined;
  for (let e = exponent - 1; e <= exponent + 2; e++) {
    for (const m of [1, 2, 2.5, 5]) {
      // 2.5 × 10ⁿ only where it stays whole (25, 250…): a formatter rounding 2.5 or 0.25 would print one tick twice.
      if (m === 2.5 && e < 1) continue;
      const step = m * 10 ** e;
      if (integer && step < 1) continue;
      const n = Math.ceil(top / step - 1e-9);
      if (n > intervals) continue;
      if (!best || n * step < best.n * best.step - 1e-9) best = { step, n };
    }
  }
  const { step, n } = best ?? { step: top, n: 1 };
  const ticks = Array.from({ length: n + 1 }, (_, i) => round(i * step));
  return { domain: [0, ticks.at(-1)!], ticks };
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
/** About how wide a 12px tick label is: tabular figures and letters, narrower colons and spaces. */
const labelPx = (text: string) => {
  const narrow = text.replace(/[\p{L}\p{N}]/gu, '').length;
  return (text.length - narrow) * 6.8 + narrow * 3.6;
};

/**
 * An x axis's time ticks, epoch ms: both ends of `ends` (the page's window,
 * so every chart on it reads the same labels whatever its buckets), and
 * between them round times (`round(count)`, a time scale's ticks for about
 * `count` of them) at least `TIME_STEP_PX` apart, the most that fit, a round
 * time within a label's width of an end's label giving way to it. Except
 * where that would leave a hole in the scale ("Oct 30, Nov 3, Nov 5", or
 * "Nov 23, Nov 25, Nov 29"), or where the end reads as a round time off the
 * scale's step ("01:00, 03:00, 06:00"): that end's label gives way instead.
 * `domain` is the plot's extent, `width` its pixels, and `label` the text a tick shows;
 * the start's label is drawn from its tick rightwards and the end's leftwards
 * (`tickAnchor`), so neither leaves the plot.
 */
export function timeTicks({
  domain,
  ends,
  width,
  round: roundTicks,
  label,
}: {
  domain: readonly [number, number];
  ends: readonly [number, number];
  width: number;
  round: (count: number) => readonly number[];
  label: (t: number) => string;
}): number[] {
  const from = Math.max(ends[0], domain[0]);
  const to = Math.min(ends[1], domain[1]);
  if (!(to > from) || !(width > 0)) return [];
  // Spacing is judged on the window, not each chart's buckets, so charts side by side decide alike.
  const px = (t: number) => ((t - from) / (to - from)) * width;
  const textPx = (t: number) => labelPx(label(t));
  if (px(from) + textPx(from) + TICK_GAP_PX > px(to) - textPx(to)) return [from];
  // A round time keeps a label's width clear of an end label: closer, the pair reads as one crowded
  // label ("18:55 00:00") rather than two marks on a scale.
  const fromRight = px(from) + 2 * textPx(from);
  const toLeft = px(to) - 2 * textPx(to);
  // A round time named like an end and near it would name that end twice ("Nov 28, Nov 28"); a day
  // away on a clock ("03:00 … 03:00") it's another time, and stays.
  const namesEnd = (t: number, end: number) => label(t) === label(end) && Math.abs(t - end) < (to - from) / 2;
  const beforeEnd = (t: number) => px(t) + textPx(t) / 2 <= toLeft && !namesEnd(t, to);
  // Without the end's label, the last round time needs only to fit inside the plot, centred.
  const bareEnd = (t: number) => px(t) + textPx(t) / 2 <= width;
  const roundTimes = (clear: (t: number) => boolean) => {
    let best: number[] = [];
    // From a few more than fit: a scale's round times for `count` can come out sparser, and the
    // spacing check below drops a set that comes out too dense.
    for (let count = Math.floor(width / TIME_STEP_PX) + 2; count >= 1; count--) {
      const inner = roundTicks(count).filter((t) => t > from && t < to);
      if (inner.some((t, i) => i > 0 && px(t) - px(inner[i - 1]!) < TIME_STEP_PX)) continue;
      // Round times finer than the labels name (noon and midnight under a date-only format) would repeat one.
      if (new Set(inner.map(label)).size < inner.length) continue;
      const kept = inner.filter(clear);
      if (kept.length > best.length) best = kept;
    }
    return best;
  };
  const startClear = (t: number) => px(t) - textPx(t) / 2 >= fromRight && !namesEnd(t, from);
  // Without the start's label, the first round time needs only to fit inside the plot, centred.
  const bareStart = (t: number) => px(t) - textPx(t) / 2 >= 0;
  const withStart = roundTimes((t) => startClear(t) && beforeEnd(t));
  const bare = roundTimes((t) => bareStart(t) && beforeEnd(t));
  // An end named like one of the scale's round times (a bucket's edge, "01:00" on an hourly scale)
  // reads as a tick of it: off the step from the next round time, the scale reads as uneven ("01:00,
  // 03:00, 06:00", "21:00, 01:00"), so its label gives way. One that isn't ("17:43") reads as the edge.
  const grid = new Set(roundTicks(Math.floor(width / TIME_STEP_PX) + 2).map(label));
  const offStep = (end: number, near: number | undefined, next: number | undefined) => {
    if (near === undefined || next === undefined || !grid.has(label(end))) return false;
    const step = Math.abs(next - near);
    // Months aren't all one length: a step within a twentieth of the next is the same step.
    return Math.abs(Math.abs(near - end) - step) > step / 20;
  };
  // The start's label pushed out a round time that it sits within a step of, or that leaves a hole
  // of more than a step and a half before the next: that round time stays, the start's label goes.
  const [a, b] = bare;
  const [w0, w1] = withStart;
  const startGives =
    offStep(from, w0, w1) ||
    (a !== undefined &&
      b !== undefined &&
      w0 !== undefined &&
      a < w0 &&
      bare.length >= withStart.length &&
      (px(a) - px(from) < px(b) - px(a) || px(w0) - px(from) > 1.5 * (px(w1 ?? to) - px(w0))));
  const opening = startGives ? bareStart : startClear;
  const inner = startGives ? bare : withStart;
  // The end's label pushed out a round time and leaves a hole of more than a step and a half after
  // the last one kept: that round time stays, the end's label goes (a hole reads as a missing day).
  const open = roundTimes((t) => opening(t) && bareEnd(t));
  const last = inner.at(-1);
  const before = inner.at(-2) ?? (startGives ? undefined : from);
  const endGives =
    offStep(to, last, inner.at(-2)) ||
    (last !== undefined &&
      before !== undefined &&
      open.length > inner.length &&
      open.at(-1)! > last &&
      px(to) - px(last) > 1.5 * (px(last) - px(before)));
  if (endGives) return startGives ? open : [from, ...open];
  return startGives ? [...inner, to] : [from, ...inner, to];
}

/**
 * How a time tick's label sits on it: the window's `start` runs right from its
 * tick and its `end` left; a round time that opens or closes the axis (an
 * end's label gave way to it) is centred on its tick.
 */
export function tickAnchor(
  ticks: readonly number[],
  t: number,
  start: number | undefined = ticks[0],
  end: number | undefined = ticks.at(-1),
): 'start' | 'middle' | 'end' {
  if (ticks.length > 1 && t === ticks.at(-1) && t === end) return 'end';
  return t === ticks[0] && t === start ? 'start' : 'middle';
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

/**
 * Every time chart's x axis: `timeTicks` over the plot's `domain`
 * (`timeDomain`), labelled by the span's format, its ends the page's `window`
 * when the buckets chart it, else the buckets' own. Day
 * buckets are named under their middles: at a day's start its date would sit
 * on the edge of the day before. `width` is the chart's, measured.
 */
export function timeAxis({
  domain,
  stepMs,
  window,
  width,
  utc,
  ticks,
}: {
  domain: readonly [number, number];
  stepMs: number;
  window: { readonly from: number; readonly to: number } | undefined;
  width: number | undefined;
  utc: boolean;
  /** The x scale's own round times for about `count` ticks. */
  ticks: (count: number) => readonly Date[];
}) {
  const [first, last] = domain;
  const shift = stepMs >= DAY ? stepMs / 2 : 0;
  const format = axisTimeFormat(last - first, utc);
  const ends: [number, number] = coversWindow(domain, stepMs, window)
    ? [window.from, window.to]
    : [first + shift, last - shift];
  const values = timeTicks({
    domain,
    ends,
    // Less a y axis's labels, not the measured plot, so charts side by side pick the same ticks.
    width: (width || 600) - Y_AXIS_PX,
    round: (count) => ticks(count).map((t) => t.getTime() + shift),
    label: (t) => format(new Date(t)),
  });
  return {
    // The time axis keeps its baseline, a shade darker than the gridlines; no tick stubs.
    line: { stroke: 'var(--chart-axis)', strokeOpacity: 1 },
    ticks: { values: values.map((t) => new Date(t)), format, line: false as const },
    tickLabels: {
      ...TICK_LABELS,
      // `timeTicks` spaced them already; thinning would drop an end.
      thin: false,
      anchor: ({ value }: { value: unknown }) =>
        tickAnchor(values, (value as Date).getTime(), Math.max(ends[0], first), Math.min(ends[1], last)),
    },
  };
}

/**
 * A value formatter for ticks: the same text without padding zeros, `1s` for
 * `1.0s` and `0.5%` for `0.50%` (dollars keep their cents unless they're 00).
 */
export function tickLabel(format: (value: number) => string): (value: number) => string {
  return (value) => {
    const text = format(value);
    return text.startsWith('$')
      ? text.replace(/\.00(?=\D*$)/, '')
      : text.replace(/(\.\d*?)0+(?=\D*$)/, '$1').replace(/\.(?=\D*$)/, '');
  };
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
export function mergeBuckets(buckets: Buckets, max: number, how: 'sum' | 'peak' = 'sum'): Buckets {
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
  if (how === 'peak') {
    // Per merged bucket, the source bucket with the highest total: its values, series by series.
    const best: Array<{ i: number; total: number } | undefined> = starts.map(() => undefined);
    timestamps.forEach((t, i) => {
      const j = slot.get(Math.floor(t / step) * step)!;
      const total = buckets.values.reduce((n, s) => n + (Number.isFinite(s[i]) ? (s[i] ?? 0) : 0), 0);
      if (!best[j] || total > best[j].total) best[j] = { i, total };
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
