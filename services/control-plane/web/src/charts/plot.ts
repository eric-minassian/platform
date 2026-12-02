/**
 * Hosting a TanStack chart over a time axis in an element, for the charts
 * beside `TimeChart` (a scatter of trace durations, a latency heatmap): it
 * draws when the page's frames let it (`ChartFrames`), refits to a new width
 * once the navigation stops folding, paints the deployment markers and a
 * drag's selection over the plot, and reports a drag across it (a window to
 * zoom to) and a picked point.
 */
import { mountChart } from '@tanstack/charts/dom';
import { Effect } from 'effect';
import { timeFormat } from '#domain/time';
import type { ChartFramesService } from './ChartFrames.ts';
import {
  type ChartMarker,
  clusterMarkers,
  MARKER_STRIP_PX,
  markersWithin,
  type PlotGeometry,
} from './overlay.ts';

/** Pixels a pointer must travel before a press becomes a zoom drag. */
const DRAG_MIN_PX = 6;

/** What the overlay and the drag read from the chart's current args. */
export interface PlotOverlay {
  readonly markers: ReadonlyArray<ChartMarker>;
  readonly utc: boolean;
  readonly zoomable: boolean;
}

/** What a chart's render reports: its plot and scales. */
interface RenderContext {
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
}

/** The options `mountChart` takes, built for the width the chart has. */
export interface PlotOptions {
  readonly definition: unknown;
  readonly height: number;
  readonly ariaLabel: string;
}

/** Paints the deployment markers and a drag's selection over the plot. */
function paintOverlay(
  overlay: HTMLElement,
  args: PlotOverlay,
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
  for (const c of clusterMarkers(markersWithin(args.markers, domain[0], domain[1]), geometry.map, plot)) {
    for (const x of c.xs) {
      el('chart-marker-line', { left: `${Math.round(x)}px`, top: `${plot.y}px`, height: `${plot.height}px` });
    }
    const label = el(
      'chart-marker-label',
      { left: `${c.left}px`, width: `${c.width}px`, top: `${Math.max(plot.y - MARKER_STRIP_PX + 2, 0)}px` },
      c.text,
    );
    const said = c.markers.map((m) => `${m.detail} · ${when(m.ts)}`).join('\n');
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

/**
 * Draws a chart into `node` and keeps it drawn until the scope closes, when `frames` lets it.
 * `options` builds the chart
 * for its args and width; `redraw` (returned) draws new args in place. A drag across the plot calls
 * `onZoom` with the window it covered, and a picked point calls `onSelect` with its datum.
 */
export const hostPlot = Effect.fnUntraced(function* <A extends PlotOverlay>(
  frames: ChartFramesService,
  node: HTMLElement,
  initial: A,
  options: (args: A, width: number) => PlotOptions,
  handlers: {
    readonly onZoom: (from: number, to: number) => void;
    readonly onSelect?: ((datum: unknown) => void) | undefined;
  },
) {
  // The page's first frame paints before the plots, one a frame.
  yield* frames.turn;
  const doc = node.ownerDocument;
  let args = initial;
  let width = Math.round(node.getBoundingClientRect().width);
  let geometry: PlotGeometry | undefined;
  let selection: readonly [number, number] | null = null;
  const surface = doc.createElement('div');
  surface.className = 'chart-surface';
  const overlay = doc.createElement('div');
  overlay.className = 'chart-overlay';
  node.replaceChildren(surface, overlay);
  const repaint = () => {
    if (geometry !== undefined) paintOverlay(overlay, args, geometry, selection);
  };
  const onRender = ({ scene }: RenderContext) => {
    const x = scene.scales['x'];
    const y = scene.scales['y'];
    if (x === undefined || y === undefined) return;
    const { chart } = scene;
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
  const hostOptions = () => {
    const built = options(args, width);
    return {
      definition: built.definition as never,
      height: built.height,
      ariaLabel: built.ariaLabel,
      onRender: onRender as never,
      ...(handlers.onSelect === undefined
        ? {}
        : {
            onSelect: (point: { readonly datum: unknown } | null) => {
              if (point !== null) handlers.onSelect?.(point.datum);
            },
          }),
    };
  };
  const host = yield* Effect.acquireRelease(
    Effect.sync(() => mountChart(surface, hostOptions())),
    (chart) =>
      Effect.sync(() => {
        chart.destroy();
        node.replaceChildren();
      }),
  );
  const redraw = () => host.update(hostOptions());

  // A new width redraws, but not on each frame of the navigation folding: the drawing keeps its
  // width, clipped, until the frame settles, then fits once.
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
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) handlers.onZoom(a, b);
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
  return {
    redraw: (next: A) => {
      args = next;
      redraw();
    },
  };
});
