/**
 * What the charts of one app's pages share: one cursor, so hovering one chart
 * shows the same moment on the others. The group holds a slot for the cursor;
 * the first chart to draw makes it, so the chart library loads with the
 * charts, not with every page.
 */
import type { ChartCursorController } from '@tanstack/charts/cursor';
import { Context, Layer } from 'effect';

/** The shared cursor. Its type is imported alone, so the library's code still loads with the first chart. */
export interface CursorSlot {
  current: ChartCursorController<Date, number> | undefined;
}

export class ChartGroup extends Context.Service<ChartGroup, { readonly cursor: CursorSlot }>()(
  'console/charts/ChartGroup',
) {}

/** A group for each app layout instance (`Component.provide(..., { local: true })`). */
export const ChartGroupLive = Layer.sync(ChartGroup, () => ChartGroup.of({ cursor: { current: undefined } }));
