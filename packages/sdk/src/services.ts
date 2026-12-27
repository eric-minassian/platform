import { type EmailMessage, invokePayload } from '@ericminassian/platform-core';
import { Context, Effect, Layer, Option, type Redacted } from 'effect';
import { HttpServerRequest } from 'effect/http';
import type { User } from './api.ts';
import type {
  ChannelEvent,
  ChannelName,
  EventDetail,
  EventType,
  PublicStoreName,
  QueueBody,
  QueueName,
  SecretName,
  StoreName,
} from './register.ts';
import { AuthSessions } from './runtime/auth/index.ts';
import { Bindings, PlatformEnv } from './runtime/bindings.ts';
import { AwsClients } from './runtime/clients.ts';
import { currentTrace } from './runtime/context.ts';
import { type EmailNotSent, makeEmail } from './runtime/email.ts';
import { makeEvents } from './runtime/events.ts';
import { JobDelivery } from './runtime/jobs.ts';
import { MemoryLog, PlatformMemory } from './runtime/memory-log.ts';
import {
  type MemoryEmailOptions,
  memoryAppInfo,
  memoryAuth,
  memoryEmail,
  memoryEvents,
  memoryJobs,
  memoryMetrics,
  memoryQueues,
  memoryRealtime,
  memorySecrets,
  memoryStorage,
  type MemoryUser,
} from './runtime/memory.ts';
import { makeQueues, type SendOptions } from './runtime/queue.ts';
import { makeRealtime, RealtimeTransport } from './runtime/realtime.ts';
import { makeSecrets } from './runtime/secrets.ts';
import { makeStorage, type PublicStore, type Store } from './runtime/storage.ts';
import { line } from './runtime/telemetry.ts';
import { sdkSpan } from './runtime/tracer.ts';

export { EmailNotSent } from './runtime/email.ts';
export { delaySeconds, type SendOptions } from './runtime/queue.ts';
export type { PublicStore, Store, StoredObject } from './runtime/storage.ts';
export type { EmailMessage } from '@ericminassian/platform-core';

/** Facts about the running stage. */
export class AppInfo extends Context.Service<
  AppInfo,
  {
    readonly name: string;
    /** `prod`, `pr-12`, `local`, `test`. */
    readonly stage: string;
    readonly host: string;
    /** Public origin, e.g. `https://todo.ericminassian.com`. */
    readonly url: string;
    readonly revision: string;
    /** Under `plat dev` / `plat test`. */
    readonly isLocal: boolean;
  }
>()('@ericminassian/platform/AppInfo') {
  static readonly layer: Layer.Layer<AppInfo, never, Bindings | PlatformEnv> = Layer.effect(
    AppInfo,
    Effect.gen(function* () {
      const b = yield* Bindings;
      const env = yield* PlatformEnv;
      return AppInfo.of({
        name: b.app,
        stage: b.stage,
        host: b.host,
        url: b.url,
        revision: b.revision,
        isLocal: env.local,
      });
    }),
  );

  /** A local test stage (`test-app`, `test`), with `overrides`. */
  static readonly layerMemory = (overrides: Partial<AppInfo['Service']> = {}): Layer.Layer<AppInfo> =>
    Layer.succeed(AppInfo, AppInfo.of({ ...memoryAppInfo, ...overrides }));
}

/** The platform session behind the current HTTP request (`auth: true`). */
export class Auth extends Context.Service<
  Auth,
  {
    /** The signed-in user, from the session cookie or a bearer ID token. Refreshes an expired session. */
    readonly currentUser: Effect.Effect<Option.Option<User>, never, HttpServerRequest.HttpServerRequest>;
  }
