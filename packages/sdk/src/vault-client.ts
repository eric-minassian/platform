/**
 * The browser's side of end-to-end encryption (`e2ee`): the app key, kept
 * non-extractable in the app origin's own IndexedDB, and what seals and
 * opens with it. The key comes from the vault by a redirect (core
 * `vault.ts`): `unlock` goes there with a one-time public key, and the vault
 * comes back to the platform's return page with the key wrapped to it in
 * the URL's fragment. That page leaves it in the tab's `sessionStorage` for
 * the first use of the client on the page it goes on to.
 *
 * The key belongs to the user who asked for it: a page whose session has
 * ended, or is someone else's, drops it (`GET /__platform/vault` says who is
 * signed in), so signing out forgets it.
 */
import {
  beginHandoff,
  completeHandoff,
  HANDOFF_ERROR_FRAGMENT,
  HANDOFF_FRAGMENT,
  type HandoffErrorCode,
  handoffAnswerState,
  handoffSupported,
  handoffUrl,
  openBlob,
  openBytes,
  type PendingHandoff,
  sealBlob,
  sealBytes,
  SealedUnreadable,
  VAULT_CONFIG_PATH,
  VaultConfigBody,
  type VaultKey,
} from '@ericminassian/platform-core/vault';
import { Effect, Option, Schema, Stream, SubscriptionRef } from 'effect';
import { payloadCodec } from './payload.ts';
import { makeSealed, type SealableSchema, type Sealed, sealedSchemaOf } from './sealed.ts';

/**
 * Where the client stands on this page:
 * - `unlocked`: the app key is here; `seal` and `open` work.
 * - `locked`: the signed-in user's key isn't on this device yet: `unlock`
 *   gets it. `lastAttempt` says how the last trip to the vault ended, when it
 *   came back without one (`cancelled` by the user, `other-user` signed in
 *   there, `refused` request, or `failed` to read the answer).
 * - `signed-out`: nobody is signed in; sign in first.
 * - `unsupported`: this browser lacks WebCrypto's X25519 or IndexedDB.
 * - `off`: the app doesn't declare `e2ee`.
 */
export type VaultStatus =
  | { readonly state: 'unlocked' }
  | { readonly state: 'locked'; readonly lastAttempt?: HandoffErrorCode | 'failed' }
  | { readonly state: 'signed-out' }
  | { readonly state: 'unsupported' }
  | { readonly state: 'off' };

/** `seal`, `open` or `unlock` while the client can't: `state` is why (`VaultStatus`). */
export class VaultLocked extends Schema.TaggedError<VaultLocked, { readonly brand: unique symbol }>()(
  'VaultLocked',
  {
    state: Schema.Literals(['locked', 'signed-out', 'unsupported', 'off']),
    message: Schema.String,
  },
) {}

/** What the client keeps in the app origin's IndexedDB. */
export interface VaultStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

/** The page's own fetch, location and storage; tests pass their own. */
export interface VaultEnv {
  readonly fetch: (
    url: string,
    init?: { readonly credentials?: 'same-origin' },
  ) => Promise<{
    readonly status: number;
    json(): Promise<unknown>;
  }>;
  readonly location: { readonly href: string; readonly origin: string; assign(url: string): void };
  /**
   * The fragment the vault came back with, which the return page
   * (`VAULT_RETURN_PATH`) left in this tab's `sessionStorage`, removed as
   * it's read; null when there's none.
   */
  readonly takeAnswer: () => string | null;
  readonly store: () => Promise<VaultStore>;
  readonly now: () => number;
}

interface KeyRecord {
  readonly user: string;
  readonly kid: string;
  readonly key: VaultKey;
}

interface PendingRecord extends PendingHandoff {
  readonly user: string;
  readonly at: number;
}

/** `value` sealed with `key` as JSON its schema encodes (the client's `seal`, and `PlatformTest.seal`). */
export const sealValue = <S extends SealableSchema>(
  key: { readonly key: VaultKey; readonly kid: string },
  schema: S,
  value: S['Type'],
  bind?: string,
): Effect.Effect<Sealed<S['Type']>> =>
  Effect.gen(function* () {
    const json = yield* Schema.encodeUnknownEffect(payloadCodec(schema))(value).pipe(
      Effect.catch((error) =>
        Effect.die(new Error(`Vault.seal: the value doesn't match its schema: ${error.message}`)),
      ),
    );
    const envelope = yield* sealBytes(key.key, key.kid, new TextEncoder().encode(JSON.stringify(json)), bind);
    return makeSealed<S['Type']>(envelope, schema);
  });

