import { assert, describe, it } from '@effect/vitest';
import type { User } from '@ericminassian/platform';
import {
  newRecoveryKey,
  newRootKey,
  parseRecoveryKey,
  proofHash,
  unwrapRoot,
  wrapRoot,
  writeProof,
} from '@ericminassian/platform-core/vault';
import { clientHeaders, PlatformTest } from '@ericminassian/platform/testing';
import { Effect, Layer } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';
import { TestClock } from 'effect/testing';
import app from '../plat.config.ts';
import { Api } from '../src/api.ts';
import { MAX_PASSKEYS } from '../src/domain.ts';
import { HttpLive } from '../src/http.ts';
import { assert as assertion, register, type SoftPasskey } from './authenticator.ts';

// The whole server (the platform's wrapper, routing, validation, sign-in and handlers) on the
// in-memory platform, with passkeys from a software authenticator that signs for real.

const alice: User = { id: 'alice', email: 'alice@example.com', groups: [], mfa: false };
const bob: User = { id: 'bob', email: 'bob@example.com', groups: [], mfa: false };

/** Where the in-memory stage is served: the origin a browser would report, and the RP ID. */
const origin = new URL(PlatformTest.bindings().url).origin;

type Client = HttpApiClient.ForApi<typeof Api>;

/**
 * The app on a fresh in-memory platform, and a client per user (none: signed
 * out) sending the edge's client address, which the rate limits count by.
 */
const setup = Effect.gen(function* () {
  const { fetch, memory } = yield* PlatformTest.client(Api, HttpLive, { app, users: [alice, bob] });
  const http = FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch)((input, init) => fetch(new Request(input, init)))),
  );
  const client = (
    user?: User,
    ip = '203.0.113.7',
    headers: Readonly<Record<string, string>> = {},
  ): Effect.Effect<Client> =>
    HttpApiClient.make(Api, {
      baseUrl: origin,
      transformClient: HttpClient.mapRequest((request) => {
        const withIp = HttpClientRequest.setHeaders(request, { ...clientHeaders(ip), ...headers });
        return user ? HttpClientRequest.bearerToken(withIp, user.id) : withIp;
      }),
    }).pipe(Effect.provide(http));
  return { client, memory };
});

/** What the browser does at setup: a passkey, a root key wrapped under its PRF and a recovery key. */
const createVault = Effect.fnUntraced(function* (api: Client, opts: { readonly replace?: boolean } = {}) {
  const root = newRootKey();
  const options = yield* api.account.passkeyOptions({ payload: { reset: opts.replace ?? false } });
  const { passkey, response } = register(options, origin);
  const recoveryKey = newRecoveryKey();
  const proof = yield* writeProof(root);
  yield* api.account.setup({
    payload: {
      passkey: { credential: response, wrapped: yield* wrapRoot(root, passkey.prf, 'passkey') },
      recovery: yield* wrapRoot(root, parseRecoveryKey(recoveryKey)!, 'recovery'),
      proofHash: yield* proofHash(proof),
      replace: opts.replace ?? false,
    },
  });
  return { root, passkey, recoveryKey, proof };
});

const unlockWith = Effect.fnUntraced(function* (
  api: Client,
  passkey: SoftPasskey,
  opts: Parameters<typeof assertion>[3] = {},
) {
  const options = yield* api.unlock.options();
  return yield* api.unlock.unlock({ payload: { credential: assertion(passkey, options, origin, opts) } });
});

const tagOf = (error: { readonly _tag: string }) => error._tag;
const reasonOf = (error: unknown) => (error as { readonly reason?: string }).reason;

