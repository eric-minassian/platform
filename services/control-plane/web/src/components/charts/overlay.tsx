/**
 * HTML drawn over a chart's plot: deployment markers (each label in a strip
 * above the plot, its line below), a threshold's label, and the drag-to-zoom
 * selection. The chart keeps its own pointer handling (hover, tooltip); the
 * drag listens beside it on the wrapper and only converts pixels to times
 * through the chart's resolved x scale.
 */
import type { ChartBounds, ResolvedScale } from '@tanstack/charts';
import { type PointerEvent, useCallback, useRef, useState } from 'react';
import { timeFormat } from '../../lib/time.ts';
import { Tip } from '../ui/tooltip.tsx';
import type { ChartMarker } from './chart-group.tsx';

export interface PlotGeometry {
  /** The plot area in the chart's CSS pixels. */
  readonly plot: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  /** The x domain, epoch ms. */
  readonly domain: readonly [number, number];
  readonly yDomain: readonly [number, number];
  readonly map: (ms: number) => number;
  readonly invert: (px: number) => number;
  /** A y value's pixel position. */
  readonly mapY: (value: number) => number;
}

/** A chart's plot geometry, captured from each render for the overlay and the zoom drag. */
export function usePlotGeometry() {
  const [geometry, setGeometry] = useState<PlotGeometry>();
  const onRender = useCallback(
    (context: {
      readonly scene: {
        readonly chart: ChartBounds;
        readonly scales: Readonly<Record<string, ResolvedScale>>;
      };
    }) => {
      const { chart, scales } = context.scene;
      const x = scales.x;
      const y = scales.y;
      if (!x || !y) return;
      const domain = [Number(x.domain[0]), Number(x.domain.at(-1))] as const;
      setGeometry((prev) =>
        prev &&
        prev.plot.x === chart.x &&
        prev.plot.y === chart.y &&
        prev.plot.width === chart.width &&
        prev.plot.height === chart.height &&
        prev.domain[0] === domain[0] &&
        prev.domain[1] === domain[1] &&
        prev.yDomain[0] === Number(y.domain[0]) &&
        prev.yDomain[1] === Number(y.domain.at(-1))
          ? prev
          : {
              plot: { x: chart.x, y: chart.y, width: chart.width, height: chart.height },
              domain,
              yDomain: [Number(y.domain[0]), Number(y.domain.at(-1))],
              map: (ms) => x.map(new Date(ms)),
              invert: (px) => Number(x.invert?.(px) ?? Number.NaN),
              mapY: (value) => y.map(value),
            },
      );
    },
    [],
  );
  return [geometry, onRender] as const;
}

/** Pixels a pointer must travel before a press becomes a zoom drag. */
const DRAG_MIN_PX = 6;

export function useZoomDrag(
  geometry: PlotGeometry | undefined,
  onZoom: ((from: number, to: number) => void) | undefined,
) {
  const start = useRef<{ x: number; pointer: number } | null>(null);
  const [selection, setSelection] = useState<readonly [number, number] | null>(null);
  const clamp = (x: number) =>
    geometry ? Math.min(Math.max(x, geometry.plot.x), geometry.plot.x + geometry.plot.width) : x;
  const local = (e: PointerEvent<HTMLElement>) => e.clientX - e.currentTarget.getBoundingClientRect().left;

  if (!geometry || !onZoom) return { selection: null, handlers: {} };
  return {
    selection,
    handlers: {
      onPointerDown: (e: PointerEvent<HTMLElement>) => {
        if (e.button !== 0) return;
        const x = local(e);
        const y = e.clientY - e.currentTarget.getBoundingClientRect().top;
        const { plot } = geometry;
        if (x < plot.x || x > plot.x + plot.width || y < plot.y || y > plot.y + plot.height) return;
        start.current = { x, pointer: e.pointerId };
      },
      onPointerMove: (e: PointerEvent<HTMLElement>) => {
        if (!start.current || start.current.pointer !== e.pointerId) return;
        const x = clamp(local(e));
        if (Math.abs(x - start.current.x) < DRAG_MIN_PX) return;
        setSelection([Math.min(start.current.x, x), Math.max(start.current.x, x)]);
      },
      onPointerUp: (e: PointerEvent<HTMLElement>) => {
        const begin = start.current;
        start.current = null;
        setSelection(null);
        if (!begin || begin.pointer !== e.pointerId) return;
        const x = clamp(local(e));
        if (Math.abs(x - begin.x) < DRAG_MIN_PX) return;
        const a = geometry.invert(Math.min(begin.x, x));
        const b = geometry.invert(Math.max(begin.x, x));
        if (Number.isFinite(a) && Number.isFinite(b) && b > a) onZoom(a, b);
      },
      onPointerCancel: () => {
        start.current = null;
        setSelection(null);
      },
    },
  };
}

