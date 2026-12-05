/**
 * The console's time series chart (TanStack Charts' framework-free host):
 * lines, stacked areas, stacked or grouped bars over a time axis, with the
 * page's shared cursor, deployment markers, reference lines (a threshold, a
 * vital's bounds) named in the legend's line rather than over the data, and
 * drag-to-zoom, which reports the window it chose. The bucket still counting
 * is drawn in its series' colour, hatched: it's often the spike that matters.
 *
 * The chart is data (`TimeChartArgs`), drawn by a mount: the view stays pure,
 * a test sees the args, and a new answer updates the drawing in place.
 */
import { areaY, barY, type ChartScene, defineChart, dot, lineY, rect, ruleY } from '@tanstack/charts';
import { crosshair } from '@tanstack/charts/crosshair';
import { type ChartCursorController, createChartCursor, cursorHost } from '@tanstack/charts/cursor';
import { mountChart } from '@tanstack/charts/dom';
import { scaleLinear } from '@tanstack/charts/scales/linear';
import { tooltip } from '@tanstack/charts/tooltip';
import { portal } from '@tanstack/charts/tooltip/portal';
import { scaleLog, scaleTime, scaleUtc } from 'd3-scale';
import { Effect, Option, Queue, Schema, Stream } from 'effect';
import { Component, Mount } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { fmtNum } from '#domain/format';
import { dotsOnly, formatterFor, STEADY_REQUESTS } from '#domain/series';
import { bucketFormat, timeFormat } from '#domain/time';
import {
  BAR_SLOT_PX,
  barBudget,
  CHART_THEME,
  exactLabel,
  GRID,
  intervalsFor,
  linearAxis,
  linearRange,
  logAxis,
  mergeBuckets,
  roomFor,
  tickLabel,
  timeAxis,
  timeDomain,
  valueAxis,
} from './axis.ts';
import { ChartFrames } from './ChartFrames.ts';
import { ChartGroup } from './ChartGroup.ts';
import { ChartEmpty, type LegendItem } from './Legend.ts';
import {
  type ChartMarker,
  clusterMarkers,
  geometryOf,
  markerLabelTop,
  markersWithin,
  measureLabels,
  PLOT_TOP_PX,
  type PlotGeometry,
} from './overlay.ts';
import { dragToZoom } from './plot.ts';

const Value = Schema.NullOr(Schema.Finite);

export const ChartSeries = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  color: Schema.String,
  values: Schema.Array(Value),
  /**
   * The requests behind each value of an estimate (a percentile, a share): a line or area joins
   * only values on `STEADY_REQUESTS` or more, the rest are dots, and the tooltip says how many.
   */
  samples: Schema.optional(Schema.Array(Value)),
  /** Each value is what its bucket added up: a line stops at the last bucket that's over. */
  counts: Schema.optional(Schema.Boolean),
  /** Every value a dot, none joined: an estimate known to stand on too few samples for a line. */
  dots: Schema.optional(Schema.Boolean),
});
export type ChartSeries = typeof ChartSeries.Type;

/** `grouped-bar` sets a bucket's series side by side, for counts that aren't parts of one whole. */
export const TimeChartKind = Schema.Literals(['line', 'area', 'bar', 'grouped-bar']);
export type TimeChartKind = typeof TimeChartKind.Type;

const Reference = Schema.Struct({
  value: Schema.Finite,
  /** Named with its value in the legend's line (`referenceItems`) and the tooltip: "Threshold 1s", "Good ≤ 2.5s". */
  label: Schema.String,
});
type Reference = typeof Reference.Type;

export const TimeChartArgs = Schema.Struct({
  /** Bucket starts, epoch ms, oldest first. */
  timestamps: Schema.Array(Schema.Finite),
  stepMs: Schema.Finite,
  series: Schema.Array(ChartSeries),
  /** Areas and bars stack their series; lines and grouped bars don't. */
  kind: TimeChartKind,
  /** The series' unit (`formatterFor`): formats axis ticks and tooltip values. */
  unit: Schema.String,
  log: Schema.Boolean,
  height: Schema.Finite,
  /** The y axis reaches at least this high, so a flat zero doesn't fill the chart. */
  minTop: Schema.optional(Schema.Finite),
  /**
   * A dashed line across the plot, e.g. "Threshold 1s". The plot writes nothing over its data: the
   * legend's line names it (`referenceItems`), and the tooltip.
   */
  threshold: Schema.optional(Reference),
  /** More reference lines (a vital's good and poor bounds), named alike; drawn where the y axis reaches. */
  guides: Schema.optional(Schema.Array(Reference)),
  /**
   * The y axis labels of the charts drawn in this one's place in turn (`yLabels` of each): the room
   * left of the plot fits the widest, so the plot keeps its place as another is picked.
   */
  yLabelsFor: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Lines: the y axis fits the data rather than starting at 0, for a level whose movement matters
   * more than its size; it still reaches `minTop`, and every value in `include`.
   */
  fit: Schema.optional(Schema.Boolean),
  include: Schema.optional(Schema.Array(Schema.Finite)),
  /** Spans of the y axis shaded under the plot in a tone (a vital's needs-improvement and poor), `to` open-ended when null. */
  bands: Schema.optional(
    Schema.Array(
      Schema.Struct({
        from: Schema.Finite,
        to: Schema.NullOr(Schema.Finite),
        tone: Schema.Literals(['warn', 'bad']),
      }),
    ),
  ),
  /** How bars too dense for the width merge into wider buckets: counts `sum`, a rate keeps its `peak`. */
  merge: Schema.optional(Schema.Literals(['sum', 'peak'])),
  /** The series to bring forward, the others faint behind it (a table's open row, a hovered name). */
  highlight: Schema.optional(Schema.String),
  ariaLabel: Schema.String,
  /** The stage's deployments, drawn where they went live. */
  markers: Schema.Array(Schema.Struct({ ts: Schema.Finite, label: Schema.String, detail: Schema.String })),
  utc: Schema.Boolean,
  /**
   * The page's window, epoch ms: each chart labels its ends, so charts of other bucket sizes read
   * alike. A window that ended before now cuts its last bucket short where it ends.
   */
  window: Schema.optional(Schema.Struct({ from: Schema.Finite, to: Schema.Finite })),
  /** Now, as the answer was read: the bucket now falls in is still counting. */
  now: Schema.Finite,
  /** A drag across the plot zooms the window. */
  zoomable: Schema.Boolean,
});
export type TimeChartArgs = typeof TimeChartArgs.Type;

