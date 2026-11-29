/**
 * Durations over time, one dot per trace, failed ones in the error color.
 * Slow outliers and failure clusters stand out; click a dot to open its
 * trace, drag to zoom the page's window.
 */
import { defineChart, dot } from '@tanstack/charts';
import { Chart } from '@tanstack/charts/react';
import { tooltip } from '@tanstack/charts/tooltip';
import { portal } from '@tanstack/charts/tooltip/portal';
import { scaleLog, scaleTime, scaleUtc } from 'd3-scale';
import { useMemo, useRef } from 'react';
import { fmtMs } from '../../format.ts';
import { timeFormat } from '../../lib/time.ts';
import { logAxis, TICK_LABELS, tickLabel, timeAxis } from './axis.ts';
import { useChartGroup } from './chart-group.tsx';
import { ChartEmpty, ChartSkeleton } from './frame.tsx';
import { ChartOverlay, MARKER_STRIP_PX, markersWithin, usePlotGeometry, useZoomDrag } from './overlay.tsx';
import { useElementWidth } from './use-width.ts';

export interface ScatterPoint {
  readonly id: string;
  readonly at: Date;
  readonly ms: number;
  readonly failed: boolean;
  readonly label: string;
}

export function DurationScatter({
  points,
  from,
  to,
  height = 200,
  onOpen,
  loading = false,
  ariaLabel,
}: {
  points: readonly ScatterPoint[];
  from: number;
  to: number;
  height?: number;
  /** A point picked: its id and when it was (epoch ms). */
  onOpen: (id: string, at: number) => void;
  /** The points haven't arrived yet: a skeleton, not an empty plot. */
  loading?: boolean;
  ariaLabel: string;
}) {
  const group = useChartGroup();
  const wrapper = useRef<HTMLDivElement>(null);
  const width = useElementWidth(wrapper);
  const [geometry, onRender] = usePlotGeometry();
  const zoom = useZoomDrag(geometry, group.onZoom);

  const definition = useMemo(() => {
    const max = Math.max(10, ...points.map((p) => p.ms));
    const min = Math.max(1, Math.min(...points.map((p) => p.ms), max));
    // A dot's radius past the data each way, so none sits on the plot's edge.
    const axis = logAxis(min * 0.8, max * 1.25);
    const x = (group.utc ? scaleUtc() : scaleTime()).domain([new Date(from), new Date(to)]);
    const when = timeFormat(group.utc, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    // Failures last, so they draw over the successes around them.
    const ordered = points.toSorted((a, b) => Number(a.failed) - Number(b.failed));
    return defineChart({
      marks: [
        dot(ordered, {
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
            window: group.window,
            width,
            utc: group.utc,
            ticks: (count) => x.ticks(count),
          }),
        },
        y: {
          scale: scaleLog().domain(axis.domain).clamp(true),
          grid: true,
          axis: { ticks: { values: axis.ticks, format: tickLabel(fmtMs) }, tickLabels: TICK_LABELS },
        },
      },
      ...(markersWithin(group.markers, from, to).length > 0 ? { margin: { top: MARKER_STRIP_PX } } : {}),
      color: { domain: ['ok', 'failed'], range: ['var(--chart-1)', 'var(--s5xx)'] },
      theme: { grid: 'var(--chart-grid)', muted: 'var(--subtle)', foreground: 'var(--muted-foreground)' },
      focus: 'nearest',
      tooltip: {
        use: tooltip,
        portal,
        content: (focused) => {
          const p = focused[0]?.datum;
          return p
            ? {
                title: when(p.at),
                rows: [
                  { label: p.label, value: fmtMs(p.ms), color: p.failed ? 'var(--s5xx)' : 'var(--chart-1)' },
                  ...(p.failed ? [{ label: 'failed', value: 'yes' }] : []),
                ],
              }
            : { rows: [] };
        },
      },
    });
  }, [points, from, to, width, group.utc, group.window, group.markers]);

  // One element measured whether or not there's a plot, so the width survives data arriving.
  return (
    <div ref={wrapper} className="min-w-0">
      {loading ? (
        <ChartSkeleton height={height} />
      ) : points.length === 0 ? (
        <ChartEmpty height={height}>No traces with spans in this range</ChartEmpty>
      ) : (
        <div className="relative select-none" style={{ height }} {...zoom.handlers}>
          <Chart
            definition={definition}
            height={height}
            ariaLabel={ariaLabel}
            onRender={onRender}
            onSelect={(point) => {
              if (point) onOpen(point.datum.id, point.datum.at.getTime());
            }}
          />
          {geometry && (
            <ChartOverlay
              geometry={geometry}
              markers={group.markers}
              selection={zoom.selection}
              utc={group.utc}
            />
          )}
        </div>
      )}
    </div>
  );
}
