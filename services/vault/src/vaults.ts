/**
 * The vault's rules, apart from HTTP. Tests run them on the in-memory
 * platform (`Platform.layerMemory()`).
 *
 * The server never sees a key: it keeps the root key wrapped, checks
 * passkeys, and refuses writes to a vault from anyone who can't prove they
 * hold its root key (`proof`, core `writeProof`), so a sign-in alone (a
 * phished password) can't add a passkey or replace the recovery key. A reset
 * needs only the sign-in: it replaces the root key, and what was sealed with
 * the old one stays sealed.
 */
import { timingSafeEqual } from 'node:crypto';
import { AppInfo, Db, type User } from '@ericminassian/platform';
import { proofHash } from '@ericminassian/platform-core/vault';
import { Clock, Context, DateTime, Effect, Layer, Option } from 'effect';
import {
  type AddPasskeyPayload,
  type AuthenticationResponse,
  type CreationOptions,
  MAX_PASSKEYS,
  type Me,
  NoVault,
  PasskeyNotFound,
  PasskeyRefused,
  ProofRefused,
  type ReplaceRecoveryPayload,
  type RequestOptions,
  type SetupPayload,
  type Unlocked,
  VaultExists,
} from './domain.ts';
import { ChallengeRecord, PasskeyRecord, VaultRecord } from './records.ts';
import {
  ALGORITHMS,
  CHALLENGE_SECONDS,
  REGISTRATION_SECONDS,
  challengeOf,
  randomBase64url,
  relyingPartyAt,
  verifyAssertion,
  verifyRegistration,
} from './webauthn.ts';

export class Vaults extends Context.Service<
  Vaults,
  {
    exists(userId: string): Effect.Effect<boolean>;
    me(user: User | null): Effect.Effect<Me>;
    passkeyOptions(user: User, reset: boolean): Effect.Effect<CreationOptions>;
    setup(user: User, payload: SetupPayload): Effect.Effect<void, VaultExists | PasskeyRefused>;
    readonly unlockOptions: Effect.Effect<RequestOptions>;
    unlock(credential: AuthenticationResponse): Effect.Effect<Unlocked, PasskeyRefused>;
    recover(user: User): Effect.Effect<{ readonly wrapped: string }, NoVault>;
    addPasskey(
      user: User,
      payload: AddPasskeyPayload,
    ): Effect.Effect<void, NoVault | ProofRefused | PasskeyRefused>;
    removePasskey(
      user: User,
      id: string,
      proof: string,
    ): Effect.Effect<void, NoVault | ProofRefused | PasskeyNotFound>;
    replaceRecovery(user: User, payload: ReplaceRecoveryPayload): Effect.Effect<void, NoVault | ProofRefused>;
  }
