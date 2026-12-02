/**
 * A question before an action that's hard to undo: "Roll prod back to
 * d-7f3a2c?", "Destroy pr-41". It names what it does, stays open while the
 * action runs and if it fails (saying why), and its confirm button carries
 * `data-agent-confirm`: an agent can open it, but agreeing takes a person.
 * The owner keeps whether it's open in its Model.
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { AlertDialog } from 'effect/ui/kit';
import { Flash } from './parts.ts';

export const ConfirmDialog = <M, B extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly open: boolean;
    readonly title: string;
    readonly description: string;
    /** What the confirm button says: what it does, in words the trigger doesn't use alone. */
    readonly confirmLabel: string;
    readonly danger?: boolean | undefined;
    /** The action is running: the dialog waits for it. */
    readonly running: boolean;
    /** Why the last try failed. */
    readonly error?: string | null | undefined;
    /** Off until a typed confirmation matches. */
    readonly canConfirm?: boolean | undefined;
    readonly body?: B | undefined;
    readonly onConfirm: M;
    readonly onClose: M;
  },
) =>
  AlertDialog(h, {
    key: options.key,
    props: { open: options.open },
    onEmit: {
      RequestedOpen: () => undefined,
      // Escape and Cancel close it, unless the action is running.
      RequestedClose: () => (options.running ? undefined : options.onClose),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class('contents').children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('dlg-backdrop')),
          dialog.viewport(h.div.class('dlg-viewport')).children(
            dialog.popup(h.div.class('dlg')).children(
              h.div
                .class('dlg-header')
                .children(dialog.title(h.h2.class('dlg-title')).children(options.title)),
              h.div
                .class('dlg-body')
                .children(
                  dialog.description(h.p.class('t-secondary text-pretty')).children(options.description),
                  options.body === undefined ? null : h.div.children(options.body),
                  options.error === undefined || options.error === null
                    ? null
                    : Flash(h, { tone: 'bad', alert: true, children: [options.error] }),
                ),
              h.div.class('dlg-footer').children(
                dialog
                  .close(
                    h.button
                      .class('btn')
                      .attrs({ type: 'button', 'aria-disabled': options.running ? 'true' : undefined }),
                  )
                  .children('Cancel'),
                dialog
                  .initialFocus(
                    h.button.class('btn').attrs({
                      type: 'button',
                      'data-variant': options.danger ? 'danger' : 'primary',
                      'data-agent-confirm': options.confirmLabel,
                      'aria-disabled': options.running || options.canConfirm === false ? 'true' : undefined,
                      'aria-busy': options.running ? 'true' : undefined,
                    }),
                  )
                  .on('click', options.onConfirm)
                  .children(options.running ? `${options.confirmLabel}…` : options.confirmLabel),
              ),
            ),
          ),
        ) ?? null,
      ),
  });
