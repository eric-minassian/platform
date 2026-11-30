import { randomUUID } from 'node:crypto';
import {
  AUTH_ROUTES,
  checkEmailMessage,
  type EmailMessage,
  emailUsageDay,
  names,
  safeRedirect,
  storagePath,
  type TrackProps,
  UNAUTHORIZED_BODY,
  uploadLengthError,
} from '@ericminassian/platform-core';
import { Clock, Context, Effect, Layer, Option, Redacted } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { Analytics, Flags, makeAnalytics, makeFlags, type UserLookup } from './analytics.ts';
import type { Passkey, User } from './api.ts';
import { Db } from './db.ts';
import { makeRateLimits, memoryCounters, type RateLimitCheck, RateLimits } from './rate-limit.ts';
import {
  type AccountRoutes,
  type AccountSession,
  accountRoute,
  handleAccountRoute,
  refuse,
} from './runtime/auth/account.ts';
import { setAuthRoutes } from './runtime/auth/index.ts';
import { checkTotp, newTotpSecret } from './runtime/auth/totp.ts';
import { emailRefusals } from './runtime/email.ts';
import { firstExposure } from './runtime/flags.ts';
import { encodeRealtimeEvents, realtimeChannelError } from './runtime/realtime.ts';
import { objectKey, type StoredObject } from './runtime/storage.ts';
import {
  AppInfo,
  Auth,
  delaySeconds,
  Email,
  EmailNotSent,
  Events,
  Jobs,
  Metrics,
  Queues,
  Realtime,
  Secrets,
  type PublicStore,
  Storage,
  type StoreFor,
} from './services.ts';

export interface SentMessage {
  readonly queue: string;
  readonly body: unknown;
  readonly delaySeconds?: number;
}

export interface PublishedEvent {
  readonly type: string;
  readonly detail: unknown;
}

/** A realtime event as subscribers would receive it (after a JSON round trip). */
export interface RealtimePublish {
  readonly channel: string;
  readonly event: unknown;
}

/** A message `Email.send` accepted, with its recipients normalized. */
export interface SentEmail {
  readonly id: string;
  readonly to: ReadonlyArray<string>;
  readonly replyTo: ReadonlyArray<string>;
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
}

export interface InvokedJob {
  readonly name: string;
  readonly payload: unknown;
}

export interface RecordedMetric {
  readonly name: string;
  readonly value: number;
  readonly unit?: string;
}

/** An `Analytics.track`, with the signed-in user's id when the request had one. */
export interface TrackedEvent {
  readonly name: string;
  readonly props?: TrackProps;
  readonly userId?: string;
}

/** A flag's first read in a request or job (each read outside one). */
export interface FlagExposure {
  readonly flag: string;
  readonly variant: string;
}

/** What `Platform.layerMemory` recorded, for assertions in tests. */
export class PlatformMemory extends Context.Service<
  PlatformMemory,
  {
    readonly sent: Effect.Effect<ReadonlyArray<SentMessage>>;
    readonly published: Effect.Effect<ReadonlyArray<PublishedEvent>>;
    readonly realtime: Effect.Effect<ReadonlyArray<RealtimePublish>>;
    /** Messages `Email.send` accepted, oldest first. */
    readonly emails: Effect.Effect<ReadonlyArray<SentEmail>>;
    readonly metrics: Effect.Effect<ReadonlyArray<RecordedMetric>>;
    /** Every `RateLimits` check, oldest first, with the key it counted and whether it fit. */
    readonly rateLimits: Effect.Effect<ReadonlyArray<RateLimitCheck>>;
    /** Jobs invoked with `Jobs.invoke`; nothing runs them. */
    readonly invoked: Effect.Effect<ReadonlyArray<InvokedJob>>;
    /** `Analytics.track` events, oldest first. */
    readonly tracked: Effect.Effect<ReadonlyArray<TrackedEvent>>;
    /** Flags read with `Flags.get`, once per request or job and flag. */
    readonly exposures: Effect.Effect<ReadonlyArray<FlagExposure>>;
    /**
     * A browser's `PUT` of `body` to an `uploadUrl`, answered as S3 answers
     * one to a presigned URL: 200 with the file stored, or 403 when its size
     * or `Content-Type` isn't the one the URL was signed for.
     */
    upload(
      url: string,
      body: Uint8Array | string,
      options?: { readonly contentType?: string },
    ): Effect.Effect<200 | 403>;
  }