>()('@ericminassian/platform/Auth') {
  static readonly layer: Layer.Layer<Auth, never, AuthSessions> = Layer.effect(
    Auth,
    Effect.map(AuthSessions, (sessions) =>
      Auth.of({
        currentUser: HttpServerRequest.HttpServerRequest.pipe(
          Effect.flatMap((request) => Effect.orDie(HttpServerRequest.toWeb(request))),
          Effect.flatMap((request) => sessions.user(request)),
          Effect.map(Option.fromNullishOr),
        ),
      }),
    ),
  );

  /**
   * In memory, with the server wrapper's sessions: a request is signed in as
   * the user whose `id` it sends as a bearer token (`Authorization: Bearer
   * <id>`), and the account routes answer for `users`, changing what `Auth`
   * sees at once, as deployed.
   */
  static readonly layerMemory = (
    options: { readonly users?: ReadonlyArray<MemoryUser> } = {},
  ): Layer.Layer<Auth | AuthSessions> =>
    Layer.effectContext(
      Effect.sync(() => {
        const { auth, sessions } = memoryAuth(options.users ?? []);
        return Context.make(Auth, Auth.of(auth)).pipe(Context.add(AuthSessions, AuthSessions.of(sessions)));
      }),
    );
}

/**
 * Queues declared under `queues` in `plat.config.ts`; bodies have the
 * declared types and are encoded with the declared schemas. Each message is
 * one run of the queue's handler, at least once, in no set order; a failed
 * run is retried (`maxAttempts`) and then kept in the stage's dead-letter
 * queue. Messages are at most 240 KB of JSON.
 */
export class Queues extends Context.Service<
  Queues,
  {
    send<K extends QueueName>(queue: K, body: QueueBody<K>, options?: SendOptions): Effect.Effect<void>;
    sendBatch<K extends QueueName>(queue: K, bodies: Iterable<QueueBody<K>>): Effect.Effect<void>;
  }
>()('@ericminassian/platform/Queues') {
  static readonly layer: Layer.Layer<Queues, never, Bindings | JobDelivery> = Layer.effect(
    Queues,
    Effect.map(makeQueues, (queues) => Queues.of(queues)),
  );

  /** In memory: each body is checked against its schema and recorded (`Platform.Memory`'s `sent`). */
  static readonly layerMemory: Layer.Layer<Queues | PlatformMemory> = Layer.effect(
    Queues,
    MemoryLog.useSync((log) => Queues.of(memoryQueues(log))),
  ).pipe(Layer.provideMerge(PlatformMemory.layer));
}

/** This stage's event bus; event types are the ones under `events` in `plat.config.ts`. */
export class Events extends Context.Service<
  Events,
  { publish<K extends EventType>(type: K, detail: EventDetail<K>): Effect.Effect<void> }
>()('@ericminassian/platform/Events') {
  static readonly layer: Layer.Layer<Events, never, Bindings | AwsClients> = Layer.effect(
    Events,
    Effect.map(makeEvents, (events) => Events.of(events)),
  );

  /** In memory: each detail is checked against its schema and recorded (`Platform.Memory`'s `published`). */
  static readonly layerMemory: Layer.Layer<Events | PlatformMemory> = Layer.effect(
    Events,
    MemoryLog.useSync((log) => Events.of(memoryEvents(log))),
  ).pipe(Layer.provideMerge(PlatformMemory.layer));
}

/**
 * Live updates to browsers on the channels under `realtime.channels` in
 * `plat.config.ts`; events have the declared types and are encoded with the
 * declared schemas. Browsers subscribe with `RealtimeClient` from
 * `@ericminassian/platform/client`.
 */
export class Realtime extends Context.Service<
  Realtime,
  {
    /** Push `event` to every browser subscribed to `channel`. Not stored: absent browsers never see it. */
    publish<C extends ChannelName>(channel: C, event: ChannelEvent<C>): Effect.Effect<void>;
    /** Several events to one channel, in order. */
    publishMany<C extends ChannelName>(channel: C, events: Iterable<ChannelEvent<C>>): Effect.Effect<void>;
  }
