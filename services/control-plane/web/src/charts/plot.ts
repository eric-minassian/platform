/**
 * Hosting a TanStack chart over a time axis in an element, for the charts
 * beside `TimeChart` (a scatter of trace durations, a latency heatmap): it
 * draws when the page's frames let it (`ChartFrames`), refits to a new width
 * once the navigation stops folding, paints the deployment markers and a
 * drag's selection over the plot, and reports a drag across it (a window to
 * zoom to) and a picked point.
 */
import type { ChartHostOptions, ChartValue, DomChartDefinition } from '@tanstack/charts';
import { mountChart } from '@tanstack/charts/dom';
import { Effect } from 'effect';
import { timeFormat } from '#domain/time';
import type { ChartFramesService } from './ChartFrames.ts';
import {
  type ChartMarker,
  clusterMarkers,
  geometryOf,
  markerLabelTop,
  markersWithin,
  type PlotGeometry,
} from './overlay.ts';

/** Pixels a pointer must travel before a press is a drag (a zoom), not a click (a pick). */
const DRAG_MIN_PX = 4;

/** What the overlay and the drag read from the chart's current args. */
export interface PlotOverlay {
  readonly markers: ReadonlyArray<ChartMarker>;
  readonly utc: boolean;
  readonly zoomable: boolean;
}

/** The options `mountChart` takes, built for the width the chart has. */
export interface PlotOptions<TDatum, TXValue extends ChartValue, TYValue extends ChartValue> {
  readonly definition: DomChartDefinition<TDatum, TXValue, TYValue>;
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
      { left: `${c.left}px`, width: `${c.width}px`, top: `${markerLabelTop(plot.y)}px` },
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
 * Drag-to-zoom over a plot in `node`, beside the chart's own pointer handling: a press in the plot
 * that moves `DRAG_MIN_PX` across paints its selection (`select`), and its release reports the
 * window it covered (`onZoom`), read through the x scale. A press that moved that far is a drag
 * wherever it started: the click its release makes is swallowed before the chart sees it, so a
 * drag never picks the dot under the pointer or pins its tooltip. Escape drops a drag. Returns the
 * cleanup.
 */
export function dragToZoom(
  node: HTMLElement,
  plot: {
    readonly geometry: () => PlotGeometry | undefined;
    readonly zoomable: () => boolean;
    readonly select: (selection: readonly [number, number] | null) => void;
    readonly onZoom: (from: number, to: number) => void;
  },
): () => void {
  const view = node.ownerDocument.defaultView ?? window;
  // The press under way: where it started, whether it may zoom, and whether it has moved enough to
  // be a drag.
  let press: {
    readonly x: number;
    readonly y: number;
    readonly pointer: number;
    readonly zooms: boolean;
    moved: boolean;
  } | null = null;
  // The press just released was a drag: the click that follows isn't a pick.
  let swallow = false;
  const local = (e: { readonly clientX: number; readonly clientY: number }) => {
    const box = node.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  };
  const clamp = (x: number) => {
    const geometry = plot.geometry();
    return geometry === undefined
      ? x
      : Math.min(Math.max(x, geometry.plot.x), geometry.plot.x + geometry.plot.width);
  };
  const end = () => {
    if (press?.moved) plot.select(null);
    press = null;
    view.removeEventListener('keydown', onKey, true);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || press === null) return;
    // Escape drops the drag, and only the drag: the page's own Escape (closing a panel) waits.
    e.stopPropagation();
    if (press.moved) swallow = true;
    end();
  };
  const onDown = (e: PointerEvent) => {
    swallow = false;
    if (e.button !== 0) return;
    const at = local(e);
    const geometry = plot.geometry();
    const inPlot =
      geometry !== undefined &&
      at.x >= geometry.plot.x &&
      at.x <= geometry.plot.x + geometry.plot.width &&
      at.y >= geometry.plot.y &&
      at.y <= geometry.plot.y + geometry.plot.height;
    press = { ...at, pointer: e.pointerId, zooms: inPlot && plot.zoomable(), moved: false };
    view.addEventListener('keydown', onKey, true);
  };
  const onMove = (e: PointerEvent) => {
    if (press === null || press.pointer !== e.pointerId) return;
    const at = local(e);
    if (!press.moved && Math.hypot(at.x - press.x, at.y - press.y) < DRAG_MIN_PX) return;
    if (!press.moved) {
      press.moved = true;
      // From here the release lands on the plot even past its edge, and the chart's hover stops.
      node.setPointerCapture(e.pointerId);
    }
    if (!press.zooms) return;
    const x = clamp(at.x);
    plot.select([Math.min(press.x, x), Math.max(press.x, x)]);
  };
  const onUp = (e: PointerEvent) => {
    const begin = press;
    if (begin === null || begin.pointer !== e.pointerId) return;
    swallow = begin.moved;
    end();
    const geometry = plot.geometry();
    if (!begin.moved || !begin.zooms || geometry === undefined) return;
    const x = clamp(local(e).x);
    if (Math.abs(x - begin.x) < DRAG_MIN_PX) return;
    const a = geometry.invert(Math.min(begin.x, x));
    const b = geometry.invert(Math.max(begin.x, x));
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) plot.onZoom(a, b);
  };
  const onCancel = () => {
    swallow = false;
    end();
  };
  // Capture: it runs before the chart's own click handler, on the surface inside `node`.
  const onClick = (e: MouseEvent) => {
    if (!swallow) return;
    swallow = false;
    e.stopPropagation();
    e.preventDefault();
  };
  node.addEventListener('pointerdown', onDown);
  node.addEventListener('pointermove', onMove);
  node.addEventListener('pointerup', onUp);
  node.addEventListener('pointercancel', onCancel);
  node.addEventListener('click', onClick, true);
  return () => {
    view.removeEventListener('keydown', onKey, true);
    node.removeEventListener('pointerdown', onDown);
    node.removeEventListener('pointermove', onMove);
    node.removeEventListener('pointerup', onUp);
    node.removeEventListener('pointercancel', onCancel);
    node.removeEventListener('click', onClick, true);
  };
}

