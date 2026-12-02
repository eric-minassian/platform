/**
 * The split panel: the selected row's details under the list (or beside it,
 * pinned to the side), so reading one doesn't leave the list. It's resizable
 * by its edge, with the pointer or the arrow keys, and remembers its side for
 * this viewer. The page owns what's selected; the panel, its size.
 */
import { absurd, Effect, Queue, Schema, Stream } from 'effect';
import { Mount, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ConsoleKey, ConsoleMessage } from '../shell/ConsoleKey.ts';
import { IconButton } from './parts.ts';

const MIN = 160;

/** Follows a drag of the panel's edge, reporting the size it asks for. */
const DragEdge = Mount.makeStream(
  'DragEdge',
  { args: { side: Schema.Boolean } },
  (handle: HTMLElement, initial, changes) =>
    Stream.callback<number>((queue) =>
      Effect.gen(function* () {
        let side = initial.side;
        yield* Stream.runForEach(changes, (args) => Effect.sync(() => (side = args.side))).pipe(
          Effect.forkScoped,
        );
        const panel = handle.parentElement;
        const onDown = (down: PointerEvent) => {
          if (panel === null || down.button !== 0) return;
          down.preventDefault();
          handle.setPointerCapture(down.pointerId);
          const start = side ? down.clientX : down.clientY;
          const size = side ? panel.offsetWidth : panel.offsetHeight;
          const frame = panel.parentElement;
          const room = frame === null ? Infinity : (side ? frame.clientWidth : frame.clientHeight) - MIN;
          const onMove = (move: PointerEvent) => {
            const delta = (side ? move.clientX : move.clientY) - start;
            // Dragging the edge away from the panel makes it bigger: up, or left when it's beside.
            const next = Math.round(Math.min(room, Math.max(MIN, size - delta)));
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
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => handle.removeEventListener('pointerdown', onDown)),
        );
      }),
    ),
);

const SplitPanelMessage = UiSchema.TaggedEnum({
  DraggedEdge: { size: Schema.Finite },
  PressedEdgeKey: { key: Schema.String },
  ClickedPin: {},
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
  reads: { prefs: ConsoleKey },
}).make({
  init: () => ({ size: null }),
  update: ($, message) => {
    const side = $.reads.prefs.split === 'side';
    switch (message._tag) {
      case 'DraggedEdge':
        return $.evolve({ size: message.size });
      case 'PressedEdgeKey': {
        const current = $.model.size ?? (side ? 420 : 300);
        const step = message.key === 'ArrowUp' || message.key === 'ArrowLeft' ? 24 : -24;
        return $.evolve({ size: Math.max(MIN, current + step) });
      }
      case 'ClickedPin':
        return $.evolve({ size: null }).send(
          ConsoleKey,
          ConsoleMessage.ChangedPrefs({ prefs: { ...$.reads.prefs, split: side ? 'bottom' : 'side' } }),
        );
      case 'ClickedClose':
        return $.emit(SplitPanelEvents.RequestedClose());
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const side = h.reads.prefs.split === 'side';
    return h.section
      .class('split')
      .attrs({ 'aria-label': h.props.label ?? h.props.title, 'data-side': side ? '' : undefined })
      .style({ '--split-size': model.size === null ? undefined : `${model.size}px` })
      .children(
        h.div
          .class('split-handle')
          .attrs({
            role: 'separator',
            tabindex: '0',
            'aria-orientation': side ? 'vertical' : 'horizontal',
            'aria-label': 'Resize the panel',
            'aria-valuenow': model.size === null ? undefined : String(model.size),
          })
          .on(
            'keydown',
            ({ key }) =>
              key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight'
                ? SplitPanelMessage.PressedEdgeKey({ key })
                : undefined,
            { preventDefault: true },
          )
          .onMount(
            DragEdge({ side }).pipe(Mount.map((size: number) => SplitPanelMessage.DraggedEdge({ size }))),
          ),
        h.header.class('split-header').children(
          h.h2.class('split-title').children(h.props.title),
          h.slots.actions,
          IconButton(h, {
            icon: side ? 'view-horizontal' : 'view-vertical',
            label: side ? 'Dock to the bottom' : 'Pin to the side',
          }).on('click', SplitPanelMessage.ClickedPin()),
          IconButton(h, { icon: 'close', label: 'Close' })
            .attr('aria-keyshortcuts', 'Escape')
            .on('click', SplitPanelMessage.ClickedClose()),
        ),
        h.div.class('split-body').children(h.slots.body),
      );
  },
});
