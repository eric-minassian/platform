/**
 * Latency as a heatmap: one column per bucket, one row per histogram bin (the
 * fixed `LATENCY_BUCKETS_MS` the processor counts into), shaded by the share
 * of the bucket's requests that landed there. It shares the page's cursor,
 * markers and drag-to-zoom with the other time charts.
 *
 * The shading runs from `--share-0` to `--share-100`, which are pairs for the
 * light and dark schemes: whichever the page resolves to, a busier cell stands
 * further from the surface.
 */
import './charts.css';
import { LATENCY_BUCKETS_MS } from '@ericminassian/platform-core';
import { defineChart, rect } from '@tanstack/charts';
import { crosshair } from '@tanstack/charts/crosshair';
import { type ChartCursorController, createChartCursor, cursorHost } from '@tanstack/charts/cursor';
import { scaleLinear } from '@tanstack/charts/scales/linear';
import { tooltip } from '@tanstack/charts/tooltip';
import { portal } from '@tanstack/charts/tooltip/portal';
import { scaleSequential, scaleTime, scaleUtc } from 'd3-scale';
import { Effect, Option, Queue, Schema, Stream } from 'effect';
import { Component, Mount } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { fmtMs, fmtNum, fmtPct } from '#domain/format';
import { bucketFormat } from '#domain/time';
import { CHART_THEME, timeAxis, timeDomain, valueAxis } from './axis.ts';
import { ChartFrames } from './ChartFrames.ts';
import { ChartGroup } from './ChartGroup.ts';
import { ChartEmpty } from './Legend.ts';
import { ChartMarkers, PLOT_TOP_PX } from './overlay.ts';
import { describePlot, hostPlot } from './plot.ts';

/** Bin labels: each bin's upper bound, then the overflow. */
export const LATENCY_BIN_LABELS: readonly string[] = [
  ...LATENCY_BUCKETS_MS.map((ms) => `≤ ${fmtMs(ms)}`),
  `> ${fmtMs(LATENCY_BUCKETS_MS.at(-1) ?? 30_000)}`,
];

/**
 * A share's shade: the surface's share colour mixed toward the full one. The faintest cell keeps a
 * little of it, so a lone slow request still shows.
 */
export const shareColor = (t: number): string =>
  `color-mix(in oklab, var(--share-100) ${Math.round((0.12 + 0.88 * Math.min(Math.max(t, 0), 1)) * 100)}%, var(--share-0))`;

export const HeatmapArgs = Schema.Struct({
  /** Bucket starts, epoch ms, oldest first. */
  timestamps: Schema.Array(Schema.Finite),
  stepMs: Schema.Finite,
  /** Per timestamp, the count in each latency bin. */
  histogram: Schema.Array(Schema.Array(Schema.Finite)),
  height: Schema.Finite,
  ariaLabel: Schema.String,
  utc: Schema.Boolean,
  markers: ChartMarkers,
  /** The page's window, epoch ms. */
  window: Schema.optional(Schema.Struct({ from: Schema.Finite, to: Schema.Finite })),
  /** The window moves with now: the axis ends on now's label. */
  moving: Schema.optional(Schema.Boolean),
  zoomable: Schema.Boolean,
});
export type HeatmapArgs = typeof HeatmapArgs.Type;

interface Cell {
  /** The bucket's middle: its x, which the page's shared cursor matches on. */
  readonly t: Date;
  readonly t0: Date;
  readonly t1: Date;
  /** The bin's row: bins are rows 0, 1, 2…, so the y axis stays numeric like the other time charts'. */
  readonly y: number;
  readonly y0: number;
  readonly y1: number;
  readonly bin: string;
  readonly count: number;
  /** Its share of the column's requests: where a moment's requests sit, whatever the traffic. */
  readonly share: number;
  /** The share's square root: lifts the slow tail out of the faint end. */
  readonly shade: number;
}

/** The cells to draw: rows up to the slowest bin with any requests, and at least up to 1s. */
export function heatmapCells(args: Pick<HeatmapArgs, 'timestamps' | 'stepMs' | 'histogram'>): {
  readonly cells: ReadonlyArray<Cell>;
  readonly bins: ReadonlyArray<string>;
} {
  let topBin = LATENCY_BUCKETS_MS.indexOf(1000);
  for (const counts of args.histogram) counts.forEach((c, i) => c > 0 && i > topBin && (topBin = i));
  const bins = LATENCY_BIN_LABELS.slice(0, topBin + 1);
  const cells: Cell[] = [];
  args.histogram.forEach((counts, i) => {
    const t = args.timestamps[i];
    if (t === undefined) return;
    const total = counts.reduce((n, c) => n + c, 0);
    counts.slice(0, topBin + 1).forEach((count, b) => {
      if (count > 0) {
        cells.push({
          t: new Date(t + args.stepMs / 2),
          t0: new Date(t),
          t1: new Date(t + args.stepMs),
          y: b + 0.5,
          y0: b,
          y1: b + 1,
          bin: bins[b]!,
          count,
          share: count / total,
          shade: Math.sqrt(count / total),
        });
      }
    });
  });
  return { cells, bins };
}