/** What `sealValue` sealed, decoded with its field's schema (or `options.schema`). */
export const openValue = <A>(
  key: { readonly key: VaultKey; readonly kid: string },
  sealed: Sealed<A>,
  options: { readonly bind?: string; readonly schema?: Schema.Codec<A, unknown> } = {},
): Effect.Effect<A, SealedUnreadable> =>
  Effect.gen(function* () {
    const schema = options.schema ?? sealedSchemaOf(sealed);
    if (!schema) return yield* Effect.die(new Error('Vault.open: this value has no schema; pass `schema`'));
    const plain = yield* openBytes(key.key, key.kid, sealed.envelope, options.bind);
    const json = yield* Effect.try({
      try: () => JSON.parse(new TextDecoder().decode(plain)) as unknown,
      catch: () => new SealedUnreadable({ reason: 'malformed', message: 'the sealed value isn’t JSON' }),
    });
    return yield* Schema.decodeUnknownEffect(payloadCodec(schema))(json).pipe(
      Effect.map((a) => a as A),
      Effect.mapError(
        (error) =>
          new SealedUnreadable({
            reason: 'malformed',
            message: `the sealed value doesn't match its schema: ${error.message}`,
          }),
      ),
    );
  });

const KEY_RECORD = 'key';
const PENDING_RECORD = 'pending';
/** A trip to the vault that takes longer than this is abandoned: its answer is ignored. */
const PENDING_MS = 30 * 60_000;

const decodeConfig = Schema.decodeUnknownOption(VaultConfigBody);
const ErrorCode = Schema.Literals(['cancelled', 'other-user', 'refused']);
const isErrorCode = Schema.is(ErrorCode);

const messages: Record<VaultLocked['state'], string> = {
  locked: 'The vault hasn’t given this device the key yet: call Vault.unlock()',
  'signed-out': 'Nobody is signed in: sign in before using the vault',
  unsupported: 'This browser can’t hold the key (it lacks WebCrypto X25519 or IndexedDB)',
  off: 'End-to-end encryption is off for this app: add `e2ee: true` to plat.config.ts',
};

