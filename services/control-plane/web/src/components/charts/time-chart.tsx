/**
 * The console's time series chart (TanStack Charts): lines, stacked areas,
 * stacked or grouped bars over a time axis, with the page's shared cursor,
 * deployment markers, an optional threshold, and drag-to-zoom.
 */
import { areaY, barY, defineChart, dot, lineY, rect, ruleY } from '@tanstack/charts';
import { crosshair } from '@tanstack/charts/crosshair';
import { cursorHost } from '@tanstack/charts/cursor';
import { Chart } from '@tanstack/charts/react';
import { scaleLinear } from '@tanstack/charts/scales/linear';
import { tooltip } from '@tanstack/charts/tooltip';
import { portal } from '@tanstack/charts/tooltip/portal';
import { scaleLog, scaleTime, scaleUtc } from 'd3-scale';
import { useMemo, useRef, useState } from 'react';
import { fmtNum } from '../../format.ts';
import { dotsOnly, STEADY_REQUESTS } from '../../lib/series.ts';
import { bucketFormat, timeFormat } from '../../lib/time.ts';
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
import { useChartGroup } from './chart-group.tsx';
import { useDrawn } from './defer.ts';
import { ChartEmpty } from './frame.tsx';
import { groupCursor } from './group-cursor.ts';
import {
  ChartOverlay,
  MARKER_STRIP_PX,
  markersWithin,
  type PlotMarks,
  usePlotGeometry,
  useZoomDrag,
} from './overlay.tsx';
import { useElementWidth } from './use-width.ts';

export interface ChartSeries {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly values: ReadonlyArray<number | null>;
  /**
   * The requests behind each value of an estimate (a percentile, a share):
   * a line or area joins only values on `STEADY_REQUESTS` or more, the rest
   * are dots (all of them, when most are: `dotsOnly`), and the tooltip says
   * how many.
   */
  readonly samples?: ReadonlyArray<number | null> | undefined;
  /**
   * Each value is what its bucket added up (a count, a sum): a line stops at
   * the last bucket that's over, since one still counting would read as a drop.
   */
  readonly counts?: boolean | undefined;
  /**
   * Every value a dot, none joined: an estimate known to stand on too few
   * samples for a line, without the per-bucket counts `samples` would give.
   */
  readonly dots?: boolean | undefined;
}

/** `grouped-bar` sets a bucket's series side by side, for counts that aren't parts of one whole. */
export type TimeChartKind = 'line' | 'area' | 'bar' | 'grouped-bar';

export interface TimeChartProps {
  /** Bucket starts, epoch ms, oldest first. */
  readonly timestamps: readonly number[];
  readonly stepMs: number;
  readonly series: readonly ChartSeries[];
  /** Areas and bars stack their series; lines and grouped bars don't. */
  readonly kind: TimeChartKind;
  /** Formats axis ticks and tooltip values. */
  readonly format: (value: number) => string;
  readonly log?: boolean;
  readonly height?: number;
  /** The y axis reaches at least this high, so a flat zero doesn't fill the chart. */
  readonly minTop?: number;
  /** A line across the plot, labelled at its right end with its value, e.g. "Threshold 1s". */
  readonly threshold?: { readonly value: number; readonly label: string } | undefined;
  /**
   * More reference lines (a vital's good and poor bounds), drawn like a threshold where the axis
   * reaches them, each labelled with its name and value, e.g. "Poor 4s".
   */
  readonly guides?: ReadonlyArray<{ readonly value: number; readonly label: string }> | undefined;
  /**
   * How bars too dense for the chart's width merge into wider buckets:
   * counts `sum`, a per-minute rate keeps its `peak`. Unset, they don't.
   */
  readonly merge?: 'sum' | 'peak' | undefined;
  /** What the chart says instead of an empty plot. */
  readonly empty?: string;
  /** Stacked bars: the tooltip's name for what a bar's parts add up to. */
  readonly totalLabel?: string | undefined;
  /** Lines: the series (`key`) to bring forward, the others faint behind it (a table's open row). */
  readonly highlight?: string | undefined;
  readonly ariaLabel: string;
}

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
      if (v === null || v === undefined || !Number.isFinite(v)) continue;
      if (stacked) stack += Math.max(v, 0);
      else max = Math.max(max, v);
      if (v > 0) min = Math.min(min, v);
    }
    if (stacked) max = Math.max(max, stack);
  }
  return { min: Number.isFinite(min) ? min : 1, max };
}

const present = (v: number | null | undefined): v is number =>
  v !== null && v !== undefined && Number.isFinite(v);

/**
 * The values a series' line runs through: estimates on enough requests to
 * join a neighbour; none when most stand on too few (`dotsOnly`).
 */
function lineValues(s: ChartSeries): ReadonlyArray<number | null> {
  const { samples } = s;
  if (s.dots) return s.values.map(() => null);
  if (samples === undefined) return s.values;
  if (dotsOnly(samples)) return s.values.map(() => null);
  return s.values.map((v, i) => ((samples[i] ?? 0) >= STEADY_REQUESTS ? v : null));
}

