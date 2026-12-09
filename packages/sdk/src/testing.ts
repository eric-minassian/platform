/**
 * Test helpers for apps and the SDK itself. Nothing here changes the SDK for
 * the rest of the process: each helper builds what it needs in the test's
 * own scope, and the test's clock (`TestClock`) reaches the app.
 *
 *   import { PlatformTest, runJob, queueJob } from '@ericminassian/platform/testing';
 *
 *   const { client, memory } = yield* PlatformTest.client(Api, HttpLive, { app, users: [alice] });
 *   const run = yield* runJob(worker, queueJob('emails', { to: 'a@example.com', subject: 's', body: 'b' }));
 *
 * For tests against real (emulated) resources use `plat test`, which starts
 * the AWS Emulator, provisions the app and sets PLATFORM_BINDINGS for vitest.
 */
import {
  type AppConfig,
  type Bindings as StageBindings,
  type CapturedEmail,
  EMAIL_INBOX_PATH,
  type InvokePayload,
  type JobPayload,
  LOCAL_MAIL_URL_ENV,
  newId,
  type TelemetryEvent,
  VIEWER_ADDRESS_HEADER,
  VIEWER_COUNTRY_HEADER,
} from '@ericminassian/platform-core';
import { appKeyFor, type SealedUnreadable } from '@ericminassian/platform-core/vault';
import { Config, Context, Effect, Layer, type Schema, type Scope } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import { type HttpApi, HttpApiClient } from 'effect/http-api';
import { clientInfoFromHeaders } from './client-info.ts';
import { isPlatformApp, type PlatformApp, PlatformAppId, toFetchHandler } from './http.ts';
import { type MemoryOptions, PlatformMemory } from './memory.ts';
import { observability } from './observability.ts';
import { layerMemory } from './platform.ts';
import { AuthSessions } from './runtime/auth/index.ts';
import { Bindings, PlatformEnv } from './runtime/bindings.ts';
import { AwsClients } from './runtime/clients.ts';
import type { Sink } from './runtime/context.ts';
import type { JobDelivery } from './runtime/jobs.ts';
import { payloadsLayer, withPayloads } from './runtime/payloads.ts';
import { type EdgeServices, type FetchHandlerLike, makeEdge, type ServeOptions } from './runtime/server.ts';
import { TelemetrySink } from './runtime/telemetry.ts';
import { type JobRun, runInvoke, runJobPayload, WorkerId } from './runtime/worker.ts';
import type { SealableSchema, Sealed } from './sealed.ts';
import { openValue, sealValue } from './vault-client.ts';
import type { Worker } from './worker.ts';

export type { CapturedEmail } from '@ericminassian/platform-core';
export { totpCode } from './runtime/auth/totp.ts';
export type { JobRun } from './runtime/worker.ts';

/** Complete bindings with sensible test defaults. */
export function testBindings(overrides: Partial<StageBindings> = {}): StageBindings {
  return {
    v: 2,
    app: 'test-app',
    stage: 'test',
    host: 'test-app.localhost',
    url: 'http://test-app.localhost:3000',
    revision: 'dtest',
    region: 'us-east-1',
    account: '000000000000',
    secrets: {
      path: '/platform/apps/test-app/test/secrets/',
      sharedPath: '/platform/apps/test-app/_shared/secrets/',
      names: [],
    },
    stageKey: 'dGVzdC1vbmx5LXN0YWdlLWtleS1ub3QtYS1zZWNyZXQ',
    worker: 'test-app--test--worker',
    jobs: {
      queues: [],
      fns: {},
      attempts: {},
      dead: 'https://sqs.us-east-1.amazonaws.com/000000000000/test-app--test--jobs--dead',
      group: 'test-app--test',
      role: 'arn:aws:iam::000000000000:role/platform/apps/test-app--test',
    },
    ...overrides,
  };
}

/**
 * A queue message as the worker receives it: `runJob(worker, queueJob('emails', body))`.
 * `body` is what travels: the JSON the queue's schema encodes to (for plain
 * JSON values, the value itself). `attempt` is which delivery it is (default 1).
 */
export function queueJob(queue: string, body: unknown, attempt = 1): JobPayload {
  return { __platform: 'job', kind: 'queue', name: queue, id: newId('m'), attempt, sentAt: 0, body };
}

