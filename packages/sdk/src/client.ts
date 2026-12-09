/**
 * `@ericminassian/platform/client`: realtime for the browser, as streams over
 * the page's one WebSocket, the paths of public stores' files, product
 * analytics and feature flags through the platform's analytics agent, and
 * end-to-end encryption's `Vault`.
 *
 *   import { RealtimeClient, storageUrl, track, flag } from '@ericminassian/platform/client';
 *
 *   RealtimeClient.subscribe('board', BoardEvent).pipe(Stream.runForEach(draw));
 *   RealtimeClient.status.pipe(Stream.filter((s) => s === 'connected'), Stream.runForEach(refetch));
 *   fetch(storageUrl('snapshots', 'fires/latest.json'));
 *   track('list.shared', { size: 3 });
 *   if (await flag('new-board')) …
 *
 * Channel names, event types, store names, tracked events and flags come from
 * `plat.config.ts` when the web project's TypeScript program includes it.
 * Browser-safe: nothing here reaches Node or AWS code.
 *
 * CONTRACT: documented in templates/app/AGENTS.md. Keep stable.
 */
import { AGENT_PATH_PREFIX } from '@ericminassian/platform-core/analytics';
import { storagePath } from '@ericminassian/platform-core/storage';
import { type SealedUnreadable, VAULT_ANSWER_STORAGE_KEY } from '@ericminassian/platform-core/vault';
import { Effect, Queue, Schema, Stream } from 'effect';
import { type AgentCall, FLAG_TIMEOUT_MS, MAX_QUEUED_CALLS, type PlatformGlobal } from './agent/protocol.ts';
import { payloadCodec } from './payload.ts';
import { createRealtimeClient, type RealtimeEnv, type RealtimeStatus } from './realtime-client.ts';
import type {
  ChannelSubscription,
  FlagName,
  FlagValue,
  PublicStoreName,
  SubscriptionEvent,
  TrackArgs,
  TrackedEventName,
} from './register.ts';
import type { SealableSchema, Sealed } from './sealed.ts';
import {
  indexedDbStore,
  makeVaultClient,
  type VaultClient,
  type VaultEnv,
  type VaultLocked,
} from './vault-client.ts';

export type { RealtimeStatus } from './realtime-client.ts';
export { isSealed, Sealed } from './sealed.ts';
export { VaultLocked, type VaultStatus } from './vault-client.ts';
export { SealedUnreadable } from '@ericminassian/platform-core/vault';
export type {
  ChannelEvent,
  ChannelSubscription,
  FlagName,
  FlagValue,
  PublicStoreName,
  SubscriptionEvent,
  TrackedEventName,
  TrackedProps,
} from './register.ts';

/**
 * The same-origin path the edge serves a public store's file at:
 * `storageUrl('snapshots', 'fires/latest.json')` →
 * `/__platform/storage/snapshots/fires/latest.json`.
 */
export const storageUrl = (store: PublicStoreName, key: string): string => storagePath(store, key);

/** The page's own WebSocket, fetch, location, document and timers. */
function browserEnv(): RealtimeEnv {
  const g = globalThis as unknown as {
    WebSocket: RealtimeEnv['WebSocket'];
    fetch: RealtimeEnv['fetch'];
    location: RealtimeEnv['location'];
    document?: RealtimeEnv['document'];
  };
  if (typeof g.WebSocket !== 'function' || !g.location)
    throw new Error('@ericminassian/platform/client runs in the browser (it needs WebSocket and location)');
  return {
    WebSocket: g.WebSocket,
    fetch: (url, init) => g.fetch(url, init),
    location: g.location,
    ...(g.document ? { document: g.document } : {}),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
    random: () => Math.random(),
    report: (message, error) => (error === undefined ? console.warn(message) : console.error(message, error)),
  };
}

let client: ReturnType<typeof createRealtimeClient> | undefined;
/** One connection per page, created on first use, so importing this module (e.g. while server-rendering) touches nothing. */
const page = () => {
  client ??= createRealtimeClient(browserEnv());
  return client;
};

