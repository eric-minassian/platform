/**
 * A button that opens a list: actions, links, or choices with the current one
 * marked. It owns whether it's open; the caller owns what's picked, hearing
 * `Picked`. A link entry navigates as a link does, and is reported too.
 */
import { Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Menu } from 'effect/ui/kit';
import { fmtNum } from '#domain/format';
import { Icon } from './Icon.ts';
import type { IconName } from './icons.ts';
import { MemberAvatar } from './members.ts';
import { StageDot } from './parts.ts';

const Tone = Schema.Literals(['ok', 'warn', 'bad', 'info', 'muted']);

export const MenuEntry = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  /** A line under the label saying what it is, or what picking it takes. */
  sub: Schema.optional(Schema.String),
  /** The label is a stage's name: its dot goes before it. */
  stage: Schema.optional(Schema.Boolean),
  /** Navigates, as a link. */
  href: Schema.optional(Schema.String),
  /** The link leaves the console: it opens in a new tab. */
  external: Schema.optional(Schema.Boolean),
  /** The heading of the run of entries it starts (entries keep their order). */
  group: Schema.optional(Schema.String),
  /** Text at the entry's end, such as a stage's status or a shortcut. */
  detail: Schema.optional(Schema.String),
  detailTone: Schema.optional(Tone),
  icon: Schema.optional(Schema.String),
  /** A member's login, whose photo leads the entry. */
  member: Schema.optional(Schema.String),
  /** Marks after the label, such as "Preview" or a lock. */
  badge: Schema.optional(Schema.String),
  locked: Schema.optional(Schema.Boolean),
  selected: Schema.optional(Schema.Boolean),
  danger: Schema.optional(Schema.Boolean),
  disabled: Schema.optional(Schema.Boolean),
  separated: Schema.optional(Schema.Boolean),
  /** A line under a disabled entry saying why. */
  note: Schema.optional(Schema.String),
});
export type MenuEntry = typeof MenuEntry.Type;

export const MenuButtonMessage = UiSchema.TaggedEnum({
  RequestedOpenMenu: {},
  RequestedCloseMenu: {},
  PickedEntry: { value: Schema.String },
});

export const MenuButtonEvents = UiSchema.TaggedEnum({ Picked: { value: Schema.String } });

