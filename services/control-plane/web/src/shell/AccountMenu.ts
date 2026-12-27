/**
 * The account, at the sidebar's foot: who's signed in, and a menu for Help,
 * the colour scheme (System, Light, Dark) and signing out. In the rail it's the
 * avatar alone; on a phone, a row of the sheet or an item of the bottom bar.
 * When the session couldn't be read while the rest of the console could, it
 * says so in the avatar's place, and the menu reads it again.
 * Signing out drops what's queued and not saved, so it asks first when there's any.
 */
import { MeResponse } from '@ericminassian/platform-core';
import { Effect, Schema } from 'effect';
import { Command, Component, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { Menu, ToastProvider } from 'effect/ui/kit';
import { ApiFailure, failureMessage } from '#domain/errors';
import { ColorScheme } from '#domain/prefs';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { RetryReads } from '../queries/refresh.ts';
import { AppRoute } from '../routes.ts';
import { ReloadConsole } from '../ui/ErrorState.ts';
import { Icon, type IconName } from '../ui/Icon.ts';
import { MemberAvatar } from '../ui/members.ts';
import { Kbd, KeyValues } from '../ui/parts.ts';
import { ReviewDialog } from '../ui/Review.ts';
import { ConsoleKey, ConsoleMessage } from './ConsoleKey.ts';
import { queuedWords } from './queued.ts';
import { endSession } from './session.ts';
import { WorkKey } from './WorkKey.ts';

/** Ends the session, then loads the sign-in page afresh, so nothing of it stays in memory or in this tab. */
export class SignOut extends Command.Service<SignOut>()('console/session/SignOut', { error: ApiFailure }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { http, call } = yield* ConsoleClient;
      const router = yield* Router.Router;
      return () =>
        call(http.post('/auth/logout')).pipe(
          Effect.andThen(Effect.sync(() => endSession())),
          Effect.andThen(Effect.ignore(router.load(AppRoute.Login.href()))),
        );
    }),
  );
}

const AccountMenuMessage = UiSchema.TaggedEnum({
  RequestedOpenMenu: {},
  RequestedCloseMenu: {},
  PickedEntry: { value: Schema.String },
  ConfirmedSignOut: {},
  ClosedSignOut: {},
  SignedOut: {},
  FailedSignOut: { reason: Schema.String },
});

export const AccountMenuEvents = UiSchema.TaggedEnum({ RequestedHelp: {} });

const SCHEMES: ReadonlyArray<{
  readonly value: ColorScheme;
  readonly label: string;
  readonly icon: IconName;
}> = [
  { value: 'system', label: 'System', icon: 'monitor' },
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
];

const signOut = SignOut.make().pipe(
  Command.match({
    onSuccess: () => AccountMenuMessage.SignedOut(),
    onFailure: (failure) => AccountMenuMessage.FailedSignOut({ reason: failureMessage(failure) }),
  }),
);

