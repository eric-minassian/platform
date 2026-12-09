/**
 * What the vault's pages do with keys, each step as one Effect over the API,
 * this device's store and the browser's passkeys. A root key exists in the
 * page only inside these steps, on this device (`Device`), or, during setup,
 * in the flow's state between making the passkey and saving.
 *
 * Every failure arrives as `VaultProblem`, in words for the page.
 */
import {
  answerHandoff,
  type HandoffErrorCode,
  handoffReturnUrl,
  newRootKey,
  parseRecoveryKey,
  proofHash,
  unwrapRoot,
  wrapRoot,
  writeProof,
} from '@ericminassian/platform-core/vault';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { HttpApiClient } from 'effect/http-api';
import { Api } from '../../../src/api.ts';
import type {
  CreationOptions,
  Me,
  RegistrationResponse,
  RequestOptions,
  VaultUser,
} from '../../../src/domain.ts';
import { Device } from './Device.ts';
import { localRequest, Passkeys } from './Passkeys.ts';
import { problemOf } from './problems.ts';

export class VaultProblem extends Schema.TaggedError<VaultProblem, { readonly brand: unique symbol }>()(
  'VaultProblem',
  {
    message: Schema.String,
  },
) {}

const problem = (error: unknown) => new VaultProblem({ message: problemOf(error) });

/** A handoff request the page has checked: the app stage `to` belongs to (core `vaultTarget`). */
export const Handoff = Schema.Struct({
  to: Schema.String,
  key: Schema.String,
  user: Schema.String,
  state: Schema.String,
  target: Schema.Struct({ origin: Schema.String, app: Schema.String, stage: Schema.String }),
});
export type Handoff = typeof Handoff.Type;

/** Whose vault a passkey opened: the one asked for, or another user's (whose key the device doesn't keep). */
export type Opened =
  | { readonly _tag: 'Opened'; readonly user: VaultUser }
  | { readonly _tag: 'OtherUser'; readonly user: VaultUser };

/** A passkey just made, before the vault keeps it. */
export interface MadePasskey {
  readonly credential: RegistrationResponse;
  /** Its PRF's output, when the authenticator gave it at creation. */
  readonly prf: Uint8Array | undefined;
  /** It has a PRF but gives the output only when used: one more `passkeyPrf` reads it. */
  readonly prfLater: boolean;
}

export interface SetupInput {
  readonly user: VaultUser;
  /** A reset: the user's vault is replaced. */
  readonly replace: boolean;
  /** The passkey made for it and the root key wrapped under its PRF, or none (recovery key alone). */
  readonly passkey: {
    readonly credential: RegistrationResponse;
    readonly wrapped: string;
    readonly root: Uint8Array;
  } | null;
  readonly recovery: string;
  /** The passkeys a reset drops, for their providers to forget. */
  readonly forget: ReadonlyArray<string>;
}

/**
 * Where a handoff the vault didn't complete returns to: the platform's return
 * page on the app's origin (core `handoffReturnUrl`), which goes on to `to`.
 */
export const leaveUrl = (handoff: Pick<Handoff, 'to' | 'state'>, code: HandoffErrorCode) =>
  handoffReturnUrl(handoff.to, { error: code, state: handoff.state });