export const MenuButton = Html.component({
  name: 'MenuButton',
  props: Schema.Struct({
    entries: Schema.Array(MenuEntry),
    /** The trigger's visible text; none for an icon button. */
    text: Schema.optional(Schema.String),
    /** How many things the choice has, where the trigger is a list's heading. */
    count: Schema.optional(Schema.Finite),
    /** The text is a stage's name: its dot goes before it. */
    stage: Schema.optional(Schema.Boolean),
    /** The trigger's accessible name, when its text doesn't say it all. */
    label: Schema.optional(Schema.String),
    icon: Schema.optional(Schema.String),
    /**
     * `picker`: a field showing the current choice; `filter`: a page's filter, named by `text`, with
     * what it's set to (`chosen`) after its name; `button`: a normal button; `icon`/`link`: quiet ones.
     */
    look: Schema.Literals(['picker', 'filter', 'button', 'icon', 'link']),
    chosen: Schema.optional(Schema.Struct({ text: Schema.String, mono: Schema.optional(Schema.Boolean) })),
    align: Schema.optional(Schema.Literals(['start', 'center', 'end'])),
    size: Schema.optional(Schema.Literals(['s'])),
    /** Off for now (a change is being saved): it keeps focus, and doesn't open. */
    disabled: Schema.optional(Schema.Boolean),
    /** A short heading inside the popup. */
    heading: Schema.optional(Schema.String),
    /**
     * The trigger's id, for a dialog an entry opens to hand focus back to
     * (`ReviewDialog`'s `returnTo`): the entry that had it is gone by then.
     */
    id: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: MenuButtonMessage,
  events: MenuButtonEvents,
  restore: false,
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpenMenu: ($) => ($.props.disabled ? $.model : $.evolve({ open: true })),
    RequestedCloseMenu: ($) => $.evolve({ open: false }),
    PickedEntry: ($, { value }) => $.evolve({ open: false }).emit(MenuButtonEvents.Picked({ value })),
  },
  view: (h, model) => {
    const { entries, look, text, label, icon } = h.props;
    const { chosen } = h.props;
    const triggerClass = look === 'picker' ? 'picker' : look === 'filter' ? 'filter-pick' : 'btn';
    const variant = look === 'icon' ? 'icon' : look === 'link' ? 'link' : undefined;
    return Menu(h, {
      props: {
        open: model.open,
        items: entries.map((e) => ({
          value: e.value,
          label: e.label,
          ...(e.disabled ? { disabled: true } : {}),
        })),
        align: h.props.align ?? 'start',
        side: 'bottom',
        sideOffset: 4,
      },
      onEmit: {
        RequestedOpen: () => MenuButtonMessage.RequestedOpenMenu(),
        RequestedClose: () => MenuButtonMessage.RequestedCloseMenu(),
        Picked: ({ value }) => MenuButtonMessage.PickedEntry({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
      },
      view: (menu) =>
        h.div.class('contents').children(
          menu
            .trigger({
              element: h.button.class(triggerClass).attrs({
                id: h.props.id,
                type: 'button',
                'data-variant': variant,
                'data-size': h.props.size,
                'data-on': chosen === undefined ? undefined : '',
                'aria-disabled': h.props.disabled ? 'true' : undefined,
                'aria-label': label,
                title: look === 'icon' ? label : undefined,
              }),
            })
            .children(
              icon === undefined ? null : Icon(h, icon as IconName),
              text === undefined
                ? null
                : h.span
                    .class(look === 'picker' && 'picker-value', h.props.stage && 'stage-txt')
                    .children(
                      h.props.stage ? [StageDot(h, text), h.span.class('mono').children(text)] : text,
                    ),
              h.props.count === undefined ? null : h.span.class('count').children(fmtNum(h.props.count)),
              chosen === undefined
                ? null
                : h.b.class('filter-pick-value', chosen.mono && 'mono').children(chosen.text),
              look === 'icon' ? null : Icon(h, 'chevron-down', 's'),
            ),
          menu.positioner(h.div.class('menu-positioner')).children(
            menu.popup(h.div.class('pop')).children(
              h.props.heading === undefined ? null : h.div.class('menu-label').children(h.props.heading),
              entries.flatMap((entry, i) => {
                const startsGroup = entry.group !== undefined && entry.group !== entries[i - 1]?.group;
                const element =
                  entry.href === undefined
                    ? menu.item({ element: h.div.class('menu-item'), value: entry.value })
                    : menu.linkItem({
                        element: h.a.class('menu-item').attrs({
                          href: entry.href,
                          target: entry.external ? '_blank' : undefined,
                          rel: entry.external ? 'noreferrer' : undefined,
                        }),
                        value: entry.value,
                      });
                return [
                  (entry.separated === true && i > 0) || (startsGroup && i > 0)
                    ? menu.separator(h.div.key(`sep:${entry.value}`).class('menu-sep'))
                    : null,
                  startsGroup
                    ? h.div
                        .key(`group:${entry.value}`)
                        .class('menu-label')
                        .children(entry.group ?? '')
                    : null,
                  element
                    .attrs({
                      'aria-current': entry.selected ? 'true' : undefined,
                      'data-selected': entry.selected ? '' : undefined,
                      'data-danger': entry.danger ? '' : undefined,
                    })
                    .children(
                      entry.icon === undefined ? null : Icon(h, entry.icon as IconName),
                      entry.member === undefined
                        ? null
                        : MemberAvatar(h, entry.member, { key: `member:${entry.value}` }),
                      entry.stage ? StageDot(h, entry.label) : null,
                      entry.sub === undefined
                        ? h.span.class('min-w-0 flex-1 truncate', entry.stage && 'mono').children(entry.label)
                        : h.span
                            .class('min-w-0 flex-1')
                            .children(
                              h.span.class('menu-main').children(entry.label),
                              h.span.class('menu-sub').children(entry.sub),
                            ),
                      entry.badge === undefined ? null : h.span.class('badge').children(entry.badge),
                      entry.locked ? h.span.attr('title', 'Protected').children(Icon(h, 'lock', 's')) : null,
                      entry.detail === undefined
                        ? null
                        : h.span
                            .class('menu-item-end', 't-small')
                            .attr('data-tone', entry.detailTone)
                            .children(entry.detail),
                      entry.selected ? Icon(h, 'check', 's') : null,
                    ),
                  entry.note === undefined
                    ? null
                    : h.p
                        .key(`note:${entry.value}`)
                        .class('t-small t-secondary max-w-60 px-2 pb-1.5 pl-8')
                        .children(entry.note),
                ];
              }),
            ),
          ),
        ),
    });
  },
});
