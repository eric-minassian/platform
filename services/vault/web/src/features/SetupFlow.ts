/**
 * Setting up a vault, or resetting one (`replace`): a passkey whose PRF
 * wraps a new root key, then a recovery key the person saves and confirms,
 * then the save, after which this device holds the root key.
 *
 * A passkey without a PRF (some providers) can't wrap the key: the person
 * tries another, or continues with the recovery key alone. Between the
 * passkey and the save, the root key sits in the Model as a `Redacted`,
 * which keeps it out of history state and logs.
 */
import { newRecoveryKey } from '@ericminassian/platform-core/vault';
import { absurd, Effect, Redacted, Schema } from 'effect';
import { Command, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { CreationOptions, RegistrationResponse, VaultUser } from '../../../src/domain.ts';
import { Button, CardHead, Flash } from '../ui/parts.ts';
import { fromBase64url, toBase64url } from '../vault/bytes.ts';
import { Keys, type VaultProblem } from '../vault/Keys.ts';
import { MakeRecoveryKey, RecoveryKeyCard } from './RecoveryKeyCard.ts';

/** The passkey the vault will keep, with the root key its PRF wrapped. */
const MadePasskey = Schema.Struct({
  credential: RegistrationResponse,
  wrapped: Schema.String,
  root: Schema.Redacted(Schema.String),
});

const Step = UiSchema.TaggedEnum({
  Loading: {},
  /** The options to make the passkey with didn't load. */
  Unavailable: {},
  Passkey: { options: CreationOptions },
  /** Made, with a PRF that gives its output only when used: one more use finishes it. */
  PasskeyUse: { options: CreationOptions, credential: RegistrationResponse },
  NoPrf: { options: CreationOptions },
  Recovery: { passkey: Schema.NullOr(MadePasskey), recovery: Schema.Redacted(Schema.String) },
});

const SetupMessage = UiSchema.TaggedEnum({
  LoadedOptions: { options: CreationOptions },
  ClickedCreate: {},
  ClickedUse: {},
  MadePasskey: { passkey: MadePasskey, recovery: Schema.Redacted(Schema.String) },
  NeedsUse: { credential: RegistrationResponse },
  HasNoPrf: {},
  ClickedRecoveryOnly: {},
  MadeRecoveryKey: { recovery: Schema.Redacted(Schema.String) },
  ConfirmedRecovery: {},
  Saved: {},
  Failed: { problem: Schema.String },
  FailedOptions: { problem: Schema.String },
  ClickedStartOver: {},
});

type SetupMessage = typeof SetupMessage.Type;

export const SetupEvents = UiSchema.TaggedEnum({
  /** The vault is saved and this device holds its root key. */
  Saved: {},
});

const madeWith = (
  keys: Keys['Service'],
  credential: RegistrationResponse,
  prf: Uint8Array,
): Effect.Effect<SetupMessage> =>
  keys.newRoot(prf).pipe(
    Effect.map(({ root, wrapped }) =>
      SetupMessage.MadePasskey({
        passkey: { credential, wrapped, root: Redacted.make(toBase64url(root)) },
        recovery: Redacted.make(newRecoveryKey()),
      }),
    ),
  );

/** A passkey without a PRF is no use to the vault: its provider is told to drop it. */
const noPrf = (
  keys: Keys['Service'],
  rpId: string,
  credential: RegistrationResponse,
): Effect.Effect<SetupMessage> => keys.forget(rpId, credential.id).pipe(Effect.as(SetupMessage.HasNoPrf()));

const failed = (e: { readonly message: string }) => SetupMessage.Failed({ problem: e.message });

class LoadOptions extends Command.Service<LoadOptions>()('vault/setup/LoadOptions', {
  args: { reset: Schema.Boolean },
  success: SetupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) =>
        ({ reset }) =>
          keys.creationOptions(reset).pipe(
            Effect.match({
              onSuccess: (options) => SetupMessage.LoadedOptions({ options }),
              onFailure: (e) => SetupMessage.FailedOptions({ problem: e.message }),
            }),
          ),
    ),
  );
}

class CreatePasskey extends Command.Service<CreatePasskey>()('vault/setup/CreatePasskey', {
  args: { options: CreationOptions },
  success: SetupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) =>
        ({ options }) =>
          keys.makePasskey(options).pipe(
            Effect.flatMap((made): Effect.Effect<SetupMessage, VaultProblem> =>
              made.prf !== undefined
                ? madeWith(keys, made.credential, made.prf)
                : made.prfLater
                  ? Effect.succeed(SetupMessage.NeedsUse({ credential: made.credential }))
                  : noPrf(keys, options.rp.id, made.credential),
            ),
            Effect.catch((e) => Effect.succeed(failed(e))),
          ),
    ),
  );
}