>()('@ericminassian/platform/PlatformMemory') {}

/** A user `Platform.layerMemory` signs in, with the sign-in security the account routes show. */
export interface MemoryUser extends Omit<User, 'mfa'> {
  /** An authenticator app is on. Default `false`. */
  readonly mfa?: boolean;
  /** The passkeys the account routes list. Default none. */
  readonly passkeys?: ReadonlyArray<Passkey>;
  /**
   * Signed in within the last 15 minutes, so account changes go through.
   * Default `true`; `false` makes them `ReauthRequired` until a request to
   * `reauthUrl(...)`.
   */
  readonly recentSignIn?: boolean;
}

export interface MemoryOptions {
  /**
   * Users `Auth` recognizes. A request is signed in as the user whose `id` it
   * sends as a bearer token (`Authorization: Bearer <id>`). The account
   * routes (`/__platform/auth/account…`) answer for them through
   * `createPlatformFetch`: the authenticator app takes the codes
   * `totpCode(secret)` gives (from the testing module), and turning it on or
   * off changes the user's `mfa` at once, as the deployed routes do.
   */
  readonly users?: ReadonlyArray<MemoryUser>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly app?: Partial<AppInfo['Service']>;
  /**
   * The app's `realtime.channels` patterns. With them, `Realtime` rejects
   * undeclared channels like the deployed app does; without them it only
   * checks that channel names are well formed.
   */
  readonly realtime?: { readonly channels: ReadonlyArray<string> };
  /**
   * How `Email` behaves: `dailyLimit` caps recipients per UTC day (by the
   * effect `Clock`; unlimited by default), and `paused` refuses every send,
   * as SES does for a paused stage. Both fail with `EmailNotSent`.
   */
  readonly email?: { readonly dailyLimit?: number; readonly paused?: boolean };
  /**
   * What `Flags.get` reads, by flag: `true`/`false`, or a variant. Reading a
   * flag not given here is a defect naming it.
   */
  readonly flags?: Readonly<Record<string, boolean | string>>;
}

/** Every platform service in memory, plus `PlatformMemory`. Each build starts empty. */
export const layerMemory = (
  options: MemoryOptions = {},
): Layer.Layer<
  | Analytics
  | AppInfo
  | Auth
  | Db
  | Email
  | Events
  | Flags
  | Jobs
  | Metrics
  | Queues
  | RateLimits
  | Realtime
  | Secrets
  | Storage
  | PlatformMemory
