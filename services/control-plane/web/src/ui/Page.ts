/**
 * A page's frame inside the shell: its scrolling body, capped at 1400px, and
 * the split panel when the page has a row open. `fill` pages (a log list)
 * take the whole height and scroll inside their own parts.
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';

export const Page = <M, C extends View.Children<M>, S extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly children: C;
    /** The split panel (`SplitPanel`), when a row is open. */
    readonly split?: S | undefined;
    readonly fill?: boolean | undefined;
    readonly label?: string | undefined;
    /**
     * A page drawn in place of the one in view, for the same address (an app that turned out not to
     * exist): it doesn't rise in again, so what it shares with that page doesn't move.
     */
    readonly inPlace?: boolean | undefined;
  },
) =>
  h.div.class('frame').children(
    h.div.class('frame-body').children(
      h.div
        .class('page')
        .attrs({
          'data-fill': options.fill ? '' : undefined,
          'data-in-place': options.inPlace ? '' : undefined,
        })
        .children(options.children),
    ),
    options.split === undefined ? null : options.split,
  );