class UsePasskey extends Command.Service<UsePasskey>()('vault/setup/UsePasskey', {
  args: { rpId: Schema.String, credential: RegistrationResponse },
  success: SetupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) =>
        ({ rpId, credential }) =>
          keys.passkeyPrf(rpId, credential.id).pipe(
            Effect.flatMap((prf) =>
              prf === undefined ? noPrf(keys, rpId, credential) : madeWith(keys, credential, prf),
            ),
            Effect.catch((e) => Effect.succeed(failed(e))),
          ),
    ),
  );
}

class SaveVault extends Command.Service<SaveVault>()('vault/setup/SaveVault', {
  args: {
    user: VaultUser,
    replace: Schema.Boolean,
    passkey: Schema.NullOr(MadePasskey),
    recovery: Schema.Redacted(Schema.String),
    forget: Schema.Array(Schema.String),
  },
  success: SetupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) =>
        ({ user, replace, passkey, recovery, forget }) =>
          keys
            .setup({
              user,
              replace,
              passkey: passkey && {
                credential: passkey.credential,
                wrapped: passkey.wrapped,
                root: fromBase64url(Redacted.value(passkey.root)),
              },
              recovery: Redacted.value(recovery),
              forget,
            })
            .pipe(Effect.match({ onSuccess: () => SetupMessage.Saved(), onFailure: failed })),
    ),
  );
}

export const SetupLive = [LoadOptions.layer, CreatePasskey.layer, UsePasskey.layer, SaveVault.layer] as const;