/**
 * Draws a chart into `node` and keeps it drawn until the scope closes, when `frames` lets it.
 * `options` builds the chart
 * for its args and width; `redraw` (returned) draws new args in place. A drag across the plot calls
 * `onZoom` with the window it covered, and a picked point calls `onSelect` with its datum.
 */
export const hostPlot = Effect.fnUntraced(function* <
  A extends PlotOverlay,
  TDatum,
  TXValue extends ChartValue,
  TYValue extends ChartValue,
>(
  frames: ChartFramesService,
  node: HTMLElement,
  initial: A,
  options: (args: A, width: number) => PlotOptions<TDatum, TXValue, TYValue>,
  handlers: {
    readonly onZoom: (from: number, to: number) => void;
    readonly onSelect?: ((datum: TDatum) => void) | undefined;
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
  const hostOptions = (): ChartHostOptions<TDatum, TXValue, TYValue> => {
    const built = options(args, width);
    const { onSelect } = handlers;
    return {
      definition: built.definition,
      height: built.height,
      ariaLabel: built.ariaLabel,
      onRender: ({ scene }) => {
        const next = geometryOf(scene);
        if (next === undefined) return;
        geometry = next;
        repaint();
      },
      ...(onSelect === undefined
        ? {}
        : {
            onSelect: (point) => {
              if (point !== null) onSelect(point.datum);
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

  const offDrag = dragToZoom(node, {
    geometry: () => geometry,
    zoomable: () => args.zoomable,
    select: (next) => {
      selection = next;
      repaint();
    },
    onZoom: handlers.onZoom,
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      cancelAnimationFrame(pending);
      observer.disconnect();
      offMoves();
      offSettled();
      offDrag();
    }),
  );
  return {
    redraw: (next: A) => {
      args = next;
      redraw();
    },
  };
});
