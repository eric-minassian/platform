/**
 * A choice from a list, as a field that shows what's chosen: a UTM tag, an
 * event's prop, a funnel step, a retention period. It owns whether it's open;
 * the caller owns what's chosen, hearing `Picked`. Options may be grouped
 * under headings (a step's events, then its pages).
 */
import { Predicate, Schema, Stream } from 'effect';
import { Command, Subscription, UiSchema } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { Select } from 'effect/ui/kit';
import { Icon } from './Icon.ts';
import { MemberAvatar } from './members.ts';

export const SelectOption = Schema.Struct({
  value: Schema.String,
  /** What typing matches, and the option's text when it has no `prefix`. */
  label: Schema.String,
  /** The heading of the run of options it belongs to (options keep their order within it). */
  group: Schema.optional(Schema.String),
  /** Muted words before the rest of the label (`Viewed` before a route); `label` starts with them. */
  prefix: Schema.optional(Schema.String),
  /** The label (after any prefix) is an identifier, in code type: an event, a route, a prop. */
  mono: Schema.optional(Schema.Boolean),
  /** Muted text at the option's end in the list, such as how many carried it. */
  detail: Schema.optional(Schema.String),
  /** What the option is, as its title. */
  title: Schema.optional(Schema.String),
  /** A GitHub login whose photo leads the option: a platform member. */
  avatar: Schema.optional(Schema.String),
});
export type SelectOption = typeof SelectOption.Type;

const Trigger = Html.ref('SelectFieldTrigger', 'button');

const SelectFieldMessage = UiSchema.TaggedEnum({
  /** The caller asked for focus (`focus` changed). */
  RequestedFocus: {},
  RequestedOpenList: {},
  RequestedCloseList: {},
  PickedOption: { value: Schema.String },
});

export const SelectFieldEvents = UiSchema.TaggedEnum({ Picked: { value: Schema.String } });

export const SelectField = Html.component({
  name: 'SelectField',
  props: Schema.Struct({
    /** The field's accessible name. */
    label: Schema.String,
    options: Schema.Array(SelectOption),
    value: Schema.NullOr(Schema.String),
    placeholder: Schema.optional(Schema.String),
    size: Schema.optional(Schema.Literals(['s'])),
    disabled: Schema.optional(Schema.Boolean),
    /**
     * A new number moves focus to the field: the caller's way to land focus here (a form submitted
     * without its choice). Null asks nothing.
     */
    focus: Schema.optional(Schema.NullOr(Schema.Finite)),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: SelectFieldMessage,
  events: SelectFieldEvents,
  restore: false,
}).make({
  init: () => ({ open: false }),
  subscriptions: ({ props }) => [
    props.focus !== undefined &&
      props.focus !== null &&
      Subscription.make('focus', props.focus, () => Stream.make(SelectFieldMessage.RequestedFocus())),
  ],
  update: {
    RequestedFocus: ($) => $.run(HtmlCommand.Focus.make({ ref: Trigger }).pipe(Command.asNoop)),
    RequestedOpenList: ($) => $.evolve({ open: true }),
    RequestedCloseList: ($) => $.evolve({ open: false }),
    PickedOption: ($, { value }) =>
      value === $.props.value
        ? $.evolve({ open: false })
        : $.evolve({ open: false }).emit(SelectFieldEvents.Picked({ value })),
  },
  view: (h, model) => {
    const { options, label } = h.props;
    const groups = [...new Set(options.map((o) => o.group))];
    return Select(h, {
      props: {
        open: model.open,
        items: options.map(({ value, label: text }) => ({ value, label: text })),
        value: h.props.value,
        alignItemWithTrigger: false,
        side: 'bottom',
        align: 'start',
        sideOffset: 4,
        ...(h.props.placeholder === undefined ? {} : { placeholder: h.props.placeholder }),
        ...(h.props.disabled ? { disabled: true } : {}),
      },
      onEmit: {
        RequestedOpen: () => SelectFieldMessage.RequestedOpenList(),
        RequestedClose: () => SelectFieldMessage.RequestedCloseList(),
        Picked: ({ value }) =>
          Predicate.isString(value) ? SelectFieldMessage.PickedOption({ value }) : undefined,
        Settled: () => undefined,
      },
      view: (select) => {
        const item = (o: SelectOption) =>
          select
            .item({
              element: h.div.class('menu-item').attrs({ title: o.title, 'aria-description': o.detail }),
              value: o.value,
            })
            .children(
              o.avatar === undefined ? null : MemberAvatar(h, o.avatar, { key: `option:${o.value}` }),
              select.itemText(h.div.class('min-w-0 flex-1 truncate')).children(optionText(h, o)),
              // The option is named by its label; what the end adds is its description.
              o.detail === undefined
                ? null
                : h.span
                    .class('menu-item-end t-small tabular')
                    .attr('aria-hidden', 'true')
                    .children(o.detail),
              select
                .itemIndicator({ element: h.span.class('inline-flex'), value: o.value })
                ?.children(Icon(h, 'check', 's')) ?? null,
            );
        const chosen = options.find((o) => o.value === h.props.value);
        return h.div.class('contents').children(
          select
            .trigger(
              h.button
                .ref(Trigger)
                .class('picker select-field')
                .attrs({ type: 'button', 'aria-label': label, 'data-size': h.props.size }),
            )
            .children(
              chosen === undefined
                ? h.span.class('picker-placeholder').children(h.props.placeholder ?? 'Choose')
                : h.span.class('picker-value').attr('title', chosen.title).children(optionText(h, chosen)),
              select.icon(h.span.class('select-field-icon')).children(Icon(h, 'angle-down', 's')),
            ),
          select.positioner(h.div.class('menu-positioner')).children(
            select.popup(h.div.class('pop')).children(
              groups.length === 1 && groups[0] === undefined
                ? options.map(item)
                : groups.map((group) => {
                    const members = options.filter((o) => o.group === group);
                    return group === undefined
                      ? h.div.key('ungrouped').class('contents').children(members.map(item))
                      : select
                          .group({ element: h.div.key(`group:${group}`), group })
                          .children(
                            select.groupLabel({ element: h.div.class('menu-label'), group }).children(group),
                            members.map(item),
                          );
                  }),
            ),
          ),
        );
      },
    });
  },
});

/** An option as the list and the trigger show it: its prefix muted, an identifier in code type. */
const optionText = <M>(h: Html.H<M>, o: SelectOption) => {
  const rest = o.prefix === undefined ? o.label : o.label.slice(o.prefix.length).trimStart();
  return [
    o.prefix === undefined ? null : h.span.class('t-secondary').children(`${o.prefix} `),
    o.mono ? h.span.class('mono select-field-mono').children(rest) : rest,
  ];
};