> =>
  Layer.mergeAll(
    Db.layerMemory(),
    Layer.effectContext(
      Effect.gen(function* () {
        const sent: SentMessage[] = [];
        const published: PublishedEvent[] = [];
        const realtimeEvents: RealtimePublish[] = [];
        // A throw inside Effect.sync is a defect, like a misnamed channel in the deployed app.
        const publishRealtime = (channel: string, events: ReadonlyArray<unknown>) =>
          Effect.sync(() => {
            const problem = realtimeChannelError(channel, options.realtime?.channels ?? [channel]);
            if (problem) throw new Error(problem);
            for (const e of encodeRealtimeEvents(channel, events))
              realtimeEvents.push({ channel, event: JSON.parse(e) });
          });
        const recorded: RecordedMetric[] = [];
        const invoked: InvokedJob[] = [];
        const limitChecks: RateLimitCheck[] = [];
        const accounts = memoryAccounts(options.users ?? []);
        const bearerUser = (request: HttpServerRequest.HttpServerRequest) => {
          const token = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '')?.[1];
          return token === undefined ? undefined : accounts.get(token)?.user;
        };
        const memoryUser: UserLookup = (request) => Effect.sync(() => bearerUser(request));
        const tracked: TrackedEvent[] = [];
        const exposures: FlagExposure[] = [];
        const flagValues = new Map(Object.entries(options.flags ?? {}));
        const secrets = new Map(Object.entries(options.secrets ?? {}));
        const appInfo = AppInfo.of({
          name: 'test-app',
          stage: 'test',
          host: 'test-app.localhost',
          url: 'http://test-app.localhost:3000',
          revision: 'dtest',
          isLocal: true,
          ...options.app,
        });
        const stores = memoryStores(appInfo.url);

        // The platform's own routes run before the app's, outside its layer: they read these users.
        const routes = memoryAuthRoutes(accounts);
        yield* Effect.acquireRelease(
          Effect.sync(() => setAuthRoutes(routes)),
          () => Effect.sync(() => setAuthRoutes(undefined, routes)),
        );

        const emails: SentEmail[] = [];
        /** Recipients per UTC day, like the stage's usage rows. */
        const emailUsage = new Map<string, number>();
        const sendEmail = (message: EmailMessage) =>
          Effect.gen(function* () {
            const checked = checkEmailMessage(message);
            if (!checked.ok) return yield* new EmailNotSent({ reason: 'rejected', message: checked.message });
            if (options.email?.paused) {
              const tenant = names.emailTenant(appInfo.name, appInfo.stage);
              return yield* new EmailNotSent({
                reason: 'paused',
                message: emailRefusals.paused(tenant, appInfo.stage),
              });
            }
            const day = emailUsageDay(yield* Clock.currentTimeMillis);
            const used = emailUsage.get(day) ?? 0;
            const limit = options.email?.dailyLimit;
            const k = checked.to.length;
            if (limit !== undefined && used + k > limit)
              return yield* new EmailNotSent({
                reason: 'daily-limit',
                message: emailRefusals.dailyLimit(limit, k),
              });
            emailUsage.set(day, used + k);
            const id = randomUUID();
            emails.push({
              id,
              to: checked.to,
              replyTo: checked.replyTo,
              subject: message.subject,
              text: message.text,
              ...(message.html !== undefined ? { html: message.html } : {}),
            });
            return { id };
          });

        return Context.make(AppInfo, appInfo).pipe(
          Context.add(
            Auth,
            Auth.of({
              currentUser: Effect.map(HttpServerRequest.HttpServerRequest, (request) =>
                Option.fromUndefinedOr(bearerUser(request)),
              ),
            }),
          ),
          Context.add(
            Queues,
            Queues.of({
              send: (queue, body, opts) =>
                Effect.sync(() => {
                  sent.push({
                    queue,
                    body,
                    ...(opts?.delay === undefined ? {} : { delaySeconds: delaySeconds(opts.delay) }),
                  });
                }),
              sendBatch: (queue, bodies) =>
                Effect.sync(() => {
                  for (const body of bodies) sent.push({ queue, body });
                }),
            }),
          ),
          Context.add(
            Events,
            Events.of({
              publish: (type, detail) => Effect.sync(() => void published.push({ type, detail })),
            }),
          ),
          Context.add(
            Realtime,
            Realtime.of({
              publish: (channel, event) => publishRealtime(channel, [event]),
              publishMany: (channel, events) => publishRealtime(channel, [...events]),
            }),
          ),
          Context.add(Email, Email.of({ send: sendEmail })),
          Context.add(
            RateLimits,
            makeRateLimits(memoryCounters(), (check) => void limitChecks.push(check)),
          ),
          Context.add(Storage, Storage.of({ store: stores.store })),
          Context.add(
            Secrets,
            Secrets.of({
              get: (name) =>
                Effect.suspend(() => {
                  const value = secrets.get(name);
                  return value === undefined
                    ? Effect.die(new Error(`Secret ${name} is not set in Platform.layerMemory({ secrets })`))
                    : Effect.succeed(Redacted.make(value));
                }),
              getOptional: (name) =>
                Effect.sync(() =>
                  Option.map(Option.fromUndefinedOr(secrets.get(name)), (v) => Redacted.make(v)),
                ),
            }),
          ),
          Context.add(
            Metrics,
            Metrics.of({
              count: (name, n = 1) =>
                Effect.sync(() => void recorded.push({ name, value: n, unit: 'count' })),
              value: (name, value, unit) =>
                Effect.sync(() => void recorded.push({ name, value, ...(unit ? { unit } : {}) })),
            }),
          ),
          Context.add(
            Jobs,
            Jobs.of({ invoke: (name, payload) => Effect.sync(() => void invoked.push({ name, payload })) }),
          ),
          Context.add(
            Analytics,
            makeAnalytics(memoryUser, ({ name, props, user }) =>
              tracked.push({ name, ...(props ? { props } : {}), ...(user ? { userId: user.id } : {}) }),
            ),
          ),
          Context.add(
            Flags,
            makeFlags(
              (name) =>
                Effect.suspend(() => {
                  const value = flagValues.get(name);
                  return value === undefined
                    ? Effect.die(new Error(`Flag ${name} is not set in Platform.layerMemory({ flags })`))
                    : Effect.succeed({ variant: String(value), value, reason: 'override' as const });
                }),
              memoryUser,
              (flag, evaluation) => {
                if (firstExposure(flag)) exposures.push({ flag, variant: evaluation.variant });
              },
            ),
          ),
          Context.add(
            PlatformMemory,
            PlatformMemory.of({
              sent: Effect.sync(() => [...sent]),
              published: Effect.sync(() => [...published]),
              realtime: Effect.sync(() => [...realtimeEvents]),
              emails: Effect.sync(() => [...emails]),
              metrics: Effect.sync(() => [...recorded]),
              rateLimits: Effect.sync(() => [...limitChecks]),
              invoked: Effect.sync(() => [...invoked]),
              tracked: Effect.sync(() => [...tracked]),
              exposures: Effect.sync(() => [...exposures]),
              upload: stores.upload,
            }),
          ),
        );
      }),
    ),
  );

