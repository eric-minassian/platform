/**
 * The platform's services in memory, for tests: what each service's
 * `layerMemory` runs. They record to `MemoryLog` (memory-log.ts), which
 * `Platform.Memory` reads; in-memory services built together share one log.
 */
import { randomUUID } from 'node:crypto';
import {
  AUTH_ROUTES,
  checkEmailMessage,
  type EmailMessage,
  emailUsageDay,
  names,
  safeRedirect,
  storagePath,
  UNAUTHORIZED_BODY,
  uploadLengthError,
} from '@ericminassian/platform-core';
import { Clock, DateTime, Effect, Option, Redacted, Ref } from 'effect';
import { HttpServerRequest } from 'effect/http';
import type { Passkey, User } from '../api.ts';
import { encodePayload } from '../payload.ts';
import type { StoreFor } from '../services.ts';
import {
  type AccountRoutes,
  type AccountSession,
  accountRoute,
  handleAccountRoute,
  refuse,
} from './auth/account.ts';
import { AUTH_PREFIX } from './auth/index.ts';
import { checkTotp, newTotpSecret } from './auth/totp.ts';
import { EmailNotSent, emailRefusals } from './email.ts';
import { appendTo, type MemoryLog, type MemoryUpload } from './memory-log.ts';
import { Payloads } from './payloads.ts';
import { delaySeconds, type SendOptions } from './queue.ts';
import { encodeRealtimeEvents, realtimeChannelError } from './realtime.ts';
import { objectKey, type PublicStore, type StoredObject } from './storage.ts';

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

/** `AppInfo` in memory, unless a test gives its own. */
export const memoryAppInfo = {
  name: 'test-app',
  stage: 'test',
  host: 'test-app.localhost',
  url: 'http://test-app.localhost:3000',
  revision: 'dtest',
  isLocal: true,
};

/** A queue's body or an event's detail, checked against its schema as the deployed app encodes it. */
const checkPayload = (schema: Parameters<typeof encodePayload>[0], value: unknown, what: string) =>
  encodePayload(schema, value, what);

export const memoryQueues = (log: MemoryLog['Service']) => ({
  send: (queue: string, body: unknown, options?: SendOptions) =>
    Effect.gen(function* () {
      yield* checkPayload((yield* Payloads).queue(queue), body, `queue "${queue}": the body`);
      yield* appendTo(log.sent, {
        queue,
        body,
        ...(options?.delay === undefined ? {} : { delaySeconds: delaySeconds(options.delay) }),
      });
    }),
  sendBatch: (queue: string, bodies: Iterable<unknown>) =>
    Effect.gen(function* () {
      const schema = (yield* Payloads).queue(queue);
      for (const body of bodies) {
        yield* checkPayload(schema, body, `queue "${queue}": the body`);
        yield* appendTo(log.sent, { queue, body });
      }
    }),
});

export const memoryEvents = (log: MemoryLog['Service']) => ({
  publish: (type: string, detail: unknown) =>
    Effect.gen(function* () {
      yield* checkPayload((yield* Payloads).event(type), detail, `event "${type}": the detail`);
      yield* appendTo(log.published, { type, detail });
    }),
});

/** Without `channels`, any well-formed channel; with them, only those the app declares, as deployed. */
export const memoryRealtime = (log: MemoryLog['Service'], channels: ReadonlyArray<string> | undefined) => {
  const publish = (channel: string, events: ReadonlyArray<unknown>) =>
    Effect.gen(function* () {
      const problem = realtimeChannelError(channel, channels ?? [channel]);
      if (problem) return yield* Effect.die(new Error(problem));
      const encoded = yield* encodeRealtimeEvents(channel, events);
      return yield* Effect.forEach(
        encoded,
        (e) => appendTo(log.realtime, { channel, event: JSON.parse(e) as unknown }),
        { discard: true },
      );
    });
  return {
    publish: (channel: string, event: unknown) => publish(channel, [event]),
    publishMany: (channel: string, events: Iterable<unknown>) => publish(channel, [...events]),
  };
};

/** How the in-memory `Email` refuses sends, as a deployed stage does. */
export interface MemoryEmailOptions {
  /** Recipients per UTC day (by the effect `Clock`); unlimited by default. */
  readonly dailyLimit?: number;
  /** Every send refused, as SES does for a paused stage. */
  readonly paused?: boolean;
}