/**
 * The values a line or area draws as dots: one with no value on either side
 * (a line can't draw it), and every estimate on too few requests.
 */
function dotted(s: ChartSeries, kind: TimeChartKind): boolean[] {
  const joined = kind === 'line' || kind === 'area' ? lineValues(s) : s.values;
  return s.values.map(
    (v, i) => present(v) && (!present(joined[i]) || (!present(joined[i - 1]) && !present(joined[i + 1]))),
  );
}

/**
 * How a series is drawn, for its legend entry: as a line (or area, or bars),
 * as dots alone (a daily cron's runs, a quiet app's p95), or not at all (a
 * p99 without the requests for one, a job's failures when none failed).
 */
export function seriesMarks(s: ChartSeries, kind: TimeChartKind): { line: boolean; dots: boolean } {
  if (kind !== 'line' && kind !== 'area')
    return { line: s.values.some((v) => present(v) && v !== 0), dots: false };
  const dots = dotted(s, kind);
  return {
    line: s.values.some((v, i) => present(v) && !dots[i]),
    dots: dots.some(Boolean),
  };
}

/** Whether there's anything to draw: a value at all, and for bars one that isn't 0. */
function hasData(values: ReadonlyArray<ReadonlyArray<number | null>>, bars: boolean): boolean {
  return values.some((s) => s.some((v) => v !== null && Number.isFinite(v) && (!bars || v !== 0)));
}

