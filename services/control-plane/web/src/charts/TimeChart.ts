/**
 * The console's time series chart (TanStack Charts' framework-free host):
 * lines, stacked areas, stacked or grouped bars over a time axis, with the
 * page's shared cursor, deployment markers, an optional threshold, and
 * drag-to-zoom, which reports the window it chose.
 *
 * The chart is data (`TimeChartArgs`), drawn by a mount: the view stays pure,
 * a test sees the args, and a new answer updates the drawing in place.
 */
import { areaY, barY, defineChart, dot, lineY, rect, ruleY } from '@tanstack/charts';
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
  intervalsFor,
  linearAxis,
  logAxis,
  mergeBuckets,
  TICK_LABELS,
  tickLabel,
  timeAxis,
  timeDomain,
} from './axis.ts';
import { ChartFrames } from './ChartFrames.ts';
import { ChartGroup } from './ChartGroup.ts';
import {
  type ChartMarker,
  clusterMarkers,
  labelSpot,
  MARKER_STRIP_PX,
  markersWithin,
  type PlotGeometry,
  type PlotMarks,
} from './overlay.ts';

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

const Reference = Schema.Struct({ value: Schema.Finite, label: Schema.String });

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
  /** A line across the plot, labelled at its right end with its value, e.g. "Threshold 1s". */
  threshold: Schema.optional(Reference),
  /** More reference lines (a vital's good and poor bounds), labelled with name and value. */
  guides: Schema.optional(Schema.Array(Reference)),
  /** How bars too dense for the width merge into wider buckets: counts `sum`, a rate keeps its `peak`. */
  merge: Schema.optional(Schema.Literals(['sum', 'peak'])),
  /** Stacked bars: the tooltip's name for what a bar's parts add up to. */
  totalLabel: Schema.optional(Schema.String),
  /** Lines: the series to bring forward, the others faint behind it (a table's open row). */
  highlight: Schema.optional(Schema.String),
  ariaLabel: Schema.String,
  /** The stage's deployments, drawn where they went live. */
  markers: Schema.Array(Schema.Struct({ ts: Schema.Finite, label: Schema.String, detail: Schema.String })),
  utc: Schema.Boolean,
  /** The page's window, epoch ms: each chart labels its ends, so charts of other bucket sizes read alike. */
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

/** What the plot draws at each bucket's middle, which reference labels keep clear of. */
const marksOf = (args: TimeChartArgs, fit: ReturnType<typeof fitted>): PlotMarks | undefined => {
  if (args.threshold === undefined && (args.guides?.length ?? 0) === 0) return undefined;
  const bars = args.kind === 'bar' || args.kind === 'grouped-bar';
  const ts = fit.timestamps.map((t) => t + fit.stepMs / 2);
  if (args.kind === 'line' || args.kind === 'grouped-bar')
    return { ts, values: fit.series.map((s) => s.values), filled: bars };
  // A stack reaches its total.
  const totals = ts.map((_, i) => {
    const parts = fit.series.map((s) => s.values[i]).filter(present);
    return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
  });
  return { ts, values: [totals], filled: true };
};