export const AccountMenuNoDeps = Html.component({
  name: 'AccountMenu',
  props: Schema.Struct({
    /** Who's signed in; `null`: the session couldn't be read. */
    me: Schema.NullOr(MeResponse),
    look: Schema.Literals(['sidebar', 'rail', 'bar']),
    /** The session's answer was one this console can't read: Reload, not Retry, gets past it. */
    reload: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    /** Signing out is being asked about: it drops what's queued. */
    leaving: Schema.Boolean,
    /** Why that failed. */
    error: Schema.NullOr(Schema.String),
  }),
  message: AccountMenuMessage,
  events: AccountMenuEvents,
  reads: { prefs: ConsoleKey, work: { owner: WorkKey, optional: true } },
  restore: false,
}).make({
  init: () => ({ open: false, leaving: false, error: null }),
  update: {
    RequestedOpenMenu: ($) => $.evolve({ open: true }),
    RequestedCloseMenu: ($) => $.evolve({ open: false }),
    PickedEntry: ($, { value }) => {
      const closed = $.evolve({ open: false });
      if (value === 'help') return closed.emit(AccountMenuEvents.RequestedHelp());
      if (value === 'log-out')
        return queuedWords($.reads.work?.places ?? {}).length > 0
          ? closed.evolve({ leaving: true, error: null })
          : closed.run(signOut);
      if (value === 'retry') return closed.run(RetryReads.make());
      if (value === 'reload') return closed.run(ReloadConsole.make().pipe(Command.asNoop));
      const scheme = SCHEMES.find((s) => `scheme:${s.value}` === value)?.value;
      return scheme === undefined
        ? closed
        : closed.send(ConsoleKey, ConsoleMessage.ChangedPrefs({ prefs: { ...$.reads.prefs, scheme } }));
    },
    ConfirmedSignOut: ($) => $.evolve({ error: null }).run(signOut),
    ClosedSignOut: ($) => $.evolve({ leaving: false }),
    // The sign-in page is on its way.
    SignedOut: ($) => $.model,
    FailedSignOut: ($, { reason }) =>
      $.model.leaving
        ? $.evolve({ error: reason })
        : $.send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: { id: 'sign-out', title: 'Couldn’t sign out', description: reason, type: 'error' },
          }),
  },
  view: (h, model) => {
    const { me, look } = h.props;
    const scheme = h.reads.prefs.scheme;
    const recover =
      h.props.reload === true ? { value: 'reload', label: 'Reload' } : { value: 'retry', label: 'Retry' };
    const items = [
      ...(me === null ? [recover] : []),
      { value: 'help', label: 'Help' },
      ...SCHEMES.map((s) => ({ value: `scheme:${s.value}`, label: s.label, checked: s.value === scheme })),
      { value: 'log-out', label: 'Sign out' },
    ];
    const name = me?.github ?? 'Account';
    const role = me === null ? 'Couldn’t load' : me.role === 'admin' ? 'Platform admin' : 'Member';
    const said = me === null ? 'Couldn’t load your account' : `${name} · ${role}`;
    const avatar =
      me === null
        ? h.span
            .class('member-avatar')
            .attrs({ 'aria-hidden': 'true', 'data-tone': 'warn' })
            .children(Icon(h, 'triangle-exclamation-point', 's'))
        : MemberAvatar(h, me.github, { key: 'me' });
    const trigger = h.id('account');
    const queued = queuedWords(h.reads.work?.places ?? {});
    const signingOut = ReviewDialog(h, {
      key: 'sign-out',
      open: model.leaving,
      title: 'Sign out and discard queued changes',
      description: 'They’re queued in this tab and not saved.',
      confirmLabel: 'Discard and sign out',
      danger: true,
      running: h.isRunning(SignOut),
      error: model.error,
      returnTo: trigger,
      body: [KeyValues(h, queued)],
      onConfirm: AccountMenuMessage.ConfirmedSignOut(),
      onClose: AccountMenuMessage.ClosedSignOut(),
    });
    const account = Menu(h, {
      key: 'menu',
      props: {
        open: model.open,
        items,
        align: 'start',
        side: look === 'rail' ? 'right' : 'top',
        sideOffset: 6,
        collisionPadding: 8,
      },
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
              element: h.button.class(look === 'bar' ? 'bottom-item' : 'nav-account').attrs({
                type: 'button',
                id: trigger,
                'aria-label': me === null ? 'Account: couldn’t load' : `Account: ${me.github}`,
                title: look === 'rail' ? said : undefined,
              }),
            })
            .children(
              ...(look === 'bar'
                ? [Icon(h, 'user'), h.span.children('Account')]
                : [
                    avatar,
                    look === 'rail'
                      ? null
                      : h.span
                          .class('nav-account-who')
                          .attr('aria-hidden', 'true')
                          .children(h.span.children(name), h.span.children(role)),
                    look === 'rail' ? null : Icon(h, 'chevrons-up-down'),
                  ]),
            ),
          menu.positioner(h.div.class('menu-positioner')).children(
            menu.popup(h.div.class('pop account-pop')).children(
              h.div.class('menu-label').children(said),
              me === null
                ? menu
                    .item({ element: h.div.class('menu-item'), value: recover.value })
                    .children(Icon(h, 'refresh-cw'), recover.label)
                : null,
              menu
                .item({ element: h.div.class('menu-item'), value: 'help' })
                .children(
                  Icon(h, 'circle-question-mark'),
                  h.span.class('flex-1').children('Help'),
                  Kbd(h, '?'),
                ),
              menu.separator(h.div.class('menu-sep')),
              menu
                .radioGroup(h.div)
                .attr('aria-label', 'Theme')
                .children(
                  SCHEMES.map((s) =>
                    menu
                      .radioItem({ element: h.div.class('menu-item'), value: `scheme:${s.value}` })
                      .children(
                        Icon(h, s.icon),
                        h.span.class('flex-1').children(s.label),
                        menu
                          .radioItemIndicator({ element: h.span, value: `scheme:${s.value}` })
                          ?.children(Icon(h, 'check')),
                      ),
                  ),
                ),
              menu.separator(h.div.class('menu-sep')),
              menu
                .item({ element: h.div.class('menu-item'), value: 'log-out' })
                .children(Icon(h, 'log-out'), 'Sign out'),
            ),
          ),
        ),
    });
    return h.div.class('contents').children(account, signingOut);
  },
});

export const AccountMenu = AccountMenuNoDeps.pipe(Component.provide(SignOut.layer));