function definitionOf(
  args: HeatmapArgs,
  width: number,
  cursor: ChartCursorController<Date, number> | undefined,
) {
  const { timestamps, stepMs, utc } = args;
  const { cells, bins } = heatmapCells(args);
  const first = timestamps[0] ?? 0;
  const last = (timestamps.at(-1) ?? first) + stepMs;
  const domain = timeDomain([first, last], stepMs, args.window);
  const bucket = bucketFormat(domain[0], domain[1], utc);
  const x = (utc ? scaleUtc() : scaleTime()).domain(domain.map((t) => new Date(t)));
  return defineChart({
    marks: [
      rect([...cells], { x: 't', x1: 't0', x2: 't1', y: 'y', y1: 'y0', y2: 'y1', color: 'shade', inset: 0 }),
      crosshair({ x: { stroke: 'var(--text)', strokeOpacity: 0.45 }, y: false }),
    ],
    scales: {
      x: {
        scale: x,
        axis: timeAxis({
          domain,
          stepMs,
          window: args.window,
          width,
          utc,
          ticks: (count) => x.ticks(count),
          moving: args.moving ?? false,
        }),
      },
      y: {
        scale: scaleLinear().domain([0, bins.length]),
        // Ticks sit on bin edges: edge b is the upper bound of bin b - 1.
        axis: valueAxis({
          values: Array.from({ length: Math.floor(bins.length / 3) + 1 }, (_, i) => i * 3).filter(
            (v) => v > 0,
          ),
          format: (edge: number) => fmtMs(LATENCY_BUCKETS_MS[edge - 1] ?? 0),
        }),
      },
    },
    margin: { top: PLOT_TOP_PX },
    color: { scale: () => scaleSequential(shareColor), domain: [0, 1] },
    theme: CHART_THEME,
    ...(cursor
      ? { cursor: { use: cursorHost, controller: cursor, mode: 'focus' as const, match: 'x' as const } }
      : {}),
    tooltip: {
      use: tooltip,
      portal,
      content: (points) => {
        const c = points[0]?.datum;
        return {
          title: c ? bucket(c.t0) : '',
          rows: c
            ? [
                { label: `Requests ${c.bin}`, value: fmtNum(c.count), color: shareColor(c.shade) },
                { label: 'Share of the bucket', value: fmtPct(c.share) },
              ]
            : [],
        };
      },
    },
  });
}

/** Draws the heatmap and keeps it drawn, reporting a drag across it. */
export const DrawHeatmap = Mount.makeStream(
  'DrawHeatmap',
  { args: HeatmapArgs },
  (node: HTMLElement, initial, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const frames = yield* ChartFrames;
        const group = yield* Effect.serviceOption(ChartGroup);
        return Stream.callback<{ readonly from: number; readonly to: number }>(
          Effect.fnUntraced(function* (queue) {
            const slot = Option.getOrUndefined(group)?.cursor;
            const cursor =
              slot === undefined ? undefined : (slot.current ??= createChartCursor<Date, number>());
            const plot = yield* hostPlot(
              frames,
              node,
              initial,
              (args, width) => ({
                definition: definitionOf(args, width, cursor),
                height: args.height,
                ariaLabel: args.ariaLabel,
              }),
              (from, to) => Queue.offerUnsafe(queue, { from, to }),
            );
            yield* Stream.runForEach(changes, (next) => Effect.sync(() => plot.redraw(next))).pipe(
              Effect.forkScoped,
            );
          }),
        );
      }),
    ),
);

/** The heatmap, or what it says when no request landed in the window. */
export const Heatmap = <M>(
  h: Html.H<M>,
  args: Omit<HeatmapArgs, 'zoomable'>,
  options: { readonly empty: string; readonly onZoom?: ((from: number, to: number) => M) | undefined },
) =>
  args.histogram.every((counts) => counts.every((c) => c === 0))
    ? // Keyed apart from the chart's element: one reused would have the plot's teardown empty it.
      ChartEmpty(h, { key: 'empty', height: args.height, message: options.empty })
    : h.div
        .key('chart')
        .class('chart-host')
        .style({ height: `${args.height}px` })
        .attrs({
          role: 'img',
          'aria-label': describePlot(
            args.ariaLabel,
            args,
            args.window ?? {
              from: args.timestamps[0] ?? 0,
              to: (args.timestamps.at(-1) ?? 0) + args.stepMs,
            },
          ),
        })
        .onMount(
          DrawHeatmap({ ...args, zoomable: options.onZoom !== undefined }).pipe(
            Mount.map(({ from, to }: { readonly from: number; readonly to: number }) =>
              options.onZoom === undefined ? Component.noop : options.onZoom(from, to),
            ),
          ),
        );
