/**
 * Where things go over a chart's plot: the deployment markers, each label
 * across the plot's top edge, its line below. Nothing else is written over
 * the data: a reference line is named in the legend's line (`referenceItems`).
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

/**
 * A deployment label's height. It sits across the plot's top gridline, its upper half in the room
 * every plot keeps above it for the top tick's label (`PLOT_TOP_PX`): no band of its own above the
 * plot, whether a chart has markers or not.
 */
export const MARKER_LABEL_PX = 18;

/** The room above every time plot: the top tick label's half, and a marker label's. */
export const PLOT_TOP_PX = 10;

/** Where a marker label's top goes, over a plot whose top is at `plotY`. */
export const markerLabelTop = (plotY: number) => Math.max(plotY - MARKER_LABEL_PX / 2, 0);

/** The markers inside `from`..`to`. */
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

/** About how wide a y axis label is (11px Geist, tabular figures), where it can't be measured. */
const estimatedWidth = (text: string) => Math.ceil(text.length * 6.6);

/** Labels measured once the page's fonts are in: the style they're drawn in doesn't change. */
const measured = new Map<string, number>();

/**
 * How wide y axis labels are as drawn, measured in their style (`.chart-measure`) inside `host`, all
 * in one layout: "ms" and "%" are wider in Geist than an average would say. Where nothing lays out
 * (a test's DOM), the estimate stands in.
 */
export const measureLabels = (host: HTMLElement, texts: readonly string[]): ((text: string) => number) => {
  const doc = host.ownerDocument;
  const fresh = [...new Set(texts)].filter((t) => !measured.has(t));
  const widths = new Map<string, number>();
  if (fresh.length > 0) {
    const probes = fresh.map((text) => {
      const probe = doc.createElement('span');
      probe.className = 'chart-measure';
      probe.style.visibility = 'hidden';
      probe.textContent = text;
      return probe;
    });
    host.append(...probes);
    // Until the fonts are in, a width is the fallback face's: used, but not kept.
    const settled = doc.fonts === undefined || doc.fonts.status === 'loaded';
    probes.forEach((probe, i) => {
      const width = Math.ceil(probe.getBoundingClientRect().width);
      if (width === 0) return;
      widths.set(fresh[i]!, width);
      if (settled) measured.set(fresh[i]!, width);
    });
    for (const probe of probes) probe.remove();
  }
  return (text) => measured.get(text) ?? widths.get(text) ?? estimatedWidth(text);
};
