/**
 * `/unlock`: an app's request for its key. The page decides which app the
 * key is for from the return URL alone (core `vaultTarget`, with the
 * platform's domain and hosts built in), then answers with that app stage's
 * key wrapped to the app's one-time public key, in the return URL's fragment.
 *
 * A device that holds the user's root key answers at once. Otherwise the
 * person unlocks with a passkey or the recovery key, or, without a vault,
 * signs in to the vault and sets one up. "Back to <app>" returns without a
 * key (`cancelled`, or `other-user` after a passkey opened another account's
 * vault). A request the vault can't answer safely shows why and goes nowhere.
 */
import { HandoffRequest, vaultTarget } from '@ericminassian/platform-core/vault';
import { absurd, Effect, Schema } from 'effect';
import { Command, Head, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { domain, hosts } from 'virtual:platform';
import { Me, VaultUser } from '../../../src/domain.ts';
import { SetupFlow } from '../features/SetupFlow.ts';
import { UnlockPanel } from '../features/UnlockPanel.ts';
import type { UnlockRoute } from '../routes.ts';
import { UnlockRoute as UnlockRouteSchema } from '../routes.ts';
import { Button, CardHead, Flash, Page, ServerLink, signInHref } from '../ui/parts.ts';
import { Handoff, Keys, leaveUrl, type VaultProblem } from '../vault/Keys.ts';

/** A state the app made: base64url, so it reads back from `<code>.<state>` and the answer unchanged. */
const STATE = /^[A-Za-z0-9_-]{8,128}$/;

type Checked =
  | { readonly _tag: 'Valid'; readonly handoff: Handoff }
  | { readonly _tag: 'Invalid'; readonly reason: string };

/** The request in the URL, checked before anything is asked of anyone. */
export function checkRequest(search: UnlockRoute['search']): Checked {
  const request = Schema.decodeUnknownOption(HandoffRequest)(search);
  if (request._tag === 'None') return { _tag: 'Invalid', reason: 'The link is incomplete.' };
  const { to, key, user, state } = request.value;
  if (!STATE.test(state) || user.length === 0 || user.length > 128)
    return { _tag: 'Invalid', reason: 'The link is malformed.' };
  const target = vaultTarget(to, { domain, hosts });
  if ('error' in target)
    return {
      _tag: 'Invalid',
      reason: URL.canParse(to)
        ? `It would send your key to ${new URL(to).host}: ${target.error}.`
        : 'Its return address isn’t a URL.',
    };
  return { _tag: 'Valid', handoff: { to, key, user, state, target } };
}

/** The vault page as the URL has it, to come back to after signing in. */
const backTo = (search: UnlockRoute['search'], recovery: boolean) => {
  const query = new URLSearchParams();
  for (const name of ['to', 'key', 'user', 'state'] as const) {
    const value = search[name];
    if (value !== undefined) query.set(name, value);
  }
  if (recovery) query.set('recovery', '1');
  return `/unlock?${query.toString()}`;
};

const Phase = UiSchema.TaggedEnum({
  Checking: {},
  Invalid: { reason: Schema.String },
  /** The lookup failed: the person can try again. */
  Unavailable: { problem: Schema.String },
  Unlock: { session: Schema.NullOr(VaultUser) },
  /** No vault yet, and the vault's session isn't the user's: setting one up starts with signing in. */
  SignIn: { session: Schema.NullOr(VaultUser) },
  Setup: { user: VaultUser },
  Leaving: {},
});

const UnlockPageMessage = UiSchema.TaggedEnum({
  Checked: { exists: Schema.Boolean, me: Me },
  Unavailable: { problem: Schema.String },
  Left: {},
  Unlocked: {},
  OpenedOther: {},
  SetUp: {},
  ClickedBack: {},
  ClickedRetry: {},
});

type UnlockPageMessage = typeof UnlockPageMessage.Type;

const go = (url: string) => Effect.sync(() => window.location.replace(url));

/** A device that holds the key answers at once; otherwise, whether the user has a vault, and who's signed in here. */
class Start extends Command.Service<Start>()('vault/handoff/Start', {
  args: { handoff: Handoff },
  success: UnlockPageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) =>
        ({ handoff }) =>
          keys.held(handoff.user).pipe(
            Effect.flatMap((held): Effect.Effect<UnlockPageMessage, VaultProblem> =>
              held
                ? keys.answer(handoff).pipe(Effect.flatMap(go), Effect.as(UnlockPageMessage.Left()))
                : Effect.all({ exists: keys.exists(handoff.user), me: keys.me }, { concurrency: 2 }).pipe(
                    Effect.map(UnlockPageMessage.Checked),
                  ),
            ),
            Effect.catch((e) => Effect.succeed(UnlockPageMessage.Unavailable({ problem: e.message }))),
          ),
    ),
  );
}

class Answer extends Command.Service<Answer>()('vault/handoff/Answer', {
  args: { handoff: Handoff },
  success: UnlockPageMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) =>
        ({ handoff }) =>
          keys.answer(handoff).pipe(
            Effect.flatMap(go),
            Effect.match({
              onSuccess: () => UnlockPageMessage.Left(),
              onFailure: (e) => UnlockPageMessage.Unavailable({ problem: e.message }),
            }),
          ),
    ),
  );
}

const Leave = Command.make(
  'vault/handoff/Leave',
  { args: { to: Schema.String, state: Schema.String, code: Schema.Literals(['cancelled', 'other-user']) } },
  ({ to, state, code }) => go(leaveUrl({ to, state }, code)).pipe(Effect.as(UnlockPageMessage.Left())),
);

