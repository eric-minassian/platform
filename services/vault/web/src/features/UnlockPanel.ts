/**
 * Opening a vault on this device: with any of its passkeys (no sign-in
 * needed: the passkey says whose vault it is), or with the recovery key,
 * which needs the vault's own session as that user. Once open, this device
 * holds the root key and the panel says so.
 *
 * The passkey request's options load ahead, so pressing the button reaches
 * the browser's passkey prompt within that press (Safari requires it).
 */
import { Effect, Redacted, Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { RequestOptions, VaultUser } from '../../../src/domain.ts';
import { Button, Flash, ServerLink, signInHref } from '../ui/parts.ts';
import { Keys } from '../vault/Keys.ts';

const UnlockMessage = UiSchema.TaggedEnum({
  LoadedOptions: { options: RequestOptions },
  ClickedPasskey: {},
  ClickedRecoveryMode: {},
  ClickedPasskeyMode: {},
  EditedRecovery: { value: Schema.Redacted(Schema.String) },
  SubmittedRecovery: {},
  Opened: { user: VaultUser },
  OpenedOther: { user: VaultUser },
  Failed: { problem: Schema.String },
  FailedOptions: { problem: Schema.String },
});

export const UnlockEvents = UiSchema.TaggedEnum({
  /** This device holds `user`'s root key now. */
  Unlocked: { user: VaultUser },
  /** A passkey opened another user's vault: its key wasn't kept. */
  OpenedOther: { user: VaultUser },
});

class LoadOptions extends Command.Service<LoadOptions>()('vault/unlock/LoadOptions', {
  success: UnlockMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) => () =>
        keys.unlockOptions.pipe(
          Effect.match({
            onSuccess: (options) => UnlockMessage.LoadedOptions({ options }),
            onFailure: (e) => UnlockMessage.FailedOptions({ problem: e.message }),
          }),
        ),
    ),
  );
}

class WithPasskey extends Command.Service<WithPasskey>()('vault/unlock/WithPasskey', {
  args: { options: RequestOptions, expected: Schema.String },
  success: UnlockMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) =>
        ({ options, expected }) =>
          keys.unlockWithPasskey(options, expected).pipe(
            Effect.match({
              onSuccess: (opened) =>
                opened._tag === 'Opened'
                  ? UnlockMessage.Opened({ user: opened.user })
                  : UnlockMessage.OpenedOther({ user: opened.user }),
              onFailure: (e) => UnlockMessage.Failed({ problem: e.message }),
            }),
          ),
    ),
  );
}

class WithRecovery extends Command.Service<WithRecovery>()('vault/unlock/WithRecovery', {
  args: { user: VaultUser, recovery: Schema.Redacted(Schema.String) },
  success: UnlockMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) =>
        ({ user, recovery }) =>
          keys.unlockWithRecovery(user, Redacted.value(recovery)).pipe(
            Effect.match({
              onSuccess: () => UnlockMessage.Opened({ user }),
              onFailure: (e) => UnlockMessage.Failed({ problem: e.message }),
            }),
          ),
    ),
  );
}

export const UnlockLive = [LoadOptions.layer, WithPasskey.layer, WithRecovery.layer] as const;

