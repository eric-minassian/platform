/**
 * A question before an action that's hard to undo: "Roll prod back to
 * d-7f3a2c?", "Destroy pr-41". It names what it does, stays open while the
 * action runs and if it fails (saying why), and its confirm button carries
 * `data-agent-confirm`: an agent can open it, but agreeing takes a person.
 * The owner keeps whether it's open in its Model.
 *
 * It's a form, so Enter answers it. One rule decides where focus starts: on
 * the first field when it asks for something (a name typed to confirm, a
 * choice), else on the confirm button.
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { AlertDialog } from 'effect/ui/kit';
import { Flash } from './parts.ts';

/** The dialog's `initialFocus`: a body with a field puts it on its first one. */
export type FirstField = View.Part<string, []>;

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
    /**
     * A name to type before it goes ahead ("Type design-lab to confirm"), for what can't be
     * brought back. The confirm stays off until it matches.
     */
    readonly typed?:
      | {
          readonly name: string;
          readonly value: string;
          readonly onInput: (value: string) => M;
        }
      | undefined;
    /**
     * More of the question, under the description. A function of `FirstField` draws a field, and
     * puts the part on it.
     */
    readonly body?: B | ((first: FirstField) => B) | undefined;
    /**
     * The id of what to focus once it closes, when what opened it is gone: a
     * menu's trigger, since the entry picked went with the menu.
     */
    readonly returnTo?: string | undefined;
    readonly onConfirm: M;
    readonly onClose: M;
  },
) =>
  AlertDialog(h, {
    key: options.key,
    props: {
      open: options.open,
      ...(options.returnTo === undefined ? {} : { triggerId: options.returnTo }),
    },
    onEmit: {
      RequestedOpen: () => undefined,
      // Escape and Cancel close it, unless the action is running.
      RequestedClose: () => (options.running ? undefined : options.onClose),
      Settled: () => undefined,
    },
    view: (dialog) => {
      const { typed, body, error } = options;
      const ready = !options.running && (typed === undefined || typed.value === typed.name);
      const failed = error !== undefined && error !== null;
      const errorId = h.id('confirm-error', options.key);
      // Focus starts on the field when it asks for something, else on the confirm.
      const hasField = typed !== undefined || typeof body === 'function';
      const confirm = h.button.class('btn').attrs({
        type: 'submit',
        'data-variant': options.danger ? 'danger' : 'primary',
        'data-agent-confirm': options.confirmLabel,
        'aria-disabled': ready ? undefined : 'true',
        'aria-busy': options.running ? 'true' : undefined,
      });
      return h.div.class('contents').children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('dlg-backdrop')),
          dialog.viewport(h.div.class('dlg-viewport')).children(
            dialog.popup(h.div.class('dlg')).children(
              h.form
                .attr('novalidate', '')
                .on('submit', () => (ready ? options.onConfirm : undefined))
                .children(
                  h.div
                    .class('dlg-header')
                    .children(dialog.title(h.h2.class('dlg-title')).children(options.title)),
                  h.div.class('dlg-body').children(
                    dialog.description(h.p.class('t-secondary text-pretty')).children(options.description),
                    body === undefined
                      ? null
                      : h.div.children(typeof body === 'function' ? body(dialog.initialFocus) : body),
                    typed === undefined
                      ? null
                      : h.label.class('field').children(
                          h.span
                            .class('field-label')
                            .children('Type ', h.span.class('mono').children(typed.name), ' to confirm'),
                          dialog.initialFocus(
                            h.input
                              .class('ctl mono')
                              .attrs({
                                autocomplete: 'off',
                                spellcheck: 'false',
                                // A failure is read out where the answer is typed, as well as announced.
                                'aria-describedby': failed ? errorId : undefined,
                              })
                              .value(typed.value)
                              .on('input', ({ value }) => typed.onInput(value)),
                          ),
                        ),
                    failed ? Flash(h, { tone: 'bad', alert: true, children: [error] }).id(errorId) : null,
                  ),
                  h.div
                    .class('dlg-footer')
                    .children(
                      dialog
                        .close(
                          h.button
                            .class('btn')
                            .attrs({ type: 'button', 'aria-disabled': options.running ? 'true' : undefined }),
                        )
                        .children('Cancel'),
                      (hasField ? confirm : dialog.initialFocus(confirm)).children(
                        options.running ? `${options.confirmLabel}…` : options.confirmLabel,
                      ),
                    ),
                ),
            ),
          ),
        ) ?? null,
      );
    },
  });
