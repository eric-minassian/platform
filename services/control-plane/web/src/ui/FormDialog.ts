/**
 * A dialog holding a short form ("New org", "Add a member"): its title and
 * what it does, the fields, and Cancel beside the submit button, which names
 * the action. Enter submits; on a form still missing something, the owner
 * moves focus to the first field it needs. It stays open while the action runs
 * and when it fails, saying why. The owner keeps whether it's open and the
 * form's draft.
 */
import type { View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Dialog } from 'effect/ui/kit';
import { Flash } from './parts.ts';

/**
 * The one button of a form with nothing to send: what its owner focuses once it learns so, since
 * the field that had focus went.
 */
export const FormDialogClose = Html.ref('FormDialogClose', 'button');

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
    /**
     * There's nothing to send (whoever could be added already is): no submit, and the one button
     * left reads Close and takes focus.
     */
    readonly nothing?: boolean | undefined;
    readonly error?: string | null | undefined;
    readonly body: B;
    /**
     * The id of what to focus once it closes, when what opened it is gone: a
     * menu's trigger, since the entry picked went with the menu.
     */
    readonly returnTo?: string | undefined;
    /** The popup's id, for something the dialog adds to take focus as it closes (`data-final-focus`). */
    readonly id?: string | undefined;
    readonly onSubmit: M;
    /** Enter (or the submit) while it isn't `ready`: the owner focuses the first field it needs. */
    readonly onIncomplete?: M | undefined;
    readonly onClose: M;
  },
) =>
  Dialog(h, {
    key: options.key,
    props: {
      open: options.open,
      ...(options.returnTo === undefined ? {} : { triggerId: options.returnTo }),
      ...(options.id === undefined ? {} : { id: options.id }),
    },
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
                .attr('novalidate', '')
                .on('submit', () =>
                  options.running || options.nothing === true
                    ? undefined
                    : options.ready
                      ? options.onSubmit
                      : options.onIncomplete,
                )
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
                    options.nothing === true
                      ? dialog
                          .initialFocus(dialog.close(h.button.class('btn').attr('type', 'button')))
                          .ref(FormDialogClose)
                          .children('Close')
                      : dialog
                          .close(
                            h.button.class('btn').attrs({
                              type: 'button',
                              'aria-disabled': options.running ? 'true' : undefined,
                            }),
                          )
                          .children('Cancel'),
                    options.nothing === true
                      ? null
                      : h.button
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
