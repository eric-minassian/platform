/**
 * The window's breakpoints the shell lays out by: below `NARROW` the navigation folds to a rail
 * (unless the viewer chose otherwise), below `PHONE` it's a bar at the bottom and a sheet of the
 * rest. The shell follows them with media queries, but a media query's first answer
 * arrives once subscriptions start, after the first frame has painted: laid out for a wide window
 * until then, a 900px window would draw the open sidebar and fold it a beat later, moving the
 * whole page. So the entry reads them as it mounts the console, and the first frame is final.
 */
import { Schema } from 'effect';

export const NARROW = '(max-width: 1023px)';
export const PHONE = '(max-width: 767px)';

export const Viewport = Schema.Struct({ narrow: Schema.Boolean, phone: Schema.Boolean });
export type Viewport = typeof Viewport.Type;

/** The breakpoints as `matches` answers them now; one it can't answer counts as not matching. */
export const viewportFrom = (matches: (query: string) => boolean | undefined): Viewport => ({
  narrow: matches(NARROW) === true,
  phone: matches(PHONE) === true,
});

/**
 * Whether the window is a phone's as it is now, for a part that must know before its first frame
 * (what a media query's subscription says comes after it). Outside a browser it isn't.
 */
export const phoneNow = (): boolean => viewportFrom((query) => globalThis.matchMedia?.(query).matches).phone;