/** The chart's definition for the width it has. */
function definitionOf(
  args: TimeChartArgs,
  fit: ReturnType<typeof fitted>,
  width: number,
  cursor: ChartCursorController<Date, number> | undefined,
) {
  const { timestamps, stepMs, series } = fit;
  const { kind, log, now } = args;
  const format = formatterFor(args.unit);
  const bars = kind === 'bar' || kind === 'grouped-bar';
  const first = timestamps[0] ?? 0;
  const last = (timestamps.at(-1) ?? first) + stepMs;
  const span = last - first;
  const stacked = (kind === 'bar' || kind === 'area') && series.length > 1;
  const values = series.map((s) => s.values);
  const { min, max } = extent(values, timestamps.length, stacked);
  const thresholdValue = args.threshold?.value;
  const top = Math.max(max, args.minTop ?? 0, thresholdValue !== undefined ? thresholdValue * 1.15 : 0);
  const domain = timeDomain([first, last], stepMs, args.window);
  const marked = markersWithin(args.markers, domain[0], domain[1]).length > 0;
  // The plot's height: the chart's, less the x axis and any marker strip.
  const plotHeight = args.height - 24 - (marked ? MARKER_STRIP_PX : 0);
  const integer = values.every((s) => s.every((v) => v === null || Number.isInteger(v)));
  const axis = log
    ? logAxis(min, Math.max(top, min))
    : linearAxis(top, { integer, intervals: intervalsFor(plotHeight) });
  const x = (args.utc ? scaleUtc() : scaleTime()).domain(domain.map((t) => new Date(t)));
  const xAxis = timeAxis({
    domain,
    stepMs,
    window: args.window,
    width,
    utc: args.utc,
    ticks: (count) => x.ticks(count),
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
  // The bucket now falls in is still counting: its bars are faint, so a short last bar doesn't read as a drop.
  const counting = (d: Row) => d.t.getTime() + stepMs > now;
  // Its series' colour, faint (`--chart-partial`, more of it in dark), so it reads as that series.
  const fillOf = (color: string, part: boolean) =>
    part ? `color-mix(in srgb, ${color} var(--chart-partial), transparent)` : color;
  // What lines and areas join: a count's without the bucket still counting (the tooltip has it, so far).
  const joined =
    kind === 'line' || kind === 'area'
      ? series.map((s) =>
          s.counts
            ? { ...s, values: s.values.map((v, i) => ((timestamps[i] ?? 0) + stepMs > now ? null : v)) }
            : s,
        )
      : series;
  const highlight = args.highlight;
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
                fill: fillOf(s.color, part),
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
              fill: (d) => fillOf(d.color, counting(d)),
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
                    stroke: (d) => (highlight === undefined || front ? d.color : fillOf(d.color, true)),
                    strokeWidth: front ? 2.25 : 1.75,
                  },
                ),
              ),
              // A count's bucket still counting: its line runs on to it faint and dashed, as its bar
              // would be faint, so the latest bucket shows without reading as a drop.
              lineY(
                series.flatMap((s) => {
                  if (!s.counts) return [];
                  const i = timestamps.findIndex((t) => t + stepMs > now);
                  if (i < 1 || !present(s.values[i]) || !present(s.values[i - 1])) return [];
                  return toRows(s, s.values).slice(i - 1, i + 1);
                }),
                {
                  x: middle,
                  y: 'v',
                  z: 'key',
                  stroke: (d) => fillOf(d.color, true),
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

  // A UTC day bucket starts at midnight, so its date alone names it (in local time it may not).
  const day = stepMs >= 86_400_000;
  const bucket =
    day && args.utc ? timeFormat(true, { month: 'short', day: 'numeric' }) : bucketFormat(span, args.utc);
  const clock = timeFormat(args.utc, { hour: '2-digit', minute: '2-digit' });
  const title = (start: number) =>
    start + stepMs > now && (bars || series.some((s) => s.counts))
      ? `${day ? bucket(start) : `${bucket(start)} – ${clock(now)}`}, so far`
      : day
        ? bucket(start)
        : `${bucket(start)} – ${clock(start + stepMs)}`;
  const reference = { stroke: 'var(--text-2)', strokeOpacity: 0.8, strokeDasharray: '4 3' };

  return defineChart({
    marks: [
      ...data,
      ...dots,
      // A threshold is a reference, not an error: grey and dashed, named by its label.
      ...(thresholdValue !== undefined ? [ruleY([thresholdValue], reference)] : []),
      ...(args.guides ?? []).filter((g) => g.value <= axis.domain[1]).map((g) => ruleY([g.value], reference)),
      crosshair({ x: { stroke: 'var(--text)', strokeOpacity: 0.45 }, y: false }),
    ],
    scales: {
      x: { scale: x, axis: xAxis },
      y: {
        scale: y,
        grid: true,
        axis: { ticks: { values: axis.ticks, format: tickLabel(format) }, tickLabels: TICK_LABELS },
      },
    },
    ...(marked ? { margin: { top: MARKER_STRIP_PX } } : {}),
    theme: { grid: 'var(--chart-grid)', muted: 'var(--text-2)', foreground: 'var(--text-2)' },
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
        const shown = i === undefined ? [] : series.map((s) => ({ ...s, v: s.values[i] ?? null }));
        const total = shown.reduce((n, r) => n + (r.v ?? 0), 0);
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
            ...(kind === 'bar' && shown.length > 1
              ? [{ label: args.totalLabel ?? 'Total', value: format(total) }]
              : []),
            ...(behind.size === 1 && requests !== undefined && requests !== null
              ? [{ label: 'Requests', value: fmtNum(requests) }]
              : []),
            ...deploys.map((m) => ({ label: m.detail, value: clock(m.ts) })),
          ],
        };
      },
    },
  });
}

