/**
 * One setting of a record (an app's, an org's) as a card: its title and what
 * it means above the field, and a band below with a note and the setting's own
 * Save, enabled once it changes (and Discard beside it then). It's a form, so
 * Enter in its field saves. The owner keeps the draft and saves it.
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { Button } from './parts.ts';

export const SettingCard = <M, C extends View.Children<M>, N extends View.Children<M> = []>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    readonly description: string;
    /** Under the field, beside Save: a limit, what's linked now. */
    readonly note?: N | undefined;
    readonly changed: boolean;
    readonly invalid: boolean;
    readonly saving: boolean;
    readonly onSave: M;
    readonly onDiscard: M;
    readonly children: C;
    readonly danger?: boolean | undefined;
  },
) =>
  h.form
    .class('panel setting-card')
    .attrs({ 'aria-label': options.title, 'data-danger': options.danger ? '' : undefined })
    .on('submit', () => (options.changed && !options.invalid && !options.saving ? options.onSave : undefined))
    .children(
      h.div
        .class('grid gap-1 px-5 pt-4 pb-4')
        .children(
          h.h2.class('t-heading-s').children(options.title),
          h.p.class('t-secondary text-pretty').children(options.description),
          h.div.class('mt-3').children(options.children),
        ),
      h.footer.class('panel-footer flex flex-wrap items-center gap-2').children(
        h.span.class('t-small t-secondary min-w-0 flex-1').children(options.note ?? []),
        options.changed
          ? Button(h, { variant: 'link', size: 's' })
              .attr('aria-label', `Discard ${options.title.toLowerCase()} changes`)
              .on('click', options.onDiscard)
              .children('Discard')
          : null,
        Button(h, {
          variant: 'primary',
          size: 's',
          type: 'submit',
          disabled: options.saving || !options.changed || options.invalid,
        })
          .attr('aria-label', `Save ${options.title.toLowerCase()}`)
          .children(options.saving ? 'Saving…' : 'Save'),
      ),
    );
