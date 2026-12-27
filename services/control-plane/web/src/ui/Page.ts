/**
 * A page's frame inside the shell, under the top bar: the bar of its views
 * (`subbar`), its scrolling body capped at 1400px, and beside both, 420px
 * wide, the inspector of the row that's open.
 *
 *   ┌ head ──────────────────────────────┐  an item's name and facts, when its
 *   ├ subbar ───────────────┬────────────┤  views work below it
 *   │ children (scrolls)    │ inspector  │
 *   └───────────────────────┴────────────┘
 *
 * A page whose tabs are components of their own draws the frame itself and
 * hands it the open tab's component as `body`; that component returns a
 * `PageBody`. The bar then stays mounted as you move between tabs.
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';

interface BodyOptions<C, I> {
  readonly children: C;
  /** What's beside the body when a row is open: an `Inspector`. */
  readonly inspector?: I | undefined;
  /** The children take the whole height and scroll inside their own parts (a virtual list). */
  readonly fill?: boolean | undefined;
  /** The children reach the panel's edges: a full-width table under a bar of tabs. */
  readonly bleed?: boolean | undefined;
  /**
   * A page drawn in place of the one in view, for the same address (an app that turned out not to
   * exist): it doesn't rise in again, so what it shares with that page doesn't move.
   */
  readonly inPlace?: boolean | undefined;
}

/** The part of a page under its bar: what a tab's own component returns. */
export const PageBody = <M, C extends View.Input<M, unknown>, I extends View.Input<M, unknown> = undefined>(
  h: Html.H<M>,
  options: BodyOptions<C, I>,
) =>
  // Keyed: a page that turns out not to exist loses its tabs, whose node would become this one.
  h.div
    .key('work')
    .class('frame-work')
    .children(
      h.div.class('frame-body').children(
        h.div
          .class('page')
          .attrs({
            'data-fill': options.fill ? '' : undefined,
            'data-bleed': options.bleed ? '' : undefined,
            'data-in-place': options.inPlace ? '' : undefined,
          })
          .children(options.children),
      ),
      options.inspector === undefined ? null : options.inspector,
    );

interface FrameOptions<H, S> {
  /**
   * The page's name for a screen reader and the outline, where the breadcrumb already shows it. An
   * item's page draws its own heading (`ItemHeader`) and leaves this out.
   */
  readonly title?: string | undefined;
  /** What stays above the page's views as they scroll: an item's header. */
  readonly head?: H | undefined;
  /** The page's views and their controls: a `Subbar`. */
  readonly subbar?: S | undefined;
}

export const Page = <
  M,
  C extends View.Input<M, unknown> = undefined,
  H extends View.Input<M, unknown> = undefined,
  S extends View.Input<M, unknown> = undefined,
  I extends View.Input<M, unknown> = undefined,
  B extends View.Input<M, unknown> = undefined,
>(
  h: Html.H<M>,
  options: FrameOptions<H, S> &
    (
      | (BodyOptions<C, I> & { readonly body?: undefined })
      | { readonly body: B; readonly children?: undefined }
    ),
) =>
  h.div.class('frame').children(
    options.title === undefined ? null : h.h1.class('sr-only').children(options.title),
    options.head === undefined ? null : h.div.key('head').class('frame-head').children(options.head),
    // Keyed, so a head that comes or goes (a notice) doesn't draw the page under it again.
    h.div
      .key('rest')
      .class('frame-rest')
      .children(
        options.subbar === undefined ? null : options.subbar,
        options.body === undefined ? PageBody(h, options as BodyOptions<C, I>) : options.body,
      ),
  );