/** Pixels a pointer must travel before a press becomes a zoom drag. */
const DRAG_MIN_PX = 6;

/** Draws the markers, the reference labels and the drag's selection over the plot. */
function paintOverlay(
  overlay: HTMLElement,
  args: TimeChartArgs,
  geometry: PlotGeometry,
  marks: PlotMarks | undefined,
  selection: readonly [number, number] | null,
): void {
  const doc = overlay.ownerDocument;
  const { plot, domain } = geometry;
  const format = formatterFor(args.unit);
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
  for (const c of clusterMarkers(markersWithin(args.markers, domain[0], domain[1]), geometry.map, plot)) {
    for (const x of c.xs) {
      el('chart-marker-line', { left: `${Math.round(x)}px`, top: `${plot.y}px`, height: `${plot.height}px` });
    }
    // The label names the deployments (also in the chart's tooltip); its title says what they were.
    const label = el(
      'chart-marker-label',
      { left: `${c.left}px`, width: `${c.width}px`, top: `${Math.max(plot.y - MARKER_STRIP_PX + 2, 0)}px` },
      c.text,
    );
    const said = c.markers.map((m: ChartMarker) => `${m.detail} · ${when(m.ts)}`).join('\n');
    label.title = said;
    label.setAttribute('aria-label', said.replaceAll('\n', '; '));
    label.setAttribute('role', 'img');
  }
  const references = [
    ...(args.threshold
      ? [
          {
            value: args.threshold.value,
            label: `${args.threshold.label} ${tickLabel(format)(args.threshold.value)}`,
          },
        ]
      : []),
    ...(args.guides ?? []).map((g) => ({
      value: g.value,
      label: `${g.label} ${tickLabel(format)(g.value)}`,
    })),
  ];
  for (const r of references) {
    const y = geometry.mapY(r.value);
    // A line above the axis's top isn't drawn: nor is its label.
    if (!Number.isFinite(y) || y < plot.y - 1) continue;
    const spot = labelSpot(y, r.label, geometry, marks);
    el(
      'chart-reference-label',
      spot.side === 'right'
        ? { right: `calc(100% - ${plot.x + plot.width}px)`, top: `${spot.top}px` }
        : { left: `${plot.x + 4}px`, top: `${spot.top}px` },
      r.label,
    );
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
              slot === undefined
                ? undefined
                : ((slot.current ??= createChartCursor<Date, number>()) as ChartCursorController<
                    Date,
                    number
                  >);
            let args = initial;
            let width = Math.round(node.getBoundingClientRect().width);
            let geometry: PlotGeometry | undefined;
            let marks: PlotMarks | undefined;
            let selection: readonly [number, number] | null = null;
            const surface = doc.createElement('div');
            surface.className = 'chart-surface';
            const overlay = doc.createElement('div');
            overlay.className = 'chart-overlay';
            node.replaceChildren(surface, overlay);
            const repaint = () => {
              if (geometry !== undefined) paintOverlay(overlay, args, geometry, marks, selection);
            };
            const onRender = (context: {
              readonly scene: {
                readonly chart: {
                  readonly x: number;
                  readonly y: number;
                  readonly width: number;
                  readonly height: number;
                };
                readonly scales: Readonly<
                  Record<
                    string,
                    {
                      readonly domain: ReadonlyArray<unknown>;
                      readonly map: (v: never) => number;
                      readonly invert?: (px: number) => unknown;
                    }
                  >
                >;
              };
            }) => {
              const { chart, scales } = context.scene;
              const x = scales.x;
              const y = scales.y;
              if (x === undefined || y === undefined) return;
              geometry = {
                plot: { x: chart.x, y: chart.y, width: chart.width, height: chart.height },
                domain: [Number(x.domain[0]), Number(x.domain.at(-1))],
                yDomain: [Number(y.domain[0]), Number(y.domain.at(-1))],
                map: (ms) => (x.map as (v: Date) => number)(new Date(ms)),
                invert: (px) => Number(x.invert?.(px) ?? Number.NaN),
                mapY: (value) => (y.map as (v: number) => number)(value),
              };
              repaint();
            };
            const options = () => {
              const fit = fitted(args, width);
              marks = marksOf(args, fit);
              return {
                definition: definitionOf(args, fit, width, cursor) as never,
                height: args.height,
                ariaLabel: args.ariaLabel,
                onRender: onRender as never,
              };
            };
            const host = yield* Effect.acquireRelease(
              Effect.sync(() => mountChart(surface, options())),
              (mounted) =>
                Effect.sync(() => {
                  mounted.destroy();
                  node.replaceChildren();
                }),
            );
            const redraw = () => host.update(options());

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

            // Drag-to-zoom: listens beside the chart's own pointer handling, converting pixels to times
            // through its x scale.
            let start: { readonly x: number; readonly pointer: number } | null = null;
            const local = (e: PointerEvent) => e.clientX - node.getBoundingClientRect().left;
            const clamp = (x: number) =>
              geometry === undefined
                ? x
                : Math.min(Math.max(x, geometry.plot.x), geometry.plot.x + geometry.plot.width);
            const onDown = (e: PointerEvent) => {
              if (!args.zoomable || e.button !== 0 || geometry === undefined) return;
              const x = local(e);
              const y = e.clientY - node.getBoundingClientRect().top;
              const { plot } = geometry;
              if (x < plot.x || x > plot.x + plot.width || y < plot.y || y > plot.y + plot.height) return;
              start = { x, pointer: e.pointerId };
            };
            const onMove = (e: PointerEvent) => {
              if (start === null || start.pointer !== e.pointerId) return;
              const x = clamp(local(e));
              if (Math.abs(x - start.x) < DRAG_MIN_PX) return;
              selection = [Math.min(start.x, x), Math.max(start.x, x)];
              repaint();
            };
            const onUp = (e: PointerEvent) => {
              const begin = start;
              start = null;
              if (selection !== null) {
                selection = null;
                repaint();
              }
              if (begin === null || begin.pointer !== e.pointerId || geometry === undefined) return;
              const x = clamp(local(e));
              if (Math.abs(x - begin.x) < DRAG_MIN_PX) return;
              const a = geometry.invert(Math.min(begin.x, x));
              const b = geometry.invert(Math.max(begin.x, x));
              if (Number.isFinite(a) && Number.isFinite(b) && b > a)
                Queue.offerUnsafe(queue, { from: a, to: b });
            };
            const onCancel = () => {
              start = null;
              selection = null;
              repaint();
            };
            node.addEventListener('pointerdown', onDown);
            node.addEventListener('pointermove', onMove);
            node.addEventListener('pointerup', onUp);
            node.addEventListener('pointercancel', onCancel);
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                cancelAnimationFrame(pending);
                observer.disconnect();
                offMoves();
                offSettled();
                node.removeEventListener('pointerdown', onDown);
                node.removeEventListener('pointermove', onMove);
                node.removeEventListener('pointerup', onUp);
                node.removeEventListener('pointercancel', onCancel);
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
    ? h.div
        .class('chart-empty')
        .style({ height: `${args.height}px` })
        .children(options.empty)
    : h.div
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
