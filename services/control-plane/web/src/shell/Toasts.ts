/**
 * Toasts: brief notes about something done ("Rolled back to d-7f3a2c"),
 * posted from any component below with `$.send(ToastProvider, …)` and from
 * services through `Toaster`. They stack at the bottom right (above a phone's
 * bar), over open dialogs too, each with its type's icon.
 *
 * One that can be undone ("Muted FetchError · Undo") is offered to `Work`, which posts it, undoes it
 * from wherever it's pressed and says how that went: `WorkMessage.Offered` (`WorkKey.ts`). It goes as
 * its Undo is pressed, so a second press can't undo the undoing.
 */
import { Context, Effect, Layer, PubSub, Schema, Stream } from 'effect';
import { Command, Component, Mount, Subscription, type View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { ToasterRelay, ToastProvider } from 'effect/ui/kit';
import { Icon, type IconName } from '../ui/Icon.ts';
import { Button, IconButton } from '../ui/parts.ts';
import { withMod } from '../ui/shortcut.ts';

/** The ids of toasts with an Undo start with this. */
const UNDO = 'undo:';

/** The id of the toast that offers to undo `id`. */
export const undoToastId = (id: string) => `${UNDO}${id}`;

/**
 * A toast with an Undo button, kept a little longer than others so there's time to press it: of what was
 * done, or, with a `problem`, of an undoing that failed.
 */
export const undoToast = (id: string, title: string, problem?: string) => ({
  _tag: 'RequestedAdd' as const,
  toast: {
    id: undoToastId(id),
    title,
    type: problem === undefined ? 'success' : 'error',
    timeout: 6000,
    ...(problem === undefined ? {} : { description: problem }),
  },
});

/** What became of a toast with an Undo, by the id it was offered under. */
const Heard = Schema.Struct({ what: Schema.Literals(['pressed', 'dismissed']), id: Schema.String });

/**
 * What the toasts, drawn at the root, tell `Work`, which is drawn inside them: a component's messages
 * go up, not down.
 */
export class UndoToasts extends Context.Service<
  UndoToasts,
  {
    readonly tell: (heard: typeof Heard.Type) => Effect.Effect<void>;
    readonly heard: Stream.Stream<typeof Heard.Type>;
  }
>()('console/UndoToasts') {
  static readonly layer = Layer.effect(
    UndoToasts,
    Effect.map(PubSub.unbounded<typeof Heard.Type>(), (hub) =>
      UndoToasts.of({
        tell: (heard) => Effect.asVoid(PubSub.publish(hub, heard)),
        heard: Stream.fromPubSub(hub),
      }),
    ),
  );
}

export class TellUndo extends Command.Service<TellUndo>()('console/TellUndo', { args: Heard.fields }) {
  static readonly layer = this.toLayer(Effect.map(UndoToasts, (toasts) => (heard) => toasts.tell(heard)));
}

/** An Undo pressed on a toast, or its toast gone, by the id it was offered under. */
export const onUndoToast = <M>(on: Readonly<Record<(typeof Heard.Type)['what'], (id: string) => M>>) =>
  Subscription.make(
    'undo-toasts',
    Stream.unwrap(Effect.map(UndoToasts, (toasts) => toasts.heard)).pipe(
      Stream.map(({ what, id }) => on[what](id)),
    ),
  );

const ICON: Readonly<Record<string, IconName>> = {
  success: 'circle-check',
  error: 'circle-x',
  loading: 'loader-circle',
};

/** Between a toast and what it was raised over. */
const APART = 8;
/** Toasts never go higher than this far from the window's top. */
const HIGHEST = 64;

/**
 * Raises the toasts over a notice with something to press (`Flash`'s actions) that they'd cover where
 * they are: "Resolved", with its Reopen, comes up just as the toast that says so does.
 */
const ClearOfNotices = Mount.make('ClearOfNotices', {}, (root: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const toasts = root.querySelector<HTMLElement>(':scope > .toasts');
      if (toasts === null) return () => {};
      let frame = 0;
      const place = () => {
        frame = 0;
        const box = toasts.getBoundingClientRect();
        const bottom = window.innerHeight - (Number.parseFloat(getComputedStyle(toasts).bottom) || 0);
        let lift = 0;
        for (const actions of document.querySelectorAll('.flash > .flash-actions')) {
          const notice = actions.parentElement!.getBoundingClientRect();
          const top = bottom - lift - box.height;
          const under =
            notice.left < box.right &&
            notice.right > box.left &&
            notice.top < bottom - lift &&
            notice.bottom > top;
          const over = bottom - (notice.top - APART);
          if (under && bottom - over - box.height >= HIGHEST) lift = over;
        }
        toasts.style.setProperty('--clear', `${Math.round(lift)}px`);
      };
      const soon = () => {
        if (frame === 0) frame = requestAnimationFrame(place);
      };
      // The page is only watched while there's a toast over it.
      const page = new MutationObserver(soon);
      const watch = () => {
        page.disconnect();
        window.removeEventListener('scroll', soon, true);
        if (toasts.childElementCount === 0) return;
        page.observe(document.body, { childList: true, subtree: true });
        window.addEventListener('scroll', soon, { capture: true, passive: true });
        soon();
      };
      const list = new MutationObserver(watch);
      list.observe(toasts, { childList: true });
      window.addEventListener('resize', soon);
      watch();
      return () => {
        cancelAnimationFrame(frame);
        page.disconnect();
        list.disconnect();
        window.removeEventListener('scroll', soon, true);
        window.removeEventListener('resize', soon);
      };
    }),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.as(Component.noop)),
);

