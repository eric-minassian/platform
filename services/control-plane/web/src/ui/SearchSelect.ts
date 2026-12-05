/**
 * A choice from a list that may run long, such as a platform member to add:
 * a field showing what's chosen, opening a list with a search field at its
 * top. It owns whether it's open and what's typed; the caller owns what's
 * chosen, hearing `Picked`. `SelectField` is for short lists, where typing a
 * letter jumps to an option.
 */
import { Predicate, Schema, Stream } from 'effect';
import { Command, Subscription, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { Combobox } from 'effect/ui/kit';
import { Icon } from './Icon.ts';
import { MemberAvatar } from './members.ts';

export const SearchOption = Schema.Struct({
  value: Schema.String,
  /** What typing matches, and the option's text. */
  label: Schema.String,
  /** Muted text at the option's end, saying what it is ("Admin"). */
  detail: Schema.optional(Schema.String),
  /** Listed, but not one this person can pick; `detail` or the field's hint says why. */
  disabled: Schema.optional(Schema.Boolean),
  /** A GitHub login whose photo leads the option: a platform member. */
  avatar: Schema.optional(Schema.String),
});
export type SearchOption = typeof SearchOption.Type;

const Trigger = Html.ref('SearchSelectTrigger', 'button');

const SearchSelectMessage = UiSchema.TaggedEnum({
  /** The caller asked for focus (`focus` changed). */
  RequestedFocus: {},
  RequestedOpenList: {},
  RequestedCloseList: {},
  PressedEnter: {},
  ReleasedEnter: {},
  TypedQuery: { query: Schema.String },
  PickedOption: { value: Schema.String },
});

export const SearchSelectEvents = UiSchema.TaggedEnum({ Picked: { value: Schema.String } });

export const SearchSelect = Html.component({
  name: 'SearchSelect',
  props: Schema.Struct({
    /** The field's label, which it draws above itself ("Member"): its accessible name too. */
    label: Schema.String,
    /** The label is for screen readers alone: the field's own heading is above it, with more between. */
    hideLabel: Schema.optional(Schema.Boolean),
    /** What it lists, plural ("Platform members"): its search field is named for it. */
    name: Schema.String,
    options: Schema.Array(SearchOption),
    value: Schema.NullOr(Schema.String),
    placeholder: Schema.optional(Schema.String),
    disabled: Schema.optional(Schema.Boolean),
    /**
     * The options are still being read. The field takes focus and opens all the same, saying so,
     * so a dialog can start on it while they load.
     */
    loading: Schema.optional(Schema.Boolean),
    describedBy: Schema.optional(Schema.String),
    /**
     * A new number moves focus to the field, as it mounts too: the caller's way to land focus here
     * once what had it went (the last of a list it adds to). Null asks nothing.
     */
    focus: Schema.optional(Schema.NullOr(Schema.Finite)),
  }),
  /** `entering`: Enter went down on the field, and the list opens when it comes up. */
  model: Schema.Struct({ open: Schema.Boolean, query: Schema.String, entering: Schema.Boolean }),
  message: SearchSelectMessage,
  events: SearchSelectEvents,
  restore: false,
}).make({
  init: () => ({ open: false, query: '', entering: false }),
  subscriptions: ({ props }) => [
    props.focus !== undefined &&
      props.focus !== null &&
      Subscription.make('focus', props.focus, () => Stream.make(SearchSelectMessage.RequestedFocus())),
  ],
  update: {
    RequestedFocus: ($) => $.run(HtmlCommand.Focus.make({ ref: Trigger }).pipe(Command.asNoop)),
    // The search starts empty each time the list opens.
    RequestedOpenList: ($) => $.evolve({ open: true, query: '' }),
    RequestedCloseList: ($) => $.evolve({ open: false }),
    // Enter opens it as Space and ArrowDown do, which the kit's trigger leaves to the button's click.
    // That click comes on the keydown, so the search field it focuses would get the keyup, and the
    // kit closes the list on an Enter that comes up in the field with nothing highlighted. So the
    // keydown only stops the click, and the list opens on the keyup: one that went down here, not
    // the Enter that opened the dialog this field starts in.
    PressedEnter: ($) => $.evolve({ entering: true }),
    ReleasedEnter: ($) => ($.model.entering ? $.evolve({ entering: false, open: true, query: '' }) : $.model),
    TypedQuery: ($, { query }) => $.evolve({ query }),
    PickedOption: ($, { value }) =>
      value === $.props.value
        ? $.evolve({ open: false })
        : $.evolve({ open: false }).emit(SearchSelectEvents.Picked({ value })),
  },
  view: (h, model) => {
    const { label, name, options, value } = h.props;
    const chosen = options.find((o) => o.value === value);
    const byValue = new Map(options.map((o) => [o.value, o]));
    return Combobox(h, {
      props: {
        open: model.open,
        inputValue: model.query,
        inputInPopup: true,
        // Typing narrows to a name; Enter takes the first match, as a search field would.
        autoHighlight: true,
        value,
        items: options.map((o) => ({
          value: o.value,
          label: o.label,
          ...(o.disabled ? { disabled: true } : {}),
        })),
        side: 'bottom',
        align: 'start',
        sideOffset: 4,
        ...(h.props.disabled === true ? { disabled: true } : {}),
      },
      onEmit: {
        RequestedOpen: () => SearchSelectMessage.RequestedOpenList(),
        RequestedClose: () => SearchSelectMessage.RequestedCloseList(),
        Picked: ({ value: picked }) =>
          Predicate.isString(picked) ? SearchSelectMessage.PickedOption({ value: picked }) : undefined,
        RequestedInputValue: ({ inputValue }) => SearchSelectMessage.TypedQuery({ query: inputValue }),
        Highlighted: () => undefined,
        Settled: () => undefined,
      },
      view: (combobox) =>
        h.div.class('contents').children(
          combobox.label(h.div.class(h.props.hideLabel === true ? 'sr-only' : 'field-label')).children(label),
          combobox
            .trigger(
              h.button
                .ref(Trigger)
                .class('picker select-field')
                .attrs({
                  type: 'button',
                  'aria-describedby': h.props.describedBy,
                })
                .on(
                  'keydown',
                  ({ key, composing }) =>
                    key === 'Enter' && !composing && !model.open && h.props.disabled !== true
                      ? SearchSelectMessage.PressedEnter()
                      : undefined,
                  { preventDefault: true },
                )
                .on('keyup', ({ key }) =>
                  key === 'Enter' && model.entering ? SearchSelectMessage.ReleasedEnter() : undefined,
                ),
            )
            .children(
              chosen === undefined
                ? h.span.class('picker-placeholder').children(h.props.placeholder ?? 'Choose')
                : h.span
                    .class('picker-value flex items-center gap-2')
                    .children(
                      chosen.avatar === undefined
                        ? null
                        : MemberAvatar(h, chosen.avatar, { key: `chosen:${chosen.value}` }),
                      h.span.class('truncate').children(chosen.label),
                    ),
              combobox.icon(h.span.class('select-field-icon')).children(Icon(h, 'angle-down', 's')),
            ),
          combobox.positioner(h.div.class('menu-positioner')).children(
            combobox.popup(h.div.class('pop search-select-pop')).children(
              h.div.class('ctl-wrap search-select-search').children(
                Icon(h, 'search', 's'),
                combobox.input(
                  h.input.class('ctl').attrs({
                    'aria-label': `Search ${name.toLowerCase()}`,
                    placeholder: 'Search',
                  }),
                ),
              ),
              combobox
                .empty(h.div.class('search-select-empty t-small t-secondary'))
                .children(h.props.loading === true ? 'Loading…' : 'No matches'),
              combobox.list(h.div.class('search-select-list')).children(
                combobox.items.map(({ value: v, label: text }) => {
                  const option = byValue.get(v);
                  return combobox
                    .item({ element: h.div.class('menu-item'), value: v })
                    .children(
                      option?.avatar === undefined
                        ? null
                        : MemberAvatar(h, option.avatar, { key: `option:${v}` }),
                      h.span.class('min-w-0 flex-1 truncate').children(text),
                      option?.detail === undefined
                        ? null
                        : h.span.class('menu-item-end t-small').children(option.detail),
                      combobox
                        .itemIndicator({ element: h.span.class('inline-flex'), value: v })
                        ?.children(Icon(h, 'check', 's')) ?? null,
                    );
                }),
              ),
            ),
          ),
        ),
    });
  },
});
