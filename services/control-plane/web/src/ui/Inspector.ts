/**
 * The inspector: what a list's selected row is, 420px wide beside the list,
 * so reading one neither leaves the list nor covers it. On a narrow window it
 * lies over the list's right side, and on a phone it's a bottom sheet.
 *
 *   Page(h, {
 *     children: [table],
 *     inspector: run === undefined ? undefined : Inspector(h, {
 *       key: 'run',
 *       props: { item: run.id, title: run.id, mono: true, label: 'Run' },
 *       onEmit: { RequestedClose: () => Message.ClosedRun() },
 *       slots: { actions: null, body: …, foot: null },
 *     }),
 *   })
 *
 * The page owns which row is open (`item` in the URL) and drops the inspector
 * to close it. Focus is the inspector's own: opened, its title takes it, so
 * the next Tab goes into it; Escape or × closes it, and focus goes back to the
 * row it was opened from (`item`, the id the row draws as `data-item`). Moving
 * to the next row (J, K) keeps focus in place and starts the body at its top.
 */
import { Effect, Queue, Schema, Stream } from 'effect';
import { Mount, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Dismissal } from 'effect/ui/kit';
import { focusBack, focusHeading, trapTab } from './focus.ts';
import { heldHeight, heldHeights, HoldsHeights } from './held.ts';
import { Icon } from './Icon.ts';
import { IconButton } from './parts.ts';
import { IconNameSchema } from './WhyOff.ts';

const PHONE = '(max-width: 767px)';

/**
 * A closed sheet slides down where it was: a still copy of it, out of reach, since the page has
 * already dropped the sheet itself.
 */
const slideAway = (sheet: HTMLElement) => {
  const view = sheet.ownerDocument.defaultView;
  if (view === null || view.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const ghost = sheet.cloneNode(true) as HTMLElement;
  ghost.inert = true;
  ghost.setAttribute('aria-hidden', 'true');
  ghost.setAttribute('data-leaving', '');
  sheet.ownerDocument.body.append(ghost);
  void Promise.allSettled(ghost.getAnimations().map((animation) => animation.finished)).then(() =>
    ghost.remove(),
  );
};

/** What the row an inspector shows is drawn as: focus goes back to its link, or to the row itself. */
const rowOf = (document: Document, item: string): HTMLElement | null => {
  const row = document.querySelector<HTMLElement>(`[data-item="${CSS.escape(item)}"]`);
  return row?.querySelector<HTMLElement>('[data-row-main]') ?? row;
};

/** Focus into the inspector as it opens and back as it closes; Escape; the body at its top for each row. */
export const HoldInspector = Mount.makeStream(
  'HoldInspector',
  { args: { item: Schema.String, still: Schema.Boolean } },
  (panel: HTMLElement, initial, changes) => {
    const document = panel.ownerDocument;
    const phone = document.defaultView?.matchMedia(PHONE).matches === true;
    let item = initial.item;
    const held = Stream.callback<Dismissal.Reason | 'scrim'>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const opener = document.activeElement;
          // On a phone, a tap on the page dimmed above the sheet closes it: that room is the sheet's own.
          const above = (event: MouseEvent) => {
            if (event.target === panel && event.clientY < panel.getBoundingClientRect().top)
              Queue.offerUnsafe(queue, 'scrim');
          };
          panel.addEventListener('click', above);
          const release = phone ? trapTab(panel) : undefined;
          // A frame on, once it's laid out: a press on the row has finished moving focus by then.
          const frame = requestAnimationFrame(() => {
            const title = panel.querySelector<HTMLElement>('.insp-title');
            if (title !== null && (phone || !initial.still)) focusHeading(title);
          });
          return () => {
            cancelAnimationFrame(frame);
            panel.removeEventListener('click', above);
            release?.();
            if (phone) slideAway(panel);
            // The list may be gone too, to another of the page's views: then the page's own name.
            const back = () =>
              rowOf(document, item) ??
              (opener instanceof HTMLElement && opener.isConnected && opener !== document.body
                ? opener
                : document.querySelector<HTMLElement>('main h1'));
            Effect.runFork(focusBack(document, back, panel));
          };
        }),
        (release) => Effect.sync(release),
      ),
    );
    const moved = changes.pipe(
      Stream.map((next) => {
        if (next.item === item) return;
        item = next.item;
        panel.querySelector('.insp-body')?.scrollTo({ top: 0 });
      }),
      Stream.drain,
    );
    const escaped = Dismissal.trackDismissal(panel, { reasons: ['escape-key', 'close-watcher'] }).pipe(
      Stream.map(({ reason }): Dismissal.Reason | 'scrim' => reason),
    );
    return Stream.mergeAll([escaped, held, moved], { concurrency: 'unbounded' });
  },
);