/**
 * The headers the edge adds for a client at `ip` (IPv4 or IPv6), so
 * `clientInfo` sees it: `new Request(url, { headers: clientHeaders('203.0.113.7') })`.
 */
export function clientHeaders(ip: string, options: { country?: string } = {}): Record<string, string> {
  const headers: Record<string, string> = {
    [VIEWER_ADDRESS_HEADER]: `${ip}:50000`,
    ...(options.country ? { [VIEWER_COUNTRY_HEADER]: options.country } : {}),
  };
  if (!clientInfoFromHeaders(headers)) throw new Error(`clientHeaders: ${ip} is not an IP address`);
  return headers;
}

// ---------------------------------------------------------------- telemetry

/** Telemetry lines kept in memory: provide `layer` (or hand it to `PlatformTest`) and read `events`. */
export interface TelemetryCapture {
  readonly events: TelemetryEvent[];
  readonly sink: Sink;
  readonly layer: Layer.Layer<never>;
}

/**
 * Telemetry kept in `events` instead of written to stdout, for whatever runs
 * with its `layer` (or its `sink`, through `PlatformTest`).
 *
 * A request or job writes its spans as deployed: when it fails, is slow, or its
 * trace is sampled (core's `TRACE_SAMPLE_RATE`), so whether a passing request's
 * spans appear depends on its trace id. `spans: 'all'` writes them for every
 * request and job, for tests about what a handler calls.
 */
export function captureTelemetry(
  options: {
    readonly spans?: 'sampled' | 'all';
    /** Who the lines are from (default: the test bindings' app, stage and revision). */
    readonly bindings?: Partial<Pick<StageBindings, 'app' | 'stage' | 'revision'>>;
    /** Every span written as it ends, as under `plat dev`. */
    readonly pretty?: boolean;
  } = {},
): TelemetryCapture {
  const events: TelemetryEvent[] = [];
  const b = testBindings(options.bindings);
  const sink: Sink = {
    app: b.app,
    stage: b.stage,
    rev: b.revision,
    pretty: options.pretty ?? false,
    sampled: options.spans === 'all' ? () => true : defaultSampled,
    write: (line) => void events.push(line),
  };
  return { events, sink, layer: Layer.succeed(TelemetrySink, sink) };
}

const defaultSampled = TelemetrySink.defaultValue().sampled;

// ---------------------------------------------------------------- jobs

/**
 * Runs one job through `worker` as the deployed worker would: its payload
 * decoded with the worker's `app` schemas, its handler run as the root of a
 * trace, and a failure followed by a retry or a dead letter (`next`), on
 * whatever `JobDelivery` the context has: `Platform.layerMemory()` records them
 * (`Platform.Memory`'s `deadLetters`). Give `layer` to run it on that.
 */
export function runJob<R, E>(worker: Worker<R, E>, job: InvokePayload): Effect.Effect<JobRun, never, R>;
export function runJob<R, E>(
  worker: Worker<R, E>,
  job: JobPayload | InvokePayload,
): Effect.Effect<JobRun, never, R | JobDelivery>;
export function runJob<R, E, E2, R2>(
  worker: Worker<R, E>,
  job: JobPayload | InvokePayload,
  layer: Layer.Layer<NoInfer<R> | JobDelivery, E2, R2>,
): Effect.Effect<JobRun, E2, R2>;
export function runJob<R, E>(
  worker: Worker<R, E>,
  job: JobPayload | InvokePayload,
  layer?: Layer.Layer<R | JobDelivery, unknown, unknown>,
): Effect.Effect<JobRun, unknown, unknown> {
  const { app } = worker[WorkerId];
  const run = (
    job.__platform === 'invoke' ? runInvoke(worker.handlers, job) : runJobPayload(worker.handlers, app, job)
  ).pipe(withPayloads(app), Effect.provide(observability));
  return layer ? Effect.provide(run, layer) : run;
}

// ---------------------------------------------------------------- the server wrapper

export interface PlatformFetchOptions extends ServeOptions {
  /** The stage's bindings over `testBindings()`'s. */
  readonly bindings?: Partial<StageBindings>;
  /** The process environment the platform reads (`plat dev`'s, say) over a deployed one's. */
  readonly env?: Partial<PlatformEnv['Service']>;
  /** Where telemetry goes; a fresh `captureTelemetry()` by default. */
  readonly telemetry?: TelemetryCapture;
  /** Who requests are signed in as, and the `/__platform/auth/*` routes: the stage's, from `bindings.auth`, unless given. */
  readonly sessions?: AuthSessions['Service'];
}

