/**
 * Picks several values from a searchable list (routes, jobs, metric names…),
 * as the explorer's and the traces page's filters use it: a button showing
 * what's picked, opening a list with its search field inside. It owns whether
 * it's open and what's typed; the caller owns what's picked, hearing `Changed`.
 */
import { Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Combobox } from 'effect/ui/kit';
import { Icon } from '../../ui/Icon.ts';

export const PickerOption = Schema.Struct({
  value: Schema.String,
  /** What it reads as, where that isn't the value: `refresh`, for `queue:refresh`. */
  label: Schema.optional(Schema.String),
  /** Shown at the right, e.g. a count. */
  hint: Schema.optional(Schema.String),
});
export type PickerOption = typeof PickerOption.Type;

/** The value a typed text adds, kept apart from every listed one. */
const CUSTOM = '\u0000custom';

const ValuePickerMessage = UiSchema.TaggedEnum({
  RequestedOpenPicker: {},
  RequestedClosePicker: {},
  PickedValues: { values: Schema.Array(Schema.String) },
  TypedQuery: { query: Schema.String },
});

export const ValuePickerEvents = UiSchema.TaggedEnum({ Changed: { values: Schema.Array(Schema.String) } });

export const ValuePicker = Html.component({
  name: 'ValuePicker',
  props: Schema.Struct({
    /** The trigger's text when nothing is picked, e.g. "All routes". */
    label: Schema.String,
    /** What it picks, e.g. "Routes": the list's name, and the trigger's once something is picked. */
    name: Schema.String,
    options: Schema.Array(PickerOption),
    selected: Schema.Array(Schema.String),
    placeholder: Schema.optional(Schema.String),
    /** Lets a typed value that isn't listed be picked (values the range hasn't seen yet). */
    allowCustom: Schema.optional(Schema.Boolean),
    /** Drawn but not usable (its options are still loading, or there are none); `title` says why. */
    disabled: Schema.optional(Schema.Boolean),
    title: Schema.optional(Schema.String),
    /**
     * Its options' read failed: what failed ("Couldn't load the routes"), where they'd be listed.
     * Quietly, without Retry: the card it's in says so once, with Retry. Typed values still pick.
     */
    unread: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({ open: Schema.Boolean, query: Schema.String }),
  message: ValuePickerMessage,
  events: ValuePickerEvents,
  restore: false,
}).make({
  init: () => ({ open: false, query: '' }),
  update: {
    // The search starts empty each time the list opens.
    RequestedOpenPicker: ($) => $.evolve({ open: true, query: '' }),
    RequestedClosePicker: ($) => $.evolve({ open: false }),
    TypedQuery: ($, { query }) => $.evolve({ query }),
    PickedValues: ($, { values }) => {
      const typed = $.model.query.trim();
      const next = values.map((v) => (v === CUSTOM ? typed : v)).filter((v) => v !== '');
      return $.evolve({ query: values.includes(CUSTOM) ? '' : $.model.query }).emit(
        ValuePickerEvents.Changed({ values: [...new Set(next)] }),
      );
    },
  },
  view: (h, model) => {
    const { label, name, options, selected } = h.props;
    // Picked values the range didn't report still show, checked, so they can be unpicked.
    const listed = [
      ...options,
      ...selected
        .filter((v) => !options.some((o) => o.value === v))
        .map((value): PickerOption => ({ value })),
    ];
    const labels = new Map(listed.map((o) => [o.value, o.label ?? o.value]));
    const picked = selected.map((value) => labels.get(value) ?? value);
    const summary =
      picked.length === 0 ? label : picked.length === 1 ? picked[0]! : `${picked[0]} +${picked.length - 1}`;
    const typed = model.query.trim();
    const custom =
      h.props.allowCustom === true &&
      typed !== '' &&
      ![...labels].flat().some((said) => said.toLowerCase() === typed.toLowerCase());
    const hints = new Map(listed.map((o) => [o.value, o.hint]));
    return Combobox(h, {
      props: {
        open: model.open,
        inputValue: model.query,
        multiple: true,
        inputInPopup: true,
        value: selected,
        items: [
          ...listed.map((o) => ({ value: o.value, label: o.label ?? o.value })),
          ...(custom ? [{ value: CUSTOM, label: typed }] : []),
        ],
        side: 'bottom',
        align: 'start',
        sideOffset: 4,
        ...(h.props.disabled === true ? { disabled: true } : {}),
      },
      onEmit: {
        RequestedOpen: () => ValuePickerMessage.RequestedOpenPicker(),
        RequestedClose: () => ValuePickerMessage.RequestedClosePicker(),
        Picked: ({ value }) =>
          ValuePickerMessage.PickedValues({
            values: Array.isArray(value) ? value : typeof value === 'string' ? [value] : [],
          }),
        RequestedInputValue: ({ inputValue }) => ValuePickerMessage.TypedQuery({ query: inputValue }),
        Highlighted: () => undefined,
        Settled: () => undefined,
      },
      view: (combobox) =>
        h.div.class('contents').children(
          combobox
            .trigger(
              h.button.class('picker value-picker').attrs({
                'aria-label': picked.length > 0 ? `${name}: ${picked.join(', ')}` : label,
                'data-picked': selected.length > 0 ? '' : undefined,
                title: h.props.title,
              }),
            )
            .children(
              h.span.class('picker-value').children(summary),
              combobox.icon(h.span.class('inline-flex')).children(Icon(h, 'chevron-down', 's')),
            ),
          combobox.positioner(h.div.class('menu-positioner')).children(
            combobox.popup(h.div.class('pop value-picker-pop')).children(
              combobox.label(h.div.class('sr-only')).children(name),
              h.div.class('ctl-wrap value-picker-search').children(
                Icon(h, 'search'),
                combobox.input(
                  h.input.class('ctl').attrs({
                    'aria-label': `Search ${name.toLowerCase()}`,
                    placeholder: h.props.placeholder ?? 'Search',
                  }),
                ),
              ),
              combobox
                .empty(h.div.class('t-small t-secondary px-2 py-1.5'))
                .children(
                  h.props.unread !== undefined && options.length === 0 ? h.props.unread : 'No matches',
                ),
              combobox
                .list(h.div.class('value-picker-list'))
                .children(
                  combobox.items.map(({ value, label: text }) =>
                    combobox
                      .item({ element: h.div.class('menu-item'), value })
                      .children(
                        h.span
                          .class('value-picker-check')
                          .children(
                            combobox
                              .itemIndicator({ element: h.span.class('inline-flex'), value })
                              ?.children(Icon(h, 'check', 's')),
                          ),
                        value === CUSTOM
                          ? h.span
                              .class('min-w-0 flex-1 truncate')
                              .children('Add ', h.span.class('mono').children(text))
                          : h.span.class('mono min-w-0 flex-1 truncate').children(text),
                        value === CUSTOM
                          ? Icon(h, 'plus', 's')
                          : hints.get(value) === undefined
                            ? null
                            : h.span.class('menu-item-end t-small tabular').children(hints.get(value) ?? ''),
                      ),
                  ),
                ),
            ),
          ),
        ),
    });
  },
});