/** A vault client over `env`: one per page in the browser (`Vault`), one per test elsewhere. */
export function makeVaultClient(env: VaultEnv) {
  const status = Effect.runSync(SubscriptionRef.make<VaultStatus>({ state: 'locked' }));
  let key: KeyRecord | undefined;
  let config: VaultConfigBody | undefined;

  // Opened once per client; a browser without IndexedDB (or one refusing it) fails here.
  const store = Effect.runSync(Effect.cached(Effect.tryPromise(() => env.store())));
  const read = (name: string) =>
    Effect.flatMap(Effect.orDie(store), (s) => Effect.promise(() => s.get(name)));
  const write = (name: string, value: unknown) =>
    Effect.flatMap(Effect.orDie(store), (s) => Effect.promise(() => s.set(name, value)));
  const remove = (name: string) =>
    Effect.flatMap(Effect.orDie(store), (s) => Effect.promise(() => s.delete(name)));

  /** The vault's answer (or refusal), as the return page left it. */
  const takeAnswer = Effect.gen(function* () {
    const fragment = new URLSearchParams(env.takeAnswer() ?? '');
    const answer = fragment.get(HANDOFF_FRAGMENT);
    const refusal = fragment.get(HANDOFF_ERROR_FRAGMENT);
    if (answer === null && refusal === null) return undefined;

    const pending = (yield* read(PENDING_RECORD)) as PendingRecord | undefined;
    const fresh = pending && env.now() - pending.at < PENDING_MS ? pending : undefined;
    if (refusal !== null) {
      const [code, state] = refusal.split('.');
      if (!fresh || state !== fresh.state) return undefined;
      yield* remove(PENDING_RECORD);
      return { lastAttempt: isErrorCode(code) ? code : ('failed' as const) };
    }
    if (!fresh || handoffAnswerState(answer!) !== fresh.state) return undefined;
    yield* remove(PENDING_RECORD);
    const opened = yield* Effect.result(completeHandoff(answer!, fresh, env.location.origin));
    if (opened._tag === 'Failure') return { lastAttempt: 'failed' as const };
    const record: KeyRecord = { user: fresh.user, kid: opened.success.kid, key: opened.success.key };
    yield* write(KEY_RECORD, record);
    return undefined;
  });

  const readConfig = Effect.tryPromise(() =>
    env.fetch(VAULT_CONFIG_PATH, { credentials: 'same-origin' }).then(async (r) => ({
      status: r.status,
      body: r.status === 200 ? await r.json() : undefined,
    })),
  ).pipe(Effect.option);

  /** Runs once per client: reads an answer the page came back with, then who is signed in. */
  const init = Effect.runSync(
    Effect.cached(
      Effect.gen(function* () {
        if (!(yield* handoffSupported())) return { state: 'unsupported' } as const;
        if (yield* Effect.isFailure(store)) return { state: 'unsupported' } as const;
        const returned = yield* takeAnswer;
        const held = (yield* read(KEY_RECORD)) as KeyRecord | undefined;
        const answer = yield* readConfig;
        if (Option.isNone(answer)) {
          // Offline: the key this device holds still opens what's cached here.
          if (held) key = held;
          return held ? ({ state: 'unlocked' } as const) : ({ state: 'locked', ...returned } as const);
        }
        if (answer.value.status === 404) return { state: 'off' } as const;
        const body = Option.getOrUndefined(decodeConfig(answer.value.body));
        if (!body) return { state: 'locked', lastAttempt: 'failed' } as const;
        config = body;
        if (body.user === null) {
          if (held) yield* remove(KEY_RECORD);
          return { state: 'signed-out' } as const;
        }
        if (held && held.user === body.user) {
          key = held;
          return { state: 'unlocked' } as const;
        }
        if (held) yield* remove(KEY_RECORD);
        return { state: 'locked', ...returned } as const;
      }).pipe(
        Effect.tap((s: VaultStatus) => SubscriptionRef.set(status, s)),
        Effect.catchDefect((defect) =>
          Effect.as(
            Effect.sync(() => console.error('vault: could not read this device’s key', defect)),
            { state: 'locked', lastAttempt: 'failed' } as const satisfies VaultStatus,
          ).pipe(Effect.tap((s) => SubscriptionRef.set(status, s))),
        ),
      ),
    ),
  );

  const held = Effect.gen(function* () {
    const s = yield* init;
    if (s.state === 'unlocked' && key) return key;
    const state = s.state === 'unlocked' ? 'locked' : s.state;
    return yield* new VaultLocked({ state, message: messages[state] });
  });

  return {
    /** Where the client stands (`VaultStatus`), once it has read this page's answer and session. */
    status: Effect.flatMap(init, () => SubscriptionRef.get(status)),

    /** The status now, then each change (`unlock` leaves the page; `forget` locks). */
    statusChanges: Stream.unwrap(Effect.as(init, SubscriptionRef.changes(status))),

    /**
     * Goes to the vault for the signed-in user's key and comes back to
     * `returnTo` (a path on this origin; default: this page) with it. The
     * first time, the vault sets the user's encryption up. Leaves the page,
     * so the effect doesn't complete: save anything unsaved first.
     */
    unlock: (options: { readonly returnTo?: string } = {}): Effect.Effect<never, VaultLocked> =>
      Effect.gen(function* () {
        const s = yield* init;
        if (s.state !== 'locked' && s.state !== 'unlocked')
          return yield* new VaultLocked({ state: s.state, message: messages[s.state] });
        if (!config?.user)
          return yield* new VaultLocked({ state: 'signed-out', message: messages['signed-out'] });
        const pending = yield* beginHandoff();
        const record: PendingRecord = { ...pending, user: config.user, at: env.now() };
        yield* write(PENDING_RECORD, record);
        const to = new URL(options.returnTo ?? env.location.href, env.location.origin);
        if (to.origin !== env.location.origin)
          return yield* Effect.die(new Error('Vault.unlock: returnTo must be a path on this origin'));
        to.hash = '';
        env.location.assign(
          handoffUrl(config.vault, {
            to: to.toString(),
            key: pending.publicKey,
            user: config.user,
            state: pending.state,
          }),
        );
        return yield* Effect.never;
      }),

    /**
     * `value` sealed with the user's key, checked against `schema` (the one
     * its `Sealed` field declares). With `bind`, the same `bind` (say, the
     * document's id) must be given to open it, so a sealed value moved to
     * another document doesn't open there.
     */
    seal: <S extends SealableSchema>(
      schema: S,
      value: S['Type'],
      options: { readonly bind?: string } = {},
    ): Effect.Effect<Sealed<S['Type']>, VaultLocked> =>
      Effect.flatMap(held, (k) => sealValue(k, schema, value, options.bind)),

    /**
     * What `sealed` holds, decoded with its field's schema (or `schema`).
     * `SealedUnreadable` when it was sealed with another key (before a
     * reset), changed, sealed bound to another `bind`, or doesn't decode.
     */
    open: <A>(
      sealed: Sealed<A>,
      options: { readonly bind?: string; readonly schema?: Schema.Codec<A, unknown> } = {},
    ): Effect.Effect<A, VaultLocked | SealedUnreadable> =>
      Effect.flatMap(held, (k) => openValue(k, sealed, options)),

    /** `file` sealed with the user's key, for a private store: an `application/octet-stream` Blob. */
    sealFile: (file: Blob): Effect.Effect<Blob, VaultLocked> =>
      Effect.flatMap(held, (k) => sealBlob(k.key, k.kid, file)),

    /** What `sealFile` sealed, as a Blob of `type`. */
    openFile: (
      sealed: Blob,
      options: { readonly type?: string } = {},
    ): Effect.Effect<Blob, VaultLocked | SealedUnreadable> =>
      Effect.flatMap(held, (k) => openBlob(k.key, k.kid, sealed, options.type ?? '')),

    /** Drops the key from this device for this app. `unlock` gets it again. */
    forget: (): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* init;
        key = undefined;
        yield* remove(KEY_RECORD);
        const s = yield* SubscriptionRef.get(status);
        if (s.state === 'unlocked') yield* SubscriptionRef.set(status, { state: 'locked' });
      }),
  };
}