interface Row {
  /** The bucket's start. */
  readonly t: Date;
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly v: number | null;
}

/** Grouped bars: the share of a bucket the group leaves empty, split between its two sides. */
const GROUP_GAP = 0.2;
/** And the share of each bar's own slot left between neighbors in a group. */
const BAR_GAP = 0.15;

const present = (v: number | null | undefined): v is number =>
  v !== null && v !== undefined && Number.isFinite(v);

/** The smallest positive value and the largest value drawn: the tallest stack for stacked kinds. */
function extent(
  values: ReadonlyArray<ReadonlyArray<number | null>>,
  length: number,
  stacked: boolean,
): { min: number; max: number } {
  let max = 0;
  let min = Number.POSITIVE_INFINITY;
  for (let i = 0; i < length; i++) {
    let stack = 0;
    for (const series of values) {
      const v = series[i];
      if (!present(v)) continue;
      if (stacked) stack += Math.max(v, 0);
      else max = Math.max(max, v);
      if (v > 0) min = Math.min(min, v);
    }
    if (stacked) max = Math.max(max, stack);
  }
  return { min: Number.isFinite(min) ? min : 1, max };
}

/** The lowest value drawn, or undefined when there's none. */
function lowest(values: ReadonlyArray<ReadonlyArray<number | null>>): number | undefined {
  let low = Number.POSITIVE_INFINITY;
  for (const series of values) for (const v of series) if (present(v)) low = Math.min(low, v);
  return Number.isFinite(low) ? low : undefined;
}

/** The values a series' line runs through: estimates on enough requests to join a neighbour. */
function lineValues(s: ChartSeries): ReadonlyArray<number | null> {
  const { samples } = s;
  if (s.dots) return s.values.map(() => null);
  if (samples === undefined) return s.values;
  if (dotsOnly(samples)) return s.values.map(() => null);
  return s.values.map((v, i) => ((samples[i] ?? 0) >= STEADY_REQUESTS ? v : null));
}

/** The values a line or area draws as dots: one with no value on either side, and every estimate on too few requests. */
function dotted(s: ChartSeries, kind: TimeChartKind): boolean[] {
  const joined = kind === 'line' || kind === 'area' ? lineValues(s) : s.values;
  return s.values.map(
    (v, i) => present(v) && (!present(joined[i]) || (!present(joined[i - 1]) && !present(joined[i + 1]))),
  );
}

/**
 * How a series is drawn, for its legend entry: as a line (or area, or bars), as dots alone (a daily
 * cron's runs, a quiet app's p95), or not at all (a p99 without the requests for one).
 */
export function seriesMarks(s: ChartSeries, kind: TimeChartKind): { line: boolean; dots: boolean } {
  if (kind !== 'line' && kind !== 'area')
    return { line: s.values.some((v) => present(v) && v !== 0), dots: false };
  const dots = dotted(s, kind);
  return { line: s.values.some((v, i) => present(v) && !dots[i]), dots: dots.some(Boolean) };
}

/** Whether there's anything to draw: a value at all, and for bars one that isn't 0. */
export function hasData(series: ReadonlyArray<ChartSeries>, kind: TimeChartKind): boolean {
  const bars = kind === 'bar' || kind === 'grouped-bar';
  return series.some((s) => s.values.some((v) => present(v) && (!bars || v !== 0)));
}

