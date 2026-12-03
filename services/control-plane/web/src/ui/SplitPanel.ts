/**
 * The inspector: the selected row's details beside the list, so reading one
 * doesn't leave it or cover it. It's resizable by its left edge, with the
 * pointer or the arrow keys; on a narrow window it slides over the list, and
 * on a phone it's a sheet. The page owns what's selected; the panel, its size.
 */
import { absurd, Effect, Queue, Schema, Stream } from 'effect';
import { Mount, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { IconButton } from './parts.ts';

const MIN = 300;
/** What the list keeps beside a wide inspector. */
const LIST_MIN = 360;

/** Follows a drag of the panel's edge, reporting the width it asks for. */
const DragEdge = Mount.makeStream('DragEdge', { args: {} }, (handle: HTMLElement) =>
  Stream.callback<number>((queue) =>
    Effect.gen(function* () {
      const onDown = (down: PointerEvent) => {
        const panel = handle.parentElement;
        if (panel === null || down.button !== 0) return;
        down.preventDefault();
        handle.setPointerCapture(down.pointerId);
        const start = down.clientX;
        const size = panel.offsetWidth;
        const frame = panel.parentElement;
        const room = frame === null ? Infinity : frame.clientWidth - LIST_MIN;
        const onMove = (move: PointerEvent) => {
          // Dragging the edge left, away from the panel, makes it wider.
          const next = Math.round(Math.min(room, Math.max(MIN, size - (move.clientX - start))));
          Queue.offerUnsafe(queue, next);
        };
        const onUp = () => {
          handle.removeEventListener('pointermove', onMove);
          handle.removeEventListener('pointerup', onUp);
        };
        handle.addEventListener('pointermove', onMove);
        handle.addEventListener('pointerup', onUp);
      };
      handle.addEventListener('pointerdown', onDown);
      yield* Effect.addFinalizer(() => Effect.sync(() => handle.removeEventListener('pointerdown', onDown)));
    }),
  ),
);

const SplitPanelMessage = UiSchema.TaggedEnum({
  DraggedEdge: { size: Schema.Finite },
  PressedEdgeKey: { key: Schema.String },
  ClickedClose: {},
});

export const SplitPanelEvents = UiSchema.TaggedEnum({ RequestedClose: {} });

export const SplitPanel = Html.component({
  name: 'SplitPanel',
  props: Schema.Struct({ title: Schema.String, label: Schema.optional(Schema.String) }),
  model: Schema.Struct({ size: Schema.NullOr(Schema.Finite) }),
  message: SplitPanelMessage,
  events: SplitPanelEvents,
  slots: ['actions', 'body'],
}).make({
  init: () => ({ size: null }),
  update: ($, message) => {
    switch (message._tag) {
      case 'DraggedEdge':
        return $.evolve({ size: message.size });
      case 'PressedEdgeKey': {
        const current = $.model.size ?? 440;
        const step = message.key === 'ArrowLeft' ? 24 : -24;
        return $.evolve({ size: Math.max(MIN, current + step) });
      }
      case 'ClickedClose':
        return $.emit(SplitPanelEvents.RequestedClose());
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) =>
    h.section
      .class('split')
      .attrs({ 'aria-label': h.props.label ?? h.props.title })
      .style({ '--split-size': model.size === null ? undefined : `${model.size}px` })
      .children(
        h.div
          .class('split-handle')
          .attrs({
            role: 'separator',
            tabindex: '0',
            'aria-orientation': 'vertical',
            'aria-label': 'Resize the panel',
            'aria-valuenow': model.size === null ? undefined : String(model.size),
          })
          .on(
            'keydown',
            ({ key }) =>
              key === 'ArrowLeft' || key === 'ArrowRight'
                ? SplitPanelMessage.PressedEdgeKey({ key })
                : undefined,
            { preventDefault: true },
          )
          .onMount(DragEdge().pipe(Mount.map((size: number) => SplitPanelMessage.DraggedEdge({ size })))),
        h.header
          .class('split-header')
          .children(
            h.h2.class('split-title').children(h.props.title),
            h.slots.actions,
            IconButton(h, { icon: 'close', label: 'Close' })
              .attr('aria-keyshortcuts', 'Escape')
              .on('click', SplitPanelMessage.ClickedClose()),
          ),
        h.div.class('split-body').children(h.slots.body),
      ),
});