export const memoryEmail = (
  log: MemoryLog['Service'],
  app: { readonly name: string; readonly stage: string },
  options: MemoryEmailOptions,
) => {
  /** Recipients per UTC day, like the stage's usage rows. */
  const usage = new Map<string, number>();
  return {
    send: (message: EmailMessage) =>
      Effect.gen(function* () {
        const checked = checkEmailMessage(message);
        if (!checked.ok) return yield* new EmailNotSent({ reason: 'rejected', message: checked.message });
        if (options.paused)
          return yield* new EmailNotSent({
            reason: 'paused',
            message: emailRefusals.paused(names.emailTenant(app.name, app.stage), app.stage),
          });
        const day = emailUsageDay(yield* Clock.currentTimeMillis);
        const used = usage.get(day) ?? 0;
        const k = checked.to.length;
        if (options.dailyLimit !== undefined && used + k > options.dailyLimit)
          return yield* new EmailNotSent({
            reason: 'daily-limit',
            message: emailRefusals.dailyLimit(options.dailyLimit, k),
          });
        usage.set(day, used + k);
        const id = randomUUID();
        yield* appendTo(log.emails, {
          id,
          to: checked.to,
          replyTo: checked.replyTo,
          subject: message.subject,
          text: message.text,
          ...(message.html !== undefined ? { html: message.html } : {}),
          ...(message.tag !== undefined ? { tag: message.tag } : {}),
        });
        return { id };
      }),
  };
};

/** Stores on `url` (the app's), whose uploads `Platform.Memory.upload` answers. */
export const memoryStorage = (log: MemoryLog['Service'], url: string) =>
  Effect.suspend(() => {
    const stores = memoryStores(url);
    return Effect.as(Ref.set(log.upload, Option.some(stores.upload)), { store: stores.store });
  });

export const memorySecrets = (secrets: Readonly<Record<string, string>>) => {
  const values = new Map(Object.entries(secrets));
  return {
    get: (name: string) =>
      Effect.suspend(() => {
        const value = values.get(name);
        return value === undefined
          ? Effect.die(new Error(`Secret ${name} is not set in layerMemory({ secrets })`))
          : Effect.succeed(Redacted.make(value));
      }),
    getOptional: (name: string) =>
      Effect.sync(() => Option.map(Option.fromUndefinedOr(values.get(name)), (v) => Redacted.make(v))),
  };
};

export const memoryMetrics = (log: MemoryLog['Service']) => ({
  count: (name: string, n = 1) => appendTo(log.metrics, { name, value: n, unit: 'count' }),
  value: (name: string, value: number, unit?: string) =>
    appendTo(log.metrics, { name, value, ...(unit ? { unit } : {}) }),
});

export const memoryJobs = (log: MemoryLog['Service']) => ({
  invoke: (name: string, payload: unknown) => appendTo(log.invoked, { name, payload }),
});

/** The user `Authorization: Bearer <id>` signs in as, among `users`. */
export const bearerUser = (users: ReadonlyArray<MemoryUser>) => {
  const byId = memoryAccounts(users);
  return (request: HttpServerRequest.HttpServerRequest): User | undefined => {
    const token = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '')?.[1];
    return token === undefined ? undefined : byId.get(token)?.user;
  };
};

/**
 * `Auth` and the server wrapper's sessions over `users`, sharing their
 * accounts: a change through the account routes is what `Auth` sees next.
 */
export const memoryAuth = (users: ReadonlyArray<MemoryUser>) => {
  const accounts = memoryAccounts(users);
  return {
    auth: {
      currentUser: Effect.map(HttpServerRequest.HttpServerRequest, (request) => {
        const token = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '')?.[1];
        return Option.fromUndefinedOr(token === undefined ? undefined : accounts.get(token)?.user);
      }),
    },
    sessions: {
      user: (request: Request) =>
        Effect.sync(() => {
          const user = accountOf(accounts, request)?.user;
          return user ? { ...user, groups: [...user.groups] } : null;
        }),
      gate: () => Effect.undefined,
      // The platform's own routes run before the app's, outside its layer: they read these users.
      route: memoryAuthRoutes(accounts),
    },
  };
};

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
/** The memory account a request signs in as: `Authorization: Bearer <user id>`. */
function accountOf(accounts: Map<string, MemoryAccount>, request: Request): MemoryAccount | undefined {
  const token = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  return token === undefined ? undefined : accounts.get(token);
}