/** The buckets, merged when bars are too dense for the width. */
const fitted = (args: TimeChartArgs, width: number) => {
  const bars = args.kind === 'bar' || args.kind === 'grouped-bar';
  const budget =
    args.merge !== undefined && bars && width > 0
      ? args.kind === 'grouped-bar'
        ? Math.max(6, Math.floor(barBudget(width) / (args.series.length + 1)))
        : barBudget(width)
      : undefined;
  if (budget === undefined) return { timestamps: args.timestamps, stepMs: args.stepMs, series: args.series };
  const merged = mergeBuckets(
    { timestamps: args.timestamps, stepMs: args.stepMs, values: args.series.map((s) => s.values) },
    budget,
    args.merge ?? 'sum',
  );
  return merged.timestamps === args.timestamps
    ? { timestamps: args.timestamps, stepMs: args.stepMs, series: args.series }
    : {
        timestamps: merged.timestamps,
        stepMs: merged.stepMs,
        // Merged buckets' requests aren't the source buckets': they go.
        series: args.series.map((s, i) => ({ ...s, values: merged.values[i]!, samples: undefined })),
      };
};

/** A hatch's tile, and the stripe of the series' full colour across it; the rest is that colour washed out. */
const HATCH_TILE_PX = 6;
const HATCH_STRIPE_PX = 4;

/** The bars of a stack this tall list only the parts a bucket has in their tooltip, not a column of zeros. */
const TOOLTIP_PARTS = 4;

const SVG = 'http://www.w3.org/2000/svg';

/** Every chart's hatches share the page's ids: each chart numbers its own. */
let hatchCharts = 0;

/**
 * The hatches a chart's bars still counting fill with, by the fill they hatch (a series' colour,
 * or its faded colour behind a highlighted one): `url(#…)` paints of patterns `paintHatches` draws.
 */
class Hatches {
  readonly #prefix = `chart-hatch-${++hatchCharts}`;
  #fills = new Map<string, string>();
  /** Starts the next drawing's set. */
  reset() {
    this.#fills = new Map();
  }
  /** The paint for a bar of `fill` still counting. */
  of(fill: string): string {
    let id = this.#fills.get(fill);
    if (id === undefined) {
      id = `${this.#prefix}-${this.#fills.size}`;
      this.#fills.set(fill, id);
    }
    return `url(#${id})`;
  }
  /** Draws the patterns into `defs`, an SVG the chart's own paints can reach (one document). */
  paint(defs: SVGDefsElement) {
    const doc = defs.ownerDocument;
    const node = (name: string, attrs: Record<string, string | number>) => {
      const el = doc.createElementNS(SVG, name);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
      return el;
    };
    defs.replaceChildren(
      ...[...this.#fills].map(([fill, id]) => {
        const pattern = node('pattern', {
          id,
          patternUnits: 'userSpaceOnUse',
          width: HATCH_TILE_PX,
          height: HATCH_TILE_PX,
          patternTransform: 'rotate(45)',
        });
        pattern.append(
          node('rect', {
            width: HATCH_TILE_PX,
            height: HATCH_TILE_PX,
            fill: `color-mix(in srgb, ${fill} 50%, var(--surface))`,
          }),
          node('rect', { width: HATCH_STRIPE_PX, height: HATCH_TILE_PX, fill }),
        );
        return pattern;
      }),
    );
  }
}

type Fitted = ReturnType<typeof fitted>;

/**
 * Where a chart's data ends (`end`): now, or a window's end that's past. The bucket it falls in is
 * partial, still counting or cut short, and drawn apart from those that are over: a few minutes'
 * count, or a percentile of a bucket's first few requests, isn't a drop or a sudden improvement.
 */
export function partOf(args: TimeChartArgs, fit: Fitted = fitted(args, 0)) {
  const { timestamps, stepMs, series } = fit;
  const bars = args.kind === 'bar' || args.kind === 'grouped-bar';
  const end = args.window === undefined ? args.now : Math.min(args.now, args.window.to);
  const partial = (t: number) => t + stepMs > end;
  const cut = timestamps.findIndex(partial);
  // A line runs on to the partial bucket dashed, from the bucket before it. Not an estimate on too few
  // requests to join a line (the tooltip has it), nor a series drawn as dots alone.
  const ledInto = (s: ChartSeries): boolean =>
    args.kind === 'line' &&
    cut >= 1 &&
    present(s.values[cut]) &&
    present(s.values[cut - 1]) &&
    s.dots !== true &&
    (s.samples === undefined || (!dotsOnly(s.samples) && (s.samples[cut] ?? 0) >= STEADY_REQUESTS));
  // What the y axis fits: every value a mark draws, so an estimate of the partial bucket that isn't
  // drawn doesn't stretch it.
  const values = series.map((s) =>
    !bars && !s.counts && cut >= 0 && !ledInto(s) ? s.values.map((v, i) => (i >= cut ? null : v)) : s.values,
  );
  return { end, partial, cut, ledInto, values };
}

/**
 * A bucket's name in the tooltip, by its start: "14:00 – 14:30", with its day where the chart's
 * ends fall on two ("Dec 2, 23:30 – 00:00"). The partial bucket says which it is: still counting
 * ("23:00 – 23:14, so far"), or cut short by a window that ended mid-bucket ("06:30 – 06:47").
 */