>()('vault/Vaults') {
  static readonly layer = Layer.effect(
    Vaults,
    Effect.gen(function* () {
      const db = yield* Db;
      const app = yield* AppInfo;
      const rp = relyingPartyAt(app.url);

      const vaults = db.collection('vaults', { schema: VaultRecord, partition: 'userId' });
      const passkeys = db.collection('passkeys', {
        schema: PasskeyRecord,
        partition: 'id',
        indexes: { byUser: { slot: 1, partition: 'userId' } },
      });
      const challenges = db.collection('challenges', {
        schema: ChallengeRecord,
        partition: 'id',
        ttl: 'expiresAt',
      });

      const nowSeconds = Effect.map(Clock.currentTimeMillis, (ms) => Math.floor(ms / 1000));

      const vaultOf = (userId: string) => vaults.get({ userId }, { consistent: true });
      const requireVault = (userId: string) =>
        vaultOf(userId).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(new NoVault({ message: 'You have no vault yet' })),
              onSome: Effect.succeed,
            }),
          ),
        );

      /** The passkeys that open the vault's current root key; any from before a reset are left out. */
      const passkeysOf = (vault: VaultRecord) =>
        passkeys
          .queryAll({ userId: vault.userId }, { index: 'byUser' })
          .pipe(Effect.map((all) => all.filter((p) => p.epoch === vault.epoch)));

      const checkProof = Effect.fnUntraced(function* (vault: VaultRecord, proof: string) {
        const a = Buffer.from(yield* proofHash(proof));
        const b = Buffer.from(vault.proofHash);
        const matches = a.length === b.length && timingSafeEqual(a, b);
        return yield* matches
          ? Effect.void
          : Effect.fail(
              new ProofRefused({ message: 'That proof isn’t this vault’s: unlock it on this device first' }),
            );
      });

      const newChallenge = Effect.fnUntraced(function* (
        fields: Pick<ChallengeRecord, 'purpose'> & Partial<Pick<ChallengeRecord, 'userId' | 'userHandle'>>,
      ) {
        const id = randomBase64url(32);
        const lifetime = fields.purpose === 'register' ? REGISTRATION_SECONDS : CHALLENGE_SECONDS;
        yield* challenges.put({ id, ...fields, expiresAt: (yield* nowSeconds) + lifetime });
        return id;
      });

      /**
       * Marks a challenge used, once: the conditional write lets exactly one
       * request through. A used, expired, unknown or other-purpose one fails.
       */
      const consumeChallenge = Effect.fnUntraced(function* (id: string, purpose: ChallengeRecord['purpose']) {
        const refused = new PasskeyRefused({
          reason: 'challenge',
          message: 'That sign-in request expired or was already used',
        });
        const record = yield* challenges.update({ id }, { used: true }, { if: { used: undefined } }).pipe(
          Effect.catchTags({
            DocumentNotFound: () => Effect.fail(refused),
            ConditionFailed: () => Effect.fail(refused),
          }),
        );
        // The table's TTL deletes expired items only eventually.
        if (record.purpose !== purpose || record.expiresAt <= (yield* nowSeconds)) return yield* refused;
        return record;
      });

      /** A registration's challenge: one this user's session asked for. */
      const registrationChallenge = Effect.fnUntraced(function* (user: User, clientDataJSON: string) {
        const record = yield* consumeChallenge(yield* challengeOf(clientDataJSON), 'register');
        if (record.userId !== user.id || record.userHandle === undefined)
          return yield* new PasskeyRefused({
            reason: 'challenge',
            message: 'That passkey was made for another sign-in',
          });
        return { id: record.id, userHandle: record.userHandle };
      });

      const exists = Effect.fn('Vaults.exists')(function* (userId: string) {
        return Option.isSome(yield* vaults.get({ userId }));
      });

      const me = Effect.fn('Vaults.me')(function* (user: User | null) {
        if (!user) return { user: null, vault: null };
        const who = { id: user.id, ...(user.email === undefined ? {} : { email: user.email }) };
        const vault = yield* vaultOf(user.id);
        if (Option.isNone(vault)) return { user: who, vault: null };
        const keys = yield* passkeysOf(vault.value);
        return {
          user: who,
          vault: {
            createdAt: vault.value.createdAt,
            recoveryUpdatedAt: vault.value.recoveryUpdatedAt,
            passkeys: keys
              .map((p) => ({
                id: p.id,
                createdAt: p.createdAt,
                lastUsedAt: p.lastUsedAt,
                backedUp: p.backedUp,
              }))
              .toSorted((a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt)),
          },
        };
      });

      const passkeyOptions = Effect.fn('Vaults.passkeyOptions')(function* (user: User, reset: boolean) {
        const vault = yield* vaultOf(user.id);
        // Kept across resets: an authenticator replaces its passkey for the same user rather than keep both.
        const userHandle = Option.match(vault, {
          onNone: () => randomBase64url(32),
          onSome: (v) => v.userHandle,
        });
        const exclude = Option.isSome(vault) && !reset ? yield* passkeysOf(vault.value) : [];
        const challenge = yield* newChallenge({ purpose: 'register', userId: user.id, userHandle });
        const name = user.email ?? user.id;
        return {
          challenge,
          rp: { id: rp.id, name: 'Vault' },
          user: { id: userHandle, name, displayName: name },
          pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: 'public-key' as const, alg })),
          timeout: CHALLENGE_SECONDS * 1000,
          excludeCredentials: exclude.map((p) => ({
            id: p.id,
            type: 'public-key' as const,
            ...(p.transports.length ? { transports: p.transports } : {}),
          })),
          authenticatorSelection: {
            residentKey: 'required' as const,
            requireResidentKey: true as const,
            userVerification: 'required' as const,
          },
          attestation: 'none' as const,
        };
      });

      const setup = Effect.fn('Vaults.setup')(function* (user: User, payload: SetupPayload) {
        const existing = yield* vaultOf(user.id);
        if (Option.isSome(existing) && !payload.replace)
          return yield* new VaultExists({ message: 'You already have a vault' });
        const now = yield* DateTime.now;
        const epoch = randomBase64url(16);
        let userHandle = Option.match(existing, {
          onNone: () => randomBase64url(32),
          onSome: (v) => v.userHandle,
        });
        let passkey: PasskeyRecord | undefined;
        if (payload.passkey) {
          const { credential, wrapped } = payload.passkey;
          const challenge = yield* registrationChallenge(user, credential.response.clientDataJSON);
          const verified = yield* verifyRegistration(rp, credential, challenge.id);
          userHandle = challenge.userHandle;
          passkey = { ...verified, userId: user.id, epoch, wrapped, createdAt: now, lastUsedAt: null };
        }
        const vault: VaultRecord = {
          userId: user.id,
          ...(user.email === undefined ? {} : { email: user.email }),
          userHandle,
          recovery: payload.recovery,
          proofHash: payload.proofHash,
          epoch,
          createdAt: now,
          recoveryUpdatedAt: now,
          updatedAt: now,
        };
        const newPasskey = passkey ? [passkeys.tx.insert(passkey)] : [];
        if (Option.isNone(existing) || !payload.replace) {
          return yield* db.transact([vaults.tx.insert(vault), ...newPasskey]).pipe(
            Effect.asVoid,
            Effect.catchTag('TransactionCanceled', (e): Effect.Effect<never, VaultExists | PasskeyRefused> =>
              e.failed.includes(0)
                ? Effect.fail(new VaultExists({ message: 'You already have a vault' }))
                : Effect.fail(
                    new PasskeyRefused({ reason: 'invalid', message: 'That passkey is already saved' }),
                  ),
            ),
          );
        }
        // A reset: the old root key's passkeys go with it. Any added meanwhile (an index lags its
        // documents) are of the old epoch, so they open nothing.
        const old = yield* passkeys.queryAll({ userId: user.id }, { index: 'byUser' });
        return yield* db
          .transact([
            vaults.tx.put(vault),
            ...old.filter((p) => p.id !== passkey?.id).map((p) => passkeys.tx.delete({ id: p.id })),
            ...(passkey ? [passkeys.tx.put(passkey)] : []),
          ])
          .pipe(Effect.asVoid);
      });

      const unlockOptions = Effect.gen(function* () {
        return {
          challenge: yield* newChallenge({ purpose: 'unlock' }),
          rpId: rp.id,
          timeout: CHALLENGE_SECONDS * 1000,
          userVerification: 'required' as const,
        };
      }).pipe(Effect.withSpan('Vaults.unlockOptions'));

      const unlock = Effect.fn('Vaults.unlock')(function* (credential: AuthenticationResponse) {
        const challenge = yield* consumeChallenge(
          yield* challengeOf(credential.response.clientDataJSON),
          'unlock',
        );
        const passkey = yield* passkeys.get({ id: credential.id }, { consistent: true });
        if (Option.isNone(passkey))
          return yield* new PasskeyRefused({
            reason: 'unknown',
            message: 'This passkey isn’t one of the vault’s: it was removed, or never saved',
          });
        const vault = yield* vaultOf(passkey.value.userId);
        if (Option.isNone(vault) || vault.value.epoch !== passkey.value.epoch)
          return yield* new PasskeyRefused({
            reason: 'stale',
            message: 'This passkey is from before the vault was reset',
          });
        const handle = credential.response.userHandle;
        if (handle !== undefined && handle !== vault.value.userHandle)
          return yield* new PasskeyRefused({ reason: 'invalid', message: 'This passkey names another user' });
        const verified = yield* verifyAssertion(rp, credential, challenge.id, passkey.value);
        // Conditional on the counter read: of two assertions racing past the same count, one is refused.
        yield* passkeys
          .update(
            { id: passkey.value.id },
            { counter: verified.counter, backedUp: verified.backedUp, lastUsedAt: yield* DateTime.now },
            { if: { counter: passkey.value.counter } },
          )
          .pipe(
            Effect.catchTags({
              ConditionFailed: () =>
                Effect.fail(
                  new PasskeyRefused({ reason: 'invalid', message: 'This passkey was used again meanwhile' }),
                ),
              DocumentNotFound: () =>
                Effect.fail(
                  new PasskeyRefused({ reason: 'unknown', message: 'This passkey was removed meanwhile' }),
                ),
            }),
          );
        return {
          user: {
            id: vault.value.userId,
            ...(vault.value.email === undefined ? {} : { email: vault.value.email }),
          },
          wrapped: passkey.value.wrapped,
        };
      });

      const recover = Effect.fn('Vaults.recover')(function* (user: User) {
        return { wrapped: (yield* requireVault(user.id)).recovery };
      });

      const addPasskey = Effect.fn('Vaults.addPasskey')(function* (user: User, payload: AddPasskeyPayload) {
        const vault = yield* requireVault(user.id);
        yield* checkProof(vault, payload.proof);
        if ((yield* passkeysOf(vault)).length >= MAX_PASSKEYS)
          return yield* new PasskeyRefused({
            reason: 'limit',
            message: `A vault keeps at most ${MAX_PASSKEYS} passkeys`,
          });
        const challenge = yield* registrationChallenge(user, payload.credential.response.clientDataJSON);
        if (challenge.userHandle !== vault.userHandle)
          return yield* new PasskeyRefused({
            reason: 'challenge',
            message: 'That passkey was made before the vault changed',
          });
        const verified = yield* verifyRegistration(rp, payload.credential, challenge.id);
        return yield* passkeys
          .insert({
            ...verified,
            userId: user.id,
            epoch: vault.epoch,
            wrapped: payload.wrapped,
            createdAt: yield* DateTime.now,
            lastUsedAt: null,
          })
          .pipe(
            Effect.asVoid,
            Effect.catchTag('DocumentExists', () =>
              Effect.fail(
                new PasskeyRefused({ reason: 'invalid', message: 'That passkey is already saved' }),
              ),
            ),
          );
      });

      const removePasskey = Effect.fn('Vaults.removePasskey')(function* (
        user: User,
        id: string,
        proof: string,
      ) {
        const vault = yield* requireVault(user.id);
        yield* checkProof(vault, proof);
        const passkey = yield* passkeys.get({ id }, { consistent: true });
        if (Option.isNone(passkey) || passkey.value.userId !== user.id)
          return yield* new PasskeyNotFound({ message: 'Your vault has no such passkey' });
        return yield* passkeys.delete({ id });
      });

      const replaceRecovery = Effect.fn('Vaults.replaceRecovery')(function* (
        user: User,
        payload: ReplaceRecoveryPayload,
      ) {
        const vault = yield* requireVault(user.id);
        yield* checkProof(vault, payload.proof);
        const now = yield* DateTime.now;
        // Conditional on the root key proved: a reset meanwhile would make this recovery key open an old one.
        yield* vaults
          .update(
            { userId: user.id },
            { recovery: payload.recovery, recoveryUpdatedAt: now, updatedAt: now },
            { if: { epoch: vault.epoch } },
          )
          .pipe(
            Effect.catchTags({
              ConditionFailed: () =>
                Effect.fail(new ProofRefused({ message: 'The vault was reset meanwhile' })),
              DocumentNotFound: () => Effect.fail(new NoVault({ message: 'You have no vault yet' })),
            }),
          );
      });

      return Vaults.of({
        exists,
        me,
        passkeyOptions,
        setup,
        unlockOptions,
        unlock,
        recover,
        addPasskey,
        removePasskey,
        replaceRecovery,
      });
    }),
  );
}
