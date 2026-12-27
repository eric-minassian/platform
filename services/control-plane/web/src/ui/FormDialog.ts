/**
 * A dialog holding a short form (one edit for many documents): its title and
 * what it does, the fields, and Cancel beside the submit button, which names
 * the action. Enter submits, once the form holds something to send. The owner
 * keeps whether it's open and the form's draft.
 */
import type { View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Dialog } from 'effect/ui/kit';

export const FormDialog = <M, B extends View.Children<M>>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly open: boolean;
    readonly title: string;
    readonly description: string;
    readonly submitLabel: string;
    /** Off until the form holds something to send. */
    readonly ready: boolean;
    readonly body: B;
    /**
     * The id of what to focus once it closes, when what opened it is gone: a
     * menu's trigger, since the entry picked went with the menu.
     */
    readonly returnTo: string;
    readonly onSubmit: M;
    readonly onClose: M;
  },
) =>
  Dialog(h, {
    key: options.key,
    props: { open: options.open, triggerId: options.returnTo },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: () => options.onClose,
      Settled: () => undefined,
    },
    view: (dialog) =>
      h.div.class('contents').children(
        dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class('dlg-backdrop')),
          dialog.viewport(h.div.class('dlg-viewport')).children(
            dialog.popup(h.div.class('dlg')).children(
              h.form
                .attr('novalidate', '')
                .on('submit', () => (options.ready ? options.onSubmit : undefined))
                .children(
                  h.div
                    .class('dlg-header')
                    .children(dialog.title(h.h2.class('dlg-title')).children(options.title)),
                  h.div
                    .class('dlg-body')
                    .children(
                      dialog.description(h.p.class('t-secondary text-pretty')).children(options.description),
                      h.div.class('grid gap-4').children(options.body),
                    ),
                  h.div.class('dlg-footer').children(
                    dialog.close(h.button.class('btn').attr('type', 'button')).children('Cancel'),
                    h.button
                      .class('btn')
                      .attrs({
                        type: 'submit',
                        'data-variant': 'primary',
                        'aria-disabled': options.ready ? undefined : 'true',
                      })
                      .children(options.submitLabel),
                  ),
                ),
            ),
          ),
        ) ?? null,
      ),
  });