>()('@ericminassian/platform/Realtime') {
  static readonly layerNoDeps: Layer.Layer<Realtime, never, Bindings | RealtimeTransport> = Layer.effect(
    Realtime,
    Effect.map(makeRealtime, (realtime) => Realtime.of(realtime)),
  );

  /** AppSync, signed with the stage role. */
  static readonly layer: Layer.Layer<Realtime, never, Bindings> = Realtime.layerNoDeps.pipe(
    Layer.provide(RealtimeTransport.layer),
  );

  /**
   * In memory: events are recorded as subscribers would receive them
   * (`Platform.Memory`'s `realtime`). With the app's `channels` patterns an
   * undeclared channel is a defect, as deployed; without them, any
   * well-formed channel is taken.
   */
  static readonly layerMemory = (
    options: { readonly channels?: ReadonlyArray<string> } = {},
  ): Layer.Layer<Realtime | PlatformMemory> =>
    Layer.effect(
      Realtime,
      MemoryLog.useSync((log) => Realtime.of(memoryRealtime(log, options.channels))),
    ).pipe(Layer.provideMerge(PlatformMemory.layer));
}

/**
 * Transactional email (`email` in `plat.config.ts`) from the stage's own
 * address: `<app>@mail.platform.ericminassian.com` in prod,
 * `<app>--<stage>@…` elsewhere, with `email.name` as the display name. The
 * address takes no mail, so set `replyTo` where replies should go.
 *
 * - Every recipient counts against `email.dailyLimit` per UTC day (previews
 *   and `plat dev` get at most 50).
 * - Deployed stages skip recipients at reserved test domains (`example.com`,
 *   `*.test`, …) with a log line: they can never receive mail.
 * - Under `plat dev` and `plat test` nothing is sent: messages appear in the
 *   local inbox at `/__platform/mail`.
 *
 * Send from a queue handler where you can, so a failure retries instead of
 * failing a request.
 */
export class Email extends Context.Service<
  Email,
  {
    /** Sends one message. `id` is SES's message id (a generated one locally, or when every recipient was skipped). */
    send(message: EmailMessage): Effect.Effect<{ readonly id: string }, EmailNotSent>;
  }
>()('@ericminassian/platform/Email') {
  static readonly layer: Layer.Layer<Email, never, Bindings | PlatformEnv | AwsClients> = Layer.effect(
    Email,
    Effect.map(makeEmail, (email) => Email.of(email)),
  );

  /**
   * In memory: accepted messages are recorded (`Platform.Memory`'s
   * `emails`), and `options` refuse sends as a deployed stage would, for the
   * app `AppInfo` names when it's provided.
   */
  static readonly layerMemory = (options: MemoryEmailOptions = {}): Layer.Layer<Email | PlatformMemory> =>
    Layer.effect(
      Email,
      Effect.gen(function* () {
        const app = Option.getOrElse(yield* Effect.serviceOption(AppInfo), () => memoryAppInfo);
        return Email.of(memoryEmail(yield* MemoryLog, app, options));
      }),
    ).pipe(Layer.provideMerge(PlatformMemory.layer));
}

/** What `Storage.store(name)` gives: a `PublicStore` for a store declared `public: true`. */
export type StoreFor<Name extends string> = Name extends PublicStoreName ? PublicStore : Store;

export class Storage extends Context.Service<
  Storage,
  { store<Name extends StoreName>(name: Name): StoreFor<Name> }
>()('@ericminassian/platform/Storage') {
  static readonly layer: Layer.Layer<Storage, never, Bindings | PlatformEnv | AwsClients> = Layer.effect(
    Storage,
    Effect.map(makeStorage, ({ store }) =>
      // A private store has no `publicUrl` in its type; called anyway, it's a defect.
      Storage.of({ store }),
    ),
  );

  /**
   * In memory, with public URLs on the app's URL (`AppInfo`'s when it's
   * provided). `Platform.Memory`'s `upload` answers a browser's `PUT` to an
   * `uploadUrl` as S3 would.
   */
  static readonly layerMemory: Layer.Layer<Storage | PlatformMemory> = Layer.effect(
    Storage,
    Effect.gen(function* () {
      const app = Option.getOrElse(yield* Effect.serviceOption(AppInfo), () => memoryAppInfo);
      return Storage.of(yield* memoryStorage(yield* MemoryLog, app.url));
    }),
  ).pipe(Layer.provideMerge(PlatformMemory.layer));
}

