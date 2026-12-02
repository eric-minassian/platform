/**
 * Where things go over a chart's plot: the deployment markers (each label in
 * a strip above the plot, its line below), and reference lines' labels (a
 * threshold, a vital's good and poor bounds), kept off the data they'd hide.
 * Pure, so they're tested without drawing (`axis.test.ts`).
 */
import type { ChartScene } from '@tanstack/charts';

export interface ChartMarker {
  /** Epoch ms. */
  readonly ts: number;
  /** Short label drawn on the chart, e.g. a commit. */
  readonly label: string;
  /** What the tooltip says about it. */
  readonly detail: string;
}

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

/**
 * The plot's area and its scales, from what a chart's render reports (`onRender`): what the overlay
 * paints and a drag measures against. `undefined` until the scene has both an x and a y scale.
 */
export const geometryOf = (scene: Pick<ChartScene, 'chart' | 'scales'>): PlotGeometry | undefined => {
  const x = scene.scales['x'];
  const y = scene.scales['y'];
  if (x === undefined || y === undefined) return undefined;
  const { chart } = scene;
  return {
    plot: { x: chart.x, y: chart.y, width: chart.width, height: chart.height },
    domain: [Number(x.domain[0]), Number(x.domain.at(-1))],
    yDomain: [Number(y.domain[0]), Number(y.domain.at(-1))],
    // Every plot's x scale is a time scale, so it maps dates.
    map: (ms) => x.map(new Date(ms)),
    invert: (px) => Number(x.invert?.(px) ?? Number.NaN),
    mapY: (value) => y.map(value),
  };
};

/** Room above the plot for deployment labels, so a marker's line starts below its label. */
export const MARKER_STRIP_PX = 22;

/** The markers inside `from`..`to`: a chart that has any keeps `MARKER_STRIP_PX` free above its plot. */
export const markersWithin = (markers: readonly ChartMarker[], from: number, to: number) =>
  markers.filter((m) => m.ts >= from && m.ts <= to);

/** About how wide a marker label's text is: 11px Inter with tabular figures, plus its padding and border. */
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