export function bucketTitle(args: TimeChartArgs, fit: Fitted = fitted(args, 0)): (start: number) => string {
  const { timestamps, stepMs } = fit;
  const first = timestamps[0] ?? 0;
  const domain = timeDomain([first, (timestamps.at(-1) ?? first) + stepMs], stepMs, args.window);
  const { end, partial } = partOf(args, fit);
  // A UTC day bucket starts at midnight, so its date alone names it (in local time it may not).
  const day = stepMs >= 86_400_000;
  const bucket =
    day && args.utc
      ? timeFormat(true, { month: 'short', day: 'numeric' })
      : bucketFormat(domain[0], domain[1], args.utc);
  const clock = timeFormat(args.utc, { hour: '2-digit', minute: '2-digit' });
  // A partial bucket's start and end, or its start alone where they read alike (a minute's, seconds in).
  const upTo = (start: number) =>
    clock(end) === clock(start) ? bucket(start) : `${bucket(start)} – ${clock(end)}`;
  return (start) =>
    !partial(start)
      ? day
        ? bucket(start)
        : `${bucket(start)} – ${clock(start + stepMs)}`
      : end < args.now
        ? // Cut short by a window that ended mid-bucket, before the answer was read.
          day
          ? `${bucket(start)}, until ${clock(end)}`
          : upTo(start)
        : `${day ? bucket(start) : upTo(start)}, so far`;
}

/** The y axis a chart's `values` (`partOf`) are drawn on. */
function yAxisOf(args: TimeChartArgs, values: ReadonlyArray<ReadonlyArray<number | null>>, length: number) {
  const { kind, log } = args;
  const stacked = (kind === 'bar' || kind === 'area') && values.length > 1;
  const { min, max } = extent(values, length, stacked);
  const thresholdValue = args.threshold?.value;
  const above = Math.max(max, args.minTop ?? 0, thresholdValue !== undefined ? thresholdValue * 1.15 : 0);
  // A share tops out at 100%: a threshold at or near it doesn't stretch the axis past (to 150%).
  const top =
    args.unit === 'percent' && Math.max(max, args.minTop ?? 0, thresholdValue ?? 0) <= 100
      ? Math.min(above, 100)
      : above;
  // The plot's height: the chart's, less the x axis and the room above it.
  const plotHeight = args.height - 24 - PLOT_TOP_PX;
  const integer = values.every((s) => s.every((v) => v === null || Number.isInteger(v)));
  const floor = args.fit === true && kind === 'line' && !log ? lowest(values) : undefined;
  return log
    ? logAxis(min, Math.max(top, min))
    : floor !== undefined
      ? linearRange(Math.min(floor, ...(args.include ?? [])), Math.max(top, ...(args.include ?? [])), {
          integer,
          intervals: intervalsFor(plotHeight),
        })
      : linearAxis(top, { integer, intervals: intervalsFor(plotHeight), room: roomFor(plotHeight) });
}

/** A chart's y axis as it draws it, before a width merges its bars (a peak merge keeps the top). */
const axisOf = (args: TimeChartArgs) => {
  const fit = fitted(args, 0);
  const { values } = partOf(args, fit);
  return yAxisOf(args, values, fit.timestamps.length);
};

/** A chart's y axis labels as it draws them: what `yLabelsFor` of a chart taking turns with it holds. */
export const yLabels = (args: TimeChartArgs): string[] => {
  const axis = axisOf(args);
  return axis.ticks.map(tickLabel(formatterFor(args.unit), axis.step, axis.ticks));
};

/** The reference lines a chart draws: its threshold, and each guide the y axis reaches. */
const drawnReferences = (args: TimeChartArgs, domain: readonly [number, number]): Reference[] => [
  ...(args.threshold === undefined ? [] : [args.threshold]),
  ...(args.guides ?? []).filter((g) => g.value >= domain[0] && g.value <= domain[1]),
];

/**
 * A reference line's value as the legend and tooltip say it, in the chart's unit and as it was given
 * (`exactLabel`): "Threshold 99.5%", not a tick's rounded "100%"; "Good ≤ 2.5s"; and "Threshold 0%",
 * where a tick's 0 drops its unit (an axis reads in one).
 */
const referenceValue = (reference: Reference, unit: string): string =>
  exactLabel(formatterFor(unit), reference.value);

/**
 * A reference line's row in the tooltip. A relation its name ends on ("Good ≤") goes with the value,
 * as TanStack says each row as "label: value": "Good: ≤ 2.5s", not "Good ≤: 2.5s".
 */
const referenceRow = (reference: Reference, unit: string): { label: string; value: string } => {
  const value = referenceValue(reference, unit);
  const relation = /\s*([<>=≤≥])$/u.exec(reference.label);
  return relation === null
    ? { label: reference.label, value }
    : { label: reference.label.slice(0, relation.index), value: `${relation[1]} ${value}` };
};

/**
 * The reference lines' dashes: grey, not a series' colour (a threshold is a reference, not an
 * error), with the legend's swatch drawn alike (`.legend-swatch[data-mark='reference']`).
 */
const REFERENCE_STROKE = 'var(--text-2)';
const REFERENCE_OPACITY = 0.8;
export const REFERENCE_DASH = '4 3';
/** The dashes' colour as one value, for the keys drawn outside the plot. */
const REFERENCE_COLOR = `color-mix(in srgb, ${REFERENCE_STROKE} ${REFERENCE_OPACITY * 100}%, transparent)`;
/**
 * A reference line's key in the tooltip, where TanStack paints a row's swatch (8px, `charts.css`)
 * with its `background`: two dashes across its middle, on a whole pixel, the legend's key at the
 * tooltip's size.
 */
