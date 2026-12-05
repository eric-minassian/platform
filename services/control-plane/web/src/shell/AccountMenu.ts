/**
 * The account, at the sidebar's foot: who's signed in, and a menu for the
 * colour scheme (System, Light, Dark) and signing out. Folded, the avatar
 * alone. When the session couldn't be read while the rest of the console
 * could, it says so in the avatar's place, and the menu reads it again.
 */
import { MeResponse } from '@ericminassian/platform-core';
import { Effect, Schema } from 'effect';
import { Command, Component, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Menu } from 'effect/ui/kit';
import { ColorScheme } from '#domain/prefs';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { RetryReads } from '../queries/refresh.ts';
import { AppRoute } from '../routes.ts';
import { ReloadConsole } from '../ui/ErrorState.ts';
import { Icon } from '../ui/Icon.ts';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';

/** Ends the session, then loads the sign-in page afresh, so nothing of it stays in memory. */
export class SignOut extends Command.Service<SignOut>()('console/session/SignOut', {}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { http } = yield* ConsoleClient;
      const router = yield* Router.Router;
      return () =>
        http.post('/auth/logout').pipe(Effect.andThen(router.load(AppRoute.Login.href())), Effect.ignore);
    }),
  );
}

const AccountMenuMessage = UiSchema.TaggedEnum({
  RequestedOpenMenu: {},
  RequestedCloseMenu: {},
  PickedEntry: { value: Schema.String },
});

const SCHEMES: ReadonlyArray<{ readonly value: ColorScheme; readonly label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

export const AccountMenuNoDeps = Html.component({
  name: 'AccountMenu',
  props: Schema.Struct({
    /** Who's signed in; `null`: the session couldn't be read. */
    me: Schema.NullOr(MeResponse),
    compact: Schema.optional(Schema.Boolean),
    /** The session's answer was one this console can't read: Reload, not Retry, gets past it. */
    reload: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({ open: Schema.Boolean }),
  message: AccountMenuMessage,
  reads: { prefs: ConsoleKey },
  restore: false,
}).make({
  init: () => ({ open: false }),
  update: {
    RequestedOpenMenu: ($) => $.evolve({ open: true }),
    RequestedCloseMenu: ($) => $.evolve({ open: false }),
    PickedEntry: ($, { value }) => {
      const closed = $.evolve({ open: false });
      if (value === 'sign-out') return closed.run(SignOut.make());
      if (value === 'retry') return closed.run(RetryReads.make());
      if (value === 'reload') return closed.run(ReloadConsole.make().pipe(Command.asNoop));
      const scheme = SCHEMES.find((s) => `scheme:${s.value}` === value)?.value;
      return scheme === undefined
        ? closed
        : closed.send(ConsoleKey, ConsoleMessage.ChangedPrefs({ prefs: { ...$.reads.prefs, scheme } }));
    },
  },
  view: (h, model) => {
    const { me } = h.props;
    const scheme = h.reads.prefs.scheme;
    const recover =
      h.props.reload === true ? { value: 'reload', label: 'Reload' } : { value: 'retry', label: 'Retry' };
    const items = [
      ...(me === null ? [recover] : []),
      ...SCHEMES.map((s) => ({ value: `scheme:${s.value}`, label: s.label, checked: s.value === scheme })),
      { value: 'sign-out', label: 'Sign out' },
    ];
    const name = me?.github ?? 'Account';
    const role = me === null ? "Couldn't load" : me.role === 'admin' ? 'Admin' : 'Member';
    return Menu(h, {
      props: { open: model.open, items, align: 'start', side: 'top', sideOffset: 6 },
      onEmit: {
        RequestedOpen: () => AccountMenuMessage.RequestedOpenMenu(),
        RequestedClose: () => AccountMenuMessage.RequestedCloseMenu(),
        Picked: ({ value }) => AccountMenuMessage.PickedEntry({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
      },
      view: (menu) =>
        h.div.class('contents').children(
          menu
            .trigger({
              element: h.button.class('nav-account').attrs({
                type: 'button',
                'aria-label': me === null ? "Account: couldn't load" : `Account: ${me.github}`,
                title: h.props.compact ? (me === null ? "Couldn't load your account" : me.github) : undefined,
              }),
            })
            .children(
              me === null
                ? h.span
                    .class('avatar')
                    .attrs({ 'aria-hidden': 'true', 'data-tone': 'warn' })
                    .children(Icon(h, 'status-warning', 's'))
                : h.span
                    .class('avatar')
                    .attr('aria-hidden', 'true')
                    .children(me.github.slice(0, 2).toUpperCase()),
              h.span
                .class('nav-account-who')
                .attr('aria-hidden', 'true')
                .children(
                  h.span.class('nav-account-name').children(name),
                  h.span.class('t-small t-secondary').children(role),
                ),
              h.span.class('nav-caret').children(Icon(h, 'chevrons-up-down', 's')),
            ),
          menu
            .positioner(h.div.class('menu-positioner'))
            .children(
              menu
                .popup(h.div.class('pop min-w-56'))
                .children(
                  me === null
                    ? [
                        h.div
                          .class('grid gap-0.5 px-2 pb-2 pt-1.5')
                          .children(
                            h.span
                              .class('font-medium text-[var(--heading)]')
                              .children("Couldn't load your account"),
                          ),
                        menu
                          .item({ element: h.div.class('menu-item'), value: recover.value })
                          .children(Icon(h, 'refresh'), recover.label),
                      ]
                    : h.div
                        .class('grid gap-0.5 px-2 pb-2 pt-1.5')
                        .children(
                          h.span.class('font-medium text-[var(--heading)]').children(me.github),
                          h.span.class('t-small t-secondary').children(role),
                        ),
                  menu.separator(h.div.class('menu-sep')),
                  h.div.class('menu-label').children('Theme'),
                  menu
                    .radioGroup(h.div)
                    .children(
                      SCHEMES.map((s) =>
                        menu
                          .radioItem({ element: h.div.class('menu-item'), value: `scheme:${s.value}` })
                          .children(
                            h.span.class('flex-1').children(s.label),
                            menu
                              .radioItemIndicator({ element: h.span, value: `scheme:${s.value}` })
                              ?.children(Icon(h, 'check', 's')),
                          ),
                      ),
                    ),
                  menu.separator(h.div.class('menu-sep')),
                  menu
                    .item({ element: h.div.class('menu-item'), value: 'sign-out' })
                    .children(Icon(h, 'sign-out'), 'Sign out'),
                ),
            ),
        ),
    });
  },
});

export const AccountMenu = AccountMenuNoDeps.pipe(Component.provide(SignOut.layer));
