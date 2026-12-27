/**
 * How an app is made: from a terminal, by two commands to copy. `?new` on Apps opens it (⌘K's "New
 * app"), which the page then drops from its address.
 */
import '../../styles/apps.css';
import { Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Popover } from 'effect/ui/kit';
import { CopyButton } from '../../ui/CopyButton.ts';
import { HoldsKeys } from '../../ui/HoldsKeys.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button } from '../../ui/parts.ts';

const NewAppMessage = UiSchema.TaggedEnum({ RequestedOpen: {}, RequestedClose: {} });

export const NewAppEvents = UiSchema.TaggedEnum({ Closed: {} });

export const NewApp = Html.component({
  name: 'NewApp',
  props: Schema.Struct({
    /** The org to register it in, on that org's page; else the maker's own. */
    org: Schema.optional(Schema.String),
    /** The page's next action. */
    primary: Schema.optional(Schema.Boolean),
    /** The address asks for it open. */
    asked: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: NewAppMessage,
  events: NewAppEvents,
  restore: false,
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpen: ($) => $.evolve({ open: true }),
    RequestedClose: ($) => $.evolve({ open: false }).emit(NewAppEvents.Closed()),
  },
  view: (h, model) => {
    const { org, primary, asked } = h.props;
    const commands = [
      { text: 'plat init my-app', what: 'the command that scaffolds it' },
      {
        text: `plat apps create my-app --repo you/my-app${org === undefined ? '' : ` --org ${org}`}`,
        what: 'the command that registers it',
      },
    ];
    return Popover(h, {
      props: {
        open: model.open || asked === true,
        align: 'end',
        side: 'bottom',
        sideOffset: 6,
        collisionPadding: 8,
      },
      onEmit: {
        RequestedOpen: () => NewAppMessage.RequestedOpen(),
        RequestedClose: () => NewAppMessage.RequestedClose(),
        Settled: () => undefined,
      },
      view: (popover) =>
        h.span.class('contents').children(
          popover
            .trigger({ element: Button(h, { size: 's', variant: primary ? 'primary' : 'normal' }) })
            .children(Icon(h, 'plus'), 'New app'),
          popover.portal(h.div)?.children(
            popover.positioner(h.div.class('menu-positioner')).children(
              popover.popup(h.div.class('pop new-app').onMount(HoldsKeys())).children(
                popover.title(h.h2.class('new-app-title')).children('New app'),
                popover
                  .description(h.p.class('new-app-body'))
                  .children(
                    'Scaffold it from the template, register it, then deploy. The first deploy creates prod.',
                  ),
                commands.map(({ text, what }) =>
                  h.div
                    .key(text)
                    .class('new-app-command')
                    .children(
                      h.span.class('t-secondary').attr('aria-hidden', 'true').children('$'),
                      h.code.children(text),
                      CopyButton(h, { key: `copy:${text}`, props: { text, what, size: 'xs' } }),
                    ),
                ),
              ),
            ),
          ),
        ),
    });
  },
});
