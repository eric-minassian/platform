/**
 * End-to-end encryption's keys and formats, shared by the SDK's browser
 * client (an app's side), the vault (`vault.<domain>`, which holds each
 * user's root key) and `plat dev`'s stand-in vault. WebCrypto only, so it
 * runs in browsers and Node alike.
 *
 *   root key  32 random bytes per user, made in the user's browser. The
 *             vault's server keeps it only wrapped: by each passkey's PRF
 *             output and by the recovery key (`wrapRoot`).
 *   app key   HKDF(root, app, stage), AES-256-GCM: one per app stage. The
 *             vault hands it to the app's own origin and no other
 *             (`answerHandoff`), which keeps it non-extractable.
 *   kid       HKDF(root, app, stage) under another label: names the app key in
 *             what it seals, so a value sealed before a reset reads as
 *             sealed with another key rather than as tampered with.
 *
 *   value     `sealed1.<kid>.<base64url(iv ‖ ciphertext ‖ tag)>`, with
 *             `sealed1.<kid>[.<bind>]` as additional data
 *   file      `SLD1` ‖ kid ‖ nonce prefix ‖ chunk size, then 64 KiB chunks
 *             (STREAM: each nonce holds the chunk's number and whether it's
 *             the last, so a file cut short or reordered fails to open)
 *   handoff   `<app origin>/__platform/vault/return?next=<path>#plat-vault=v1.<vault public key>.<iv ‖ wrapped app key>.<kid>.<state>`
 *
 * Every key is 256-bit symmetric but the handoff's X25519, which protects a
 * URL fragment that never crosses a network.
 */
import { Effect, Schema } from 'effect';
import { base64url, fromBase64url } from './base64url.ts';
import { type Hosts, resolveHost } from './hosts.ts';
import { platformNames } from './naming.ts';

/** The vault's app name: it serves at `vault.<domain>`. */
export const VAULT_APP = platformNames.vaultApp;

/** The vault's page that hands an app its key (`HandoffRequest` in the query). */
export const VAULT_UNLOCK_PATH = '/unlock';

/**
 * The SDK's route that tells an `e2ee` app's browser client where its vault
 * is and who is signed in (`VaultConfigBody`).
 */
export const VAULT_CONFIG_PATH = '/__platform/vault';

/** The fragment key a handoff's answer comes back under. */
export const HANDOFF_FRAGMENT = 'plat-vault';
/** The fragment key a handoff the vault didn't complete comes back under: `<code>.<state>`. */
export const HANDOFF_ERROR_FRAGMENT = 'plat-vault-error';

/**
 * The page on the app's origin the vault sends the browser back to, which
 * the SDK's server serves (never the app's code): it keeps the fragment in
 * the tab's `sessionStorage` (`VAULT_ANSWER_STORAGE_KEY`) and goes on to
 * `next`, a path on the origin, without it. Browsers carry a fragment through
 * redirects, so returning to one of the app's own pages would hand the answer
 * to wherever that page might redirect.
 */
export const VAULT_RETURN_PATH = '/__platform/vault/return';
/** The return page's script, served beside it (so a page CSP of `script-src 'self'` runs it). */
export const VAULT_RETURN_SCRIPT_PATH = '/__platform/vault/return.js';
/** Where the return page leaves the vault's fragment for the tab's vault client. */
export const VAULT_ANSWER_STORAGE_KEY = 'platform-vault-answer';

/** What a handoff comes back with: the answer (`answerHandoff`), or why there is none. */
export type HandoffOutcome =
  | { readonly answer: string }
  | { readonly error: HandoffErrorCode; readonly state: string };

/** The URL the vault sends the browser to with `outcome`: the return page on `to`'s origin, going on to `to`. */
export function handoffReturnUrl(to: string, outcome: HandoffOutcome): string {
  const page = new URL(to);
  const url = new URL(VAULT_RETURN_PATH, page.origin);
  url.searchParams.set('next', page.pathname + page.search);
  url.hash =
    'answer' in outcome
      ? `${HANDOFF_FRAGMENT}=${outcome.answer}`
      : `${HANDOFF_ERROR_FRAGMENT}=${outcome.error}.${outcome.state}`;
  return url.toString();
}

