/**
 * A sheet from the bottom of a phone's screen, under the grip it's dragged down
 * by. The caller draws what opens it and what it holds, and keeps whether it's
 * open.
 */
import type { Component, View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Drawer } from 'effect/ui/kit';

type Parts = Component.Headless.Parts<typeof Drawer>;

export const PhoneSheet = <M, C extends View.Children<M>, R>(
  h: Html.H<M>,
  options: {
    readonly key?: string;
    readonly open: boolean;
    readonly onOpen: M;
    readonly onClose: M;
    /** Rises above the keyboard: the sheet has something to type in. */
    readonly typing?: boolean;
    /** Keeps what it holds drawn while it's closed. */
    readonly keep?: boolean;
    /** The id of what opened it, where that wasn't its trigger: focus goes back to it. */
    readonly opener?: string | null;
    /** Focus goes back to what opened it as it closes: off when closing leads somewhere else. */
    readonly returnsFocus?: boolean;
    /** Classes of the sheet's own, for a layout other than a body that scrolls. */
    readonly class?: string;
    /** What it holds. Its title is among it, drawn or for screen readers only. */
    readonly holds: (sheet: Parts) => C;
    /** What opens it, with the sheet somewhere in it. */
    readonly view: (sheet: Parts, panel: View.Content<M, View.Requirements<C>> | null) => View.Content<M, R>;
  },
) =>
  Drawer(h, {
    key: options.key,
    props: {
      open: options.open,
      swipeDirection: 'down',
      virtualKeyboard: options.typing,
      keepMounted: options.keep,
      triggerId: options.opener,
      finalFocus: options.returnsFocus,
    },
    onEmit: {
      RequestedOpen: () => options.onOpen,
      RequestedClose: () => options.onClose,
      Settled: () => undefined,
      Snapped: () => undefined,
    },
    view: (drawer) =>
      options.view(
        drawer,
        drawer
          .portal(h.div)
          ?.children(
            drawer.backdrop(h.div.class('dlg-backdrop')),
            drawer
              .viewport(h.div.class('sheet-viewport'))
              .children(
                drawer
                  .popup(h.div.class('psheet').class(options.class))
                  .children(h.span.class('psheet-grip').attr('aria-hidden', 'true'), options.holds(drawer)),
              ),
          ) ?? null,
      ),
  });