export const RealtimeClient = {
  /**
   * Events published to `channel` (or below a declared `prefix/*`) while the
   * stream runs, decoded with `schema`: the one `plat.config.ts` declares for
   * the channel (`channel(BoardEvent)`). It subscribes when it starts and
   * unsubscribes when it ends. An event that doesn't decode is reported and
   * skipped. Events aren't stored: pair it with `status` to re-read on reconnect.
   */
  subscribe: <C extends ChannelSubscription, S extends Schema.Codec<SubscriptionEvent<C>, unknown>>(
    channel: C,
    schema: S,
  ): Stream.Stream<S['Type']> => {
    const decode = Schema.decodeUnknownEffect(payloadCodec(schema));
    return Stream.callback<unknown>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => page().subscribe(channel, (event) => void Queue.offerUnsafe(queue, event))),
        (unsubscribe) => Effect.sync(unsubscribe),
      ),
    ).pipe(
      Stream.mapEffect((event) =>
        decode(event).pipe(
          Effect.map((decoded) => [decoded as S['Type']]),
          Effect.catch((error) =>
            Effect.sync(() => {
              browserEnv().report(`realtime: an event on ${channel} doesn't match its schema`, error);
              return [];
            }),
          ),
        ),
      ),
      Stream.flatMap(Stream.fromIterable),
    );
  },

  /**
   * The connection's status: the current one first, then every change.
   * `connected` is when to re-read what the page shows; `unauthorized` means
   * a `signed-in` app and nobody signed in.
   */
  status: Stream.callback<RealtimeStatus>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const c = page();
        Queue.offerUnsafe(queue, c.status);
        return c.onStatus((status) => void Queue.offerUnsafe(queue, status));
      }),
      (stop) => Effect.sync(stop),
    ),
  ),
};

// ---------------------------------------------------------------- analytics and flags

/** The page's globals this module reads; absent on the server and in tests without a DOM. */
interface AnalyticsPage {
  __platform?: PlatformGlobal;
  readonly document?: {
    querySelector(selector: string): { getAttribute(name: string): string | null } | null;
  };
}

const analyticsPage = () => globalThis as unknown as AnalyticsPage;

/** The agent's tag, which the deploy (and `plat dev`) put in every page of a stage with `analytics`. */
const agentTag = () =>
  analyticsPage().document?.querySelector?.(`script[src^="${AGENT_PATH_PREFIX}"]`) ?? null;

/**
 * Hands a call to the agent, or queues it until the agent loads (`agent/protocol.ts`).
 * False when there's nothing to take it: no DOM, no agent tag, or an agent that never loaded.
 */
function toAgent(call: AgentCall): boolean {
  const g = analyticsPage();
  const current = g.__platform;
  if (current && !Array.isArray(current)) {
    current.push(call);
    return true;
  }
  if (!agentTag()) return false;
  const queue = current ?? (g.__platform = []);
  if (queue.length >= MAX_QUEUED_CALLS) return false;
  queue.push(call);
  return true;
}

/**
 * Records product event `name`, declared under `analytics.events` in
 * `plat.config.ts`, with its declared props (flat strings, numbers and
 * booleans). It does nothing where the analytics agent isn't on the page:
 * the server, unit tests, stages without `analytics`.
 */
export function track<E extends TrackedEventName>(name: E, ...[props]: TrackArgs<E>): void {
  toAgent(['track', name, props, Date.now()]);
}

/**
 * Reports an error the page caught (a React error boundary's), grouped with
 * the app's other errors. It does nothing where the agent isn't on the page.
 */
export function captureError(error: unknown): void {
  toAgent(['error', error, Date.now()]);
}

// Values are checked against the flags' types where they're set (`overrideFlags`).
const overrides = new Map<string, unknown>();

/** The tag's `data-flags`: declared flags' defaults. */
function tagDefault(name: string): boolean | string | undefined {
  try {
    const defaults = JSON.parse(agentTag()?.getAttribute('data-flags') ?? '{}') as Record<
      string,
      boolean | string
    >;
    return Object.hasOwn(defaults, name) ? defaults[name] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The value of flag `name` (declared under `flags`) for this session or
 * signed-in user: `true`/`false`, or one of its variants. It comes with the
 * analytics agent's first page view, about one round trip after the page
 * loads; when that takes 3 s, it's the declared default (off, or the first
 * variant). `undefined` where the agent isn't on the page (the server, unit
 * tests), unless `overrideFlags` set it. The first read in each page view
 * records an exposure, which experiments count.
 */
export function flag<F extends FlagName>(name: F): Promise<FlagValue<F> | undefined> {
  type Value = FlagValue<F> | undefined;
  if (overrides.has(name)) return Promise.resolve(overrides.get(name) as Value);
  return new Promise<Value>((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer = (value: unknown) => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(value as Value);
    };
    timer = setTimeout(() => answer(tagDefault(name)), FLAG_TIMEOUT_MS);
    if (!toAgent(['flag', name, answer])) answer(agentTag() ? tagDefault(name) : undefined);
  });
}

/**
 * Fixes flags' values in this page, for tests and stories: `flag()` answers
 * them at once, without the agent and without an exposure. Each call
 * replaces the previous overrides; `overrideFlags({})` clears them.
 */