export const SetupFlow = Html.component({
  name: 'SetupFlow',
  props: Schema.Struct({
    user: VaultUser,
    /** A reset: the user's vault is replaced, and these passkeys (its current ones) are dropped. */
    replace: Schema.Boolean,
    forget: Schema.Array(Schema.String),
    /** The host of the app that asked for a key, when one did. */
    host: Schema.NullOr(Schema.String),
  }),
  model: Schema.Struct({ step: Step, error: Schema.NullOr(Schema.String) }),
  message: SetupMessage,
  events: SetupEvents,
}).make({
  init: ($) => $.set({ step: Step.Loading(), error: null }).run(LoadOptions.make({ reset: $.props.replace })),
  update: {
    LoadedOptions: ($, { options }) => $.evolve({ step: Step.Passkey({ options }), error: null }),
    FailedOptions: ($, { problem }) => $.evolve({ step: Step.Unavailable(), error: problem }),
    ClickedCreate: ($) => {
      const { step } = $.model;
      if (step._tag !== 'Passkey' && step._tag !== 'NoPrf') return $.model;
      return $.evolve({ error: null }).run(CreatePasskey.make({ options: step.options }));
    },
    NeedsUse: ($, { credential }) => {
      const { step } = $.model;
      if (step._tag !== 'Passkey' && step._tag !== 'NoPrf') return $.model;
      return $.evolve({ step: Step.PasskeyUse({ options: step.options, credential }) });
    },
    ClickedUse: ($) => {
      const { step } = $.model;
      if (step._tag !== 'PasskeyUse') return $.model;
      return $.evolve({ error: null }).run(
        UsePasskey.make({ rpId: step.options.rp.id, credential: step.credential }),
      );
    },
    MadePasskey: ($, { passkey, recovery }) =>
      $.evolve({ step: Step.Recovery({ passkey, recovery }), error: null }),
    HasNoPrf: ($) => {
      const { step } = $.model;
      if (step._tag !== 'Passkey' && step._tag !== 'PasskeyUse' && step._tag !== 'NoPrf') return $.model;
      return $.evolve({ step: Step.NoPrf({ options: step.options }) });
    },
    ClickedRecoveryOnly: ($) =>
      $.run(Command.map(MakeRecoveryKey.make(), (recovery) => SetupMessage.MadeRecoveryKey({ recovery }))),
    MadeRecoveryKey: ($, { recovery }) =>
      $.evolve({ step: Step.Recovery({ passkey: null, recovery }), error: null }),
    ConfirmedRecovery: ($) => {
      const { step } = $.model;
      if (step._tag !== 'Recovery') return $.model;
      return $.evolve({ error: null }).run(
        SaveVault.make({
          user: $.props.user,
          replace: $.props.replace,
          passkey: step.passkey,
          recovery: step.recovery,
          forget: $.props.forget,
        }),
      );
    },
    Saved: ($) => $.evolve({ step: Step.Loading() }).emit(SetupEvents.Saved()),
    Failed: ($, { problem }) => $.evolve({ error: problem }),
    ClickedStartOver: ($) =>
      $.set({ step: Step.Loading(), error: null }).run(LoadOptions.make({ reset: $.props.replace })),
  },
  view: (h, { step, error }) => {
    const { replace, user, host } = h.props;
    const title = replace ? 'Reset encryption' : 'Set up encryption';
    const failure = error === null ? null : Flash(h, { tone: 'bad', alert: true, children: [error] });
    const card = <C extends View.Children<SetupMessage>>(...children: C) =>
      h.section.class('panel card').children(...children);
    switch (step._tag) {
      case 'Loading':
        return card(
          CardHead(h, { icon: 'key', title, host }),
          h.p.class('t-secondary text-center').attrs({ role: 'status' }).children('Preparing…'),
        );
      case 'Unavailable':
        return card(
          CardHead(h, { icon: 'key', title, host }),
          failure,
          Button(h, { size: 'l' }).on('click', SetupMessage.ClickedStartOver()).children('Try again'),
        );
      case 'Passkey': {
        const busy = h.isRunning(CreatePasskey);
        return card(
          CardHead(h, {
            icon: 'key',
            title,
            host,
            lead: replace
              ? 'A new key replaces your vault’s key. Anything apps encrypted with the old one can’t be read again.'
              : 'Your vault keeps the key that encrypts your data in apps. A passkey unlocks it on your devices.',
          }),
          failure,
          h.div.class('actions').children(
            Button(h, { variant: 'primary', size: 'l', busy })
              .on('click', () => (busy ? undefined : SetupMessage.ClickedCreate()))
              .children(busy ? 'Creating passkey…' : 'Create passkey'),
          ),
        );
      }
      case 'PasskeyUse': {
        const busy = h.isRunning(UsePasskey);
        return card(
          CardHead(h, {
            icon: 'key',
            title,
            host,
            lead: 'Use the passkey you just created once more to finish.',
          }),
          failure,
          Button(h, { variant: 'primary', size: 'l', busy })
            .on('click', () => (busy ? undefined : SetupMessage.ClickedUse()))
            .children(busy ? 'Waiting for passkey…' : 'Use passkey'),
        );
      }
      case 'NoPrf': {
        const busy = h.isRunning(CreatePasskey);
        return card(
          CardHead(h, { icon: 'key', title, host }),
          Flash(h, {
            tone: 'warn',
            title: 'That passkey can’t unlock a vault',
            children: [
              'Its provider doesn’t support the extension the vault needs. Try a passkey saved in another password manager or on a security key, or continue with a recovery key alone.',
            ],
          }),
          failure,
          h.div.class('actions').children(
            Button(h, { variant: 'primary', size: 'l', busy })
              .on('click', () => (busy ? undefined : SetupMessage.ClickedCreate()))
              .children(busy ? 'Creating passkey…' : 'Try another passkey'),
            Button(h, { size: 'l', disabled: busy })
              .on('click', () => (busy ? undefined : SetupMessage.ClickedRecoveryOnly()))
              .children('Continue with a recovery key only'),
          ),
        );
      }
      case 'Recovery':
        return card(
          CardHead(h, {
            icon: 'shield',
            title: 'Save your recovery key',
            host,
            lead:
              step.passkey === null
                ? 'It’s the only way to open your vault. The vault can’t show it again.'
                : 'If you lose your passkeys, it’s the only way to open your vault. The vault can’t show it again.',
          }),
          RecoveryKeyCard(h, {
            key: 'recovery',
            props: {
              recovery: step.recovery,
              account: user.email ?? user.id,
              action: replace ? 'Reset encryption' : 'Finish setup',
              busy: h.isRunning(SaveVault),
              error,
            },
            onEmit: { Confirmed: () => SetupMessage.ConfirmedRecovery() },
          }),
          error === null || h.isRunning(SaveVault)
            ? null
            : Button(h, { variant: 'link' })
                .on('click', SetupMessage.ClickedStartOver())
                .children('Start over'),
        );
      default:
        return absurd<never>(step);
    }
  },
});
