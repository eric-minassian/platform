/**
 * Help (`?`): the keys the console answers to, the app's pages with the key
 * that goes to each, and where an agent starts.
 */
import { Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Dialog } from 'effect/ui/kit';
import { type AppNavTag, NAV_ITEMS } from '#domain/nav';
import { IconButton, Kbd, Link } from '../ui/parts.ts';
import { isApple, MOD } from '../ui/shortcut.ts';

const KEYS: ReadonlyArray<readonly [what: string, keys: ReadonlyArray<string>]> = [
  ['Search or run', [MOD, 'K']],
  ['Help', ['?']],
  ['Confirm a preview change', [MOD, '↵']],
  ['Next or previous item', ['J', 'K']],
  ['Play or pause a replay', ['Space']],
  ['Skip 5 seconds of it', ['←', '→']],
  ['Undo', [MOD, 'Z']],
  ['Redo a document edit', isApple ? ['⇧', MOD, 'Z'] : [MOD, 'Shift', 'Z']],
  ['Close', ['Esc']],
  ['Fold the sidebar', [MOD, 'B']],
];

const HelpMessage = UiSchema.TaggedEnum({ RequestedClose: {} });
export const HelpEvents = UiSchema.TaggedEnum({ RequestedClose: {} });

const row = <M>(h: Html.H<M>, what: string, keys: ReadonlyArray<string>) =>
  h.div
    .key(what)
    .class('help-row')
    .children(h.dt.children(what), h.dd.class('help-keys').children(keys.map((key) => Kbd(h, key))));

export const HelpDialog = Html.component({
  name: 'HelpDialog',
  props: Schema.Struct({
    open: Schema.Boolean,
    /** The pages the stage on screen has, whose keys go somewhere; none outside an app. */
    pages: Schema.Array(Schema.String),
  }),
  model: Schema.Null,
  message: HelpMessage,
  events: HelpEvents,
}).make({
  init: () => null,
  update: ($) => $.emit(HelpEvents.RequestedClose()),
  view: (h) => {
    const pages = NAV_ITEMS.filter(
      (item) => item.key !== undefined && h.props.pages.includes(item.tag satisfies AppNavTag),
    );
    return Dialog(h, {
      props: { open: h.props.open },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => HelpMessage.RequestedClose(),
        Settled: () => undefined,
      },
      view: (dialog) =>
        h.div.class('contents').children(
          dialog.portal(h.div)?.children(
            dialog.backdrop(h.div.class('dlg-backdrop')),
            dialog.viewport(h.div.class('dlg-viewport')).children(
              dialog
                .popup(h.div.class('dlg'))
                .attr('data-size', pages.length === 0 ? undefined : 'help')
                .children(
                  h.header
                    .class('dlg-header')
                    .children(
                      dialog.title(h.h2.class('dlg-title')).children('Help'),
                      dialog.close(
                        IconButton(h, { icon: 'x', label: 'Close', size: 's' }).attr('title', 'Close (Esc)'),
                      ),
                    ),
                  h.div
                    .class('dlg-body help')
                    .attr('data-pages', pages.length === 0 ? undefined : '')
                    .children(
                      h.section.children(
                        h.h3.class('help-heading').children('General'),
                        h.dl.children(KEYS.map(([what, keys]) => row(h, what, keys))),
                      ),
                      pages.length === 0
                        ? null
                        : h.section.children(
                            h.h3.class('help-heading').children('Go to'),
                            h.dl
                              .class('help-pages')
                              .children(
                                pages.map((item) =>
                                  row(h, item.tag === 'Settings' ? 'Settings' : item.label, [
                                    'G',
                                    item.key ?? '',
                                  ]),
                                ),
                              ),
                          ),
                    ),
                  h.section
                    .class('help-agents')
                    .children(
                      h.h3.class('help-heading').children('For agents'),
                      h.p.children(
                        'Agents start from ',
                        Link(h, '/llms.txt', { server: true }).attr('target', '_blank').children('/llms.txt'),
                        ', then use the ',
                        h.span.class('mono').children('plat'),
                        ' CLI. Every view here has a URL they can open.',
                      ),
                    ),
                ),
            ),
          ),
        ),
    });
  },
});
