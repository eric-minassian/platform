/**
 * The bar of a page's views, under the top bar: its tabs on the left, and
 * what acts on the open view on the right. A tab is a link, so each view has
 * an address, a reload keeps it and it opens in a new tab.
 *
 *   Page(h, {
 *     title: 'Traffic',
 *     subbar: Subbar(h, {
 *       label: 'Traffic views',
 *       tabs: [{ label: 'Visitors', href, current: true }, { label: 'Speed', href, current: false }],
 *       filters: [FilterChip(h, …), ClearFilters(h, …)],
 *       end: [Button(h, { size: 's' }).children('Export')],
 *     }),
 *     …
 *   })
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { fmtNum } from '#domain/format';
import { heldBoxes, HoldsBoxes } from './held.ts';

export interface TabLink {
  readonly label: string;
  readonly href: string;
  readonly current: boolean;
  /** How many things the view holds; none yet draws nothing. */
  readonly count?: number | undefined;
  /** Its count is still read: the tab is as wide as it was with it, so the ones after it don't move. */
  readonly reading?: boolean | undefined;
  /**
   * A dot at its end, for a view with something wrong in it (`bad`, `warn`) or running (`live`), read out as
   * `note`.
   */
  readonly tone?: 'bad' | 'warn' | 'live' | undefined;
  readonly note?: string | undefined;
}

/** A page's views as links with an underline that slides to the open one. */
export const Tabs = <M>(h: Html.H<M>, label: string, tabs: ReadonlyArray<TabLink>) => {
  // The first view's address says whose views these are, on which stage and over which window.
  const key = `tabs:${tabs[0]?.href ?? label}`;
  const reading = tabs.some((tab) => tab.reading);
  const held = reading ? heldBoxes(key) : null;
  return h.nav
    .class('tabs')
    .attr('aria-label', label)
    .onMount(HoldsBoxes({ key, reading }))
    .children(
      tabs.map((tab, at) =>
        h.a
          .key(tab.label)
          .class('tab')
          .attrs({ href: tab.href, 'aria-current': tab.current ? 'page' : undefined })
          .style({ minWidth: tab.reading && held?.[at] !== undefined ? `${held[at][0]}px` : undefined })
          .children(
            tab.label,
            tab.count === undefined || tab.count === 0
              ? tab.reading && held === null
                ? h.span.class('tab-count invisible').attr('aria-hidden', 'true').children('00')
                : null
              : h.span.class('tab-count').children(fmtNum(tab.count)),
            tab.tone === undefined
              ? null
              : h.span.class('dot').attrs({
                  'data-tone': tab.tone === 'live' ? 'ok' : tab.tone,
                  'data-live': tab.tone === 'live' ? '' : undefined,
                }),
            tab.note === undefined ? null : h.span.class('sr-only').children(`, ${tab.note}`),
          ),
      ),
    );
};

export const Subbar = <
  M,
  E extends View.Input<M, unknown> = undefined,
  F extends View.Input<M, unknown> = undefined,
>(
  h: Html.H<M>,
  options: {
    /** What the tabs are ("Traffic views"), or without any what the filters are, for a screen reader. */
    readonly label: string;
    /** None on a page of one view, whose bar is its filters. */
    readonly tabs?: ReadonlyArray<TabLink> | undefined;
    /** What narrows the open view, beside the tabs; on a phone, a wrapping row under them. */
    readonly filters?: F | undefined;
    readonly end?: E | undefined;
  },
) =>
  h.div.class('subbar').children(
    options.tabs === undefined ? null : Tabs(h, options.label, options.tabs),
    options.filters === undefined
      ? null
      : h.div
          .class('subbar-filters')
          .attrs(options.tabs === undefined ? { role: 'group', 'aria-label': options.label } : {})
          .children(options.filters),
    options.end === undefined ? null : h.div.class('subbar-end').children(options.end),
  );
