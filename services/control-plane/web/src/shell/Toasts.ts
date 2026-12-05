/**
 * Toasts: brief notes about something done ("Rolled back to d-7f3a2c"),
 * posted from any component below with `$.send(ToastProvider, …)` and from
 * services through `Toaster`. They stack at the bottom right, over open
 * dialogs and drawers too, each with its type's icon.
 *
 * A toast that can be undone ("Ignored FetchError · Undo"):
 *
 *   // In `update`, once the change is made:
 *   $.send(ToastProvider, undoToast(`error-status:${fp}`, `Ignored ${name}`))
 *   // In the `subscriptions` of the component that can undo it:
 *   onUndo('error-status:', (id) => Message.ClickedUndo({ fp: id.slice('error-status:'.length) }))
 *   // Once undone, replace the toast (same id) or close it:
 *   $.send(ToastProvider, { _tag: 'RequestedAdd', toast: { id: undoId(`error-status:${fp}`), … } })
 *
 * Undo goes to whoever listens when it's pressed, so listen from the page,
 * which outlives the dialog or inspector that posted the toast.
 */
import { Context, Effect, Layer, PubSub, Schema, Stream } from 'effect';
import { Command, Subscription, type View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { ToasterRelay, ToastProvider } from 'effect/ui/kit';
import { Icon, type IconName } from '../ui/Icon.ts';
import { Button } from '../ui/parts.ts';

/** The ids of toasts that carry an Undo start with this; `undoToast` and `onUndo` add and drop it. */
const UNDO = 'undo:';

/** The id an undoable toast posted as `undoToast(id, …)` has, to update or close it. */
export const undoId = (id: string) => `${UNDO}${id}`;

/** A success toast with an Undo button, kept a little longer than others so there's time to press it. */
export const undoToast = (id: string, title: string, description?: string) => ({
  _tag: 'RequestedAdd' as const,
  toast: {
    id: undoId(id),
    title,
    type: 'success',
    timeout: 8000,
    ...(description === undefined ? {} : { description }),
  },
});

/** Where a toast's Undo is heard: the id of each toast whose Undo was pressed (without `undo:`). */
export class ToastActions extends Context.Service<
  ToastActions,
  {
    readonly press: (id: string) => Effect.Effect<void>;
    readonly pressed: Stream.Stream<string>;
  }
>()('console/ToastActions') {
  static readonly layer = Layer.effect(
    ToastActions,
    Effect.map(PubSub.unbounded<string>(), (hub) =>
      ToastActions.of({
        press: (id) => Effect.asVoid(PubSub.publish(hub, id)),
        pressed: Stream.fromPubSub(hub),
      }),
    ),
  );
}

/** Says a toast's Undo was pressed, to whoever listens with `onUndo`. */
export class PressUndo extends Command.Service<PressUndo>()('console/PressUndo', {
  args: { id: Schema.String },
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ToastActions,
      (actions) =>
        ({ id }: { readonly id: string }) =>
          actions.press(id),
    ),
  );
}

/** Undo pressed on a toast posted as `undoToast(id, …)` with an id starting `prefix`: `f` of that id. */
export const onUndo = <M>(prefix: string, f: (id: string) => M) =>
  Subscription.make(`undo:${prefix}`, prefix, (wanted) =>
    Stream.unwrap(Effect.map(ToastActions, (actions) => actions.pressed)).pipe(
      Stream.filter((id) => id.startsWith(wanted)),
      Stream.map(f),
    ),
  );

const ICON: Readonly<Record<string, IconName>> = {
  success: 'status-positive',
  error: 'status-negative',
  loading: 'status-in-progress',
};

/**
 * The toast stack around `content`. `undo` is the drawing component's message for an Undo
 * pressed (the kit sends an action's message to whoever draws the toasts), which runs `PressUndo`.
 */
export const Toasts = <M, R, C extends View.Child<M, R>>(h: Html.H<M>, content: C, undo: (id: string) => M) =>
  ToastProvider(h, {
    props: { limit: 3, swipeDirections: ['right', 'down'] },
    view: (toastProvider) =>
      h.div.class('contents').children(
        content,
        ToasterRelay(h, {}),
        toastProvider.viewport(h.div.class('toasts').attr('aria-label', 'Notifications')).children(
          toastProvider.toasts.map((toast) => {
            const icon = toast.type === undefined ? undefined : ICON[toast.type];
            // A note, not a dialog: read out as one ("status", or "alert" for a failure), never
            // announced as a dialog it isn't.
            return toastProvider
              .root({ element: h.div.class('toast'), toast })
              .attrs({ role: toast.type === 'error' ? 'alert' : 'status', 'aria-modal': undefined })
              .children(
                icon === undefined
                  ? null
                  : h.span
                      .class(toast.type === 'loading' ? 'toast-icon spin' : 'toast-icon')
                      .children(Icon(h, icon)),
                h.div.class('grid min-w-0 flex-1 gap-0.5').children(
                  toast.title === undefined
                    ? null
                    : toastProvider
                        .title({ element: h.p.class('font-medium text-[var(--heading)]'), toast })
                        .children(toast.title),
                  toast.description === undefined
                    ? null
                    : toastProvider
                        .description({
                          element: h.p.class('toast-description t-secondary break-words'),
                          toast,
                        })
                        .children(toast.description),
                ),
                toast.id.startsWith(UNDO)
                  ? toastProvider
                      .action({ element: Button(h, { size: 's' }).class('toast-action'), toast })
                      .on('click', undo(toast.id.slice(UNDO.length)))
                      .children('Undo')
                  : null,
                toastProvider
                  .close({
                    element: h.button
                      .class('btn')
                      .attrs({ 'data-variant': 'icon', 'data-size': 's', 'aria-label': 'Dismiss' }),
                    toast,
                  })
                  .children(Icon(h, 'close', 's')),
              );
          }),
        ),
      ),
  });
