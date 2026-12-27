/**
 * Where things go over a chart's plot: the deployments, each a dashed line
 * and a dot on the axis, named on hover and focus, and the reference lines'
 * names, at an end of the line the data leaves free. Nothing is written over
 * the data. Pure, so they're tested without drawing (`axis.test.ts`).
 */
import type { ChartScene } from '@tanstack/charts';
import { Schema } from 'effect';

/** A moment marked on a chart: a deployment going live, a dot on its axis; or a day. */
export const ChartMarker = Schema.Struct({
  /** Epoch ms. */
  ts: Schema.Finite,
  /** What it's called: a deployment's id. */
  label: Schema.String,
  /** What the tooltip, or the chart's own name, says about it. */
  detail: Schema.String,
  /** It's a day, not a moment (a month starting): its name is written at the top of its line, with no dot. */
  day: Schema.optional(Schema.Boolean),
});
export type ChartMarker = typeof ChartMarker.Type;
export const ChartMarkers = Schema.Array(ChartMarker);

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

/** The room above every time plot: the top tick label's half. */
export const PLOT_TOP_PX = 10;

/** The markers inside `from`..`to`. */
export const markersWithin = (markers: readonly ChartMarker[], from: number, to: number) =>
  markers.filter((m) => m.ts >= from && m.ts <= to);

/** Markers' dots nearer than this would touch, or have one's name open under the pointer on another. */
const DOTS_APART = 14;

export interface MarkerDot {
  readonly markers: readonly ChartMarker[];
  /** Pixel positions of their lines. */
  readonly xs: readonly number[];
  /** The dot's middle: on its line, or between those of several. */
  readonly x: number;
}

/** The markers' dots on the axis: those too close to tell apart share one, and each keeps its own line. */
export function markerDots(
  markers: readonly ChartMarker[],
  map: (ms: number) => number,
): ReadonlyArray<MarkerDot> {
  const place = (members: readonly ChartMarker[]): MarkerDot => {
    const xs = members.map((m) => map(m.ts));
    return { markers: members, xs, x: (Math.min(...xs) + Math.max(...xs)) / 2 };
  };
  const dots: MarkerDot[] = [];
  for (const marker of markers.toSorted((a, b) => a.ts - b.ts)) {
    let next = place([marker]);
    // A shared dot moves toward the one before it, so keep sharing backwards.
    for (let prev = dots.at(-1); prev && next.x - prev.x < DOTS_APART; prev = dots.at(-1)) {
      dots.pop();
      next = place([...prev.markers, ...next.markers]);
    }
    dots.push(next);
  }
  return dots;
}

/** A box in the plot's pixels. */
export interface PlotBox {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** The height of a reference line's name, and what it keeps from the line and from the plot's ends. */
const NAME_PX = 14;
const NAME_GAP = 2;
/** At its left end a name keeps this from the axis's own labels. */
export const NAME_INSET = 4;
/** About how wide a name is: 11px Inter with tabular figures. */
export const nameWidth = (text: string) => Math.ceil(text.length * 6) + 2;

/**
 * Where a reference line's name goes: over the line at its right end, else its left, else under it,
 * where neither the data nor another line or name (`drawn`) is; undefined where they're all taken.
 * Of those, the first that the fewest deployments' lines (`crossing`) run through.
 */
export function placeName(
  text: string,
  /** The line's y. */
  y: number,
  plot: { readonly width: number; readonly height: number },
  drawn: ReadonlyArray<PlotBox>,
  crossing: ReadonlyArray<PlotBox> = [],
): PlotBox | undefined {
  const width = nameWidth(text);
  if (width + NAME_INSET > plot.width) return undefined;
  const above = y - NAME_GAP - NAME_PX;
  const under = y + NAME_GAP;
  const through = (box: PlotBox, others: ReadonlyArray<PlotBox>) =>
    others.filter((d) => d.x0 < box.x1 && d.x1 > box.x0 && d.y0 < box.y1 && d.y1 > box.y0).length;
  const free = [above, under]
    .filter((y0) => y0 >= -PLOT_TOP_PX && y0 + NAME_PX <= plot.height)
    .flatMap((y0) =>
      [plot.width - width, NAME_INSET].map((x0): PlotBox => ({ x0, y0, x1: x0 + width, y1: y0 + NAME_PX })),
    )
    .filter((box) => through(box, drawn) === 0);
  return free.toSorted((a, b) => through(a, crossing) - through(b, crossing))[0];
}
