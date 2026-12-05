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
/** How far an arrow key moves the edge. */
const KEY_STEP = 24;

/**
 * Follows a drag of the panel's edge, and its arrow keys, reporting the width each asks for. Both
 * start from the width the panel is drawn at, which the page's own CSS sets until it's resized
 * (340px beside a trace's spans, 440px elsewhere).
 */
const ResizeEdge = Mount.makeStream('ResizeEdge', { args: {} }, (handle: HTMLElement) =>
  Stream.callback<number>((queue) =>
    Effect.gen(function* () {
      const fit = (panel: HTMLElement, size: number) => {
        const frame = panel.parentElement;
        const room = frame === null ? Infinity : frame.clientWidth - LIST_MIN;
        return Math.round(Math.min(room, Math.max(MIN, size)));
      };
      // Presses quicker than the panel is drawn add up from the width last asked for; once it's drawn
      // at that size (its `--split-size`), from the width it takes, which the page's layout may hold
      // short of it.
      let asked: number | undefined;
      const onDown = (down: PointerEvent) => {
        const panel = handle.parentElement;
        if (panel === null || down.button !== 0) return;
        down.preventDefault();
        asked = undefined;
        handle.setPointerCapture(down.pointerId);
        const start = down.clientX;
        const size = panel.offsetWidth;
        const onMove = (move: PointerEvent) => {
          // Dragging the edge left, away from the panel, makes it wider.
          Queue.offerUnsafe(queue, fit(panel, size - (move.clientX - start)));
        };
        const onUp = () => {
          handle.removeEventListener('pointermove', onMove);
          handle.removeEventListener('pointerup', onUp);
        };
        handle.addEventListener('pointermove', onMove);
        handle.addEventListener('pointerup', onUp);
      };
      const onKey = (key: KeyboardEvent) => {
        const panel = handle.parentElement;
        if (panel === null || (key.key !== 'ArrowLeft' && key.key !== 'ArrowRight')) return;
        key.preventDefault();
        if (asked !== undefined && panel.style.getPropertyValue('--split-size') === `${asked}px`)
          asked = undefined;
        // Left, away from the panel, makes it wider.
        asked = fit(panel, (asked ?? panel.offsetWidth) + (key.key === 'ArrowLeft' ? KEY_STEP : -KEY_STEP));
        Queue.offerUnsafe(queue, asked);
      };
      handle.addEventListener('pointerdown', onDown);
      handle.addEventListener('keydown', onKey);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          handle.removeEventListener('pointerdown', onDown);
          handle.removeEventListener('keydown', onKey);
        }),
      );
    }),
  ),
);

const SplitPanelMessage = UiSchema.TaggedEnum({
  ResizedEdge: { size: Schema.Finite },
  ClickedClose: {},
});

export const SplitPanelEvents = UiSchema.TaggedEnum({ RequestedClose: {} });

export const SplitPanel = Html.component({
  name: 'SplitPanel',
  props: Schema.Struct({
    title: Schema.String,
    label: Schema.optional(Schema.String),
    /**
     * The panel stands in while no row is picked (a summary of the list), so picking one changes
     * its content, not the page's layout: nothing to close, and it isn't shown where the panel
     * would cover the list.
     */
    placeholder: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({ size: Schema.NullOr(Schema.Finite) }),
  message: SplitPanelMessage,
  events: SplitPanelEvents,
  slots: ['actions', 'body'],
}).make({
  init: () => ({ size: null }),
  update: ($, message) => {
    switch (message._tag) {
      case 'ResizedEdge':
        return $.evolve({ size: message.size });
      case 'ClickedClose':
        return $.emit(SplitPanelEvents.RequestedClose());
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) =>
    h.section
      .class('split')
      .attrs({
        'aria-label': h.props.label ?? h.props.title,
        'data-placeholder': h.props.placeholder ? '' : undefined,
      })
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
          .onMount(ResizeEdge().pipe(Mount.map((size: number) => SplitPanelMessage.ResizedEdge({ size })))),
        h.header
          .class('split-header')
          .children(
            h.h2.class('split-title').children(h.props.title),
            h.slots.actions,
            h.props.placeholder
              ? null
              : IconButton(h, { icon: 'close', label: 'Close' })
                  .attr('aria-keyshortcuts', 'Escape')
                  .on('click', SplitPanelMessage.ClickedClose()),
          ),
        h.div.class('split-body').children(h.slots.body),
      ),
});