export const UnlockPanel = Html.component({
  name: 'UnlockPanel',
  props: Schema.Struct({
    /** The user whose vault the page needs open. */
    expected: Schema.String,
    /** Who the vault's session is, if anyone: the recovery key needs it to be `expected`. */
    session: Schema.NullOr(VaultUser),
    /** The vault page to come back to after signing in, with the recovery form open. */
    back: Schema.String,
    /** Start on the recovery key. */
    recovery: Schema.Boolean,
  }),
  model: Schema.Struct({
    /** Passkey request options, loaded ahead of the press. Each is good once. */
    options: Schema.NullOr(RequestOptions),
    mode: Schema.Literals(['passkey', 'recovery']),
    recovery: Schema.Redacted(Schema.String),
    error: Schema.NullOr(Schema.String),
    /** Whose vault the last passkey opened, when it wasn't `expected`'s. */
    other: Schema.NullOr(VaultUser),
  }),
  message: UnlockMessage,
  events: UnlockEvents,
}).make({
  init: ($) =>
    $.set({
      options: null,
      mode: $.props.recovery ? 'recovery' : 'passkey',
      recovery: Redacted.make(''),
      error: null,
      other: null,
    }).run(LoadOptions.make()),
  update: {
    // What the last try said stays: new options load after every failed one.
    LoadedOptions: ($, { options }) => $.evolve({ options }),
    FailedOptions: ($, { problem }) => $.evolve({ error: problem }),
    ClickedPasskey: ($) => {
      const { options } = $.model;
      // Options that failed to load: this press loads them again.
      if (options === null) return $.evolve({ error: null }).run(LoadOptions.make());
      // Spent once used: the next press gets new ones.
      return $.evolve({ options: null, error: null, other: null }).run(
        WithPasskey.make({ options, expected: $.props.expected }),
      );
    },
    ClickedRecoveryMode: ($) => $.evolve({ mode: 'recovery', error: null }),
    ClickedPasskeyMode: ($) => $.evolve({ mode: 'passkey', error: null }),
    EditedRecovery: ($, { value }) => $.evolve({ recovery: value }),
    SubmittedRecovery: ($) => {
      const { session, expected } = $.props;
      if (session === null || session.id !== expected || Redacted.value($.model.recovery).trim() === '')
        return $.model;
      return $.evolve({ error: null }).run(WithRecovery.make({ user: session, recovery: $.model.recovery }));
    },
    Opened: ($, { user }) => $.evolve({ recovery: Redacted.make('') }).emit(UnlockEvents.Unlocked({ user })),
    OpenedOther: ($, { user }) =>
      $.evolve({ other: user }).run(LoadOptions.make()).emit(UnlockEvents.OpenedOther({ user })),
    Failed: ($, { problem }) => {
      const next = $.evolve({ error: problem });
      return $.model.options === null ? next.run(LoadOptions.make()) : next;
    },
  },
  view: (h, model) => {
    const { session, expected, back } = h.props;
    const failure =
      model.error === null ? null : Flash(h, { tone: 'bad', alert: true, children: [model.error] });
    if (model.mode === 'passkey') {
      const busy = h.isRunning(WithPasskey);
      const loading = h.isRunning(LoadOptions);
      return h.div.class('grid gap-4').children(
        model.other === null
          ? null
          : Flash(h, {
              tone: 'warn',
              alert: true,
              title: 'That passkey opens another account’s vault',
              children: [
                `It belongs to ${model.other.email ?? 'another account'}. Use a passkey for this account.`,
              ],
            }),
        failure,
        h.div.class('actions').children(
          Button(h, { variant: 'primary', size: 'l', icon: 'key', busy, disabled: loading })
            .on('click', () => (busy || loading ? undefined : UnlockMessage.ClickedPasskey()))
            .children(busy ? 'Waiting for passkey…' : 'Unlock with passkey'),
          Button(h, { variant: 'link' })
            .on('click', UnlockMessage.ClickedRecoveryMode())
            .children('Use recovery key instead'),
        ),
      );
    }
    const usePasskey = Button(h, { variant: 'link' })
      .on('click', UnlockMessage.ClickedPasskeyMode())
      .children('Use a passkey instead');
    if (session === null || session.id !== expected) {
      return h.div
        .class('grid gap-4')
        .children(
          h.p
            .class('t-secondary text-pretty')
            .children(
              session === null
                ? 'Sign in to the vault with the account this key belongs to, then enter your recovery key.'
                : `You’re signed in to the vault as ${session.email ?? 'another account'}. Sign in with the account this key belongs to.`,
            ),
          h.div
            .class('actions')
            .children(
              ServerLink(h, signInHref(back, session !== null), 'primary').children('Sign in'),
              usePasskey,
            ),
        );
    }
    const busy = h.isRunning(WithRecovery);
    const fieldId = h.id('recovery');
    return h.form
      .class('grid gap-4')
      .attrs({ novalidate: '' })
      .on('submit', () => (busy ? undefined : UnlockMessage.SubmittedRecovery()))
      .children(
        h.div.class('field').children(
          h.label.class('field-label').attr('for', fieldId).children('Recovery key'),
          h.input
            .id(fieldId)
            .class('ctl mono')
            .attrs({
              autocomplete: 'off',
              spellcheck: 'false',
              autocapitalize: 'characters',
              'aria-invalid': model.error === null ? undefined : 'true',
            })
            .disabled(busy)
            .value(Redacted.value(model.recovery))
            .on('input', ({ value }) => UnlockMessage.EditedRecovery({ value: Redacted.make(value) })),
        ),
        failure,
        h.div
          .class('actions')
          .children(
            Button(h, { variant: 'primary', size: 'l', type: 'submit', busy }).children(
              busy ? 'Unlocking…' : 'Unlock',
            ),
            usePasskey,
          ),
      );
  },
});