const REFERENCE_SWATCH = `repeating-linear-gradient(to right, ${REFERENCE_COLOR} 0 3px, transparent 3px 5px) 0 4px / 100% 1px no-repeat`;

/** A reference line's entry in a chart's legend: its dashes, its name and its value. */
export const referenceItem = (reference: Reference, unit: string): LegendItem => ({
  id: `reference:${reference.label}`,
  label: `${reference.label} ${referenceValue(reference, unit)}`,
  color: REFERENCE_COLOR,
  mark: 'reference',
});

/** The legend's entries for the reference lines a chart draws (`ChartLegend` puts them after its series). */
export const referenceItems = (args: TimeChartArgs): LegendItem[] =>
  drawnReferences(args, axisOf(args).domain).map((r) => referenceItem(r, args.unit));

/** Between the y axis's labels and the plot (TanStack's tick padding), and left of them (its inset). */
const Y_LABEL_PAD_PX = 4 + 4;

/** The chart's definition for the width it has. */
function definitionOf(
  args: TimeChartArgs,
  fit: Fitted,
  width: number,
  cursor: ChartCursorController<Date, number> | undefined,
  hatches: Hatches,
  measure: (text: string) => number,
) {
  const { timestamps, stepMs, series } = fit;
  const { kind, log } = args;
  const format = formatterFor(args.unit);
  const bars = kind === 'bar' || kind === 'grouped-bar';
  const first = timestamps[0] ?? 0;
  const last = (timestamps.at(-1) ?? first) + stepMs;
  const { partial, cut, ledInto, values } = partOf(args, fit);
  const axis = yAxisOf(args, values, timestamps.length);
  const ticks = tickLabel(format, axis.step, axis.ticks);
  const references = drawnReferences(args, axis.domain);
  const domain = timeDomain([first, last], stepMs, args.window);
  const x = (args.utc ? scaleUtc() : scaleTime()).domain(domain.map((t) => new Date(t)));
  const xAxis = timeAxis({
    domain,
    stepMs,
    window: args.window,
    width,
    utc: args.utc,
    ticks: (count) => x.ticks(count),
    // A window running to now (or past it) moves with it: the data stops at now, "so far".
    moving: args.window !== undefined && args.window.to >= args.now,
  });
  const y = log ? scaleLog().domain(axis.domain).clamp(true) : scaleLinear().domain(axis.domain);
  const bucketIndex = new Map(timestamps.map((t, i) => [t, i]));
  const toRows = (s: ChartSeries, picked: ReadonlyArray<number | null>): Row[] =>
    timestamps.map((t, i) => {
      const v = picked[i];
      return {
        t: new Date(t),
        key: s.key,
        label: s.label,
        color: s.color,
        v: !present(v) ? null : log ? (v > 0 ? v : null) : v,
      };
    });
  const rows: Row[] = series.flatMap((s) => toRows(s, s.values));
  // Every mark sits at its bucket's middle, so a line and a bar of one bucket meet the cursor at one x.
  const middle = (d: Row) => new Date(d.t.getTime() + stepMs / 2);
  // A bar wide enough for it gets a 1px gap of its own on each side.
  const slotPx = width ? (width - 44) / Math.max(timestamps.length, 1) : BAR_SLOT_PX;
  // The partial bucket's bars are hatched in their full colour, so a short last bar doesn't read as a
  // drop, and a spike under way is as plain as any.
  const counting = (d: Row) => partial(d.t.getTime());
  // A series behind a highlighted one keeps a share of its colour (`--chart-faint`, more of it in dark).
  const faintOf = (color: string, faint: boolean) =>
    faint ? `color-mix(in srgb, ${color} var(--chart-faint), transparent)` : color;
  // What lines and areas join: the buckets that are over (the tooltip has the partial one, so far).
  const joined =
    kind === 'line' || kind === 'area'
      ? series.map((s) => ({
          ...s,
          values: s.values.map((v, i) => (partial(timestamps[i] ?? 0) ? null : v)),
        }))
      : series;
  const highlight = args.highlight;
  // Every hatch a bar still counting may take, asked for here: the marks read their fills as they draw.
  if (bars && cut >= 0) {
    for (const s of series)
      hatches.of(
        kind === 'grouped-bar' ? s.color : faintOf(s.color, highlight !== undefined && s.key !== highlight),
      );
  }
  const data =
    kind === 'grouped-bar'
      ? series.flatMap((s, i) => {
          const share = (1 - GROUP_GAP) / series.length;
          const start = GROUP_GAP / 2 + i * share + (share * BAR_GAP) / 2;
          const size = share * (1 - BAR_GAP);
          return [false, true].map((part) =>
            rect(
              rows.filter((r) => r.key === s.key && r.v !== null && counting(r) === part),
              {
                // The bucket's middle is each bar's x, so the group shares one tooltip.
                x: middle,
                x1: (d) => new Date(d.t.getTime() + stepMs * start),
                x2: (d) => new Date(d.t.getTime() + stepMs * (start + size)),
                y: 'v',
                y1: () => 0,
                y2: 'v',
                fill: part ? hatches.of(s.color) : s.color,
                inset: 0,
                radius: [1.5, 1.5, 0, 0],
              },
            ),
          );
        })
      : kind === 'bar'
        ? [
            // One mark for every bar, the counting bucket's too: barY sizes its bars by their spacing.
            barY(rows, {
              // barY centers a bar on x: at the bucket's middle it fills the bucket, not half the one before.
              x: middle,
              y: 'v',
              z: 'key',
              // A highlighted series stands out of the stack by the others fading.
              fill: (d) => {
                const fill = faintOf(d.color, highlight !== undefined && d.key !== highlight);
                return counting(d) ? hatches.of(fill) : fill;
              },
              inset: slotPx >= 12 ? 1 : 0,
              radius: { end: 1.5 },
            }),
          ]
        : kind === 'area'
          ? [
              // Like a line, an area spans only estimates on enough requests: the rest are dots below.
              areaY(
                joined.flatMap((s) => toRows(s, lineValues(s))),
                {
                  x: middle,
                  y: 'v',
                  z: 'key',
                  fill: (d) => d.color,
                  fillOpacity: series.length > 1 ? 0.55 : 0.16,
                  stroke: (d) => d.color,
                  strokeWidth: 1.5,
                },
              ),
            ]
          : [
              // A line breaks around estimates on too few requests: they're dots below. A highlighted
              // series draws last, over the others, which fade.
              ...(highlight === undefined
                ? [{ lines: joined, front: false }]
                : [
                    { lines: joined.filter((s) => s.key !== highlight), front: false },
                    { lines: joined.filter((s) => s.key === highlight), front: true },
                  ]
              ).map(({ lines, front }) =>
                lineY(
                  lines.flatMap((s) => toRows(s, lineValues(s))),
                  {
                    x: middle,
                    y: 'v',
                    z: 'key',
                    stroke: (d) => (highlight === undefined || front ? d.color : faintOf(d.color, true)),
                    strokeWidth: front ? 2.25 : 1.75,
                  },
                ),
              ),
              // The partial bucket: each line runs on to it dashed, in its colour (`ledInto`).
              lineY(
                series.flatMap((s) => (ledInto(s) ? toRows(s, s.values).slice(cut - 1, cut + 1) : [])),
                {
                  x: middle,
                  y: 'v',
                  z: 'key',
                  stroke: (d) => faintOf(d.color, highlight !== undefined && d.key !== highlight),
                  strokeWidth: 1.75,
                  strokeDasharray: '3 3',
                },
              ),
            ];
  // A value with none beside it (a daily cron's run, a quiet bucket between gaps) is a dot, not nothing.
  const dots =
    kind === 'line' || kind === 'area'
      ? joined.flatMap((s) => {
          const asDots = dotted(s, kind);
          const lone = toRows(s, s.values).filter(
            (r) => r.v !== null && asDots[bucketIndex.get(r.t.getTime())!],
          );
          return lone.length
            ? [
                dot(lone, {
                  x: middle,
                  y: 'v',
                  r: 3,
                  fill: s.color,
                  stroke: 'var(--surface)',
                  strokeWidth: 1.5,
                }),
              ]
            : [];
        })
      : [];

  const clock = timeFormat(args.utc, { hour: '2-digit', minute: '2-digit' });
  const title = bucketTitle(args, fit);
  const reference = {
    stroke: REFERENCE_STROKE,
    strokeOpacity: REFERENCE_OPACITY,
    strokeDasharray: REFERENCE_DASH,
  };
  // The y labels' room: TanStack's own fit, or with charts taking turns here, the widest of theirs.
  const yLabelsFor = args.yLabelsFor;
  const left =
    yLabelsFor === undefined
      ? undefined
      : Y_LABEL_PAD_PX + Math.max(0, ...[...axis.ticks.map(ticks), ...yLabelsFor].map(measure));

  return defineChart({
    marks: [
      ...data,
      ...dots,
      // Grey and dashed, with no words over the data: the legend's line names each.
      ...references.map((r) => ruleY([r.value], reference)),
      crosshair({ x: { stroke: 'var(--text)', strokeOpacity: 0.45 }, y: false }),
    ],
    scales: {
      x: { scale: x, axis: xAxis },
      y: {
        scale: y,
        grid: GRID,
        axis: valueAxis({ values: axis.ticks, format: ticks }),
      },
    },
    // The top's room is fixed: a deployment's label sits across the plot's top edge, half in it.
    margin: {
      top: PLOT_TOP_PX,
      ...(left === undefined ? {} : { left }),
    },
    theme: CHART_THEME,
    focus: 'group-x',
    maxFocusDistance: Number.POSITIVE_INFINITY,
    ...(cursor
      ? { cursor: { use: cursorHost, controller: cursor, mode: 'focus' as const, match: 'x' as const } }
      : {}),
    tooltip: {
      use: tooltip,
      // Above the panel's clipping, inside the viewport.
      portal,
      content: (points) => {
        const start = points[0]?.datum.t.getTime();
        const i = start === undefined ? undefined : bucketIndex.get(start);
        // Every series at the bucket, in the legend's order (a stack's bottom first), whatever the
        // marks' positions; a grouped bar's neighbors are marks of their own, so not among `points`.
        // A tall stack (an app's errors, each a part) lists only the parts this bucket has.
        const all = i === undefined ? [] : series.map((s) => ({ ...s, v: s.values[i] ?? null }));
        const total = all.reduce((n, r) => n + (r.v ?? 0), 0);
        const shown =
          kind === 'bar' && all.length > TOOLTIP_PARTS && total > 0
            ? all.filter((r) => (r.v ?? 0) !== 0)
            : all;
        // The requests an estimate stands on, when its series share them (p50, p95, p99 of one stage).
        const behind = new Set(i === undefined ? [] : series.map((s) => s.samples?.[i] ?? undefined));
        const [requests] = behind;
        const deploys =
          start === undefined ? [] : args.markers.filter((m) => m.ts >= start && m.ts < start + stepMs);
        return {
          title: start === undefined ? '' : title(start),
          rows: [
            ...shown.map((r) => ({
              label: r.label,
              value: r.v === null ? '—' : format(r.v),
              color: r.color,
            })),
            ...(kind === 'bar' && all.length > 1
              ? // Every chart names a stack's sum alike, whatever its parts are.
                [{ label: 'Total', value: format(total) }]
              : []),
            ...(behind.size === 1 && requests !== undefined && requests !== null
              ? [{ label: 'Requests', value: fmtNum(requests) }]
              : []),
            ...deploys.map((m) => ({ label: m.detail, value: clock(m.ts) })),
            // What the values are read against, as the legend names it.
            ...references.map((r) => ({ ...referenceRow(r, args.unit), color: REFERENCE_SWATCH })),
          ],
        };
      },
    },
  });
}