export function TimeChart({
  timestamps: rawTimestamps,
  stepMs: rawStepMs,
  series: rawSeries,
  kind,
  format,
  log = false,
  height = 180,
  minTop,
  threshold,
  guides,
  merge,
  empty,
  totalLabel = 'Total',
  highlight,
  ariaLabel,
}: TimeChartProps) {
  const group = useChartGroup();
  const cursor = groupCursor(group.cursor);
  const wrapper = useRef<HTMLDivElement>(null);
  const width = useElementWidth(wrapper);
  // The plot waits for its page's first frame (`useDrawn`); without layout (jsdom) it draws at once.
  const ready = useDrawn(width === 0);
  const [geometry, onRender] = usePlotGeometry();
  const thresholdValue = threshold?.value;
  const zoom = useZoomDrag(geometry, group.onZoom);
  const bars = kind === 'bar' || kind === 'grouped-bar';
  // Now, as the page reads it (its window's end), or when the chart first drew.
  const [mounted] = useState(() => Date.now());
  const now = group.window?.to ?? mounted;

  // Bars too dense for the width merge into wider buckets (a grouped bucket holds a bar per series).
  const budget =
    merge && bars && width
      ? kind === 'grouped-bar'
        ? Math.max(6, Math.floor(barBudget(width) / (rawSeries.length + 1)))
        : barBudget(width)
      : undefined;
  const { timestamps, stepMs, series } = useMemo(() => {
    if (budget === undefined) return { timestamps: rawTimestamps, stepMs: rawStepMs, series: rawSeries };
    const merged = mergeBuckets(
      { timestamps: rawTimestamps, stepMs: rawStepMs, values: rawSeries.map((s) => s.values) },
      budget,
      merge,
    );
    return merged.timestamps === rawTimestamps
      ? { timestamps: rawTimestamps, stepMs: rawStepMs, series: rawSeries }
      : {
          timestamps: merged.timestamps,
          stepMs: merged.stepMs,
          // Merged buckets' requests aren't the source buckets': they go.
          series: rawSeries.map((s, i) => ({ ...s, values: merged.values[i]!, samples: undefined })),
        };
  }, [budget, merge, rawTimestamps, rawStepMs, rawSeries]);
  const guideLabels = useMemo(
    () => guides?.map((g) => ({ value: g.value, label: `${g.label} ${tickLabel(format)(g.value)}` })),
    [guides, format],
  );
  // What the plot draws at each bucket's middle, which reference labels keep clear of.
  const marks = useMemo((): PlotMarks | undefined => {
    if (thresholdValue === undefined && !guides?.length) return undefined;
    const ts = timestamps.map((t) => t + stepMs / 2);
    if (kind === 'line' || kind === 'grouped-bar')
      return { ts, values: series.map((s) => s.values), filled: bars };
    // A stack reaches its total.
    const totals = ts.map((_, i) => {
      const parts = series.map((s) => s.values[i]).filter(present);
      return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
    });
    return { ts, values: [totals], filled: true };
  }, [thresholdValue, guides, timestamps, stepMs, series, kind, bars]);
  const drawn = useMemo(
    () =>
      hasData(
        series.map((s) => s.values),
        bars,
      ),
    [series, bars],
  );

  const definition = useMemo(() => {
    if (!ready) return undefined;
    const first = timestamps[0] ?? 0;
    const last = (timestamps.at(-1) ?? first) + stepMs;
    const span = last - first;
    const stacked = (kind === 'bar' || kind === 'area') && series.length > 1;
    const values = series.map((s) => s.values);
    const { min, max } = extent(values, timestamps.length, stacked);
    const top = Math.max(max, minTop ?? 0, thresholdValue !== undefined ? thresholdValue * 1.15 : 0);
    const domain = timeDomain([first, last], stepMs, group.window);
    const marked = markersWithin(group.markers, domain[0], domain[1]).length > 0;
    // The plot's height: the chart's, less the x axis and any marker strip.
    const plotHeight = height - 24 - (marked ? MARKER_STRIP_PX : 0);
    const integer = values.every((s) => s.every((v) => v === null || Number.isInteger(v)));
    const axis = log
      ? logAxis(min, Math.max(top, min))
      : linearAxis(top, { integer, intervals: intervalsFor(plotHeight) });
    const x = (group.utc ? scaleUtc() : scaleTime()).domain(domain.map((t) => new Date(t)));
    const xAxis = timeAxis({
      domain,
      stepMs,
      window: group.window,
      width,
      utc: group.utc,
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
                    stroke: 'var(--background)',
                    strokeWidth: 1.5,
                  }),
                ]
              : [];
          })
        : [];

    // A UTC day bucket starts at midnight, so its date alone names it (in local time it may not).
    const day = stepMs >= 86_400_000;
    const bucket =
      day && group.utc ? timeFormat(true, { month: 'short', day: 'numeric' }) : bucketFormat(span, group.utc);
    const clock = timeFormat(group.utc, { hour: '2-digit', minute: '2-digit' });
    const title = (start: number) =>
      start + stepMs > now && (bars || series.some((s) => s.counts))
        ? `${day ? bucket(start) : `${bucket(start)} – ${clock(now)}`}, so far`
        : day
          ? bucket(start)
          : `${bucket(start)} – ${clock(start + stepMs)}`;

    return defineChart({
      marks: [
        ...data,
        ...dots,
        ...(thresholdValue !== undefined
          ? [
              // A threshold is a reference, not an error: grey and dashed, named by its label.
              ruleY([thresholdValue], {
                stroke: 'var(--muted-foreground)',
                strokeOpacity: 0.8,
                strokeDasharray: '4 3',
              }),
            ]
          : []),
        ...(guides ?? [])
          .filter((g) => g.value <= axis.domain[1])
          .map((g) =>
            ruleY([g.value], {
              stroke: 'var(--muted-foreground)',
              strokeOpacity: 0.8,
              strokeDasharray: '4 3',
            }),
          ),
        crosshair({ x: { stroke: 'var(--foreground)', strokeOpacity: 0.45 }, y: false }),
      ],
      scales: {
        x: {
          scale: x,
          axis: xAxis,
        },
        y: {
          scale: y,
          grid: true,
          axis: { ticks: { values: axis.ticks, format: tickLabel(format) }, tickLabels: TICK_LABELS },
        },
      },
      ...(marked ? { margin: { top: MARKER_STRIP_PX } } : {}),
      theme: { grid: 'var(--chart-grid)', muted: 'var(--subtle)', foreground: 'var(--muted-foreground)' },
      focus: 'group-x',
      maxFocusDistance: Number.POSITIVE_INFINITY,
      ...(cursor
        ? {
            cursor: {
              use: cursorHost,
              controller: cursor,
              mode: 'focus' as const,
              match: 'x' as const,
            },
          }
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
            start === undefined ? [] : group.markers.filter((m) => m.ts >= start && m.ts < start + stepMs);
          return {
            title: start === undefined ? '' : title(start),
            rows: [
              ...shown.map((r) => ({
                label: r.label,
                value: r.v === null ? '—' : format(r.v),
                color: r.color,
              })),
              ...(kind === 'bar' && shown.length > 1 ? [{ label: totalLabel, value: format(total) }] : []),
              ...(behind.size === 1 && requests !== undefined && requests !== null
                ? [{ label: 'Requests', value: fmtNum(requests) }]
                : []),
              ...deploys.map((m) => ({ label: m.detail, value: clock(m.ts) })),
            ],
          };
        },
      },
    });
  }, [
    ready,
    timestamps,
    stepMs,
    series,
    kind,
    bars,
    now,
    format,
    log,
    height,
    width,
    minTop,
    thresholdValue,
    guides,
    totalLabel,
    highlight,
    group.utc,
    group.window,
    cursor,
    group.markers,
  ]);

  // One element measured whether or not there's a plot, so the width survives data arriving.
  return (
    <div ref={wrapper} className="min-w-0">
      {!drawn ? (
        <ChartEmpty height={height}>{empty ?? 'No data in this range'}</ChartEmpty>
      ) : !definition ? (
        // Its place, until its turn to draw.
        <div style={{ height }} />
      ) : (
        <div className="relative select-none" style={{ height }} {...zoom.handlers}>
          <Chart definition={definition} height={height} ariaLabel={ariaLabel} onRender={onRender} />
          {geometry && (
            <ChartOverlay
              geometry={geometry}
              markers={group.markers}
              selection={zoom.selection}
              utc={group.utc}
              threshold={
                threshold && {
                  label: `${threshold.label} ${tickLabel(format)(threshold.value)}`,
                  value: threshold.value,
                }
              }
              guides={guideLabels}
              marks={marks}
            />
          )}
        </div>
      )}
    </div>
  );
}
