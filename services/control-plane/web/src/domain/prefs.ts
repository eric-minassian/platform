/**
 * What each viewer chooses for themselves, kept in this browser: the colour
 * scheme, whether times read in UTC, how often pages that move with now
 * refresh, and whether the navigation shows labels or only icons, and how wide.
 */
import { Schema } from 'effect';

/** Where the colour scheme is saved. Also read before the first paint (`vite.config.ts`). */
export const COLOR_SCHEME_KEY = 'platform-console:color-scheme';
export const COLOR_SCHEMES = ['system', 'light', 'dark'] as const;
export const ColorScheme = Schema.Literals(COLOR_SCHEMES);
export type ColorScheme = typeof ColorScheme.Type;

/** Milliseconds between refreshes of a window that moves with now; 0 is off. */
export const REFRESH_INTERVALS = [
  { value: 0, label: 'Off' },
  { value: 10_000, label: '10s' },
  { value: 30_000, label: '30s' },
  { value: 60_000, label: '1m' },
  { value: 300_000, label: '5m' },
] as const;

export const RefreshMs = Schema.Literals(REFRESH_INTERVALS.map((r) => r.value));

/** The navigation shows labels (`open`), icons only (`folded`), or whichever the window's width suits. */
export const NavPref = Schema.Literals(['auto', 'folded', 'open']);
export type NavPref = typeof NavPref.Type;

/** How wide the open navigation is, in pixels, dragged by its edge. */
export const NAV_WIDTH = { min: 200, max: 360, initial: 232 } as const;
export const NavWidth = Schema.Finite.check(
  Schema.isBetween({ minimum: NAV_WIDTH.min, maximum: NAV_WIDTH.max }),
);

export const Prefs = Schema.Struct({
  scheme: ColorScheme,
  utc: Schema.Boolean,
  refreshMs: RefreshMs,
  nav: NavPref,
  navWidth: NavWidth,
});
export type Prefs = typeof Prefs.Type;

export const DEFAULT_PREFS: Prefs = {
  scheme: 'system',
  utc: false,
  refreshMs: 30_000,
  nav: 'auto',
  navWidth: NAV_WIDTH.initial,
};

/**
 * The preferences this browser saved, each one that doesn't read falling back to its default.
 * Older saves named the fold `sidebar` or `sidebarFolded` (a fold someone chose stays), and kept
 * where a split panel sat (`split`), which details in the inspector no longer need.
 */
export const prefsFrom = (scheme: unknown, saved: unknown): Prefs => {
  const s = (typeof saved === 'object' && saved !== null ? saved : {}) as Record<string, unknown>;
  const pick = <A>(schema: Schema.Codec<A>, value: unknown, fallback: A): A =>
    Schema.is(schema)(value) ? value : fallback;
  return {
    scheme: pick(ColorScheme, scheme, DEFAULT_PREFS.scheme),
    utc: pick(Schema.Boolean, s.utc, DEFAULT_PREFS.utc),
    refreshMs: pick(RefreshMs, s.refreshMs, DEFAULT_PREFS.refreshMs),
    nav: pick(NavPref, s.nav ?? s.sidebar, s.sidebarFolded === true ? 'folded' : DEFAULT_PREFS.nav),
    navWidth: pick(NavWidth, s.navWidth, DEFAULT_PREFS.navWidth),
  };
};

/** Where the other preferences are saved, as JSON. */
export const PREFS_KEY = 'platform-console:prefs';
