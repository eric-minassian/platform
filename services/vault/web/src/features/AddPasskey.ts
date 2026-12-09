/**
 * Adding a passkey to a vault this device holds the key of: made here, its
 * PRF wraps the root key, and the vault keeps it with the write's proof.
 * A passkey that gives its PRF output only when used takes one more press.
 */
import { Effect, Schema } from 'effect';
import { Command, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { CreationOptions, RegistrationResponse } from '../../../src/domain.ts';
import { Button, Flash } from '../ui/parts.ts';
import { Keys, type VaultProblem } from '../vault/Keys.ts';

const AddMessage = UiSchema.TaggedEnum({
  LoadedOptions: { options: CreationOptions },
  ClickedCreate: {},
  ClickedUse: {},
  ClickedCancel: {},
  NeedsUse: { credential: RegistrationResponse },
  Added: {},
  Failed: { problem: Schema.String },
});

type AddMessage = typeof AddMessage.Type;

export const AddPasskeyEvents = UiSchema.TaggedEnum({ Added: {}, Cancelled: {} });

const NO_PRF =
  'That passkey can’t unlock a vault: its provider doesn’t support the extension the vault needs. Try one saved in another password manager or on a security key.';

const failed = (e: { readonly message: string }) => AddMessage.Failed({ problem: e.message });

class LoadOptions extends Command.Service<LoadOptions>()('vault/add/LoadOptions', { success: AddMessage }) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) => () =>
        keys.creationOptions(false).pipe(
          Effect.match({
            onSuccess: (options) => AddMessage.LoadedOptions({ options }),
            onFailure: failed,
          }),
        ),
    ),
  );
}

class Create extends Command.Service<Create>()('vault/add/Create', {
  args: { user: Schema.String, options: CreationOptions },
  success: AddMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) =>
        ({ user, options }) =>
          keys.makePasskey(options).pipe(
            Effect.flatMap((made): Effect.Effect<AddMessage, VaultProblem> => {
              if (made.prf !== undefined)
                return keys.addPasskey(user, made.credential, made.prf).pipe(Effect.as(AddMessage.Added()));
              if (made.prfLater) return Effect.succeed(AddMessage.NeedsUse({ credential: made.credential }));
              return keys
                .forget(options.rp.id, made.credential.id)
                .pipe(Effect.as(AddMessage.Failed({ problem: NO_PRF })));
            }),
            Effect.catch((e) => Effect.succeed(failed(e))),
          ),
    ),
  );
}

class Use extends Command.Service<Use>()('vault/add/Use', {
  args: { user: Schema.String, rpId: Schema.String, credential: RegistrationResponse },
  success: AddMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Keys,
      (keys) =>
        ({ user, rpId, credential }) =>
          keys.passkeyPrf(rpId, credential.id).pipe(
            Effect.flatMap((prf): Effect.Effect<AddMessage, VaultProblem> =>
              prf === undefined
                ? keys.forget(rpId, credential.id).pipe(Effect.as(AddMessage.Failed({ problem: NO_PRF })))
                : keys.addPasskey(user, credential, prf).pipe(Effect.as(AddMessage.Added())),
            ),
            Effect.catch((e) => Effect.succeed(failed(e))),
          ),
    ),
  );
}

export const AddPasskeyLive = [LoadOptions.layer, Create.layer, Use.layer] as const;

export const AddPasskey = Html.component({
  name: 'AddPasskey',
  props: Schema.Struct({ user: Schema.String }),
  model: Schema.Struct({
    /** Good once: a failed add loads new ones. */
    options: Schema.NullOr(CreationOptions),
    /** Made, waiting for one use to give its PRF output. */
    made: Schema.NullOr(RegistrationResponse),
    error: Schema.NullOr(Schema.String),
  }),
  message: AddMessage,
  events: AddPasskeyEvents,
}).make({
  init: ($) => $.set({ options: null, made: null, error: null }).run(LoadOptions.make()),
  update: {
    LoadedOptions: ($, { options }) => $.evolve({ options }),
    ClickedCreate: ($) => {
      const { options } = $.model;
      if (options === null) return $.evolve({ error: null }).run(LoadOptions.make());
      return $.evolve({ error: null }).run(Create.make({ user: $.props.user, options }));
    },
    NeedsUse: ($, { credential }) => $.evolve({ made: credential }),
    ClickedUse: ($) => {
      const { options, made } = $.model;
      if (options === null || made === null) return $.model;
      return $.evolve({ error: null }).run(
        Use.make({ user: $.props.user, rpId: options.rp.id, credential: made }),
      );
    },
    ClickedCancel: ($) => $.emit(AddPasskeyEvents.Cancelled()),
    Added: ($) => $.emit(AddPasskeyEvents.Added()),
    // The options may be spent: the next try starts with new ones.
    Failed: ($, { problem }) =>
      $.evolve({ error: problem, made: null, options: null }).run(LoadOptions.make()),
  },
  view: (h, model) => {
    const busy = h.isRunning(Create) || h.isRunning(Use);
    const loading = h.isRunning(LoadOptions);
    const using = model.made !== null;
    return h.div
      .class('grid gap-3 rounded-[var(--radius-control)] border border-[var(--divider)] p-4')
      .children(
        h.p
          .class('t-secondary text-pretty')
          .children(
            using
              ? 'Use the passkey you just created once more to finish adding it.'
              : 'Create a passkey on this device, or in a password manager that syncs it to your others.',
          ),
        model.error === null ? null : Flash(h, { tone: 'bad', alert: true, children: [model.error] }),
        h.div.class('flex flex-wrap gap-2').children(
          Button(h, { variant: 'primary', busy, disabled: loading })
            .on('click', () =>
              busy || loading ? undefined : using ? AddMessage.ClickedUse() : AddMessage.ClickedCreate(),
            )
            .children(busy ? 'Waiting for passkey…' : using ? 'Use passkey' : 'Create passkey'),
          Button(h, { disabled: busy })
            .on('click', () => (busy ? undefined : AddMessage.ClickedCancel()))
            .children('Cancel'),
        ),
      );
  },
});