export type VaultClient = ReturnType<typeof makeVaultClient>;

// ---------------------------------------------------------------- the browser's storage

const DB_NAME = 'platform-vault';
const DB_STORE = 'records';

/** An IndexedDB request (the SDK builds without the DOM's types). */
interface IdbRequest<A> {
  readonly result: A;
  readonly error: unknown;
  addEventListener(type: 'success' | 'error' | 'upgradeneeded', listener: () => void): void;
}

const request = <A>(r: IdbRequest<A>) =>
  new Promise<A>((resolve, reject) => {
    // Reading `result` can throw (a record the browser can't deserialize), which would otherwise
    // leave the promise pending forever.
    r.addEventListener('success', () => {
      try {
        resolve(r.result);
      } catch (error) {
        reject(error instanceof Error ? error : new Error('IndexedDB couldn’t read the record'));
      }
    });
    r.addEventListener('error', () =>
      reject(r.error instanceof Error ? r.error : new Error('IndexedDB refused the request')),
    );
  });

interface IdbLike {
  open(name: string, version: number): IdbRequest<IdbDatabaseLike>;
}
interface IdbDatabaseLike {
  readonly objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string): unknown;
  transaction(
    store: string,
    mode: 'readonly' | 'readwrite',
  ): {
    objectStore(name: string): {
      get(key: string): IdbRequest<unknown>;
      put(value: unknown, key: string): IdbRequest<unknown>;
      delete(key: string): IdbRequest<unknown>;
    };
  };
}

/** The app origin's IndexedDB: structured clone keeps a CryptoKey non-extractable as it stores it. */
export async function indexedDbStore(idb: IdbLike): Promise<VaultStore> {
  const open = idb.open(DB_NAME, 1);
  open.addEventListener('upgradeneeded', () => {
    if (!open.result.objectStoreNames.contains(DB_STORE)) open.result.createObjectStore(DB_STORE);
  });
  const db = await request(open);
  const objects = (mode: 'readonly' | 'readwrite') => db.transaction(DB_STORE, mode).objectStore(DB_STORE);
  return {
    get: (key) => request(objects('readonly').get(key)),
    set: async (key, value) => {
      await request(objects('readwrite').put(value, key));
    },
    delete: async (key) => {
      await request(objects('readwrite').delete(key));
    },
  };
}