export const UnlockPageLive = [Start.layer, Answer.layer] as const;

export const UnlockPage = Html.component({
  name: 'UnlockPage',
  props: Schema.Struct({ route: UnlockRouteSchema }),
  model: Schema.Struct({
    phase: Phase,
    /** The last passkey opened another account's vault: going back says so. */
    other: Schema.Boolean,
  }),
  message: UnlockPageMessage,
}).make({
  init: ($) => {
    const checked = checkRequest($.props.route.search);
    return checked._tag === 'Invalid'
      ? $.set({ phase: Phase.Invalid({ reason: checked.reason }), other: false })
      : $.set({ phase: Phase.Checking(), other: false }).run(Start.make({ handoff: checked.handoff }));
  },
  update: ($, message) => {
    const checked = checkRequest($.props.route.search);
    if (checked._tag === 'Invalid') return $.model;
    const { handoff } = checked;
    switch (message._tag) {
      case 'Checked': {
        const { exists, me } = message;
        if (exists) return $.evolve({ phase: Phase.Unlock({ session: me.user }) });
        if (me.user?.id === handoff.user) return $.evolve({ phase: Phase.Setup({ user: me.user }) });
        return $.evolve({ phase: Phase.SignIn({ session: me.user }) });
      }
      case 'Unavailable':
        return $.evolve({ phase: Phase.Unavailable({ problem: message.problem }) });
      case 'ClickedRetry':
        return $.evolve({ phase: Phase.Checking() }).run(Start.make({ handoff }));
      case 'Unlocked':
      case 'SetUp':
        return $.evolve({ phase: Phase.Leaving() }).run(Answer.make({ handoff }));
      case 'OpenedOther':
        return $.evolve({ other: true });
      case 'ClickedBack':
        return $.evolve({ phase: Phase.Leaving() }).run(
          Leave.make({
            to: handoff.to,
            state: handoff.state,
            code: $.model.other ? 'other-user' : 'cancelled',
          }),
        );
      case 'Left':
        return $.model;
      default:
        return absurd<never>(message);
    }
  },
  head: () => [Head.title('Unlock')],
  view: (h, { phase }) => {
    const { search } = h.props.route;
    const checked = checkRequest(search);
    if (checked._tag === 'Invalid' || phase._tag === 'Invalid') {
      const reason =
        phase._tag === 'Invalid' ? phase.reason : checked._tag === 'Invalid' ? checked.reason : '';
      return Page(h, [
        h.section
          .class('panel card')
          .children(
            CardHead(h, { icon: 'warn', title: 'This link can’t be used' }),
            Flash(h, { tone: 'bad', children: [reason] }),
            h.p.class('t-secondary text-pretty').children('Go back to the app and try again.'),
          ),
      ]);
    }
    const { app, origin } = checked.handoff.target;
    const host = new URL(origin).host;
    const back = Button(h, { variant: 'link', icon: 'back' })
      .on('click', () => (phase._tag === 'Leaving' ? undefined : UnlockPageMessage.ClickedBack()))
      .children(`Back to ${app}`);
    const head = (title: string, lead?: string) => CardHead(h, { icon: 'lock', title, lead, host });
    switch (phase._tag) {
      case 'Checking':
      case 'Leaving':
        return Page(h, [
          h.section
            .class('panel card')
            .attrs({ 'aria-busy': 'true' })
            .children(
              head(`Unlock ${app}`),
              h.p
                .class('t-secondary text-center')
                .attrs({ role: 'status' })
                .children(phase._tag === 'Leaving' ? `Returning to ${app}…` : 'Checking this device…'),
            ),
        ]);
      case 'Unavailable':
        return Page(h, [
          h.section
            .class('panel card')
            .children(
              head(`Unlock ${app}`),
              Flash(h, { tone: 'bad', alert: true, children: [phase.problem] }),
              Button(h, { size: 'l' }).on('click', UnlockPageMessage.ClickedRetry()).children('Try again'),
            ),
          h.div.class('note').children(back),
        ]);
      case 'Unlock':
        return Page(h, [
          h.section.class('panel card').children(
            head(
              `Unlock ${app}`,
              `${app} encrypts your data with a key from your vault. Unlock the vault on this device to continue.`,
            ),
            UnlockPanel(h, {
              key: 'unlock',
              props: {
                expected: checked.handoff.user,
                session: phase.session,
                back: backTo(search, true),
                recovery: search.recovery === '1',
              },
              onEmit: {
                Unlocked: () => UnlockPageMessage.Unlocked(),
                OpenedOther: () => UnlockPageMessage.OpenedOther(),
              },
            }),
          ),
          h.div.class('note').children(back),
        ]);
      case 'SignIn':
        return Page(h, [
          h.section.class('panel card').children(
            head(
              'Set up encryption',
              `${app} encrypts your data with a key from your vault. Sign in to the vault to set it up.`,
            ),
            phase.session === null
              ? null
              : Flash(h, {
                  tone: 'warn',
                  children: [
                    `You’re signed in to the vault as ${phase.session.email ?? 'another account'}, not the account ${app} is using.`,
                  ],
                }),
            ServerLink(h, signInHref(backTo(search, false), phase.session !== null), 'primary').children(
              'Sign in',
            ),
          ),
          h.div.class('note').children(back),
        ]);
      case 'Setup':
        return Page(h, [
          SetupFlow(h, {
            key: 'setup',
            props: { user: phase.user, replace: false, forget: [], host },
            onEmit: { Saved: () => UnlockPageMessage.SetUp() },
          }),
          h.div.class('note').children(back),
        ]);
      default:
        return absurd<never>(phase);
    }
  },
});