const InspectorMessage = UiSchema.TaggedEnum({ RequestedClose: {} });
export const InspectorEvents = UiSchema.TaggedEnum({ RequestedClose: {} });

export const Inspector = Html.component({
  name: 'Inspector',
  props: Schema.Struct({
    /** The open row's id, as the row draws it (`data-item`). */
    item: Schema.String,
    title: Schema.String,
    /** The title is an identifier. */
    mono: Schema.optional(Schema.Boolean),
    /** The kind of thing it is, before the title. */
    icon: Schema.optional(IconNameSchema),
    /**
     * The title stands large over the body, whole, and the head is its actions': what's open is a thing with
     * a name of its own (a document).
     */
    lead: Schema.optional(Schema.Boolean),
    /** What it's of ("Run"), as its name for a screen reader. */
    label: Schema.String,
    /**
     * Focus stays on the list, whose own keys (the arrows) step through its rows; on a phone the
     * sheet covers the list and takes it anyway.
     */
    still: Schema.optional(Schema.Boolean),
    /**
     * It stands in while no row is picked (a summary of the list), so picking one changes its
     * content, not the page's layout: nothing to close, and it isn't shown where it would cover the
     * list.
     */
    placeholder: Schema.optional(Schema.Boolean),
    /**
     * Some of its body is still read: a phone's sheet is as tall as it last was, and doesn't rise as it
     * lands.
     */
    reading: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Null,
  message: InspectorMessage,
  events: InspectorEvents,
  slots: ['actions', 'body', 'foot'],
}).make({
  init: () => null,
  update: ($) => $.emit(InspectorEvents.RequestedClose()),
  view: (h) => {
    const { item, title, mono, icon, lead, label, still, placeholder, reading = false } = h.props;
    const held = { key: `inspector:${item}`, like: `inspector:${label}` };
    const heldFoot = { key: `inspector-foot:${item}`, like: `inspector-foot:${label}` };
    const foot = reading ? (heldHeights(heldFoot.key, heldFoot.like)?.[0] ?? 0) : 0;
    const heading = h.h2
      .class('insp-title')
      .attrs({ 'data-mono': mono ? '' : undefined, 'data-lead': lead ? '' : undefined })
      .children(title);
    const panel = h.aside
      .class('inspector')
      .attrs({ 'aria-label': label, 'data-placeholder': placeholder ? '' : undefined })
      .children(
        h.header
          .class('insp-head')
          .children(
            icon === undefined ? null : Icon(h, icon),
            lead ? null : heading,
            h.slots.actions,
            placeholder
              ? null
              : IconButton(h, { icon: 'x', label: 'Close', size: 's' })
                  .attrs({ title: 'Close (Esc)', 'aria-keyshortcuts': 'Escape' })
                  .on('click', InspectorMessage.RequestedClose()),
          ),
        h.div
          .class('insp-body')
          .attr('data-reading', reading ? '' : undefined)
          .style({ '--room': reading ? heldHeight(held.key, held.like) : undefined })
          .onMount(HoldsHeights({ ...held, reading }))
          .children(lead ? heading : null, h.slots.body),
        // Without a foot it's empty, and the stylesheet leaves it out: a view can't tell what a slot holds.
        // While it's read, it has the room it last took.
        h.footer
          .class('insp-foot')
          .attr('data-held', foot > 0 ? '' : undefined)
          .style({ minHeight: foot > 0 ? `${foot}px` : undefined })
          .onMount(HoldsHeights({ ...heldFoot, reading }))
          .children(h.slots.foot),
      );
    return placeholder
      ? panel
      : panel.onMount(
          HoldInspector({ item, still: still === true }).pipe(
            Mount.map(() => InspectorMessage.RequestedClose()),
          ),
        );
  },
});