/** Room above the plot for deployment labels, so a marker's line starts below its label. */
export const MARKER_STRIP_PX = 22;

/** The markers inside `from`..`to`: a chart that has any keeps `MARKER_STRIP_PX` free above its plot. */
export const markersWithin = (markers: readonly ChartMarker[], from: number, to: number) =>
  markers.filter((m) => m.ts >= from && m.ts <= to);

/** About how wide a marker label's text is: 11px Geist with tabular figures, plus its padding and border. */
const labelWidth = (text: string) => Math.ceil(text.length * 6.4) + 14;
/** Space kept between neighboring labels. */
const LABEL_GAP = 4;

interface MarkerCluster {
  readonly markers: readonly ChartMarker[];
  /** Pixel positions of their lines. */
  readonly xs: readonly number[];
  readonly text: string;
  readonly left: number;
  readonly width: number;
}

/**
 * Markers whose labels would collide share one ("2 deploys"), centered over
 * their lines and kept inside the plot; each keeps its own line.
 */
export function clusterMarkers(
  markers: readonly ChartMarker[],
  map: (ms: number) => number,
  plot: { readonly x: number; readonly width: number },
): MarkerCluster[] {
  const place = (members: readonly ChartMarker[]): MarkerCluster => {
    const xs = members.map((m) => map(m.ts));
    const text = members.length === 1 ? members[0]!.label : `${members.length} deploys`;
    const width = labelWidth(text);
    const center = (Math.min(...xs) + Math.max(...xs)) / 2;
    const left = Math.min(Math.max(center - width / 2, plot.x), plot.x + plot.width - width);
    return { markers: members, xs, text, left, width };
  };
  const clusters: MarkerCluster[] = [];
  for (const marker of markers.toSorted((a, b) => a.ts - b.ts)) {
    let next = place([marker]);
    // Merging can widen a label into the one before it, so keep merging backwards.
    for (
      let prev = clusters.at(-1);
      prev && prev.left + prev.width + LABEL_GAP > next.left;
      prev = clusters.at(-1)
    ) {
      clusters.pop();
      next = place([...prev.markers, ...next.markers]);
    }
    clusters.push(next);
  }
  return clusters;
}

/** A reference line's label is this tall, and sits a pixel above its line or two below it. */
const THRESHOLD_LABEL_PX = 16;

/**
 * What the plot draws, for keeping labels off it: each series' values at
 * `ts` (bucket middles), as lines, or `filled` from the baseline up (bars,
 * areas; a stack is one series of its totals).
 */
export interface PlotMarks {
  readonly ts: readonly number[];
  readonly values: ReadonlyArray<ReadonlyArray<number | null>>;
  readonly filled: boolean;
}

