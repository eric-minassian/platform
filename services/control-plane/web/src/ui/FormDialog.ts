/**
 * A dialog holding a short form ("New org", "Add a member"): its title and
 * what it does, the fields, and Cancel beside the submit button, which names
 * the action. Enter submits. It stays open while the action runs and when it
 * fails, saying why. The owner keeps whether it's open and the form's draft.
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { Dialog } from 'effect/ui/kit';
import { Flash } from './parts.ts';

export const FormDialog = <M, B extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly open: boolean;
    readonly title: string;
    readonly description: string;
    readonly submitLabel: string;
    /** What the submit button says while it runs ("Creating…"). */
    readonly runningLabel: string;
    readonly running: boolean;
    /** Off until the form holds something to send. */
    readonly ready: boolean;
    readonly error?: string | null | undefined;
    readonly body: B;
    readonly onSubmit: M;
    readonly onClose: M;
  },
) =>
  Dialog(h, {
    key: options.key,
    props: { open: options.open },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => (options.running ? undefined : options.onClose),
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class('contents').children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('dlg-backdrop')),
          dialog.viewport(h.div.class('dlg-viewport')).children(
            dialog.popup(h.div.class('dlg')).children(
              h.form
                .on('submit', () => (options.ready && !options.running ? options.onSubmit : undefined))
                .children(
                  h.div
                    .class('dlg-header')
                    .children(dialog.title(h.h2.class('dlg-title')).children(options.title)),
                  h.div
                    .class('dlg-body')
                    .children(
                      dialog.description(h.p.class('t-secondary text-pretty')).children(options.description),
                      h.div.class('grid gap-4').children(options.body),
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
                    h.button
                      .class('btn')
                      .attrs({
                        type: 'submit',
                        'data-variant': 'primary',
                        'aria-disabled': options.running || !options.ready ? 'true' : undefined,
                        'aria-busy': options.running ? 'true' : undefined,
                      })
                      .children(options.running ? options.runningLabel : options.submitLabel),
                  ),
                ),
            ),
          ),
        ) ?? null,
      ),
  });
