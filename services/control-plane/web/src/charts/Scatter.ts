/**
 * Durations over time, one dot per trace, failed ones in the 5xx colour, on a
 * log scale: slow outliers and clusters of failures stand out. Picking a dot
 * opens its trace; a drag across the plot zooms the page's window.
 */
import { defineChart, dot } from '@tanstack/charts';
import { tooltip } from '@tanstack/charts/tooltip';
import { portal } from '@tanstack/charts/tooltip/portal';
import { scaleLog, scaleTime, scaleUtc } from 'd3-scale';
import { Effect, Queue, Schema, Stream } from 'effect';
import { Component, Mount } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { fmtMs } from '#domain/format';
import { timeFormat } from '#domain/time';
import { CHART_THEME, GRID, logAxis, tickLabel, timeAxis, valueAxis } from './axis.ts';
import { ChartFrames } from './ChartFrames.ts';
import { ChartEmpty, ChartSkeleton } from './Legend.ts';
import { PLOT_TOP_PX } from './overlay.ts';
import { hostPlot } from './plot.ts';

export const ScatterPoint = Schema.Struct({
  id: Schema.String,
  /** Epoch ms. */
  at: Schema.Finite,
  ms: Schema.Finite,
  failed: Schema.Boolean,
  label: Schema.String,
});
export type ScatterPoint = typeof ScatterPoint.Type;

export const ScatterArgs = Schema.Struct({
  points: Schema.Array(ScatterPoint),
  /** The window drawn, epoch ms. */
  from: Schema.Finite,
  to: Schema.Finite,
  /** The window moves with now: the axis ends on now's label. */
  moving: Schema.optional(Schema.Boolean),
  height: Schema.Finite,
  ariaLabel: Schema.String,
  utc: Schema.Boolean,
  markers: Schema.Array(Schema.Struct({ ts: Schema.Finite, label: Schema.String, detail: Schema.String })),
  zoomable: Schema.Boolean,
});
export type ScatterArgs = typeof ScatterArgs.Type;

/** What the reader did on the plot: picked a dot, or dragged across a window. */
export type ScatterAction =
  | { readonly _tag: 'Picked'; readonly id: string; readonly at: number }
  | { readonly _tag: 'Zoomed'; readonly from: number; readonly to: number };

interface Datum {
  readonly id: string;
  readonly at: Date;
  readonly ms: number;
  readonly failed: boolean;
  readonly label: string;
}

function definitionOf(args: ScatterArgs, width: number) {
  const { points, from, to, utc } = args;
  const max = Math.max(10, ...points.map((p) => p.ms));
  const min = Math.max(1, Math.min(...points.map((p) => p.ms), max));
  // A dot's radius past the data each way, so none sits on the plot's edge.
  const axis = logAxis(min * 0.8, max * 1.25);
  const x = (utc ? scaleUtc() : scaleTime()).domain([new Date(from), new Date(to)]);
  const when = timeFormat(utc, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  // Failures last, so they draw over the successes around them.
  const data: Datum[] = points
    .toSorted((a, b) => Number(a.failed) - Number(b.failed))
    .map((p) => ({ id: p.id, at: new Date(p.at), ms: Math.max(p.ms, 1), failed: p.failed, label: p.label }));
  return defineChart({
    marks: [
      dot(data, {
        x: 'at',
        y: 'ms',
        r: 3,
        color: (p) => (p.failed ? 'failed' : 'ok'),
        fillOpacity: 0.75,
        key: 'id',
      }),
    ],
    scales: {
      x: {
        scale: x,
        axis: timeAxis({
          domain: [from, to],
          stepMs: 60_000,
          window: { from, to },
          width,
          utc,
          ticks: (count) => x.ticks(count),
          moving: args.moving ?? false,
        }),
      },
      y: {
        scale: scaleLog().domain(axis.domain).clamp(true),
        grid: GRID,
        axis: valueAxis({ values: axis.ticks, format: tickLabel(fmtMs) }),
      },
    },
    // The top's room is fixed: a deployment's label sits across the plot's top edge, half in it.
    margin: { top: PLOT_TOP_PX },
    color: { domain: ['ok', 'failed'], range: ['var(--chart-1)', 'var(--s5xx)'] },
    theme: CHART_THEME,
    focus: 'nearest',
    tooltip: {
      use: tooltip,
      portal,
      content: (focused) => {
        const p = focused[0]?.datum;
        return p
          ? {
              title: when(p.at.getTime()),
              rows: [
                { label: p.label, value: fmtMs(p.ms), color: p.failed ? 'var(--s5xx)' : 'var(--chart-1)' },
                ...(p.failed ? [{ label: 'Failed', value: 'yes' }] : []),
              ],
            }
          : { rows: [] };
      },
    },
  });
}

/** Draws the scatter and keeps it drawn, reporting picks and drags. */
export const DrawScatter = Mount.makeStream(
  'DrawScatter',
  { args: ScatterArgs },
  (node: HTMLElement, initial, changes) =>
    Stream.unwrap(
      Effect.map(ChartFrames, (frames) =>
        Stream.callback<ScatterAction>(
          Effect.fnUntraced(function* (queue) {
            const plot = yield* hostPlot(
              frames,
              node,
              initial,
              (args, width) => ({
                definition: definitionOf(args, width),
                height: args.height,
                ariaLabel: args.ariaLabel,
              }),
              {
                onZoom: (from, to) => Queue.offerUnsafe(queue, { _tag: 'Zoomed', from, to }),
                onSelect: (datum) => {
                  Queue.offerUnsafe(queue, { _tag: 'Picked', id: datum.id, at: datum.at.getTime() });
                },
              },
            );
            yield* Stream.runForEach(changes, (next) => Effect.sync(() => plot.redraw(next))).pipe(
              Effect.forkScoped,
            );
          }),
        ),
      ),
    ),
);

/** The scatter, its skeleton while the points load, or what it says when there are none. */
export const Scatter = <M>(
  h: Html.H<M>,
  args: Omit<ScatterArgs, 'zoomable'>,
  options: {
    readonly loading: boolean;
    readonly empty: string;
    readonly onPick: (id: string, at: number) => M;
    readonly onZoom?: ((from: number, to: number) => M) | undefined;
  },
) =>
  options.loading
    ? ChartSkeleton(h, args.height)
    : args.points.length === 0
      ? // Keyed apart from the chart's element: one reused would have the plot's teardown empty it.
        ChartEmpty(h, { key: 'empty', height: args.height, message: options.empty })
      : h.div
          .key('chart')
          .class('chart-host')
          .style({ height: `${args.height}px` })
          .attrs({ role: 'img', 'aria-label': args.ariaLabel })
          .onMount(
            DrawScatter({ ...args, zoomable: options.onZoom !== undefined }).pipe(
              Mount.map((action: ScatterAction) =>
                action._tag === 'Picked'
                  ? options.onPick(action.id, action.at)
                  : options.onZoom === undefined
                    ? Component.noop
                    : options.onZoom(action.from, action.to),
              ),
            ),
          );