describe('vault server', () => {
  it.effect('sets a vault up with a passkey and a recovery key', () =>
    Effect.gen(function* () {
      const { client } = yield* setup;
      const api = yield* client(alice);
      const anonymous = yield* client();
      assert.deepStrictEqual(yield* anonymous.exists({ params: { user: 'alice' } }), { exists: false });
      assert.deepStrictEqual(yield* anonymous.me(), { user: null, vault: null });

      const { passkey } = yield* createVault(api);
      assert.deepStrictEqual(yield* anonymous.exists({ params: { user: 'alice' } }), { exists: true });
      const me = yield* api.me();
      assert.deepStrictEqual(me.user, { id: 'alice', email: 'alice@example.com' });
      assert.deepStrictEqual(
        me.vault?.passkeys.map((p) => ({ id: p.id, backedUp: p.backedUp, used: p.lastUsedAt !== null })),
        [{ id: passkey.id, backedUp: true, used: false }],
      );

      // A second setup is refused; only a reset replaces a vault.
      const again = yield* Effect.flip(createVault(api));
      assert.strictEqual(tagOf(again), 'VaultExists');
    }),
  );

  it.effect('sets a vault up with the recovery key alone when the passkey has no PRF', () =>
    Effect.gen(function* () {
      const { client } = yield* setup;
      const api = yield* client(alice);
      const root = newRootKey();
      const recoveryKey = newRecoveryKey();
      yield* api.account.setup({
        payload: {
          passkey: null,
          recovery: yield* wrapRoot(root, parseRecoveryKey(recoveryKey)!, 'recovery'),
          proofHash: yield* proofHash(yield* writeProof(root)),
          replace: false,
        },
      });
      assert.deepStrictEqual((yield* api.me()).vault?.passkeys, []);
      const { wrapped } = yield* api.account.recover();
      assert.deepStrictEqual(yield* unwrapRoot(wrapped, parseRecoveryKey(recoveryKey)!, 'recovery'), root);
    }),
  );

  it.effect('unlocks with a passkey, without a session, and records its use', () =>
    Effect.gen(function* () {
      const { client } = yield* setup;
      const { root, passkey } = yield* createVault(yield* client(alice));
      const anonymous = yield* client();

      const unlocked = yield* unlockWith(anonymous, passkey);
      assert.deepStrictEqual(unlocked.user, { id: 'alice', email: 'alice@example.com' });
      assert.deepStrictEqual(yield* unwrapRoot(unlocked.wrapped, passkey.prf, 'passkey'), root);

      yield* TestClock.adjust('1 minute');
      yield* unlockWith(anonymous, passkey);
      const [summary] = (yield* (yield* client(alice)).me()).vault!.passkeys;
      assert.isNotNull(summary!.lastUsedAt);
    }),
  );

  it.effect('says whose vault a passkey opens, so the page can refuse another user’s', () =>
    Effect.gen(function* () {
      const { client } = yield* setup;
      const anonymous = yield* client();
      const forAlice = yield* createVault(yield* client(alice));
      const forBob = yield* createVault(yield* client(bob));
      assert.strictEqual((yield* unlockWith(anonymous, forAlice.passkey)).user.id, 'alice');
      assert.strictEqual((yield* unlockWith(anonymous, forBob.passkey)).user.id, 'bob');

      // A passkey that names another user's handle than its vault's is refused.
      const forged: SoftPasskey = { ...forAlice.passkey, userHandle: forBob.passkey.userHandle };
      const error = yield* Effect.flip(unlockWith(anonymous, forged));
      assert.strictEqual(reasonOf(error), 'invalid');
    }),
  );

  it.effect('refuses a registration challenge another user asked for', () =>
    Effect.gen(function* () {
      const { client } = yield* setup;
      const options = yield* (yield* client(alice)).account.passkeyOptions({ payload: { reset: false } });
      const { passkey, response } = register(options, origin);
      const root = newRootKey();
      const error = yield* Effect.flip(
        (yield* client(bob)).account.setup({
          payload: {
            passkey: { credential: response, wrapped: yield* wrapRoot(root, passkey.prf, 'passkey') },
            recovery: yield* wrapRoot(root, parseRecoveryKey(newRecoveryKey())!, 'recovery'),
            proofHash: yield* proofHash(yield* writeProof(root)),
            replace: false,
          },
        }),
      );
      assert.strictEqual(reasonOf(error), 'challenge');
      assert.deepStrictEqual(yield* (yield* client()).exists({ params: { user: 'bob' } }), { exists: false });
    }),
  );

  it.effect('refuses a replayed challenge, and one past its time', () =>
    Effect.gen(function* () {
      const { client } = yield* setup;
      const { passkey } = yield* createVault(yield* client(alice));
      const anonymous = yield* client();

      const options = yield* anonymous.unlock.options();
      const first = assertion(passkey, options, origin);
      yield* anonymous.unlock.unlock({ payload: { credential: first } });
      const replayed = yield* Effect.flip(anonymous.unlock.unlock({ payload: { credential: first } }));
      assert.strictEqual(reasonOf(replayed), 'challenge');
      // The same challenge signed again (a higher counter) is still used up.
      const again = yield* Effect.flip(
        anonymous.unlock.unlock({ payload: { credential: assertion(passkey, options, origin) } }),
      );
      assert.strictEqual(reasonOf(again), 'challenge');

      const late = yield* anonymous.unlock.options();
      yield* TestClock.adjust('6 minutes');
      const expired = yield* Effect.flip(
        anonymous.unlock.unlock({ payload: { credential: assertion(passkey, late, origin) } }),
      );
      assert.strictEqual(reasonOf(expired), 'challenge');

      // A challenge that was never issued.
      const made = yield* Effect.flip(
        anonymous.unlock.unlock({
          payload: { credential: assertion(passkey, { ...late, challenge: 'bm90LWlzc3VlZA' }, origin) },
        }),
      );
      assert.strictEqual(reasonOf(made), 'challenge');
    }),
  );

  it.effect('refuses a bad signature, a missing user verification and another origin', () =>
    Effect.gen(function* () {
      const { client } = yield* setup;
      const { passkey } = yield* createVault(yield* client(alice));
      const anonymous = yield* client();

      const options = yield* anonymous.unlock.options();
      const signed = assertion(passkey, options, origin);
      const signature = Buffer.from(signed.response.signature, 'base64url');
      signature[signature.length - 1]! ^= 1;
      const tampered = {
        ...signed,
        response: { ...signed.response, signature: signature.toString('base64url') },
      };
      assert.strictEqual(
        reasonOf(yield* Effect.flip(anonymous.unlock.unlock({ payload: { credential: tampered } }))),
        'invalid',
      );

      const noUv = yield* Effect.flip(unlockWith(anonymous, passkey, { userVerified: false }));
      assert.strictEqual(reasonOf(noUv), 'invalid');

      const elsewhere = yield* anonymous.unlock.options();
      const phished = yield* Effect.flip(
        anonymous.unlock.unlock({
          payload: { credential: assertion(passkey, elsewhere, 'https://vault.evil.example') },
        }),
      );
      assert.strictEqual(reasonOf(phished), 'invalid');

      // None of those counted as a use.
      assert.isNull((yield* (yield* client(alice)).me()).vault!.passkeys[0]!.lastUsedAt);
    }),
  );

  it.effect('refuses a counter that went back: a cloned authenticator', () =>
    Effect.gen(function* () {
      const { client } = yield* setup;
      const { passkey } = yield* createVault(yield* client(alice));
      const anonymous = yield* client();
      yield* unlockWith(anonymous, passkey, { counter: 5 });
      const error = yield* Effect.flip(unlockWith(anonymous, passkey, { counter: 3 }));
      assert.strictEqual(reasonOf(error), 'invalid');
      const same = yield* Effect.flip(unlockWith(anonymous, passkey, { counter: 5 }));
      assert.strictEqual(reasonOf(same), 'invalid');
      yield* unlockWith(anonymous, passkey, { counter: 6 });
    }),
  );

  it.effect('requires the root key’s proof to add or remove a passkey or replace the recovery key', () =>
    Effect.gen(function* () {
      const { client } = yield* setup;
      const api = yield* client(alice);
      const { root, passkey, proof } = yield* createVault(api);
      const wrong = yield* writeProof(newRootKey());

      // Another device's passkey.
      const options = yield* api.account.passkeyOptions({ payload: { reset: false } });
      assert.deepStrictEqual(
        options.excludeCredentials.map((c) => c.id),
        [passkey.id],
      );
      assert.strictEqual(options.user.id, passkey.userHandle);
      const second = register(options, origin);
      const wrapped = yield* wrapRoot(root, second.passkey.prf, 'passkey');
      const refused = yield* Effect.flip(
        api.account.addPasskey({ payload: { credential: second.response, wrapped, proof: wrong } }),
      );
      assert.strictEqual(tagOf(refused), 'ProofRefused');
      yield* api.account.addPasskey({ payload: { credential: second.response, wrapped, proof } });
      assert.strictEqual((yield* unlockWith(yield* client(), second.passkey)).user.id, 'alice');
      assert.lengthOf((yield* api.me()).vault!.passkeys, 2);

      // A new recovery key.
      const recoveryKey = newRecoveryKey();
      const recovery = yield* wrapRoot(root, parseRecoveryKey(recoveryKey)!, 'recovery');
      assert.strictEqual(
        tagOf(yield* Effect.flip(api.account.replaceRecovery({ payload: { recovery, proof: wrong } }))),
        'ProofRefused',
      );
      yield* api.account.replaceRecovery({ payload: { recovery, proof } });
      const { wrapped: fromRecovery } = yield* api.account.recover();
      assert.deepStrictEqual(
        yield* unwrapRoot(fromRecovery, parseRecoveryKey(recoveryKey)!, 'recovery'),
        root,
      );

      // Removing the first passkey: it opens nothing after.
      const remove = (p: string) =>
        api.account.removePasskey({ params: { id: passkey.id }, payload: { proof: p } });
      assert.strictEqual(tagOf(yield* Effect.flip(remove(wrong))), 'ProofRefused');
      yield* remove(proof);
      assert.strictEqual(reasonOf(yield* Effect.flip(unlockWith(yield* client(), passkey))), 'unknown');
      assert.strictEqual(tagOf(yield* Effect.flip(remove(proof))), 'PasskeyNotFound');

      // Bob can't touch Alice's passkeys, even with her proof.
      const bobApi = yield* client(bob);
      yield* createVault(bobApi);
      const notHis = yield* Effect.flip(
        bobApi.account.removePasskey({ params: { id: second.passkey.id }, payload: { proof } }),
      );
      assert.strictEqual(tagOf(notHis), 'ProofRefused');
    }),
  );

  it.effect('keeps at most the passkeys a vault allows', () =>
    Effect.gen(function* () {
      const { client } = yield* setup;
      const api = yield* client(alice);
      const { root, proof } = yield* createVault(api);
      for (let i = 1; i < MAX_PASSKEYS; i++) {
        const { passkey, response } = register(
          yield* api.account.passkeyOptions({ payload: { reset: false } }),
          origin,
        );
        yield* api.account.addPasskey({
          payload: { credential: response, wrapped: yield* wrapRoot(root, passkey.prf, 'passkey'), proof },
        });
      }
      const { passkey, response } = register(
        yield* api.account.passkeyOptions({ payload: { reset: false } }),
        origin,
      );
      const error = yield* Effect.flip(
        api.account.addPasskey({
          payload: { credential: response, wrapped: yield* wrapRoot(root, passkey.prf, 'passkey'), proof },
        }),
      );
      assert.strictEqual(reasonOf(error), 'limit');
    }),
  );

  it.effect('resets with only the session: a new root key, and the old passkeys gone', () =>
    Effect.gen(function* () {
      const { client } = yield* setup;
      const api = yield* client(alice);
      const before = yield* createVault(api);
      const after = yield* createVault(api, { replace: true });
      // The authenticator keeps one passkey for the user: the handle stays.
      assert.strictEqual(after.passkey.userHandle, before.passkey.userHandle);

      const anonymous = yield* client();
      assert.strictEqual(reasonOf(yield* Effect.flip(unlockWith(anonymous, before.passkey))), 'unknown');
      const unlocked = yield* unlockWith(anonymous, after.passkey);
      assert.deepStrictEqual(yield* unwrapRoot(unlocked.wrapped, after.passkey.prf, 'passkey'), after.root);
      assert.deepStrictEqual(
        (yield* api.me()).vault!.passkeys.map((p) => p.id),
        [after.passkey.id],
      );
      // The old root key's proof no longer writes.
      const error = yield* Effect.flip(
        api.account.replaceRecovery({
          payload: {
            recovery: yield* wrapRoot(before.root, parseRecoveryKey(newRecoveryKey())!, 'recovery'),
            proof: before.proof,
          },
        }),
      );
      assert.strictEqual(tagOf(error), 'ProofRefused');
    }),
  );

  it.effect('takes writes from its own pages only: another app’s page shares the vault’s site', () =>
    Effect.gen(function* () {
      const { client } = yield* setup;
      const before = yield* createVault(yield* client(alice));
      // What another app's page on the platform sends: the vault's session comes along.
      const elsewhere: ReadonlyArray<Readonly<Record<string, string>>> = [
        { origin: 'https://shop.example.com', 'sec-fetch-site': 'same-site' },
        { origin: 'https://shop.example.com' },
        { 'sec-fetch-site': 'cross-site' },
      ];
      const root = newRootKey();
      const reset = {
        passkey: null,
        recovery: yield* wrapRoot(root, parseRecoveryKey(newRecoveryKey())!, 'recovery'),
        proofHash: yield* proofHash(yield* writeProof(root)),
        replace: true,
      };
      for (const headers of elsewhere) {
        const forged = yield* client(alice, '203.0.113.7', headers);
        assert.strictEqual(
          tagOf(yield* Effect.flip(forged.account.setup({ payload: reset }))),
          'CrossOriginRequest',
        );
        assert.strictEqual(tagOf(yield* Effect.flip(forged.unlock.options())), 'CrossOriginRequest');
        // Reads answer as before: another origin can't read what they return.
        assert.deepStrictEqual(yield* forged.exists({ params: { user: 'alice' } }), { exists: true });
      }
      // The vault is as it was, and its own pages still write.
      const own = yield* client(alice, '203.0.113.7', { origin, 'sec-fetch-site': 'same-origin' });
      assert.deepStrictEqual(
        (yield* own.me()).vault?.passkeys.map((p) => p.id),
        [before.passkey.id],
      );
      yield* own.account.passkeyOptions({ payload: { reset: false } });
    }),
  );

  it.effect('requires a session for the account, and refuses a recovery for a user without a vault', () =>
    Effect.gen(function* () {
      const { client } = yield* setup;
      const signedOut = yield* Effect.flip((yield* client()).account.recover());
      assert.strictEqual(tagOf(signedOut), 'Unauthorized');
      const none = yield* Effect.flip((yield* client(alice)).account.recover());
      assert.strictEqual(tagOf(none), 'NoVault');
    }),
  );

  it.effect('limits lookups per network', () =>
    Effect.gen(function* () {
      const { client, memory } = yield* setup;
      const anonymous = yield* client();
      for (let i = 0; i < 60; i++) yield* anonymous.exists({ params: { user: `u${i}` } });
      const error = yield* Effect.flip(anonymous.exists({ params: { user: 'one-more' } }));
      assert.strictEqual(tagOf(error), 'RateLimited');
      assert.isTrue((yield* memory.rateLimits).some((c) => c.name === 'vault-lookup' && !c.ok));
    }),
  );
});
