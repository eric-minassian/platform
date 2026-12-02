/**
 * A field whose value is applied on Enter, such as a key prefix or a partition
 * key: its own draft until then, started again from the applied value whenever
 * that changes (the caller keys it by the value). A clear button applies empty.
 */
import { absurd, Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Icon } from './Icon.ts';
import { IconButton } from './parts.ts';

const SearchFormMessage = UiSchema.TaggedEnum({
  EditedDraft: { value: Schema.String },
  Submitted: {},
  ClickedClear: {},
});
export const SearchFormEvents = UiSchema.TaggedEnum({ Applied: { value: Schema.String } });

export const SearchForm = Html.component({
  name: 'SearchForm',
  props: Schema.Struct({
    /** What's applied now. */
    value: Schema.String,
    /** The field's name, e.g. "Key prefix"; the clear button is "Clear" and `noun`. */
    label: Schema.String,
    noun: Schema.String,
    placeholder: Schema.String,
    mono: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({ draft: Schema.String }),
  message: SearchFormMessage,
  events: SearchFormEvents,
}).make({
  init: ($) => ({ draft: $.props.value }),
  update: ($, message) => {
    switch (message._tag) {
      case 'EditedDraft':
        return $.evolve({ draft: message.value });
      case 'Submitted':
        return $.emit(SearchFormEvents.Applied({ value: $.model.draft.trim() }));
      case 'ClickedClear':
        return $.evolve({ draft: '' }).emit(SearchFormEvents.Applied({ value: '' }));
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) =>
    h.form
      .class('min-w-0')
      .on('submit', SearchFormMessage.Submitted())
      .children(
        h.div.class('ctl-wrap').children(
          Icon(h, 'search', 's'),
          h.input
            .class('ctl', h.props.mono && 'mono')
            .attrs({
              type: 'text',
              'aria-label': h.props.label,
              placeholder: h.props.placeholder,
              autocomplete: 'off',
              spellcheck: 'false',
            })
            .value(model.draft)
            .on('input', ({ value }) => SearchFormMessage.EditedDraft({ value })),
          model.draft === '' && h.props.value === ''
            ? null
            : h.span
                .class('ctl-end')
                .children(
                  IconButton(h, { icon: 'close', label: `Clear ${h.props.noun}`, size: 's' }).on(
                    'click',
                    SearchFormMessage.ClickedClear(),
                  ),
                ),
        ),
      ),
});
