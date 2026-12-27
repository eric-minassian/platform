/**
 * Hosting a TanStack chart over a time axis in an element, for the charts
 * beside `TimeChart` (a scatter of trace durations, a latency heatmap): it
 * draws when the page's frames let it (`ChartFrames`), refits to a new width
 * once the navigation stops folding, paints the deployments and a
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
  geometryOf,
  markerDots,
  markersWithin,
  NAME_INSET,
  nameWidth,
  PLOT_TOP_PX,
  type PlotBox,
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

/** When a marker was, as its name says it: a day's date alone. */
const markerTime = (utc: boolean) => {
  const moment = timeFormat(utc, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const day = timeFormat(utc, { month: 'short', day: 'numeric' });
  return (marker: ChartMarker) =>
    marker.day === true ? day(marker.ts) : `${moment(marker.ts)}${utc ? ' UTC' : ''}`;
};

/** A chart's name with what its marks say: its deployments in the window, which are dots to look at. */
export const describePlot = (
  label: string,
  args: { readonly markers: ReadonlyArray<ChartMarker>; readonly utc: boolean },
  window: { readonly from: number; readonly to: number },
): string => {
  const when = markerTime(args.utc);
  const said = markersWithin(args.markers, window.from, window.to).map((m) => `${m.detail}, ${when(m)}`);
  return [label, ...said].join('. ');
};

/** Paints the deployments, the reference lines' names and a drag's selection over the plot. */
export function paintOverlay(
  overlay: HTMLElement,
  args: Pick<PlotOverlay, 'markers' | 'utc'>,
  geometry: PlotGeometry,
  selection: readonly [number, number] | null,
  names: ReadonlyArray<{ readonly text: string; readonly at: PlotBox }> = [],
): void {
  const doc = overlay.ownerDocument;
  const { plot, domain } = geometry;
  const when = markerTime(args.utc);
  const el = (
    className: string,
    style: Partial<CSSStyleDeclaration>,
    ...children: ReadonlyArray<Node | string>
  ) => {
    const node = doc.createElement('div');
    node.className = className;
    Object.assign(node.style, style);
    node.append(...children);
    return node;
  };
  const within = markersWithin(args.markers, domain[0], domain[1]);
  const line = (at: number) =>
    el('chart-marker-line', {
      left: `${Math.round(at)}px`,
      top: `${plot.y}px`,
      height: `${plot.height}px`,
    });
  const dots = markerDots(
    within.filter((marker) => marker.day !== true),
    geometry.map,
  );
  const parts = dots.flatMap(({ markers, xs, x }) => {
    const tip = el(
      'chart-marker-tip',
      // It keeps to the plot: at its left end it opens to the right, at its right end to the left.
      { translate: `${(-100 * (x - plot.x)) / plot.width}% 0` },
      ...markers.map((marker) =>
        el(
          'chart-marker-row',
          {},
          el('chart-marker-name', {}, marker.label),
          el('chart-marker-when', {}, when(marker)),
        ),
      ),
    );
    const count = markers.length > 1 ? [String(markers.length)] : [];
    const dot = el('chart-marker', { left: `${x}px`, top: `${plot.y + plot.height}px` }, ...count, tip);
    dot.dataset['marker'] = String(markers[0]!.ts);
    if (count.length > 0) dot.dataset['count'] = '';
    dot.tabIndex = 0;
    dot.setAttribute('role', 'img');
    dot.setAttribute('aria-label', markers.map((m) => `${m.detail}, ${when(m)}`).join('; '));
    return [...xs.map(line), dot];
  });
  for (const day of within.filter((marker) => marker.day === true)) {
    const at = geometry.map(day.ts);
    const name = el(
      'chart-day',
      { left: `${Math.round(at)}px`, top: `${plot.y - PLOT_TOP_PX}px` },
      day.label,
    );
    // Before its line where the plot ends too soon after it.
    if (plot.x + plot.width - at < nameWidth(day.label) + NAME_INSET) name.dataset['before'] = '';
    parts.push(line(at), name);
  }
  for (const { text, at } of names)
    parts.push(el('chart-reference', { left: `${plot.x + at.x0}px`, top: `${plot.y + at.y0}px` }, text));
  if (selection !== null)
    parts.push(
      el('chart-selection', {
        left: `${selection[0]}px`,
        width: `${selection[1] - selection[0]}px`,
        top: `${plot.y}px`,
        height: `${plot.height}px`,
      }),
    );
  // The marker in focus stays so as a new answer repaints it.
  const focused = overlay.contains(doc.activeElement)
    ? doc.activeElement?.getAttribute('data-marker')
    : undefined;
  overlay.replaceChildren(...parts);
  if (focused !== undefined && focused !== null)
    overlay.querySelector<HTMLElement>(`[data-marker="${focused}"]`)?.focus({ preventScroll: true });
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
 * Fits a chart to its element: a new width is `fit`, but not on each frame of the navigation folding,
 * when the drawing keeps its width, clipped, until the frame settles. Returns what stops it.
 */
export function followWidth(
  frames: ChartFramesService,
  node: HTMLElement,
  surface: HTMLElement,
  options: { readonly drawn: () => number; readonly fit: (width: number) => void },
): () => void {
  const widthNow = () => Math.round(node.getBoundingClientRect().width);
  // Fits in the next frame: drawing in the observer's own callback is a "ResizeObserver loop" the
  // browser reports as an error.
  let pending = 0;
  const observer = new ResizeObserver(() => {
    const next = widthNow();
    if (frames.moving() || next === options.drawn() || pending !== 0) return;
    pending = requestAnimationFrame(() => {
      pending = 0;
      options.fit(next);
    });
  });
  observer.observe(node);
  const offMoves = frames.onMoves(() => {
    surface.style.width = `${surface.offsetWidth}px`;
    node.style.overflow = 'hidden';
  });
  const offSettled = frames.onSettled(() => {
    surface.style.width = '';
    const next = widthNow();
    if (next !== options.drawn()) options.fit(next);
    // The new drawing is in with the next frame: until then the old one would spill past the element.
    requestAnimationFrame(() => {
      if (!frames.moving()) node.style.overflow = '';
    });
  });
  return () => {
    cancelAnimationFrame(pending);
    observer.disconnect();
    offMoves();
    offSettled();
  };
}

/**
 * Draws a chart into `node` and keeps it drawn until the scope closes, when `frames` lets it.
 * `options` builds the chart for its args and width; `redraw` (returned) draws new args in place. A
 * drag across the plot calls `onZoom` with the window it covered.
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
  onZoom: (from: number, to: number) => void,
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

  const offWidth = followWidth(frames, node, surface, {
    drawn: () => width,
    fit: (next) => {
      width = next;
      redraw();
    },
  });
  const offDrag = dragToZoom(node, {
    geometry: () => geometry,
    zoomable: () => args.zoomable,
    select: (next) => {
      selection = next;
      repaint();
    },
    onZoom,
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      offWidth();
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