/** Why a handoff came back without a key. */
export const HandoffErrorCode = Schema.Literals(['cancelled', 'other-user', 'refused']);
export type HandoffErrorCode = typeof HandoffErrorCode.Type;

/** `GET VAULT_CONFIG_PATH`: the vault's origin, and the signed-in user's id or null. */
export const VaultConfigBody = Schema.Struct({
  vault: Schema.String,
  user: Schema.NullOr(Schema.String),
});
export type VaultConfigBody = typeof VaultConfigBody.Type;

/** The query of a request to `VAULT_UNLOCK_PATH`. */
export const HandoffRequest = Schema.Struct({
  /** Where to send the key: a page on the app's origin. */
  to: Schema.String,
  /** The app's one-time X25519 public key, base64url. */
  key: Schema.String,
  /** The user the app has signed in: the key must be theirs. */
  user: Schema.String,
  /** Pairs the answer with the request that asked for it. */
  state: Schema.String,
});
export type HandoffRequest = typeof HandoffRequest.Type;

/** The salt the vault's passkeys evaluate their PRF with. Not secret: each passkey's output is its own. */
export const PRF_SALT = new TextEncoder().encode('platform-vault/v1/prf');

/** Values sealed with the app key start with this. */
export const SEALED_PREFIX = 'sealed1';

/** The longest sealed value `Sealed` accepts by default (DynamoDB items hold 400 KB). */
export const MAX_SEALED_LENGTH = 262_144;

const FILE_MAGIC = new TextEncoder().encode('SLD1');
export const FILE_CHUNK_BYTES = 65_536;
const TAG_BYTES = 16;
const IV_BYTES = 12;
const NONCE_PREFIX_BYTES = 7;
const KID_BYTES = 8;
const ROOT_BYTES = 32;
const RECOVERY_BYTES = 20;

/** A sealed value or file that can't be opened: sealed with another key, changed, or not sealed at all. */
export class SealedUnreadable extends Schema.TaggedError<
  SealedUnreadable,
  { readonly brand: unique symbol }
>()('SealedUnreadable', {
  reason: Schema.Literals(['other-key', 'tampered', 'malformed']),
  message: Schema.String,
}) {}

/** A wrapped root key or a handoff that the secret given doesn't open. */
export class VaultKeyRefused extends Schema.TaggedError<VaultKeyRefused, { readonly brand: unique symbol }>()(
  'VaultKeyRefused',
  { message: Schema.String },
) {}

type Subtle = typeof globalThis.crypto.subtle;
/** A WebCrypto key, named without the DOM library: core is checked against Node's types. */
export type VaultKey = Awaited<ReturnType<Subtle['importKey']>>;
type KeyUsages = Parameters<Subtle['importKey']>[4];
type KeyPair = { readonly publicKey: VaultKey; readonly privateKey: VaultKey };

const enc = new TextEncoder();
const subtle = (): Subtle => globalThis.crypto.subtle;
const random = (n: number): Uint8Array<ArrayBuffer> => globalThis.crypto.getRandomValues(new Uint8Array(n));
const label = (...parts: string[]) => enc.encode(['platform-vault/v1', ...parts].join('\0'));
const ZERO_SALT = new Uint8Array(32);

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Bytes WebCrypto can take: a copy, so a view into a larger or shared buffer never is. */
const own = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes);

const hkdfBase = (ikm: Uint8Array) =>
  Effect.promise(() => subtle().importKey('raw', own(ikm), 'HKDF', false, ['deriveBits', 'deriveKey']));

const hkdfBits = (base: VaultKey, info: Uint8Array<ArrayBuffer>, bytes: number, salt = ZERO_SALT) =>
  Effect.promise(() =>
    subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, base, bytes * 8),
  ).pipe(Effect.map((bits) => new Uint8Array(bits)));