/**
 * The toast stack around `content`. `on` makes the drawing component's messages for an Undo pressed and
 * for its toast gone (the kit sends both to whoever draws the toasts), which run `TellUndo`.
 */
export const Toasts = <M, R, C extends View.Child<M, R>>(
  h: Html.H<M>,
  content: C,
  on: Readonly<Record<(typeof Heard.Type)['what'], (id: string) => M>>,
) =>
  ToastProvider(h, {
    props: { limit: 3, timeout: 4200, swipeDirections: ['right', 'down'] },
    onEmit: {
      Dismissed: ({ id }) => (id.startsWith(UNDO) ? on.dismissed(id.slice(UNDO.length)) : undefined),
    },
    view: (toastProvider) =>
      h.div
        .class('contents')
        .onMount(ClearOfNotices({}))
        .children(
          content,
          ToasterRelay(h, {}),
          toastProvider.viewport(h.div.class('toasts').attr('aria-label', 'Notifications')).children(
            toastProvider.toasts.map((toast) => {
              const icon = toast.type === undefined ? undefined : ICON[toast.type];
              const canUndo = toast.id.startsWith(UNDO);
              // A note, not a dialog: read out as one ("status", or "alert" for a failure), never
              // announced as a dialog it isn't.
              return toastProvider
                .root({ element: h.div.class('toast'), toast })
                .attrs({
                  role: toast.type === 'error' ? 'alert' : 'status',
                  'aria-modal': undefined,
                  'data-type': toast.type,
                })
                .children(
                  icon === undefined
                    ? null
                    : h.span
                        .class(toast.type === 'loading' ? 'toast-icon spin' : 'toast-icon')
                        .children(Icon(h, icon)),
                  h.div.class('toast-text').children(
                    toast.title === undefined
                      ? null
                      : toastProvider.title({ element: h.p, toast }).children(toast.title),
                    toast.description === undefined
                      ? null
                      : toastProvider
                          .description({ element: h.p.class('toast-description'), toast })
                          .children(toast.description),
                    // The key works while the toast shows, which only its words can say.
                    canUndo ? h.span.class('sr-only').children(`Press ${withMod('Z')} to undo.`) : null,
                  ),
                  canUndo
                    ? toastProvider
                        .action({
                          element: Button(h, { size: 'xs', icon: 'undo-2' }).attr(
                            'title',
                            `Undo (${withMod('Z')})`,
                          ),
                          toast,
                        })
                        .on('click', on.pressed(toast.id.slice(UNDO.length)))
                        .children('Undo')
                    : null,
                  // A failure may need longer than the others' few seconds: it's dismissed by hand.
                  toast.type === 'error'
                    ? toastProvider.close({
                        element: IconButton(h, { icon: 'x', label: 'Dismiss', size: 'xs' }),
                        toast,
                      })
                    : null,
                );
            }),
          ),
        ),
  });