export class Keys extends Context.Service<
  Keys,
  {
    /** The session's user and their vault. */
    readonly me: Effect.Effect<Me, VaultProblem>;
    /** Whether `user` has a vault. */
    exists(user: string): Effect.Effect<boolean, VaultProblem>;
    /** Whether this device holds `user`'s root key. */
    held(user: string): Effect.Effect<boolean>;
    readonly unlockOptions: Effect.Effect<RequestOptions, VaultProblem>;
    /** Options to make a passkey; `reset` doesn't exclude the vault's current ones. */
    creationOptions(reset: boolean): Effect.Effect<CreationOptions, VaultProblem>;

    /**
     * Opens a vault with any of its passkeys: the device keeps its root key
     * when it's `expected`'s, the user the page asked for.
     */
    unlockWithPasskey(options: RequestOptions, expected: string): Effect.Effect<Opened, VaultProblem>;
    /** Opens the session user's vault with their recovery key; the device keeps its root key. */
    unlockWithRecovery(user: VaultUser, recovery: string): Effect.Effect<void, VaultProblem>;
    /**
     * The return URL with the handoff's answer (the app key, from the root
     * key this device holds, wrapped to the app's one-time key), on the
     * platform's return page. An app key that won't import comes back as a
     * `refused` return.
     */
    answer(handoff: Handoff): Effect.Effect<string, VaultProblem>;

    /** A new passkey for the vault, with its PRF's output when it gives it at once. */
    makePasskey(options: CreationOptions): Effect.Effect<MadePasskey, VaultProblem>;
    /** A passkey's PRF output, by using it; undefined when it has none. */
    passkeyPrf(rpId: string, credentialId: string): Effect.Effect<Uint8Array | undefined, VaultProblem>;
    /** A new root key, wrapped under a new passkey's PRF output. */
    newRoot(prf: Uint8Array): Effect.Effect<{ readonly root: Uint8Array; readonly wrapped: string }>;
    /** Tells a passkey's provider the vault doesn't have it (made, then not kept). */
    forget(rpId: string, credentialId: string): Effect.Effect<void>;

    /** Saves a new vault (or replaces it), and the device keeps its root key. */
    setup(input: SetupInput): Effect.Effect<void, VaultProblem>;
    /** Adds a passkey to the vault whose root key the device holds. */
    addPasskey(
      user: string,
      credential: RegistrationResponse,
      prf: Uint8Array,
    ): Effect.Effect<void, VaultProblem>;
    removePasskey(user: string, credentialId: string): Effect.Effect<void, VaultProblem>;
    /** Replaces the recovery key of the vault whose root key the device holds. */
    replaceRecovery(user: string, recovery: string): Effect.Effect<void, VaultProblem>;
    /** Forgets every root key the device holds. */
    readonly lock: Effect.Effect<void, VaultProblem>;
  }
