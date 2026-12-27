/**
 * A menu of where else you could be: the app's stages and the other apps under
 * the scope switcher, an item's siblings beside its name in the breadcrumb.
 * Each entry is a link, so it opens in a new tab as any link does. A list too
 * long to take in at a glance gets a filter: what's typed narrows it, the
 * arrow keys move along it and Enter goes to the first match.
 *
 *   Switcher(h, {
 *     key: 'switch',
 *     props: {
 *       trigger: { class: 'crumb-switch', label: 'Switch collection' },
 *       heading: 'Collections',
 *       entries: [{ value: 'users', label: 'users', mono: true, href, current: true }, …],
 *       find: 'Find a collection',
 *       foot: { label: 'All collections', href: databaseHref },
 *     },
 *     slots: { face: Icon(h, 'chevrons-up-down', 's') },
 *   })
 *
 * On a phone it's a sheet from the bottom, as every menu is (`index.css`).
 */
import { Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Menu } from 'effect/ui/kit';
import { AppMark } from './AppMark.ts';
import { Icon } from './Icon.ts';
import type { IconName } from './icons.ts';
import { StageDot } from './parts.ts';

const Tone = Schema.Literals(['ok', 'warn', 'bad', 'info', 'muted']);

export const SwitcherEntry = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  href: Schema.String,
  /** The heading of the run of entries it starts (entries keep their order). */
  group: Schema.optional(Schema.String),
  /** The label is an identifier. */
  mono: Schema.optional(Schema.Boolean),
  /** What it is, under its name; the filter reads it too. */
  sub: Schema.optional(Schema.String),
  /** An identifier before `sub`. */
  code: Schema.optional(Schema.String),
  /**
   * What stands before the name: an icon (in `tone`'s colour), a dot of `tone`, a stage's dot or an app's
   * mark.
   */
  icon: Schema.optional(Schema.String),
  tone: Schema.optional(Tone),
  mark: Schema.optional(Schema.Literals(['app', 'prod', 'preview'])),
  locked: Schema.optional(Schema.Boolean),
  current: Schema.optional(Schema.Boolean),
});
export type SwitcherEntry = typeof SwitcherEntry.Type;

/** Lists longer than this get a filter. */
const GLANCE = 6;

const SwitcherMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  EditedQuery: { query: Schema.String },
  Picked: {},
  PickedFoot: {},
});

export const SwitcherEvents = UiSchema.TaggedEnum({
  /** An entry was followed: a phone's sheet around it closes. */
  Navigated: {},
});

const matching = (entries: ReadonlyArray<SwitcherEntry>, query: string): ReadonlyArray<SwitcherEntry> => {
  const needle = query.trim().toLowerCase();
  return needle === ''
    ? entries
    : entries.filter((e) => `${e.label} ${e.code ?? ''} ${e.sub ?? ''}`.toLowerCase().includes(needle));
};

const FOOT = 'switcher:all';

