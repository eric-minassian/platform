/**
 * What every time chart on a page shares: one cursor (hovering one chart
 * shows the same moment on the others), the deployment markers, the time
 * zone, the page's window (each chart labels its ends, so charts of other
 * bucket sizes still read the same times), and what a drag across a chart
 * does (zoom the window).
 */
import type { ChartCursorController } from '@tanstack/charts/cursor';
import { createContext, type ReactNode, useContext, useMemo } from 'react';
import { useHeld } from '../../lib/hooks.ts';

export interface ChartMarker {
  /** Epoch ms. */
  readonly ts: number;
  /** Short label drawn on the chart, e.g. a commit. */
  readonly label: string;
  /** What the tooltip says about it. */
  readonly detail: string;
}

/**
 * Where the page's cursor goes once a chart makes it (`groupCursor`). The
 * group itself makes none: the layout wraps every page in one, and the chart
 * library should load with the charts, not with every page.
 */
export interface CursorSlot {
  current: ChartCursorController<Date, number> | undefined;
}

export interface ChartGroupValue {
  readonly cursor: CursorSlot | undefined;
  readonly markers: readonly ChartMarker[];
  readonly utc: boolean;
  /** Epoch ms. */
  readonly window: { readonly from: number; readonly to: number } | undefined;
  readonly onZoom: ((from: number, to: number) => void) | undefined;
}

const NO_MARKERS: readonly ChartMarker[] = [];

const Context = createContext<ChartGroupValue>({
  cursor: undefined,
  markers: NO_MARKERS,
  utc: false,
  window: undefined,
  onZoom: undefined,
});

export function ChartGroup({
  markers = NO_MARKERS,
  utc,
  window,
  onZoom,
  children,
}: {
  markers?: readonly ChartMarker[];
  utc: boolean;
  window?: { readonly from: number; readonly to: number };
  onZoom?: (from: number, to: number) => void;
  children: ReactNode;
}) {
  const cursor = useMemo((): CursorSlot => ({ current: undefined }), []);
  const from = window?.from;
  const to = window?.to;
  const value = useMemo(
    () => ({
      cursor,
      markers,
      utc,
      window: from !== undefined && to !== undefined ? { from, to } : undefined,
      onZoom,
    }),
    [cursor, markers, utc, from, to, onZoom],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export const useChartGroup = (): ChartGroupValue => useContext(Context);

/**
 * Charts of an answer `held` over from the page's previous window (a stand-in
 * while the new one loads, `useSticky`) keep drawing the window that answer
 * is for: its axis ends, and its counting bucket still faint, dimmed as they
 * were, rather than redrawn against a window the answer isn't for. Unheld,
 * they follow the page's.
 */
export function HeldWindow({ held, children }: { held: boolean; children: ReactNode }) {
  const parent = useContext(Context);
  const window = useHeld(parent.window, held);
  const value = useMemo(() => (window === parent.window ? parent : { ...parent, window }), [parent, window]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/**
 * How an answer held over from a previous key dims: at once (a quick fade
 * from the frame the reader changed something), and back slower once the
 * new answer arrives.
 */
export const heldFade = (held: boolean): string =>
  held ? 'opacity-60 transition-opacity duration-100' : 'transition-opacity duration-200';
