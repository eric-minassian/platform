import { describe, expect, it } from '@effect/vitest';
import { Effect, Exit } from 'effect';
import {
  answerHandoff,
  appKeyFor,
  beginHandoff,
  completeHandoff,
  FILE_CHUNK_BYTES,
  handoffAnswerState,
  handoffReturnUrl,
  handoffUrl,
  isEnvelope,
  newRecoveryKey,
  newRootKey,
  openBlob,
  openBytes,
  parseRecoveryKey,
  proofHash,
  sealBlob,
  sealBytes,
  unwrapRoot,
  vaultTarget,
  wrapRoot,
  writeProof,
} from '../src/vault.ts';

const platform = {
  domain: 'example.com',
  hosts: {
    'www.example.com': { app: 'website' },
    'example.com': { redirect: 'www.example.com' },
  },
};
const enc = new TextEncoder();
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const failureTag = <A, E extends { _tag: string }>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === 'Fail'
    ? (exit.cause.reasons[0] as { error: E }).error._tag
    : undefined;

describe('vault', () => {
  it.effect('wraps the root key so only the same secret and purpose unwrap it', () =>
    Effect.gen(function* () {
      const root = newRootKey();
      const prf = crypto.getRandomValues(new Uint8Array(32));
      const wrapped = yield* wrapRoot(root, prf, 'passkey');
      expect(wrapped.startsWith('w1.')).toBe(true);
      expect(yield* unwrapRoot(wrapped, prf, 'passkey')).toEqual(root);
      const other = crypto.getRandomValues(new Uint8Array(32));
      expect(failureTag(yield* Effect.exit(unwrapRoot(wrapped, other, 'passkey')))).toBe('VaultKeyRefused');
      expect(failureTag(yield* Effect.exit(unwrapRoot(wrapped, prf, 'recovery')))).toBe('VaultKeyRefused');
      expect(failureTag(yield* Effect.exit(unwrapRoot('w1.abc', prf, 'passkey')))).toBe('VaultKeyRefused');
    }),
  );

  it('formats recovery keys to be written down and reads them back as typed', () => {
    const key = newRecoveryKey();
    expect(key).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){7}$/);
    const bytes = parseRecoveryKey(key)!;
    expect(bytes).toHaveLength(20);
    expect(parseRecoveryKey(key.toLowerCase().replace(/-/g, ' '))).toEqual(bytes);
    expect(parseRecoveryKey(key.slice(0, -1))).toBeUndefined();
    expect(parseRecoveryKey(`${key.slice(0, -1)}U`)).toBeUndefined();
    // Crockford: I and L read as 1, O as 0.
    expect(parseRecoveryKey('IIII-LLLL-OOOO-0000-1111-2222-3333-4444')).toEqual(
      parseRecoveryKey('1111-1111-0000-0000-1111-2222-3333-4444'),
    );
  });

  it.effect('unwraps a root key with a recovery key read back from its text', () =>
    Effect.gen(function* () {
      const root = newRootKey();
      const recovery = newRecoveryKey();
      const wrapped = yield* wrapRoot(root, parseRecoveryKey(recovery)!, 'recovery');
      expect(yield* unwrapRoot(wrapped, parseRecoveryKey(recovery.toLowerCase())!, 'recovery')).toEqual(root);
    }),
  );

  it.effect('proves writes with a value the server keeps only a hash of', () =>
    Effect.gen(function* () {
      const root = newRootKey();
      const proof = yield* writeProof(root);
      expect(yield* writeProof(root)).toBe(proof);
      expect(yield* writeProof(newRootKey())).not.toBe(proof);
      expect(yield* proofHash(proof)).not.toBe(proof);
      expect(yield* proofHash(proof)).toBe(yield* proofHash(proof));
    }),
  );

  it('hands keys only to https pages of apps on the domain', () => {
    expect(vaultTarget('https://todo.example.com/notes?x=1', platform)).toEqual({
      origin: 'https://todo.example.com',
      app: 'todo',
      stage: 'prod',
    });
    expect(vaultTarget('https://todo--pr-3.example.com/', platform)).toEqual({
      origin: 'https://todo--pr-3.example.com',
      app: 'todo',
      stage: 'pr-3',
    });
    expect(vaultTarget('https://www.example.com/', platform)).toEqual({
      origin: 'https://www.example.com',
      app: 'website',
      stage: 'prod',
    });
    for (const to of [
      'http://todo.example.com/',
      'https://todo.example.com:8443/',
      'https://user:pw@todo.example.com/',
      'https://example.com/',
      'https://vault.example.com/',
      'https://a.b.example.com/',
      'https://todo.example.org/',
      'https://evil.com/?https://todo.example.com',
      'javascript:alert(1)',
      'not a url',
    ])
      expect(vaultTarget(to, platform), to).toHaveProperty('error');
  });

  it.effect('hands an app its key, which only the request’s private key and origin open', () =>
    Effect.gen(function* () {
      const root = newRootKey();
      const target = { origin: 'https://todo.example.com', app: 'todo', stage: 'prod' };
      const pending = yield* beginHandoff();
      const url = new URL(
        handoffUrl('https://vault.example.com', {
          to: `${target.origin}/notes`,
          key: pending.publicKey,
          user: 'u1',
          state: pending.state,
        }),
      );
      expect(url.origin + url.pathname).toBe('https://vault.example.com/unlock');
      expect(url.searchParams.get('key')).toBe(pending.publicKey);
      expect(
        new URL(
          handoffUrl('http://todo.localhost:3000/__plat_dev/vault', {
            to: 'x',
            key: 'k',
            user: 'u',
            state: 's',
          }),
        ).pathname,
      ).toBe('/__plat_dev/vault/unlock');

      const answer = yield* answerHandoff({
        root,
        target,
        appPublicKey: pending.publicKey,
        state: pending.state,
      });
      expect(handoffAnswerState(answer)).toBe(pending.state);
      // Back to the platform's return page on the app's origin, which goes on to the page asked for.
      expect(handoffReturnUrl('https://todo.example.com/lists/1?tab=2#x', { answer })).toBe(
        `https://todo.example.com/__platform/vault/return?next=%2Flists%2F1%3Ftab%3D2#plat-vault=${answer}`,
      );
      expect(handoffReturnUrl('https://todo.example.com/', { error: 'cancelled', state: 's1' })).toBe(
        'https://todo.example.com/__platform/vault/return?next=%2F#plat-vault-error=cancelled.s1',
      );
      const { key, kid } = yield* completeHandoff(answer, pending, target.origin);
      expect(key.extractable).toBe(false);

      // The same key the vault derives for that app stage, and no other app's.
      const direct = yield* appKeyFor(root, 'todo', 'prod');
      expect(kid).toBe(direct.kid);
      const sealed = yield* sealBytes(key, kid, enc.encode('hello'));
      expect(text(yield* openBytes(direct.key, direct.kid, sealed))).toBe('hello');
      const preview = yield* appKeyFor(root, 'todo', 'pr-3');
      expect(preview.kid).not.toBe(kid);
      expect(failureTag(yield* Effect.exit(openBytes(preview.key, kid, sealed)))).toBe('SealedUnreadable');

      // Another origin, or another request's key pair, can't open the answer.
      expect(
        failureTag(yield* Effect.exit(completeHandoff(answer, pending, 'https://evil.example.com'))),
      ).toBe('VaultKeyRefused');
      const other = yield* beginHandoff();
      expect(
        failureTag(
          yield* Effect.exit(completeHandoff(answer, { ...other, state: pending.state }, target.origin)),
        ),
      ).toBe('VaultKeyRefused');
      expect(failureTag(yield* Effect.exit(completeHandoff(answer, other, target.origin)))).toBe(
        'VaultKeyRefused',
      );
    }),
  );

  it.effect('seals values bound to their key and, when asked, to a document', () =>
    Effect.gen(function* () {
      const { key, kid } = yield* appKeyFor(newRootKey(), 'todo', 'prod');
      const sealed = yield* sealBytes(key, kid, enc.encode('milk'));
      expect(isEnvelope(sealed)).toBe(true);
      expect(sealed.startsWith(`sealed1.${kid}.`)).toBe(true);
      expect(yield* sealBytes(key, kid, enc.encode('milk'))).not.toBe(sealed);
      expect(text(yield* openBytes(key, kid, sealed))).toBe('milk');

      const bound = yield* sealBytes(key, kid, enc.encode('milk'), 'todo-1');
      expect(text(yield* openBytes(key, kid, bound, 'todo-1'))).toBe('milk');
      const swapped = yield* Effect.flip(openBytes(key, kid, bound, 'todo-2'));
      expect(swapped.reason).toBe('tampered');
      expect((yield* Effect.flip(openBytes(key, kid, bound))).reason).toBe('tampered');

      const flipped = sealed.slice(0, -2) + (sealed.at(-2) === 'A' ? 'B' : 'A') + sealed.slice(-1);
      expect((yield* Effect.flip(openBytes(key, kid, flipped))).reason).toBe('tampered');

      const reset = yield* appKeyFor(newRootKey(), 'todo', 'prod');
      expect((yield* Effect.flip(openBytes(reset.key, reset.kid, sealed))).reason).toBe('other-key');
      expect((yield* Effect.flip(openBytes(key, kid, 'milk'))).reason).toBe('malformed');
      expect(isEnvelope('sealed1.abc')).toBe(false);
    }),
  );

  it.effect('seals files in chunks and refuses one cut short, reordered or changed', () =>
    Effect.gen(function* () {
      const { key, kid } = yield* appKeyFor(newRootKey(), 'todo', 'prod');
      for (const size of [0, 1, FILE_CHUNK_BYTES - 1, FILE_CHUNK_BYTES, FILE_CHUNK_BYTES * 2 + 5]) {
        const plain = crypto.getRandomValues(new Uint8Array(Math.min(size, 65_536)));
        const bytes = new Uint8Array(size);
        for (let i = 0; i < size; i += plain.length)
          bytes.set(plain.subarray(0, Math.min(plain.length, size - i)), i);
        const sealed = yield* sealBlob(key, kid, new Blob([bytes]));
        expect(sealed.type).toBe('application/octet-stream');
        const opened = yield* openBlob(key, kid, sealed, 'image/png');
        expect(opened.type).toBe('image/png');
        expect(new Uint8Array(yield* Effect.promise(() => opened.arrayBuffer()))).toEqual(bytes);
      }

      const big = new Uint8Array(FILE_CHUNK_BYTES * 2 + 5).fill(7);
      const sealedBlob = yield* sealBlob(key, kid, new Blob([big]));
      const sealed = new Uint8Array(yield* Effect.promise(() => sealedBlob.arrayBuffer()));
      const header = sealed.length - (big.length + 3 * 16);
      const chunk = FILE_CHUNK_BYTES + 16;
      // Cut at a chunk boundary: the new last chunk wasn't sealed as the last.
      const cut = new Blob([sealed.subarray(0, header + 2 * chunk)]);
      expect((yield* Effect.flip(openBlob(key, kid, cut, ''))).reason).toBe('tampered');
      // Two chunks swapped.
      const swapped = new Blob([
        sealed.subarray(0, header),
        sealed.subarray(header + chunk, header + 2 * chunk),
        sealed.subarray(header, header + chunk),
        sealed.subarray(header + 2 * chunk),
      ]);
      expect((yield* Effect.flip(openBlob(key, kid, swapped, ''))).reason).toBe('tampered');
      const changed = sealed.slice();
      changed[header + 10] = changed[header + 10]! ^ 1;
      expect((yield* Effect.flip(openBlob(key, kid, new Blob([changed]), ''))).reason).toBe('tampered');

      expect((yield* Effect.flip(openBlob(key, kid, new Blob([big]), ''))).reason).toBe('malformed');
      const reset = yield* appKeyFor(newRootKey(), 'todo', 'prod');
      expect((yield* Effect.flip(openBlob(reset.key, reset.kid, new Blob([sealed]), ''))).reason).toBe(
        'other-key',
      );
    }),
  );
});