function memoryAuthRoutes(
  accounts: Map<string, MemoryAccount>,
): (request: Request) => Effect.Effect<Response | undefined> {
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
  const nowSeconds = Effect.map(Clock.currentTimeMillis, (ms) => Math.floor(ms / 1000));
  const routes: AccountRoutes = {
    issuer: 'test.localhost',
    session: (request) =>
      Effect.gen(function* () {
        const account = accountOf(accounts, request);
        if (!account) return yield* refuse.signedOut();
        const now = yield* nowSeconds;
        return {
          user: account.user,
          accessToken: account.user.id,
          username: account.user.id,
          authTime: account.recent ? now : now - 3600,
          viaCookie: false,
        };
      }),
    // `Auth` reads the account, so the change is in the session already.
    changed: () => Effect.void,
    backend: {
      status: (session) =>
        Effect.sync(() => {
          const { user, passkeys } = owner(session);
          return { ...(user.email ? { email: user.email } : {}), mfa: user.mfa, passkeys: [...passkeys] };
        }),
      deletePasskey: (session, id) =>
        Effect.sync(() => {
          const account = owner(session);
          account.passkeys = account.passkeys.filter((p) => p.id !== id);
        }),
      beginAuthenticator: (session) =>
        Effect.sync(() => {
          const secret = newTotpSecret();
          owner(session).pending = secret;
          return secret;
        }),
      confirmAuthenticator: (session, code) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          const account = owner(session);
          if (!account.pending || !checkTotp(account.pending, code, now)) return false;
          account.pending = undefined;
          account.user = { ...account.user, mfa: true };
          return true;
        }),
      disableAuthenticator: (session) =>
        Effect.sync(() => {
          const account = owner(session);
          account.user = { ...account.user, mfa: false };
        }),
    },
  };
  return (request) =>
    Effect.gen(function* () {
      const url = new URL(request.url);
      if (!url.pathname.startsWith(AUTH_PREFIX)) return undefined;
      const account = accountOf(accounts, request);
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
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        account.passkeys.push({ id: randomUUID(), name: 'Passkey', createdAt });
        return back(request);
      }
      const route = accountRoute(url.pathname);
      return route ? yield* handleAccountRoute(request, route, routes) : undefined;
    });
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
  upload: MemoryUpload;
} {
  const stores = new Map<string, Map<string, Uint8Array>>();
  const objectsOf = (name: string) => {
    const objects = stores.get(name) ?? new Map<string, Uint8Array>();
    stores.set(name, objects);
    return objects;
  };
  const upload: MemoryUpload = (signed, body, options) =>
    Effect.suspend(() => {
      const target = new URL(signed);
      if (target.protocol !== 'memory:')
        return Effect.die(new Error(`${signed} isn't a memory store's upload URL`));
      const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
      const type = target.searchParams.get('content-type');
      const length = target.searchParams.get('content-length');
      if (
        (type !== null && type !== options?.contentType) ||
        (length !== null && Number(length) !== bytes.byteLength)
      )
        return Effect.succeed(403 as const);
      objectsOf(target.host).set(decodeURIComponent(target.pathname.slice(1)), bytes);
      return Effect.succeed(200 as const);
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
        Effect.suspend(() => {
          const length = opts?.contentLength;
          const error = length === undefined ? undefined : uploadLengthError(length);
          if (error) return Effect.die(new Error(error));
          const signed = new URLSearchParams({
            ...(opts?.contentType ? { 'content-type': opts.contentType } : {}),
            ...(length === undefined ? {} : { 'content-length': String(length) }),
          }).toString();
          return Effect.succeed(`memory://${name}/${encodeURI(key(k))}${signed ? `?${signed}` : ''}`);
        }),
      downloadUrl: (k) => Effect.sync(() => `memory://${name}/${key(k)}`),
      publicUrl: (k) => Effect.sync(() => `${url}${storagePath(name, key(k))}`),
    } satisfies PublicStore as StoreFor<Name>;
  };
  return { store, upload };
}
