/**
 * Rows that open or select: the whole row is the target, from any cell, gap, padding or line of
 * text in it, so no part of a highlighted row is dead.
 *
 * - `LinkRow` is a table row that is a link to a page of its own (an index table's,
 *   `ui/IndexTable.ts`): its name (`RowName`) is the link and the tab stop, and a click anywhere
 *   else on the row is a click on the link, with the same keys and button (`handOver`): a background
 *   tab or a window opens as it would from the link.
 * - `Row` is a table row that sends `open` on a click anywhere on it, and on Enter or Space while
 *   it has focus. A row is one tab stop. With `selected`, it's a list that
 *   selects in place: the row says so (`aria-selected`, `data-selected`) and draws the selection.
 * - `RowControls` holds a row's buttons, menus and switches: their clicks and keys stay theirs.
 *   A control with its own `click` handler keeps it anyway; one without (a menu's trigger, a
 *   switch that listens to `change`) needs the wrapper, or the row would open as it's pressed.
 *   Wrap the controls alone, not the words beside them: a caption inside it is a dead spot.
 *
 * ```ts
 * const open = Msg.ClickedRule({ id: r.id });
 * Row(h, { open, selected: r.id === picked?.id })
 *   .key(r.id)
 *   .id(h.id('rule-row', r.id)) // after a create or a delete, focus lands here
 *   .children(
 *     h.td.children(r.name),
 *     h.td.children(RowControls(h, [MenuButton(h, …)])),
 *   )
 * ```
 *
 * The host gives an event to the innermost element with a handler for it, and a handler that
 * sends nothing still takes the event: that's how a link or control inside a row keeps its own.
 * A `LinkRow` takes a mount (`HandsOver`), so it takes no other.
 */
import { Effect } from 'effect';
import { Component, Mount, type View } from 'effect/ui';
import type { Html } from 'effect/ui/html';

export interface RowOptions<M> {
  /** What the row sends on a click anywhere on it, or Enter/Space while it has focus. */
  readonly open: M;
  /** A list that selects in place: whether this is the selected row. Leave it out where rows open a page. */
  readonly selected?: boolean | undefined;
  /** The row's name for a screen reader, where its cells don't read as one. */
  readonly label?: string | undefined;
  /** What it opens in the inspector (`Inspector`'s `item`): focus comes back to the row from there. */
  readonly item?: string | undefined;
}

/** Enter or Space on the row itself: not held down, not a shortcut, not typing in a field inside it. */
const pressed =
  <M>(open: M) =>
  ({ key, repeat, editable, ctrl, meta, alt }: Html.KeyPayload): M | undefined =>
    (key === 'Enter' || key === ' ') && !repeat && !editable && !ctrl && !meta && !alt ? open : undefined;

/** Inside a row, what keeps its own clicks: its links, controls and fields. */
const OWN = 'a[href], button, input, select, textarea, label, summary, [data-row-controls]';

/**
 * A click on a link row's body, handed to the row's link as a click with the same keys and button, so
 * the browser opens it as it would from the link: here, in a background tab, in a window. It's heard on
 * the window, before the host's own listener at its container. Words selected in the row by a drag stay
 * selected.
 */
const handOver = (event: MouseEvent) => {
  if (!event.isTrusted || event.defaultPrevented || !(event.target instanceof Element)) return;
  if (event.type === 'click' ? event.button !== 0 || event.altKey : event.button !== 1) return;
  const row = event.target.closest('[data-clickable]');
  if (row === null || !row.hasAttribute('data-link-row')) return;
  const modified = event.ctrlKey || event.metaKey || event.shiftKey;
  if (!modified && event.view?.getSelection()?.isCollapsed === false) return;
  const link = row.querySelector<HTMLAnchorElement>('a[data-row-link][href]');
  if (link === null || row.contains(event.target.closest(OWN))) return;
  // The middle button's press on what isn't a link would start the browser's autoscroll.
  event.preventDefault();
  if (event.type === 'mousedown') return;
  event.stopPropagation();
  link.dispatchEvent(
    new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      view: event.view,
      button: event.button,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
    }),
  );
};

const listening = new WeakSet<Window>();

/** Has the row's window hand clicks on a row's body to its link (`handOver`), once. */
const HandsOver = Mount.make('HandsOver', { args: {} }, (row: Element) =>
  Effect.sync(() => {
    const view = row.ownerDocument.defaultView;
    if (view !== null && !listening.has(view)) {
      listening.add(view);
      for (const type of ['click', 'auxclick', 'mousedown'] as const)
        view.addEventListener(type, handOver, true);
    }
    return Component.noop;
  }),
);

/** A table row that is a link to a page of its own: put a `RowName` in it. */
export const LinkRow = <M>(h: Html.H<M>) =>
  h.tr.attrs({ 'data-clickable': '', 'data-link-row': '' }).onMount(HandsOver({}));

/** A list item that is a link to a page of its own, as `LinkRow` is: put an `a[data-row-link]` in it. */
export const LinkItem = <M>(h: Html.H<M>) =>
  h.li.attrs({ 'data-clickable': '', 'data-link-row': '' }).onMount(HandsOver({}));

/** A `LinkRow`'s name: the link its row is, and the row's one tab stop. */
export const RowName = <M>(h: Html.H<M>, href: string) =>
  h.a.class('row-name').attrs({ href, 'data-row-link': '', 'data-row-main': '' });

/** A table row that opens or selects from a click anywhere on it, or a key while focused. */
export const Row = <M>(h: Html.H<M>, options: RowOptions<M>) =>
  h.tr
    .attrs({
      'data-clickable': '',
      'data-selected': options.selected ? '' : undefined,
      'data-item': options.item,
      tabindex: '0',
      'aria-selected': options.selected === undefined ? undefined : options.selected ? 'true' : 'false',
      'aria-label': options.label,
    })
    .on('click', options.open)
    // Space would scroll the page, and Enter on the row is the row's, not the browser's.
    .on('keydown', pressed(options.open), { preventDefault: true });

/** A click with no modifier: the others are the browser's (a new tab, a new window, a download). */
export const plain = ({ button, ctrl, meta, shift, alt }: Html.PointerPayload) =>
  button === 0 && !ctrl && !meta && !shift && !alt;

/**
 * A row's buttons, menus and switches: clicks and keys inside it stay theirs. It draws no box of its
 * own (`display: contents`), so the row stays the target right up to the controls' edges.
 */
export const RowControls = <M, C extends View.Children<M>>(h: Html.H<M>, children: C) =>
  h.span
    .class('contents')
    .attr('data-row-controls', '')
    .on('click', () => undefined)
    .on('keydown', () => undefined)
    .children(children);