/** Shades the bands under the plot, each clipped to what the y axis shows. */
function paintUnderlay(underlay: HTMLElement, args: TimeChartArgs, geometry: PlotGeometry): void {
  const doc = underlay.ownerDocument;
  const { plot } = geometry;
  const bottom = plot.y + plot.height;
  const parts = (args.bands ?? []).flatMap((band) => {
    const lo = Math.min(bottom, Math.max(plot.y, geometry.mapY(band.from)));
    const hi = band.to === null ? plot.y : Math.min(bottom, Math.max(plot.y, geometry.mapY(band.to)));
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo - hi < 1) return [];
    const node = doc.createElement('div');
    node.className = 'chart-band';
    node.dataset['tone'] = band.tone;
    Object.assign(node.style, {
      left: `${plot.x}px`,
      width: `${plot.width}px`,
      top: `${hi}px`,
      height: `${lo - hi}px`,
    });
    return [node];
  });
  underlay.replaceChildren(...parts);
}

/** Draws the markers and the drag's selection over the plot. */
function paintOverlay(
  overlay: HTMLElement,
  args: TimeChartArgs,
  geometry: PlotGeometry,
  selection: readonly [number, number] | null,
): void {
  const doc = overlay.ownerDocument;
  const { plot, domain } = geometry;
  const when = timeFormat(args.utc, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const parts: HTMLElement[] = [];
  const el = (className: string, style: Partial<CSSStyleDeclaration>, text?: string) => {
    const node = doc.createElement('div');
    node.className = className;
    Object.assign(node.style, style);
    if (text !== undefined) node.textContent = text;
    parts.push(node);
    return node;
  };
  const clusters = clusterMarkers(markersWithin(args.markers, domain[0], domain[1]), geometry.map, plot);
  for (const c of clusters) {
    for (const x of c.xs) {
      el('chart-marker-line', { left: `${Math.round(x)}px`, top: `${plot.y}px`, height: `${plot.height}px` });
    }
    // The label names the deployments (also in the chart's tooltip); its title says what they were.
    const label = el(
      'chart-marker-label',
      { left: `${c.left}px`, width: `${c.width}px`, top: `${markerLabelTop(plot.y)}px` },
      c.text,
    );
    const said = c.markers.map((m: ChartMarker) => `${m.detail} · ${when(m.ts)}`).join('\n');
    label.title = said;
    label.setAttribute('aria-label', said.replaceAll('\n', '; '));
    label.setAttribute('role', 'img');
  }
  if (selection !== null) {
    el('chart-selection', {
      left: `${selection[0]}px`,
      width: `${selection[1] - selection[0]}px`,
      top: `${plot.y}px`,
      height: `${plot.height}px`,
    });
  }
  overlay.replaceChildren(...parts);
}

/** A window the reader dragged across the plot, epoch ms. */
export interface Zoomed {
  readonly from: number;
  readonly to: number;
}

/**
 * Draws a chart into its element and keeps it drawn: new args update it in place, a new width
 * redraws it (once the navigation has finished folding), and a drag across the plot reports the
 * window it chose.
 */
export const DrawTimeChart = Mount.makeStream(
  'DrawTimeChart',
  { args: TimeChartArgs },
  (node: HTMLElement, initial, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const frames = yield* ChartFrames;
        const group = yield* Effect.serviceOption(ChartGroup);
        return Stream.callback<Zoomed>(
          Effect.fnUntraced(function* (queue) {
            // The page's first frame paints before the plots, one a frame.
            yield* frames.turn;
            const doc = node.ownerDocument;
            const slot = Option.getOrUndefined(group)?.cursor;
            const cursor =
              slot === undefined ? undefined : (slot.current ??= createChartCursor<Date, number>());
            let args = initial;
            let width = Math.round(node.getBoundingClientRect().width);
            let geometry: PlotGeometry | undefined;
            let selection: readonly [number, number] | null = null;
            const surface = doc.createElement('div');
            surface.className = 'chart-surface';
            const overlay = doc.createElement('div');
            overlay.className = 'chart-overlay';
            // Under the plot (it comes first), so a band tints the space behind the line, not the line.
            const underlay = doc.createElement('div');
            underlay.className = 'chart-overlay';
            // The hatches' patterns, in an SVG of no size: the plot's own SVG is TanStack's to redraw.
            const hatches = new Hatches();
            const defsHost = doc.createElementNS(SVG, 'svg');
            defsHost.setAttribute('class', 'chart-defs');
            defsHost.setAttribute('aria-hidden', 'true');
            const defs = doc.createElementNS(SVG, 'defs');
            defsHost.append(defs);
            node.replaceChildren(defsHost, underlay, surface, overlay);
            const repaint = () => {
              if (geometry === undefined) return;
              paintUnderlay(underlay, args, geometry);
              paintOverlay(overlay, args, geometry, selection);
            };
            const options = () => {
              const fit = fitted(args, width);
              const measure = measureLabels(overlay, args.yLabelsFor ?? []);
              hatches.reset();
              const definition = definitionOf(args, fit, width, cursor, hatches, measure);
              return {
                definition,
                height: args.height,
                ariaLabel: args.ariaLabel,
                onRender: ({ scene }: { readonly scene: Pick<ChartScene, 'chart' | 'scales'> }) => {
                  const next = geometryOf(scene);
                  if (next === undefined) return;
                  geometry = next;
                  repaint();
                },
              };
            };
            // The patterns are drawn once the chart has asked for them: a mark's fill is read as it draws.
            const host = yield* Effect.acquireRelease(
              Effect.sync(() => {
                const mounted = mountChart(surface, options());
                hatches.paint(defs);
                return mounted;
              }),
              (mounted) =>
                Effect.sync(() => {
                  mounted.destroy();
                  node.replaceChildren();
                }),
            );
            function redraw() {
              host.update(options());
              hatches.paint(defs);
            }
            // Labels measured before the page's fonts were in are measured again once they are.
            let gone = false;
            const remeasure = () => {
              if (!gone) redraw();
            };
            if (doc.fonts !== undefined && doc.fonts.status !== 'loaded') {
              void doc.fonts.ready.then(remeasure);
            }

            // A new width redraws, but not on each frame of the navigation folding: the drawing keeps
            // its width, clipped, until the frame settles, then fits once.
            // Redraws in the next frame: drawing in the observer's own callback is a "ResizeObserver loop"
            // the browser reports as an error.
            let pending = 0;
            const observer = new ResizeObserver(() => {
              const next = Math.round(node.getBoundingClientRect().width);
              if (frames.moving() || next === width || pending !== 0) return;
              pending = requestAnimationFrame(() => {
                pending = 0;
                width = next;
                redraw();
              });
            });
            observer.observe(node);
            const offMoves = frames.onMoves(() => {
              surface.style.width = `${surface.offsetWidth}px`;
              node.style.overflow = 'hidden';
            });
            const offSettled = frames.onSettled(() => {
              surface.style.width = '';
              node.style.overflow = '';
              const next = Math.round(node.getBoundingClientRect().width);
              if (next !== width) {
                width = next;
                redraw();
              }
            });

            const offDrag = dragToZoom(node, {
              geometry: () => geometry,
              zoomable: () => args.zoomable,
              select: (next) => {
                selection = next;
                repaint();
              },
              onZoom: (from, to) => Queue.offerUnsafe(queue, { from, to }),
            });
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                gone = true;
                cancelAnimationFrame(pending);
                observer.disconnect();
                offMoves();
                offSettled();
                offDrag();
              }),
            );
            yield* Stream.runForEach(changes, (next) =>
              Effect.sync(() => {
                args = next;
                redraw();
              }),
            ).pipe(Effect.forkScoped);
          }),
        );
      }),
    ),
);

/**
 * A chart, or what it says instead of an empty plot. `onZoom` maps a dragged window to the
 * caller's message; without it the chart doesn't zoom.
 */
export const TimeChart = <M>(
  h: Html.H<M>,
  args: TimeChartArgs,
  options: { readonly empty: string; readonly onZoom?: ((zoomed: Zoomed) => M) | undefined },
) =>
  !hasData(args.series, args.kind)
    ? // Keyed apart from the chart's element: one reused would have the plot's teardown empty it.
      ChartEmpty(h, { key: 'empty', height: args.height, message: options.empty })
    : h.div
        .key('chart')
        .class('chart-host')
        .style({ height: `${args.height}px` })
        .attrs({ role: 'img', 'aria-label': args.ariaLabel })
        .onMount(
          DrawTimeChart({ ...args, zoomable: options.onZoom !== undefined }).pipe(
            Mount.map((zoomed: Zoomed) =>
              options.onZoom === undefined ? Component.noop : options.onZoom(zoomed),
            ),
          ),
        );