export function overrideFlags(values: { readonly [F in FlagName]?: FlagValue<F> }): void {
  overrides.clear();
  for (const [name, value] of Object.entries(values)) if (value !== undefined) overrides.set(name, value);
}

// ---------------------------------------------------------------- end-to-end encryption (`e2ee`)

/** The page's fetch, location, history and IndexedDB. */
function browserVaultEnv(): VaultEnv {
  const g = globalThis as unknown as {
    fetch: VaultEnv['fetch'];
    location?: VaultEnv['location'];
    sessionStorage?: { getItem(key: string): string | null; removeItem(key: string): void };
    indexedDB?: Parameters<typeof indexedDbStore>[0];
  };
  if (!g.location)
    throw new Error(
      '@ericminassian/platform/client runs in the browser (the vault needs location and IndexedDB)',
    );
  const idb = g.indexedDB;
  return {
    fetch: (url, init) => g.fetch(url, init),
    location: g.location,
    takeAnswer: () => {
      try {
        const answer = g.sessionStorage?.getItem(VAULT_ANSWER_STORAGE_KEY) ?? null;
        g.sessionStorage?.removeItem(VAULT_ANSWER_STORAGE_KEY);
        return answer;
      } catch {
        // Storage refused (a sandboxed frame): no answer to read.
        return null;
      }
    },
    store: () => (idb ? indexedDbStore(idb) : Promise.reject(new Error('no IndexedDB'))),
    now: () => Date.now(),
  };
}

let vault: VaultClient | undefined;
/** One per page, made on first use: it takes the vault's answer then. */
const pageVault = () => {
  vault ??= makeVaultClient(browserVaultEnv());
  return vault;
};

/**
 * End-to-end encryption (`e2ee: true`): seal values and files with a key only
 * the signed-in user holds, and open them, in the browser. Fields declared
 * `Sealed(schema)` (from `@ericminassian/platform/api`) carry what `seal`
 * makes; the server and the database hold them as they are.
 *
 *   const status = yield* Vault.status;                // { state: 'unlocked' | 'locked' | … }
 *   if (status.state === 'locked') yield* Vault.unlock(); // to the vault and back
 *   const title = yield* Vault.seal(Title, 'Buy milk', { bind: id });
 *   const text = yield* Vault.open(todo.title, { bind: todo.id });
 *   const upload = yield* Vault.sealFile(file);          // PUT it to a private store's upload URL
 *
 * The key comes from the platform's vault, which keeps it under the user's
 * passkeys and recovery key, and stays on this device (non-extractable, in
 * this origin's IndexedDB) until the user signs out or `forget` drops it.
 */
export const Vault = {
  /** Where the client stands on this page (`VaultStatus`). */
  status: Effect.suspend(() => pageVault().status),
  /** The status now, then each change. */
  statusChanges: Stream.suspend(() => pageVault().statusChanges),
  /**
   * Goes to the vault for the user's key and back to `returnTo` (default:
   * this page); the first time, the vault sets their encryption up. Leaves
   * the page.
   */
  unlock: (options?: { readonly returnTo?: string }): Effect.Effect<never, VaultLocked> =>
    Effect.suspend(() => pageVault().unlock(options)),
  /** `value` sealed with the user's key; with `bind`, it opens only with the same `bind`. */
  seal: <S extends SealableSchema>(
    schema: S,
    value: S['Type'],
    options?: { readonly bind?: string },
  ): Effect.Effect<Sealed<S['Type']>, VaultLocked> =>
    Effect.suspend(() => pageVault().seal(schema, value, options)),
  /** What a sealed value holds, decoded with its field's schema. */
  open: <A>(
    sealed: Sealed<A>,
    options?: { readonly bind?: string; readonly schema?: Schema.Codec<A, unknown> },
  ): Effect.Effect<A, VaultLocked | SealedUnreadable> =>
    Effect.suspend(() => pageVault().open(sealed, options)),
  /** `file` sealed with the user's key, for a private store. */
  sealFile: (file: Blob): Effect.Effect<Blob, VaultLocked> =>
    Effect.suspend(() => pageVault().sealFile(file)),
  /** What `sealFile` sealed, as a Blob of `type`. */
  openFile: (
    sealed: Blob,
    options?: { readonly type?: string },
  ): Effect.Effect<Blob, VaultLocked | SealedUnreadable> =>
    Effect.suspend(() => pageVault().openFile(sealed, options)),
  /** Drops the key from this device for this app. */
  forget: (): Effect.Effect<void> => Effect.suspend(() => pageVault().forget()),
};
