/**
 * Toasts: brief notes about something done ("Rolled back to d-7f3a2c"),
 * posted from any component below with `$.send(ToastProvider, …)` and from
 * services through `Toaster`. They stack at the bottom right.
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { ToasterRelay, ToastProvider } from 'effect/ui/kit';
import { Icon } from '../ui/Icon.ts';

export const Toasts = <M, R, C extends View.Child<M, R>>(h: Html.H<M>, content: C) =>
  ToastProvider(h, {
    props: { limit: 3, swipeDirections: ['right', 'down'] },
    view: (toastProvider) =>
      h.div.class('contents').children(
        content,
        ToasterRelay(h, {}),
        toastProvider.viewport(h.div.class('toasts').attr('aria-label', 'Notifications')).children(
          toastProvider.toasts.map((toast) =>
            toastProvider.root({ element: h.div.class('toast'), toast }).children(
              h.div
                .class('grid min-w-0 flex-1 gap-0.5')
                .children(
                  toast.title === undefined
                    ? null
                    : toastProvider
                        .title({ element: h.p.class('font-medium text-[var(--heading)]'), toast })
                        .children(toast.title),
                  toast.description === undefined
                    ? null
                    : toastProvider
                        .description({ element: h.p.class('t-secondary break-words'), toast })
                        .children(toast.description),
                ),
              toastProvider
                .close({
                  element: h.button
                    .class('btn')
                    .attrs({ 'data-variant': 'icon', 'data-size': 's', 'aria-label': 'Dismiss' }),
                  toast,
                })
                .children(Icon(h, 'close', 's')),
            ),
          ),
        ),
      ),
  });