/**
 * The server wrapper over `app` (usually `toFetchHandler(...)`), as deployed:
 * platform routes, the auth gate, request telemetry and traces, on test
 * bindings. `fetch` runs each request on the test's own services, so its
 * clock is the test's. Scoped: the app is disposed when the test ends.
 */
export const fetchThrough = (
  app: FetchHandlerLike,
  options: PlatformFetchOptions = {},
): Effect.Effect<
  { readonly fetch: (request: Request) => Promise<Response>; readonly telemetry: TelemetryCapture },
  never,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const telemetry = options.telemetry ?? captureTelemetry({ bindings: options.bindings ?? {} });
    const bindings = Layer.succeed(Bindings, testBindings(options.bindings));
    const env = PlatformEnv.layerTest(options.env);
    const sessions = options.sessions
      ? Layer.succeed(AuthSessions, options.sessions)
      : AuthSessions.layer.pipe(Layer.provide(AwsClients.layerFake({})), Layer.provide(bindings));
    const services = yield* Layer.build(Layer.mergeAll(bindings, env, sessions));
    const context = Context.merge(yield* Effect.context(), services).pipe(
      Context.add(TelemetrySink, telemetry.sink),
    ) as Context.Context<EdgeServices>;
    const platformApp = isPlatformApp(app) ? app[PlatformAppId] : undefined;
    const instance = platformApp?.instantiate(telemetry.layer);
    if (instance) yield* Effect.addFinalizer(() => Effect.promise(instance.dispose));
    const edge = makeEdge(app, options, () => instance);
    const run = Effect.runPromiseWith(context);
    return { fetch: (request: Request) => run(edge.handle(request)), telemetry };
  });

/** A user of `Platform.layerMemory`, whose id signs requests in (`Authorization: Bearer <id>`). */
type MemoryUserOf = NonNullable<MemoryOptions['users']>[number];

export interface PlatformClientOptions
  extends Omit<MemoryOptions, 'app'>, Omit<PlatformFetchOptions, 'sessions'> {
  /**
   * The default export of `plat.config.ts`: its schemas encode what the app
   * sends, and the in-memory platform takes the app's name and realtime
   * channels from it.
   */
  readonly app?: AppConfig;
}

/**
 * The app's HTTP API on `Platform.layerMemory(options)`, behind the server
 * wrapper, with a typed client per user generated from `api`:
 *
 *   const { client, memory } = yield* PlatformTest.client(Api, HttpLive, { app, users: [alice] });
 *   const todo = yield* (yield* client(alice)).todos.create({ payload: { title: 'Milk' } });
 *
 * `client()` is signed out. Scoped: everything is disposed when the test ends.
 */
export const platformClient = <A extends HttpApi.Constraint, E>(
  api: A,
  httpLive: Layer.Layer<never, E, unknown>,
  options: PlatformClientOptions = {},
) =>
  Effect.gen(function* () {
    const { app: config, ...memoryOptions } = options;
    const channels = config?.realtime?.channels;
    const memory = yield* Layer.build(
      layerMemory({
        ...memoryOptions,
        ...(config && { app: { name: config.name } }),
        ...(!options.realtime && channels && { realtime: { channels: Object.keys(channels) } }),
      }),
    );
    // Whether `toFetchHandler` requires `app` depends on the app's `Register`; here it's optional either way.
    const serve = toFetchHandler as unknown as (
      layer: Layer.Layer<never, E>,
      options?: { readonly app?: AppConfig },
    ) => PlatformApp;
    const app = serve(
      (httpLive as Layer.Layer<never, E>).pipe(Layer.provide(Layer.succeedContext(memory))),
      config ? { app: config } : {},
    );
    const { fetch, telemetry } = yield* fetchThrough(app, {
      ...options,
      sessions: Context.get(memory, AuthSessions),
    });
    const origin = testBindings(options.bindings).url;
    const http = FetchHttpClient.layer.pipe(
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch)((input, init) => fetch(new Request(input, init)))),
    );
    const client = (user?: Pick<MemoryUserOf, 'id'>): Effect.Effect<HttpApiClient.ForApi<A>> =>
      (
        HttpApiClient.make(api as never, {
          baseUrl: origin,
          ...(user && { transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(user.id)) }),
        }) as unknown as Effect.Effect<HttpApiClient.ForApi<A>, never, HttpClient.HttpClient>
      ).pipe(Effect.provide(http));
    return { client, fetch, memory: Context.get(memory, PlatformMemory), telemetry };
  });

