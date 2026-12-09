/**
 * The root keys this device holds unlocked, until it's locked: so once a
 * device is unlocked, a handoff for any app is a redirect without a prompt.
 *
 * Each is kept in the vault origin's IndexedDB, encrypted under a
 * non-extractable AES-GCM key made for it (stored beside it), with the
 * user's id as additional data. A copy stays in memory for the page's life,
 * so a browser without IndexedDB (some private windows) still completes the
 * handoff it unlocked for.
 */
import { Context, Effect, Layer, Option, Schema } from 'effect';
import type { VaultUser } from '../../../src/domain.ts';

interface StoredRoot {
  readonly userId: string;
  readonly email?: string;
  readonly key: CryptoKey;
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly sealed: ArrayBuffer;
}

const DB = 'vault';
const STORE = 'roots';

const failure = (error: DOMException | null) => error ?? new Error('IndexedDB failed');

const request = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.addEventListener('success', () => resolve(r.result));
    r.addEventListener('error', () => reject(failure(r.error)));
  });

const openDb = () => {
  const r = indexedDB.open(DB, 1);
  r.addEventListener('upgradeneeded', () => r.result.createObjectStore(STORE, { keyPath: 'userId' }));
  return request(r);
};

/** Runs `f` in one transaction on the store, resolving once the transaction commits. */
const withStore = async <T>(
  mode: IDBTransactionMode,
  f: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> => {
  const db = await openDb();
  try {
    const tx = db.transaction(STORE, mode);
    const result = request(f(tx.objectStore(STORE)));
    await new Promise<void>((resolve, reject) => {
      tx.addEventListener('complete', () => resolve());
      tx.addEventListener('error', () => reject(failure(tx.error)));
      tx.addEventListener('abort', () => reject(failure(tx.error)));
    });
    return await result;
  } finally {
    db.close();
  }
};

/** The device couldn't forget what it holds: the browser refused to clear the vault's storage. */
export class DeviceError extends Schema.TaggedError<DeviceError, { readonly brand: unique symbol }>()(
  'DeviceError',
  {
    message: Schema.String,
  },
) {}

const aad = (userId: string) => new TextEncoder().encode(`platform-vault/device/${userId}`);

export class Device extends Context.Service<
  Device,
  {
    /** The root key the device holds for `userId`, if it holds one. */
    read(userId: string): Effect.Effect<Option.Option<Uint8Array<ArrayBuffer>>>;
    /** The users whose root keys the device holds. */
    readonly users: Effect.Effect<ReadonlyArray<VaultUser>>;
    /** Holds `root` for `user`, replacing what the device held for them. */
    keep(user: VaultUser, root: Uint8Array): Effect.Effect<void>;
    /** Forgets every root key the device holds. */
    readonly lock: Effect.Effect<void, DeviceError>;
  }
>()('vault/Device') {
  static readonly layer = Layer.sync(Device, () => {
    const memory = new Map<string, { readonly user: VaultUser; readonly root: Uint8Array<ArrayBuffer> }>();

    const fromDb = (userId: string) =>
      Effect.tryPromise(async () => {
        const stored = (await withStore('readonly', (s) => s.get(userId))) as StoredRoot | undefined;
        if (!stored) return undefined;
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: stored.iv, additionalData: aad(userId) },
          stored.key,
          stored.sealed,
        );
        return {
          user: { id: stored.userId, ...(stored.email === undefined ? {} : { email: stored.email }) },
          root: new Uint8Array(plain),
        };
      }).pipe(Effect.orElseSucceed(() => undefined));

    const read = (userId: string) =>
      Effect.suspend(() => {
        const held = memory.get(userId);
        if (held) return Effect.succeedSome(held.root);
        return fromDb(userId).pipe(
          Effect.map((found) => {
            if (!found) return Option.none();
            memory.set(userId, found);
            return Option.some(found.root);
          }),
        );
      });

    const users = Effect.tryPromise(
      () => withStore('readonly', (s) => s.getAll()) as Promise<StoredRoot[]>,
    ).pipe(
      Effect.map((stored) =>
        stored.map((s) => ({ id: s.userId, ...(s.email === undefined ? {} : { email: s.email }) })),
      ),
      Effect.orElseSucceed(() => [] as VaultUser[]),
      Effect.map((stored) => {
        const all = new Map(stored.map((u) => [u.id, u]));
        for (const { user } of memory.values()) all.set(user.id, user);
        return [...all.values()];
      }),
    );

    const keep = (user: VaultUser, root: Uint8Array) =>
      Effect.suspend(() => {
        const copy = new Uint8Array(root);
        memory.set(user.id, { user, root: copy });
        return Effect.tryPromise(async () => {
          const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
            'encrypt',
            'decrypt',
          ]);
          const iv = crypto.getRandomValues(new Uint8Array(12));
          const sealed = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv, additionalData: aad(user.id) },
            key,
            copy,
          );
          const stored: StoredRoot = {
            userId: user.id,
            ...(user.email === undefined ? {} : { email: user.email }),
            key,
            iv,
            sealed,
          };
          await withStore('readwrite', (s) => s.put(stored));
        }).pipe(
          // Without IndexedDB the page still holds it until it's closed.
          Effect.ignore,
        );
      });

    const lock = Effect.suspend(() => {
      memory.clear();
      return Effect.tryPromise({
        try: () => withStore('readwrite', (s) => s.clear()),
        catch: () => new DeviceError({ message: 'This browser didn’t let the vault clear its storage' }),
      });
    }).pipe(Effect.asVoid);

    return Device.of({ read, users, keep, lock });
  });

  /** A device in memory alone, for tests. */
  static readonly layerMemory = Layer.sync(Device, () => {
    const memory = new Map<string, { readonly user: VaultUser; readonly root: Uint8Array<ArrayBuffer> }>();
    return Device.of({
      read: (userId) => Effect.sync(() => Option.fromNullishOr(memory.get(userId)?.root)),
      users: Effect.sync(() => [...memory.values()].map((v) => v.user)),
      keep: (user, root) => Effect.sync(() => void memory.set(user.id, { user, root: new Uint8Array(root) })),
      lock: Effect.sync(() => memory.clear()),
    });
  });
}