const aesKey = (raw: Uint8Array, usages: KeyUsages) =>
  Effect.promise(() => subtle().importKey('raw', own(raw), 'AES-GCM', false, usages));

const decrypt = (key: VaultKey, iv: Uint8Array, data: Uint8Array, aad: Uint8Array) =>
  Effect.tryPromise({
    try: () => subtle().decrypt({ name: 'AES-GCM', iv: own(iv), additionalData: own(aad) }, key, own(data)),
    catch: () => 'refused' as const,
  }).pipe(Effect.map((plain) => new Uint8Array(plain)));

const encrypt = (key: VaultKey, iv: Uint8Array, data: Uint8Array, aad: Uint8Array) =>
  Effect.promise(() =>
    subtle().encrypt({ name: 'AES-GCM', iv: own(iv), additionalData: own(aad) }, key, own(data)),
  ).pipe(Effect.map((sealed) => new Uint8Array(sealed)));

// ---------------------------------------------------------------------------
// The root key and what wraps it (the vault's side)

/** A new root key: 32 random bytes. */
export const newRootKey = (): Uint8Array<ArrayBuffer> => random(ROOT_BYTES);

/** What unwraps a root key: a passkey's PRF output, or a recovery key's bytes. */
export type WrapPurpose = 'passkey' | 'recovery';

/** `root` wrapped under `secret`: `w1.<base64url(iv ‖ ciphertext ‖ tag)>`. */
export const wrapRoot = Effect.fnUntraced(function* (
  root: Uint8Array,
  secret: Uint8Array,
  purpose: WrapPurpose,
) {
  const kek = yield* aesKey(yield* hkdfBits(yield* hkdfBase(secret), label('wrap', purpose), 32), [
    'encrypt',
  ]);
  const iv = random(IV_BYTES);
  return `w1.${base64url(concat(iv, yield* encrypt(kek, iv, root, label('root', purpose))))}`;
});

/** The root key `wrapRoot` wrapped, or `VaultKeyRefused` when `secret` isn't the one it was wrapped under. */
export const unwrapRoot = Effect.fnUntraced(function* (
  wrapped: string,
  secret: Uint8Array,
  purpose: WrapPurpose,
) {
  const data = wrapped.startsWith('w1.') ? decodeBase64url(wrapped.slice(3)) : undefined;
  if (!data || data.length !== IV_BYTES + ROOT_BYTES + TAG_BYTES)
    return yield* new VaultKeyRefused({ message: 'not a wrapped root key' });
  const kek = yield* aesKey(yield* hkdfBits(yield* hkdfBase(secret), label('wrap', purpose), 32), [
    'decrypt',
  ]);
  return yield* decrypt(
    kek,
    data.subarray(0, IV_BYTES),
    data.subarray(IV_BYTES),
    label('root', purpose),
  ).pipe(
    Effect.mapError(
      () =>
        new VaultKeyRefused({
          message:
            purpose === 'passkey'
              ? 'that passkey doesn’t unlock this key'
              : 'that recovery key doesn’t match',
        }),
    ),
  );
});

/**
 * The proof that a write to the vault's records comes from someone holding
 * the root key: the server keeps only `proofHash` of it, so a sign-in alone
 * (a phished password) can't replace the recovery key or add a passkey.
 */
export const writeProof = Effect.fnUntraced(function* (root: Uint8Array) {
  return base64url(yield* hkdfBits(yield* hkdfBase(root), label('write-proof'), 32));
});

/** What the vault's server keeps of a `writeProof`. */
export const proofHash = (proof: string) =>
  Effect.promise(() => subtle().digest('SHA-256', enc.encode(proof))).pipe(
    Effect.map((digest) => base64url(new Uint8Array(digest))),
  );

// ---------------------------------------------------------------------------
// Recovery keys: 160 random bits as 32 Crockford base32 characters, `XXXX-XXXX-…`

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A new recovery key, formatted to be written down. */
export function newRecoveryKey(): string {
  const bytes = random(RECOVERY_BYTES);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xffffff;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out.match(/.{4}/g)!.join('-');
}