>()('vault/Keys') {
  static readonly layer = Layer.effect(
    Keys,
    Effect.gen(function* () {
      // Same origin: requests carry the vault's own session cookie and nothing else's.
      const api = yield* HttpApiClient.make(Api, { baseUrl: window.location.origin });
      const device = yield* Device;
      const passkeys = yield* Passkeys;

      const rootOf = (user: string) =>
        device.read(user).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(new VaultProblem({ message: 'This device is locked. Unlock your vault first.' })),
              onSome: Effect.succeed,
            }),
          ),
        );

      const recoveryBytes = (recovery: string) => {
        const bytes = parseRecoveryKey(recovery);
        return bytes === undefined
          ? Effect.fail(
              new VaultProblem({ message: 'A recovery key is 32 letters and digits, in groups of four.' }),
            )
          : Effect.succeed(bytes);
      };

      return Keys.of({
        me: api.me().pipe(Effect.mapError(problem)),
        exists: (user) =>
          api.exists({ params: { user } }).pipe(
            Effect.map((r) => r.exists),
            Effect.mapError(problem),
          ),
        held: (user) => device.read(user).pipe(Effect.map(Option.isSome)),
        unlockOptions: api.unlock.options().pipe(Effect.mapError(problem)),
        creationOptions: (reset) =>
          api.account.passkeyOptions({ payload: { reset } }).pipe(Effect.mapError(problem)),

        unlockWithPasskey: Effect.fnUntraced(function* (options, expected) {
          const asserted = yield* passkeys.get(options);
          const opened = yield* api.unlock.unlock({ payload: { credential: asserted.response } });
          if (opened.user.id !== expected) return { _tag: 'OtherUser', user: opened.user } as const;
          if (asserted.prf === undefined)
            return yield* new VaultProblem({
              message: 'This browser didn’t let that passkey unlock the vault. Try your recovery key.',
            });
          const root = yield* unwrapRoot(opened.wrapped, asserted.prf, 'passkey');
          yield* device.keep(opened.user, root);
          return { _tag: 'Opened', user: opened.user } as const;
        }, Effect.mapError(problem)),

        unlockWithRecovery: Effect.fnUntraced(
          function* (user, recovery) {
            const bytes = yield* recoveryBytes(recovery);
            const { wrapped } = yield* api.account.recover();
            const root = yield* unwrapRoot(wrapped, bytes, 'recovery');
            yield* device.keep(user, root);
          },
          Effect.mapError((e) =>
            e._tag === 'VaultProblem'
              ? e
              : e._tag === 'VaultKeyRefused'
                ? new VaultProblem({ message: 'That isn’t your vault’s recovery key.' })
                : problem(e),
          ),
        ),

        answer: Effect.fnUntraced(function* (handoff) {
          const root = yield* rootOf(handoff.user);
          return yield* answerHandoff({
            root,
            target: handoff.target,
            appPublicKey: handoff.key,
            state: handoff.state,
          }).pipe(
            Effect.map((answer) => handoffReturnUrl(handoff.to, { answer })),
            Effect.catchTag('VaultKeyRefused', () => Effect.succeed(leaveUrl(handoff, 'refused'))),
          );
        }),

        makePasskey: (options) =>
          passkeys.create(options).pipe(
            Effect.map((made) => ({
              credential: made.response,
              prf: made.prf,
              prfLater: made.prf === undefined && made.prfEnabled,
            })),
            Effect.mapError(problem),
          ),
        passkeyPrf: (rpId, credentialId) =>
          passkeys.get(localRequest(rpId), credentialId).pipe(
            Effect.map((asserted) => asserted.prf),
            Effect.mapError(problem),
          ),
        newRoot: Effect.fnUntraced(function* (prf) {
          const root = newRootKey();
          return { root, wrapped: yield* wrapRoot(root, prf, 'passkey') };
        }),
        forget: (rpId, credentialId) => passkeys.forget(rpId, credentialId),

        setup: Effect.fnUntraced(
          function* (input) {
            const root = input.passkey?.root ?? newRootKey();
            const proof = yield* writeProof(root);
            yield* api.account.setup({
              payload: {
                passkey: input.passkey && {
                  credential: input.passkey.credential,
                  wrapped: input.passkey.wrapped,
                },
                recovery: yield* wrapRoot(root, yield* recoveryBytes(input.recovery), 'recovery'),
                proofHash: yield* proofHash(proof),
                replace: input.replace,
              },
            });
            yield* device.keep(input.user, root);
            // The vault's passkeys are for its own host (the server's relying party).
            yield* Effect.forEach(input.forget, (id) => passkeys.forget(window.location.hostname, id), {
              discard: true,
            });
          },
          Effect.mapError((e) => (e._tag === 'VaultProblem' ? e : problem(e))),
        ),

        addPasskey: Effect.fnUntraced(
          function* (user, credential, prf) {
            const root = yield* rootOf(user);
            yield* api.account.addPasskey({
              payload: {
                credential,
                wrapped: yield* wrapRoot(root, prf, 'passkey'),
                proof: yield* writeProof(root),
              },
            });
          },
          Effect.mapError((e) => (e._tag === 'VaultProblem' ? e : problem(e))),
        ),

        removePasskey: Effect.fnUntraced(
          function* (user, credentialId) {
            const proof = yield* writeProof(yield* rootOf(user));
            yield* api.account.removePasskey({ params: { id: credentialId }, payload: { proof } });
            yield* passkeys.forget(window.location.hostname, credentialId);
          },
          Effect.mapError((e) => (e._tag === 'VaultProblem' ? e : problem(e))),
        ),

        replaceRecovery: Effect.fnUntraced(
          function* (user, recovery) {
            const root = yield* rootOf(user);
            yield* api.account.replaceRecovery({
              payload: {
                recovery: yield* wrapRoot(root, yield* recoveryBytes(recovery), 'recovery'),
                proof: yield* writeProof(root),
              },
            });
          },
          Effect.mapError((e) => (e._tag === 'VaultProblem' ? e : problem(e))),
        ),

        lock: device.lock.pipe(Effect.mapError(problem)),
      });
    }),
  );
}