/** A memory user's account: the user `Auth` sees, and what the account routes show and change. */
interface MemoryAccount {
  user: User;
  passkeys: Passkey[];
  recent: boolean;
  /** An authenticator app's secret, until a code confirms it. */
  pending?: string | undefined;
}

function memoryAccounts(users: ReadonlyArray<MemoryUser>): Map<string, MemoryAccount> {
  return new Map(
    users.map(({ mfa, passkeys, recentSignIn, ...user }) => [
      user.id,
      { user: { ...user, mfa: mfa ?? false }, passkeys: [...(passkeys ?? [])], recent: recentSignIn ?? true },
    ]),
  );
}

/**
 * The auth routes as the in-memory platform answers them: `me`, `reauth`
 * (the sign-in becomes recent), `add-passkey` (one is added, as managed
 * login would), and the account routes, by the deployed routes' rules.
 */
function memoryAuthRoutes(
  accounts: Map<string, MemoryAccount>,
): (request: Request) => Promise<Response | null> {
  const accountOf = (request: Request) => {
    const token = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    return token === undefined ? undefined : accounts.get(token);
  };
  const back = (request: Request) =>
    new Response(null, {
      status: 302,
      headers: {
        location: safeRedirect(new URL(request.url).searchParams.get('redirect')),
        'cache-control': 'no-store',
      },
    });
  const signedOut = () =>
    Response.json(UNAUTHORIZED_BODY, { status: 401, headers: { 'cache-control': 'no-store' } });
  const owner = (session: AccountSession) => accounts.get(session.username)!;
  const now = () => Math.floor(Date.now() / 1000);
  const routes: AccountRoutes = {
    issuer: 'test.localhost',
    nowSeconds: now,
    session: async (request) => {
      const account = accountOf(request);
      if (!account) throw refuse.signedOut();
      return {
        user: account.user,
        accessToken: account.user.id,
        username: account.user.id,
        authTime: account.recent ? now() : now() - 3600,
        viaCookie: false,
      };
    },
    // `Auth` reads the account, so the change is in the session already.
    changed: async () => {},
    backend: {
      status: async (session) => {
        const { user, passkeys } = owner(session);
        return { ...(user.email ? { email: user.email } : {}), mfa: user.mfa, passkeys: [...passkeys] };
      },
      deletePasskey: async (session, id) => {
        const account = owner(session);
        account.passkeys = account.passkeys.filter((p) => p.id !== id);
      },
      beginAuthenticator: async (session) => {
        const secret = newTotpSecret();
        owner(session).pending = secret;
        return secret;
      },
      confirmAuthenticator: async (session, code) => {
        const account = owner(session);
        if (!account.pending || !checkTotp(account.pending, code)) return false;
        account.pending = undefined;
        account.user = { ...account.user, mfa: true };
        return true;
      },
      disableAuthenticator: async (session) => {
        const account = owner(session);
        account.user = { ...account.user, mfa: false };
      },
    },
  };
  return async (request) => {
    const url = new URL(request.url);
    const account = accountOf(request);
    if (url.pathname === AUTH_ROUTES.me)
      return account
        ? Response.json(account.user, { headers: { 'cache-control': 'no-store' } })
        : signedOut();
    if (url.pathname === AUTH_ROUTES.reauth) {
      if (account) account.recent = true;
      return back(request);
    }
    if (url.pathname === AUTH_ROUTES.addPasskey) {
      if (!account) return signedOut();
      account.passkeys.push({ id: randomUUID(), name: 'Passkey', createdAt: new Date().toISOString() });
      return back(request);
    }
    const route = accountRoute(url.pathname);
    return route ? handleAccountRoute(request, route, routes) : null;
  };
}

