import { type ChartCursorController, createChartCursor } from '@tanstack/charts/cursor';
import type { CursorSlot } from './chart-group.tsx';

/** The cursor a page's charts share, made by the first of them to draw (the same one every render). */
export function groupCursor(slot: CursorSlot | undefined): ChartCursorController<Date, number> | undefined {
  if (!slot) return undefined;
  slot.current ??= createChartCursor<Date, number>();
  return slot.current;
}