interface Box {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** The fewest pixels between `box` and what the plot draws (0 where they meet). */
export function clearance(box: Box, geometry: Pick<PlotGeometry, 'map' | 'mapY'>, marks: PlotMarks): number {
  const { map, mapY } = geometry;
  const xs = marks.ts.map(map);
  const half = xs.length > 1 ? Math.abs(xs[1]! - xs[0]!) / 2 : 0;
  // Pixels from a span of y (top to bottom) to the box: 0 if they overlap.
  const apart = (lo: number, hi: number) =>
    hi < box.top ? box.top - hi : lo > box.bottom ? lo - box.bottom : 0;
  let least = Number.POSITIVE_INFINITY;
  for (const series of marks.values) {
    for (let i = 0; i < series.length; i++) {
      const v = series[i];
      const x = xs[i]!;
      const y = v === null || v === undefined ? Number.NaN : mapY(v);
      if (!Number.isFinite(y)) continue;
      if (marks.filled) {
        // A bar or an area's slice: its bucket's width, from its top down to the baseline.
        if (x + half >= box.left && x - half <= box.right)
          least = Math.min(least, apart(y, Number.POSITIVE_INFINITY));
        continue;
      }
      const next = series[i + 1];
      const ny = next === null || next === undefined ? Number.NaN : mapY(next);
      // A lone point, or the segment to the next one where it crosses the box's columns.
      const [x0, y0, x1, y1] = Number.isFinite(ny) ? [x, y, xs[i + 1]!, ny] : [x, y, x, y];
      const from = Math.max(x0, box.left);
      const to = Math.min(x1, box.right);
      if (from > to) continue;
      const at = (px: number) => (x1 === x0 ? y0 : y0 + ((px - x0) / (x1 - x0)) * (y1 - y0));
      least = Math.min(least, apart(Math.min(at(from), at(to)), Math.max(at(from), at(to))));
    }
  }
  return least;
}

/** Where a reference line's label may go, in order of preference: its right end above the line first. */
const LABEL_SPOTS = [
  { side: 'right', above: true },
  { side: 'left', above: true },
  { side: 'right', above: false },
  { side: 'left', above: false },
] as const;

/**
 * A reference line's label at `y`: the first spot that keeps a few pixels
 * clear of the data (a series running along the line would hide it), else
 * the clearest; above the line unless it's too near the plot's top.
 */
export function labelSpot(
  y: number,
  text: string,
  geometry: Pick<PlotGeometry, 'plot' | 'map' | 'mapY'>,
  marks: PlotMarks | undefined,
): { readonly side: 'left' | 'right'; readonly top: number } {
  const { plot } = geometry;
  // A marker label's width: a few pixels more than this one's (no border), which errs towards clear.
  const width = labelWidth(text);
  const spots = LABEL_SPOTS.flatMap((s) => {
    const top = s.above ? y - THRESHOLD_LABEL_PX - 1 : y + 2;
    if (top < plot.y || top + THRESHOLD_LABEL_PX > plot.y + plot.height) return [];
    const left = s.side === 'right' ? plot.x + plot.width - width : plot.x + 4;
    const box = { left, right: left + width, top, bottom: top + THRESHOLD_LABEL_PX };
    return [{ side: s.side, top, room: marks ? clearance(box, geometry, marks) : Number.POSITIVE_INFINITY }];
  });
  const clear = spots.find((s) => s.room >= 4);
  const best = clear ?? spots.toSorted((a, b) => b.room - a.room)[0];
  return best ? { side: best.side, top: best.top } : { side: 'right', top: y + 2 };
}

export function ChartOverlay({
  geometry,
  markers,
  selection,
  utc,
  threshold,
  guides,
  marks,
}: {
  geometry: PlotGeometry;
  markers: readonly ChartMarker[];
  selection: readonly [number, number] | null;
  utc: boolean;
  threshold?: { readonly value: number; readonly label: string } | undefined;
  /** More reference lines' labels (a vital's good and poor bounds), placed as a threshold's. */
  guides?: ReadonlyArray<{ readonly value: number; readonly label: string }> | undefined;
  /** What the plot draws, which the labels keep off. */
  marks?: PlotMarks | undefined;
}) {
  const { plot, domain } = geometry;
  const labels = [...(threshold ? [threshold] : []), ...(guides ?? [])];
  const when = timeFormat(utc, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const clusters = clusterMarkers(markersWithin(markers, domain[0], domain[1]), geometry.map, plot);
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden">
      {clusters.map((c) => (
        <div key={c.markers.map((m) => `${m.ts}:${m.label}`).join(',')}>
          {c.markers.map((m, i) => (
            <div
              key={`${m.ts}:${m.label}`}
              aria-hidden
              className="absolute w-px border-l border-dashed border-muted-foreground/50"
              style={{ left: Math.round(c.xs[i]!), top: plot.y, height: plot.height }}
            />
          ))}
          {/* The label names the deployments (also in the chart's tooltip); hovering it says what they were. */}
          <Tip
            label={
              <span className="flex flex-col gap-0.5">
                {c.markers.map((m) => (
                  <span key={`${m.ts}:${m.label}`}>
                    {m.detail} <span className="opacity-70">· {when(m.ts)}</span>
                  </span>
                ))}
              </span>
            }
          >
            <span
              aria-label={c.markers.map((m) => `${m.detail}, ${when(m.ts)}`).join('; ')}
              className="pointer-events-auto absolute flex h-4 items-center justify-center rounded-[4px] border bg-background px-1.5 text-[11px] leading-none whitespace-nowrap text-muted-foreground tabular"
              style={{ left: c.left, width: c.width, top: Math.max(plot.y - MARKER_STRIP_PX + 2, 0) }}
            >
              {c.text}
            </span>
          </Tip>
        </div>
      ))}
      {labels.map((l) => {
        const y = geometry.mapY(l.value);
        // A line above the axis's top isn't drawn: nor is its label.
        if (!Number.isFinite(y) || y < plot.y - 1) return null;
        const spot = labelSpot(y, l.label, geometry, marks);
        return (
          <span
            key={`${l.value}:${l.label}`}
            className="absolute rounded-[4px] bg-background/85 px-1 text-[11px] leading-4 whitespace-nowrap text-muted-foreground tabular"
            // Its end lines up with the plot's edge, whatever the label's real width.
            style={
              spot.side === 'right'
                ? { right: `calc(100% - ${plot.x + plot.width}px)`, top: spot.top }
                : { left: plot.x + 4, top: spot.top }
            }
          >
            {l.label}
          </span>
        );
      })}
      {selection && (
        <div
          aria-hidden
          className="absolute border-x border-ring bg-ring/15"
          style={{ left: selection[0], width: selection[1] - selection[0], top: plot.y, height: plot.height }}
        />
      )}
    </div>
  );
}
