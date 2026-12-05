/**
 * Rows that open or select: the whole row is the target, from any cell, gap, padding or line of
 * text in it, so no part of a highlighted row is dead.
 *
 * - `Row` is a table row (`ListRow` a list item) that sends `open` on a click anywhere on it, and
 *   on Enter or Space while it has focus. A row is one tab stop. With `selected`, it's a list that
 *   selects in place: the row says so (`aria-selected`, `data-selected`) and draws the selection.
 * - `RowLink` is the row's name as a real link: its own `href`, so it opens in a new tab, copies,
 *   and shows its address like any link. A plain click on it sends its `open` when it has one
 *   (picking in place, without a history entry), or follows the link. A click on the row's body
 *   with a modifier (Ctrl or ⌘ for a tab, Shift for a window), or with the middle button, is the
 *   link's too, as is Ctrl/⌘/Shift+Enter on the focused row: handed to it, it opens as the link
 *   would (`handOver`). A row without a link opens on those as on any click.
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
 *     h.td.children(RowLink(h, href, { open }).children(r.name), h.span.children(summary)),
 *     h.td.children(RowControls(h, [MenuButton(h, …)])),
 *   )
 * ```
 *
 * The host gives an event to the innermost element with a handler for it, and a handler that
 * sends nothing still takes the event: that's how a link or control inside a row keeps its own.
 * A row takes a mount (`HandsOver`), so it takes no other.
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
}

/** Enter or Space on the row itself: not held down, not a shortcut, not typing in a field inside it. */
const pressed =
  <M>(open: M) =>
  ({ key, repeat, editable, ctrl, meta, alt }: Html.KeyPayload): M | undefined =>
    (key === 'Enter' || key === ' ') && !repeat && !editable && !ctrl && !meta && !alt ? open : undefined;

/** Inside a row, what keeps its own clicks: its links, controls and fields. */
const OWN = 'a[href], button, input, select, textarea, label, summary, [data-row-controls]';

/**
 * A click on a row's body with a modifier or the middle button, or a modified Enter on the row
 * itself, handed to the row's link (`RowLink`) as a click with the same keys and button, so the
 * browser opens it as it would from the link: a background tab, a window. It's heard on the
 * window, before the host's own listener at its container, so the row doesn't open here as well.
 */
const handOver = (event: MouseEvent | KeyboardEvent) => {
  if (!event.isTrusted || event.defaultPrevented) return;
  const keyed = event instanceof KeyboardEvent;
  const modified = event.ctrlKey || event.metaKey || event.shiftKey;
  const asked = keyed
    ? event.key === 'Enter' && modified && !event.repeat && !event.altKey
    : event.type === 'click'
      ? event.button === 0 && modified && !event.altKey
      : event.button === 1;
  if (!asked || !(event.target instanceof Element)) return;
  const row = event.target.closest('[data-clickable]');
  const link = row?.querySelector<HTMLAnchorElement>('a[data-row-link][href]');
  if (row === null || row === undefined || link === null || link === undefined) return;
  if (keyed ? event.target !== row : row.contains(event.target.closest(OWN))) return;
  // The middle button's press on what isn't a link would start the browser's autoscroll.
  event.preventDefault();
  if (event.type === 'mousedown') return;
  event.stopPropagation();
  link.dispatchEvent(
    new MouseEvent('click', {
      bubbles: true,
      cancelable: true,
      view: event.view,
      button: keyed ? 0 : event.button,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      shiftKey: event.shiftKey,
    }),
  );
};

const listening = new WeakSet<Window>();

/** Has the row's window hand modified clicks on a row's body to its link (`handOver`), once. */
const HandsOver = Mount.make('HandsOver', { args: {} }, (row: Element) =>
  Effect.sync(() => {
    const view = row.ownerDocument.defaultView;
    if (view !== null && !listening.has(view)) {
      listening.add(view);
      for (const type of ['click', 'auxclick', 'mousedown', 'keydown'])
        view.addEventListener(type, handOver as EventListener, true);
    }
    return Component.noop;
  }),
);

/** A table row that opens or selects from a click anywhere on it, or a key while focused. */
export const Row = <M>(h: Html.H<M>, options: RowOptions<M>) =>
  h.tr
    .attrs({
      'data-clickable': '',
      'data-selected': options.selected ? '' : undefined,
      tabindex: '0',
      'aria-selected': options.selected === undefined ? undefined : options.selected ? 'true' : 'false',
      'aria-label': options.label,
    })
    .on('click', options.open)
    // Space would scroll the page, and Enter on the row is the row's, not the browser's.
    .on('keydown', pressed(options.open), { preventDefault: true })
    .onMount(HandsOver({}));

/**
 * A list item that opens or selects from a click anywhere on it. Its name is its keyboard way in:
 * a button (with `aria-expanded` where it opens in place) or a link, focused and pressed as
 * itself, so the item isn't a second tab stop. `.list-row:has(:focus-visible)` rings the item.
 */
export const ListRow = <M>(h: Html.H<M>, options: Omit<RowOptions<M>, 'label'>) =>
  h.li
    .class('list-row')
    .attrs({ 'data-clickable': '', 'data-selected': options.selected ? '' : undefined })
    .on('click', options.open)
    .onMount(HandsOver({}));

/** A click with no modifier: the others are the browser's (a new tab, a new window, a download). */
const plain = ({ button, ctrl, meta, shift, alt }: Html.PointerPayload) =>
  button === 0 && !ctrl && !meta && !shift && !alt;

/**
 * A row's name as a real link. It isn't a tab stop (the row is), and a plain click on it sends
 * `open` when given, else follows the link; a click with a modifier is always the browser's.
 */
export const RowLink = <M>(h: Html.H<M>, href: string, options: { readonly open?: M | undefined } = {}) =>
  h.a
    .class('link')
    .attrs({ href, 'data-plain': '', 'data-row-link': '', tabindex: '-1' })
    .on('click', (click) => (options.open !== undefined && plain(click) ? options.open : undefined), {
      preventDefault: true,
    });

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