/** Secrets declared under `secrets` in `plat.config.ts` (`plat secrets set`, `.env.local` locally). */
export class Secrets extends Context.Service<
  Secrets,
  {
    /** The value; a defect naming the `plat secrets set` command when it isn't set. */
    get(name: SecretName): Effect.Effect<Redacted.Redacted>;
    getOptional(name: SecretName): Effect.Effect<Option.Option<Redacted.Redacted>>;
  }
>()('@ericminassian/platform/Secrets') {
  /** SSM, each value kept 5 minutes. */
  static readonly layer: Layer.Layer<Secrets, never, Bindings | AwsClients> = Layer.effect(
    Secrets,
    Effect.map(makeSecrets, (secrets) => Secrets.of(secrets)),
  );

  /** In memory, holding `secrets`; reading one it doesn't hold with `get` is a defect naming it. */
  static readonly layerMemory = (
    options: { readonly secrets?: Readonly<Record<string, string>> } = {},
  ): Layer.Layer<Secrets> => Layer.sync(Secrets, () => Secrets.of(memorySecrets(options.secrets ?? {})));
}

/** Direct jobs on this stage's worker: the `invoke` handlers in `defineWorker`. */
export class Jobs extends Context.Service<
  Jobs,
  {
    /**
     * Runs the worker's `invoke[name]` handler with `payload`, asynchronously:
     * this returns once the job is queued, and the job's failures show up in
     * the worker's telemetry, not here.
     */
    invoke(name: string, payload: unknown): Effect.Effect<void>;
  }
>()('@ericminassian/platform/Jobs') {
  static readonly layer: Layer.Layer<Jobs, never, JobDelivery> = Layer.effect(
    Jobs,
    Effect.map(JobDelivery, (delivery) =>
      Jobs.of({
        // `plat jobs invoke` sends the same (core's `invokePayload`), so a handler can't tell the two apart.
        invoke: (name, payload) =>
          Effect.flatMap(currentTrace, (trace) => delivery.invoke(invokePayload(name, payload, trace))).pipe(
            sdkSpan('jobs.invoke', name),
          ),
      }),
    ),
  );

  /** In memory: invocations are recorded (`Platform.Memory`'s `invoked`); nothing runs them. */
  static readonly layerMemory: Layer.Layer<Jobs | PlatformMemory> = Layer.effect(
    Jobs,
    MemoryLog.useSync((log) => Jobs.of(memoryJobs(log))),
  ).pipe(Layer.provideMerge(PlatformMemory.layer));
}

/** Custom metrics: free, and shown in the console and `plat metrics`. */
export class Metrics extends Context.Service<
  Metrics,
  {
    count(name: string, n?: number): Effect.Effect<void>;
    value(name: string, value: number, unit?: string): Effect.Effect<void>;
  }
>()('@ericminassian/platform/Metrics') {
  /** `metric` lines with the stage's telemetry. */
  static readonly layer: Layer.Layer<Metrics> = Layer.succeed(
    Metrics,
    Metrics.of({
      count: (name, n = 1) => line('metric', { name, value: n, unit: 'count' }),
      value: (name, value, unit) => line('metric', { name, value, ...(unit ? { unit } : {}) }),
    }),
  );

  /** In memory: values are recorded (`Platform.Memory`'s `metrics`). */
  static readonly layerMemory: Layer.Layer<Metrics | PlatformMemory> = Layer.effect(
    Metrics,
    MemoryLog.useSync((log) => Metrics.of(memoryMetrics(log))),
  ).pipe(Layer.provideMerge(PlatformMemory.layer));
}