/**
 * `app`'s payload schemas (the default export of `plat.config.ts`), for a test
 * that calls the app's services itself rather than through `toFetchHandler`
 * or `defineWorker`, which install them: with them, `Queues`, `Events` and
 * `Realtime` encode what they send as deployed.
 */
const payloads = (app: AppConfig): Layer.Layer<never> => payloadsLayer(app);

// ---------------------------------------------------------------- end-to-end encryption

export interface TestVaultOptions {
  /** Whose key: each user id has its own, the same every run. Default `'test-user'`. */
  readonly user?: string;
  /** The app stage the key is for; `testBindings()`'s by default. */
  readonly bindings?: Partial<StageBindings>;
}

/** A user's key for an app stage in tests: derived as the vault derives one, from a root that is the user id's hash. */
const testVaultKey = (options: TestVaultOptions) =>
  Effect.gen(function* () {
    const user = options.user ?? 'test-user';
    const { app, stage } = testBindings(options.bindings);
    const root = new Uint8Array(
      yield* Effect.promise(() =>
        globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(`platform-test-vault\0${user}`)),
      ),
    );
    return yield* appKeyFor(root, app, stage);
  });

/**
 * `value` sealed as the browser's `Vault.seal` seals it, with a test key
 * for `options.user`: a `Sealed` field's value for a test's requests.
 */
const seal = <S extends SealableSchema>(
  schema: S,
  value: S['Type'],
  options: TestVaultOptions & { readonly bind?: string } = {},
): Effect.Effect<Sealed<S['Type']>> =>
  Effect.flatMap(testVaultKey(options), (key) => sealValue(key, schema, value, options.bind));

/** What `seal` sealed for `options.user`, as `Vault.open` opens it. */
const open = <A>(
  sealed: Sealed<A>,
  options: TestVaultOptions & { readonly bind?: string; readonly schema?: Schema.Codec<A, unknown> } = {},
): Effect.Effect<A, SealedUnreadable> =>
  Effect.flatMap(testVaultKey(options), (key) => openValue(key, sealed, options));

/** Running an app the way the platform does, without AWS. */
export const PlatformTest = {
  bindings: testBindings,
  fetch: fetchThrough,
  client: platformClient,
  payloads,
  seal,
  open,
};

// ---------------------------------------------------------------- plat test's inbox

/** The `plat test` / `plat dev` inbox's message list (`GET` on `PLATFORM_LOCAL_MAIL_URL`). */
export interface LocalInboxList {
  /** Newest first. */
  messages: CapturedEmail[];
}

/** Where `plat test` / `plat dev` keep their inbox. */
function localMailUrl(): string {
  const url = Effect.runSync(Config.String(LOCAL_MAIL_URL_ENV).pipe(Config.withDefault(undefined)));
  if (!url)
    throw new Error(
      `${LOCAL_MAIL_URL_ENV} is not set: the local inbox (${EMAIL_INBOX_PATH}) exists under \`plat test\` and \`plat dev\`.`,
    );
  return url;
}

/** What `Email.send` delivered under `plat test` (or `plat dev`), newest first. */
export async function localInbox(): Promise<CapturedEmail[]> {
  const url = localMailUrl();
  const res = await fetch(url);
  if (!res.ok) throw new Error(`the local inbox at ${url} answered ${res.status}`);
  return ((await res.json()) as LocalInboxList).messages;
}

/**
 * The newest message in the local inbox that `match` accepts, waiting for one
 * to arrive (mail sent by the worker gets there a moment after the request).
 */
export async function waitForEmail(
  match: (mail: CapturedEmail) => boolean,
  options: { readonly timeoutMs?: number } = {},
): Promise<CapturedEmail> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = (await localInbox()).find(match);
    if (found) return found;
    if (Date.now() >= deadline)
      throw new Error(`no matching message reached the local inbox within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