/**
 * A recovery key's bytes, read the way people type: any case, with or
 * without dashes and spaces, `I`/`L` as 1 and `O` as 0. Undefined when it
 * isn't 32 such characters.
 */
export function parseRecoveryKey(input: string): Uint8Array<ArrayBuffer> | undefined {
  const chars = input.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  if (chars.length !== 32) return undefined;
  const out = new Uint8Array(RECOVERY_BYTES);
  let bits = 0;
  let value = 0;
  let at = 0;
  for (const c of chars) {
    const v = CROCKFORD.indexOf(c);
    if (v === -1) return undefined;
    value = ((value << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out[at++] = (value >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// App keys

/** The app stage an origin's key belongs to, or why the vault won't hand one there. */
export type VaultTarget =
  | { readonly origin: string; readonly app: string; readonly stage: string }
  | { readonly error: string };

/**
 * Which app stage a handoff's return URL belongs to. The vault decides with
 * this alone, in its own code, so whoever runs its server can't steer one
 * app's key to another origin: https on the domain's app hosts or their
 * `hosts` aliases, never a redirect host or the vault itself.
 */
export function vaultTarget(
  to: string,
  platform: { domain: string; hosts?: Hosts | undefined },
): VaultTarget {
  let url: URL;
  try {
    url = new URL(to);
  } catch {
    return { error: 'not a URL' };
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password)
    return { error: 'not an https page of an app' };
  const host = url.hostname.toLowerCase();
  const alias = platform.hosts?.[host];
  if (alias && !('app' in alias)) return { error: 'a host that only redirects' };
  const target = resolveHost(host, platform.domain, platform.hosts);
  if (!target) return { error: `not an app on ${platform.domain}` };
  if (target.app === VAULT_APP) return { error: 'the vault itself' };
  return { origin: url.origin, app: target.app, stage: target.stage };
}

/** The app key's raw bytes and its kid, for the vault to hand over. */
const appKeyMaterial = Effect.fnUntraced(function* (root: Uint8Array, app: string, stage: string) {
  const base = yield* hkdfBase(root);
  const raw = yield* hkdfBits(base, label('app-key', app, stage), 32);
  const kid = base64url(yield* hkdfBits(base, label('kid', app, stage), KID_BYTES));
  return { raw, kid };
});

/**
 * An app stage's key, non-extractable, and its kid: what `plat dev` and
 * tests use where no handoff happens.
 */
export const appKeyFor = Effect.fnUntraced(function* (root: Uint8Array, app: string, stage: string) {
  const { raw, kid } = yield* appKeyMaterial(root, app, stage);
  const key = yield* aesKey(raw, ['encrypt', 'decrypt']);
  raw.fill(0);
  return { key, kid };
});

// ---------------------------------------------------------------------------
// The handoff: the vault wraps an app's key to a one-time X25519 key the app made

const handoffKek = Effect.fnUntraced(function* (
  shared: Uint8Array,
  appPublic: Uint8Array,
  vaultPublic: Uint8Array,
  origin: string,
  state: string,
  usage: 'encrypt' | 'unwrapKey',
) {
  const bits = yield* hkdfBits(
    yield* hkdfBase(shared),
    label('handoff', origin, state),
    32,
    concat(appPublic, vaultPublic),
  );
  return yield* aesKey(bits, [usage]);
});

/** A one-time X25519 key pair (Node's types give `generateKey` no overload for one). */
const x25519Pair = (extractable: boolean) =>
  Effect.promise(
    () =>
      subtle().generateKey({ name: 'X25519' }, extractable, [
        'deriveBits',
      ]) as Promise<unknown> as Promise<KeyPair>,
  );

/**
 * What an app keeps (in its own IndexedDB) while the vault has its request.
 * The private key is PKCS#8 bytes, not a CryptoKey: WebKit stores an X25519
 * CryptoKey in IndexedDB but throws `DataCloneError` reading it back. It's
 * one-time, and opens nothing without the vault's answer to this `state`.
 */
export interface PendingHandoff {
  readonly state: string;
  readonly publicKey: string;
  readonly privateKey: Uint8Array;
}

/** Whether this runtime has what the handoff and sealing need (X25519 arrived in every engine by 2025). */
export const handoffSupported = (): Effect.Effect<boolean> =>
  Effect.tryPromise(() => subtle().generateKey({ name: 'X25519' }, false, ['deriveBits'])).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

/** A new request's one-time key pair and state. */
export const beginHandoff = Effect.fnUntraced(function* () {
  const pair = yield* x25519Pair(true);
  const publicKey = new Uint8Array(yield* Effect.promise(() => subtle().exportKey('raw', pair.publicKey)));
  const privateKey = new Uint8Array(
    yield* Effect.promise(() => subtle().exportKey('pkcs8', pair.privateKey)),
  );
  return {
    state: base64url(random(16)),
    publicKey: base64url(publicKey),
    privateKey,
  } satisfies PendingHandoff;
});

/**
 * The URL of the vault's page that answers `request`: `VAULT_UNLOCK_PATH`
 * under `vault`, which may have a path of its own (`plat dev`'s stand-in).
 */
export function handoffUrl(vault: string, request: HandoffRequest): string {
  const url = new URL(vault);
  url.pathname = url.pathname.replace(/\/$/, '') + VAULT_UNLOCK_PATH;
  for (const [k, v] of Object.entries(request)) url.searchParams.set(k, v);
  return url.toString();
}

/**
 * The vault's answer to a handoff: `target`'s key wrapped to the app's
 * one-time public key, bound to the origin and the request's state. The
 * caller puts it in the fragment of the return URL, and only that origin's
 * page reads it.
 */
export const answerHandoff = Effect.fnUntraced(function* (opts: {
  readonly root: Uint8Array;
  readonly target: { readonly origin: string; readonly app: string; readonly stage: string };
  readonly appPublicKey: string;
  readonly state: string;
}) {
  const appPublic = decodeBase64url(opts.appPublicKey);
  if (!appPublic || appPublic.length !== 32)
    return yield* new VaultKeyRefused({ message: 'the app’s public key is malformed' });
  const appKey = yield* Effect.tryPromise({
    try: () => subtle().importKey('raw', appPublic, { name: 'X25519' }, false, []),
    catch: () => new VaultKeyRefused({ message: 'the app’s public key is malformed' }),
  });
  const pair = yield* x25519Pair(true);
  const vaultPublic = new Uint8Array(yield* Effect.promise(() => subtle().exportKey('raw', pair.publicKey)));
  const shared = new Uint8Array(
    yield* Effect.promise(() =>
      subtle().deriveBits({ name: 'X25519', public: appKey }, pair.privateKey, 256),
    ),
  );
  const kek = yield* handoffKek(shared, appPublic, vaultPublic, opts.target.origin, opts.state, 'encrypt');
  const { raw, kid } = yield* appKeyMaterial(opts.root, opts.target.app, opts.target.stage);
  const iv = random(IV_BYTES);
  const wrapped = yield* encrypt(kek, iv, raw, enc.encode(kid));
  raw.fill(0);
  return ['v1', base64url(vaultPublic), base64url(concat(iv, wrapped)), kid, opts.state].join('.');
});

/** The state an answer names, to find its pending request by. */
export function handoffAnswerState(answer: string): string | undefined {
  const parts = answer.split('.');
  return parts.length === 5 && parts[0] === 'v1' ? parts[4] : undefined;
}

/** The app key from the vault's answer, non-extractable, and its kid. */
export const completeHandoff = Effect.fnUntraced(function* (
  answer: string,
  pending: PendingHandoff,
  origin: string,
) {
  const [v, vaultPublicText, wrappedText, kid, state] = answer.split('.');
  const vaultPublic = vaultPublicText ? decodeBase64url(vaultPublicText) : undefined;
  const wrapped = wrappedText ? decodeBase64url(wrappedText) : undefined;
  if (v !== 'v1' || !vaultPublic || !wrapped || !kid || state !== pending.state)
    return yield* new VaultKeyRefused({ message: 'the vault’s answer is malformed' });
  const vaultKey = yield* Effect.tryPromise({
    try: () => subtle().importKey('raw', vaultPublic, { name: 'X25519' }, false, []),
    catch: () => new VaultKeyRefused({ message: 'the vault’s answer is malformed' }),
  });
  const privateKey = yield* Effect.tryPromise({
    try: () =>
      subtle().importKey('pkcs8', own(pending.privateKey), { name: 'X25519' }, false, ['deriveBits']),
    catch: () => new VaultKeyRefused({ message: 'this request’s key is malformed' }),
  });
  const shared = new Uint8Array(
    yield* Effect.promise(() => subtle().deriveBits({ name: 'X25519', public: vaultKey }, privateKey, 256)),
  );
  const kek = yield* handoffKek(
    shared,
    decodeBase64url(pending.publicKey) ?? new Uint8Array(),
    vaultPublic,
    origin,
    state,
    'unwrapKey',
  );
  const key = yield* Effect.tryPromise({
    try: () =>
      subtle().unwrapKey(
        'raw',
        own(wrapped.subarray(IV_BYTES)),
        kek,
        { name: 'AES-GCM', iv: own(wrapped.subarray(0, IV_BYTES)), additionalData: enc.encode(kid) },
        'AES-GCM',
        false,
        ['encrypt', 'decrypt'],
      ),
    catch: () => new VaultKeyRefused({ message: 'the vault’s answer doesn’t open with this request’s key' }),
  });
  return { key, kid };
});

// ---------------------------------------------------------------------------
// Sealed values

/** A sealed value's parts, or undefined for a string that isn't one. */
export function parseEnvelope(envelope: string): { kid: string; data: Uint8Array<ArrayBuffer> } | undefined {
  const parts = envelope.split('.');
  if (parts.length !== 3 || parts[0] !== SEALED_PREFIX || !parts[1] || !parts[2]) return undefined;
  const data = decodeBase64url(parts[2]);
  return data && data.length >= IV_BYTES + TAG_BYTES ? { kid: parts[1], data } : undefined;
}

/** Whether `value` has a sealed value's form (it says nothing about which key sealed it). */
export const isEnvelope = (value: string): boolean => parseEnvelope(value) !== undefined;

const valueAad = (kid: string, bind: string | undefined) =>
  enc.encode(bind === undefined ? `${SEALED_PREFIX}.${kid}` : `${SEALED_PREFIX}.${kid}.${bind}`);

/** `plain` sealed with the app key; `bind` (a document's id) must be given again to open it. */
export const sealBytes = Effect.fnUntraced(function* (
  key: VaultKey,
  kid: string,
  plain: Uint8Array,
  bind?: string,
) {
  const iv = random(IV_BYTES);
  const sealed = yield* encrypt(key, iv, plain, valueAad(kid, bind));
  return `${SEALED_PREFIX}.${kid}.${base64url(concat(iv, sealed))}`;
});

/** What `sealBytes` sealed, or why it can't be read with this key and `bind`. */
export const openBytes = Effect.fnUntraced(function* (
  key: VaultKey,
  kid: string,
  envelope: string,
  bind?: string,
) {
  const parsed = parseEnvelope(envelope);
  if (!parsed) return yield* new SealedUnreadable({ reason: 'malformed', message: 'not a sealed value' });
  if (parsed.kid !== kid)
    return yield* new SealedUnreadable({
      reason: 'other-key',
      message: 'sealed with another key: one from before this user’s encryption was reset',
    });
  return yield* decrypt(
    key,
    parsed.data.subarray(0, IV_BYTES),
    parsed.data.subarray(IV_BYTES),
    valueAad(kid, bind),
  ).pipe(
    Effect.mapError(
      () =>
        new SealedUnreadable({
          reason: 'tampered',
          message:
            bind === undefined
              ? 'the sealed value was changed, or it was sealed bound to a document'
              : 'the sealed value was changed, or it belongs to another document',
        }),
    ),
  );
});

// ---------------------------------------------------------------------------
// Sealed files

const fileNonce = (prefix: Uint8Array, counter: number, last: boolean) => {
  const nonce = new Uint8Array(IV_BYTES);
  nonce.set(prefix);
  new DataView(nonce.buffer).setUint32(NONCE_PREFIX_BYTES, counter);
  nonce[IV_BYTES - 1] = last ? 1 : 0;
  return nonce;
};

const readBytes = (blob: Blob) =>
  Effect.promise(() => blob.arrayBuffer()).pipe(Effect.map((b) => new Uint8Array(b)));

/** `file` sealed with the app key, in chunks: a Blob of type `application/octet-stream`. */
export const sealBlob = Effect.fnUntraced(function* (key: VaultKey, kid: string, file: Blob) {
  const kidBytes = enc.encode(kid);
  const prefix = random(NONCE_PREFIX_BYTES);
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, FILE_CHUNK_BYTES);
  const header = concat(FILE_MAGIC, Uint8Array.of(kidBytes.length), kidBytes, prefix, size);
  const parts: Uint8Array<ArrayBuffer>[] = [header];
  const chunks = Math.max(1, Math.ceil(file.size / FILE_CHUNK_BYTES));
  for (let i = 0; i < chunks; i++) {
    const plain = yield* readBytes(file.slice(i * FILE_CHUNK_BYTES, (i + 1) * FILE_CHUNK_BYTES));
    parts.push(yield* encrypt(key, fileNonce(prefix, i, i === chunks - 1), plain, header));
  }
  return new Blob(parts, { type: 'application/octet-stream' });
});

/** What `sealBlob` sealed, as a Blob of `type`, or why it can't be opened with this key. */
export const openBlob = Effect.fnUntraced(function* (key: VaultKey, kid: string, sealed: Blob, type: string) {
  const malformed = new SealedUnreadable({ reason: 'malformed', message: 'not a sealed file' });
  const head = yield* readBytes(sealed.slice(0, FILE_MAGIC.length + 1 + 255));
  if (head.length < FILE_MAGIC.length + 1 || FILE_MAGIC.some((b, i) => head[i] !== b))
    return yield* malformed;
  const kidLength = head[FILE_MAGIC.length]!;
  const headerLength = FILE_MAGIC.length + 1 + kidLength + NONCE_PREFIX_BYTES + 4;
  if (head.length < headerLength) return yield* malformed;
  const header = head.subarray(0, headerLength);
  const fileKid = new TextDecoder().decode(
    header.subarray(FILE_MAGIC.length + 1, FILE_MAGIC.length + 1 + kidLength),
  );
  if (fileKid !== kid)
    return yield* new SealedUnreadable({
      reason: 'other-key',
      message: 'sealed with another key: one from before this user’s encryption was reset',
    });
  const prefix = header.subarray(FILE_MAGIC.length + 1 + kidLength, headerLength - 4);
  const chunkBytes = new DataView(header.buffer, header.byteOffset + headerLength - 4, 4).getUint32(0);
  if (chunkBytes === 0) return yield* malformed;
  const body = sealed.size - headerLength;
  const sealedChunk = chunkBytes + TAG_BYTES;
  const chunks = Math.ceil(body / sealedChunk);
  if (chunks === 0 || body - (chunks - 1) * sealedChunk < TAG_BYTES) return yield* malformed;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let i = 0; i < chunks; i++) {
    const from = headerLength + i * sealedChunk;
    const data = yield* readBytes(sealed.slice(from, Math.min(from + sealedChunk, sealed.size)));
    parts.push(
      yield* decrypt(key, fileNonce(prefix, i, i === chunks - 1), data, header).pipe(
        Effect.mapError(
          () =>
            new SealedUnreadable({ reason: 'tampered', message: 'the sealed file was changed or cut short' }),
        ),
      ),
    );
  }
  return new Blob(parts, { type });
});

function decodeBase64url(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  try {
    return fromBase64url(text);
  } catch {
    return undefined;
  }
}