export const Switcher = Html.component({
  name: 'Switcher',
  props: Schema.Struct({
    trigger: Schema.Struct({
      class: Schema.String,
      label: Schema.String,
      /** Shown on hover, where the trigger is only a mark. */
      title: Schema.optional(Schema.String),
    }),
    /** What the entries are ("Open issues"), over a list with no groups of its own. */
    heading: Schema.optional(Schema.String),
    entries: Schema.Array(SwitcherEntry),
    /** The filter's placeholder: "Find a collection". */
    find: Schema.String,
    /** The filter shows however short the list is. */
    filtered: Schema.optional(Schema.Boolean),
    /** What it says when nothing matches; without it, "Nothing matches “…”". */
    none: Schema.optional(Schema.String),
    /** What it says while there's nothing to list yet. */
    waiting: Schema.optional(Schema.String),
    /** The way to the whole list. */
    foot: Schema.optional(
      Schema.Struct({ label: Schema.String, href: Schema.String, icon: Schema.optional(Schema.String) }),
    ),
    /** The keys that step through the same list, as the trigger's hint. */
    keys: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({ open: Schema.Boolean, query: Schema.String }),
  message: SwitcherMessage,
  events: SwitcherEvents,
  slots: ['face'],
  restore: false,
}).make({
  init: () => ({ open: false, query: '' }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true, query: '' }),
    RequestedClose: ($) => $.evolve({ open: false }),
    EditedQuery: ($, { query }) => $.evolve({ query }),
    Picked: ($) => $.evolve({ open: false }).emit(SwitcherEvents.Navigated()),
    PickedFoot: ($) => $.evolve({ open: false }).emit(SwitcherEvents.Navigated()),
  },
  view: (h, model) => {
    const { trigger, heading, entries, foot, find } = h.props;
    const shown = matching(entries, model.query);
    const footShown = foot !== undefined;
    return Menu(h, {
      props: {
        open: model.open,
        items: [
          ...shown.map((e) => ({ value: e.value, label: e.label })),
          ...(footShown ? [{ value: FOOT, label: foot.label }] : []),
        ],
        query: model.query,
        filter: null,
        autoHighlight: true,
        align: 'start',
        side: 'bottom',
        sideOffset: 6,
        collisionPadding: 8,
      },
      onEmit: {
        RequestedOpen: () => SwitcherMessage.RequestedOpen(),
        RequestedClose: () => SwitcherMessage.RequestedClose(),
        Picked: () => SwitcherMessage.Picked(),
        Highlighted: () => undefined,
        RequestedQuery: ({ query }) => SwitcherMessage.EditedQuery({ query }),
        Settled: () => undefined,
      },
      view: (menu) => {
        // A finger opens the list with the filter waiting, not focused: focus would raise the keyboard
        // over the very rows it came to tap.
        const touch = menu.openMethod === 'touch';
        const field = h.input.class('ctl').attrs({
          'data-size': 's',
          type: 'text',
          'aria-label': find,
          placeholder: find,
          autocomplete: 'off',
          spellcheck: 'false',
        });
        const filter =
          entries.length === 0 || (h.props.filtered !== true && entries.length <= GLANCE)
            ? null
            : h.div.class('menu-filter').children(
                h.div.class('ctl-wrap').children(
                  Icon(h, 'search'),
                  touch
                    ? field
                        .value(model.query)
                        .on('input', ({ value }) => SwitcherMessage.EditedQuery({ query: value }))
                        // Heard here, so typing isn't also the list's own typeahead.
                        .on('keydown', () => undefined)
                    : menu.input(field),
                ),
              );
        return h.div.class('contents').children(
          menu
            .trigger({
              element: h.button.class(trigger.class).attrs({
                type: 'button',
                'aria-label': trigger.label,
                title: trigger.title,
                'aria-keyshortcuts': h.props.keys,
              }),
            })
            .children(h.slots.face),
          menu.positioner(h.div.class('menu-positioner')).children(
            menu.popup(h.div.class('pop switcher')).children(
              filter,
              heading === undefined ? null : h.div.class('menu-label').children(heading),
              menu.list(h.div.class('switch-list')).children(
                shown.length === 0
                  ? h.p
                      .key('none')
                      .class('menu-empty')
                      .children(
                        entries.length === 0
                          ? (h.props.waiting ?? 'Loading…')
                          : (h.props.none ?? `Nothing matches “${model.query.trim()}”`),
                      )
                  : shown.flatMap((entry, i) => {
                      const starts = entry.group !== undefined && entry.group !== shown[i - 1]?.group;
                      return [
                        starts && i > 0 && entry.mark === 'app' && shown[i - 1]?.mark !== 'app'
                          ? menu.separator(h.div.key(`sep:${entry.value}`).class('menu-sep'))
                          : null,
                        starts
                          ? h.div
                              .key(`group:${entry.value}`)
                              .class('menu-label')
                              .children(entry.group ?? '')
                          : null,
                        menu
                          .linkItem({
                            element: h.a.class('menu-item').attrs({
                              href: entry.href,
                              // An app or a stage is the one you're in; a thing of a list, the page you're
                              // on.
                              'aria-current': entry.current
                                ? entry.mark === undefined
                                  ? 'page'
                                  : 'true'
                                : undefined,
                            }),
                            value: entry.value,
                          })
                          .children(
                            lead(h, entry),
                            h.span
                              .class('min-w-0 flex-1')
                              .children(
                                h.span
                                  .class(entry.mono ? 'mono menu-main' : 'menu-main')
                                  .children(entry.label),
                                entry.sub === undefined
                                  ? null
                                  : h.span
                                      .class('menu-sub')
                                      .children(
                                        entry.code === undefined
                                          ? null
                                          : [h.span.class('mono').children(entry.code), ' · '],
                                        entry.sub,
                                      ),
                              ),
                            entry.locked
                              ? h.span
                                  .attr('title', 'Protected')
                                  .children(
                                    Icon(h, 'lock', 's'),
                                    h.span.class('sr-only').children('Protected'),
                                  )
                              : null,
                            entry.current ? Icon(h, 'check') : null,
                          ),
                      ];
                    }),
              ),
              footShown
                ? [
                    menu.separator(h.div.key('foot-sep').class('menu-sep')),
                    menu
                      .linkItem({
                        element: h.a.class('menu-item').attr('href', foot.href),
                        value: FOOT,
                      })
                      .children(
                        Icon(h, (foot.icon ?? 'list') as IconName),
                        h.span.class('flex-1').children(foot.label),
                      ),
                  ]
                : null,
            ),
          ),
        );
      },
    });
  },
});

/** What stands before an entry's name. */
const lead = <M>(h: Html.H<M>, entry: SwitcherEntry) =>
  entry.mark === 'app'
    ? AppMark(h, entry.label)
    : entry.mark !== undefined
      ? StageDot(h, entry.mark)
      : entry.icon !== undefined
        ? h.span
            .class('menu-ic')
            .attr('data-tone', entry.tone)
            .children(Icon(h, entry.icon as IconName))
        : entry.tone !== undefined
          ? h.span.class('dot').attr('data-tone', entry.tone)
          : null;