/**
 * Stores in memory. Keys are validated like S3 keys; signed URLs are
 * `memory://<store>/<key>`, and an upload URL names what it was signed for
 * (`?content-type=…&content-length=…`), which `upload` holds a PUT to as S3
 * does. Public URLs are on the app's URL like the deployed app's (every store
 * has one here; the config's types decide which stores app code can ask).
 */
function memoryStores(url: string): {
  store: <Name extends string>(name: Name) => StoreFor<Name>;
  upload: PlatformMemory['Service']['upload'];
} {
  const stores = new Map<string, Map<string, Uint8Array>>();
  const objectsOf = (name: string) => {
    const objects = stores.get(name) ?? new Map<string, Uint8Array>();
    stores.set(name, objects);
    return objects;
  };
  const upload: PlatformMemory['Service']['upload'] = (signed, body, options) =>
    Effect.sync(() => {
      const target = new URL(signed);
      if (target.protocol !== 'memory:') throw new Error(`${signed} isn't a memory store's upload URL`);
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
      const type = target.searchParams.get('content-type');
      const length = target.searchParams.get('content-length');
      if (
        (type !== null && type !== options?.contentType) ||
        (length !== null && Number(length) !== bytes.byteLength)
      )
        return 403;
      objectsOf(target.host).set(decodeURIComponent(target.pathname.slice(1)), bytes);
      return 200;
    });
  const store = <Name extends string>(name: Name) => {
    const objects = objectsOf(name);
    const key = (k: string) => objectKey('', k);
    const get = (k: string) => Effect.sync(() => Option.fromUndefinedOr(objects.get(key(k))));
    return {
      put: (k, body) =>
        Effect.sync(
          () => void objects.set(key(k), typeof body === 'string' ? new TextEncoder().encode(body) : body),
        ),
      get,
      getText: (k) =>
        Effect.map(
          get(k),
          Option.map((bytes) => new TextDecoder().decode(bytes)),
        ),
      delete: (k) => Effect.sync(() => void objects.delete(key(k))),
      list: (prefix = '', opts) =>
        Effect.sync(() => {
          const all: StoredObject[] = [...objects.entries()]
            .filter(([k]) => k.startsWith(prefix.replace(/^\/+/, '')) && (!opts?.cursor || k > opts.cursor))
            .toSorted(([a], [b]) => (a < b ? -1 : 1))
            .map(([k, bytes]) => ({ key: k, size: bytes.byteLength }));
          const page = all.slice(0, opts?.limit ?? 1000);
          return page.length < all.length ? { objects: page, cursor: page.at(-1)!.key } : { objects: page };
        }),
      // A size S3 couldn't sign is a defect here too.
      uploadUrl: (k, opts) =>
        Effect.sync(() => {
          const length = opts?.contentLength;
          const error = length === undefined ? undefined : uploadLengthError(length);
          if (error) throw new Error(error);
          const signed = new URLSearchParams({
            ...(opts?.contentType ? { 'content-type': opts.contentType } : {}),
            ...(length === undefined ? {} : { 'content-length': String(length) }),
          }).toString();
          return `memory://${name}/${encodeURI(key(k))}${signed ? `?${signed}` : ''}`;
        }),
      downloadUrl: (k) => Effect.sync(() => `memory://${name}/${key(k)}`),
      publicUrl: (k) => Effect.sync(() => `${url}${storagePath(name, key(k))}`),
    } satisfies PublicStore as StoreFor<Name>;
  };
  return { store, upload };
}
