/**
 * The server's entry wrapper. `plat build` generates:
 *
 *   import app from '<app>/src/server.ts';   // `toFetchHandler(...)`
 *   import { serve } from '@ericminassian/platform/server';
 *   export const handler = await serve(app);
 *
 * and bundles it to `main.mjs` (which the function's `index.mjs` loads), which
 * runs either way a stage's server runs:
 * as a Web Function (instance mode) it listens on `AWS_LAMBDA_HTTP_ENDPOINT`,
 * as a regular Lambda function (request mode) Lambda calls `handler` per
 * request. Both add the `/__platform/*` routes (health, auth, realtime
 * token), instrument every request (telemetry `req`/`err`/`span` lines,
 * traces, the analytics agent's session) and map `x-platform-host` to the
 * public URL the app sees. With `analytics`, HTML pages get the agent's tag.
 * With `web.headers` (which `plat build` passes as `serve(app, { headers })`),
 * every response gets the headers it doesn't set itself.
 *
 * Requests arrive as web `Request`s (the Lambda and Node adapters stay
 * fetch-based, one bundle serving both); from the request's root on,
 * everything is Effect, on the stage's infrastructure: the same instances
 * the app's `Platform.layer` uses.
 *
 * CONTRACT: used by the CLI build (`serve`) and `plat dev` (`startServer`). Keep stable.
 */
import {
  applyResponseHeaders,
  type Bindings as StageBindings,
  edgeResponseHeaders,
  fingerprint,
  HEALTH_PATH,
  type HealthResponse,
  HOST_HEADER,
  headerNeeds,
  PLATFORM_PATH_PREFIX,
  SESSION_HEADER,
  SESSION_ID_PATTERN,
  TRACE_HEADER,
  VAULT_CONFIG_PATH,
  VAULT_RETURN_PATH,
  VAULT_RETURN_SCRIPT_PATH,
  type VaultConfigBody,
  VIEWER_COUNTRY_HEADER,
} from '@ericminassian/platform-core';
import { Cause, Clock, Config, Context, Effect, Layer, ManagedRuntime, Tracer } from 'effect';
import { type AppInstance, isPlatformApp, PlatformAppId } from '../http.ts';
import { observability } from '../observability.ts';
import { infrastructure } from '../platform.ts';
import { AuthSessions } from './auth/index.ts';
import { Bindings, PlatformEnv } from './bindings.ts';
import {
  parseTraceparent,
  RequestContext,
  type RootContext,
  routeOf,
  runWithContext,
  startRoot,
} from './context.ts';
import { createNodeServer, parseEndpoint } from './http.ts';
import { withAgent } from './inject.ts';
import {
  createRequestModeHandler,
  type LambdaStreaming,
  prepareRequestPath,
  type RequestModeHandler,
} from './lambda-http.ts';
import { realtimeTokenRoute } from './realtime.ts';
import {
  emit,
  emitError,
  endRoot,
  installConsoleCapture,
  type Sink,
  TelemetryLive,
  TelemetrySink,
  toError,
} from './telemetry.ts';
import { installFetchInstrumentation, rootSpan } from './tracer.ts';
import { vaultReturnPage, vaultReturnScript } from './vault-return.ts';

/** A web-standard fetch: what `toFetchHandler` returns, or a bare function. */
export type FetchHandlerLike =
  | { fetch(request: Request): Response | Promise<Response> }
  | ((request: Request) => Response | Promise<Response>);

/** What the server bundle's entry passes `serve`, from plat.config.ts. */
export interface ServeOptions {
  /** `web.headers` as written: the server's responses get them (with the platform's CSP sources) where they don't set their own. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** What the server wrapper runs on: the stage's bindings, environment, sessions and telemetry. */
export type EdgeServices = Bindings | PlatformEnv | AuthSessions;

/** The stage's infrastructure as the server wrapper uses it, with its telemetry on stdout. */
const EdgeLive: Layer.Layer<EdgeServices, Config.ConfigError> = Layer.mergeAll(
  TelemetryLive,
  observability,
).pipe(Layer.provideMerge(infrastructure));

/** One request through the wrapper, given how it reaches the app. */
export interface Edge {
  readonly handle: (incoming: Request) => Effect.Effect<Response, never, EdgeServices>;
}

/**
 * The wrapper's request handling over `handler`: the root of the request's
 * trace, the platform routes, the auth gate, the app, and the `req` line.
 * `instance` runs the app when it is a `toFetchHandler` app, with each
 * request's platform context (its root span and context, telemetry, clock).
 */
export function makeEdge(
  handler: FetchHandlerLike,
  options: ServeOptions,
  instance: (sink: Sink) => AppInstance | undefined,
): Edge {
  const plain = typeof handler === 'function' ? handler : (req: Request) => handler.fetch(req);
  let cold = true;
  // By origin: a stage has its host, and prod its `hosts` aliases.
  const resolved = new Map<string, Record<string, string>>();

  /**
   * The headers the edge puts on the stage's responses over its defaults
   * (`edgeResponseHeaders`), worked out from the bindings as the engine did at
   * deploy, for the origin a request came to (the edge's set names every
   * origin the stage serves). CloudFront runs the edge's function only on
   * responses under 400, so the server adds them to its own, whatever their
   * status. None under `plat dev` and `plat test`, whose router adds them like
   * the edge.
   */
  const responseHeaders = (b: StageBindings, emulated: boolean, origin: string) => {
    const known = resolved.get(origin);
    if (known) return known;
    const set =
      options.headers && !emulated
        ? edgeResponseHeaders(options.headers, headerNeeds(b, { origins: [origin] }))
        : {};
    if (resolved.size < 16) resolved.set(origin, set);
    return set;
  };

  const appFetch = (ctx: RootContext, request: Request) =>
    Effect.withFiber<Response>((fiber) => {
      const sink = fiber.getRef(TelemetrySink);
      const app = instance(sink);
      const context = Context.make(RequestContext, ctx).pipe(
        Context.add(Tracer.ParentSpan, rootSpan(ctx)),
        Context.add(TelemetrySink, sink),
        // The app's request runs on this clock: a test's `TestClock` reaches its handlers.
        Context.add(Clock.Clock, fiber.getRef(Clock.Clock)),
      );
      // Code outside fibers (a library's callbacks) finds the request through the async context.
      return Effect.promise(() =>
        runWithContext(ctx, () => Promise.resolve(app ? app.handler(request, context) : plain(request))),
      );
    });

  const platformRoute = (b: StageBindings, request: Request) =>
    Effect.gen(function* () {
      const url = new URL(request.url);
      if (url.pathname === HEALTH_PATH) {
        const body: HealthResponse = { ok: true, app: b.app, stage: b.stage, revision: b.revision };
        return Response.json(body, { headers: { 'cache-control': 'no-store' } });
      }
      const sessions = yield* AuthSessions;
      // `e2ee`: where the browser client gets its key, and whose: a key held for anyone else (a
      // session that ended, another user on the same browser) is dropped.
      if (url.pathname === VAULT_CONFIG_PATH) {
        if (!b.e2ee)
          return Response.json(
            {
              error: {
                code: 'not_found',
                message: 'End-to-end encryption is off: add `e2ee: true` to plat.config.ts',
              },
            },
            { status: 404, headers: { 'cache-control': 'no-store' } },
          );
        const user = yield* sessions.user(request);
        const body: VaultConfigBody = { vault: b.e2ee.vault, user: user?.id ?? null };
        return Response.json(body, { headers: { 'cache-control': 'no-store' } });
      }
      if (b.e2ee && url.pathname === VAULT_RETURN_PATH) return vaultReturnPage();
      if (b.e2ee && url.pathname === VAULT_RETURN_SCRIPT_PATH) return vaultReturnScript();
      return (
        (yield* sessions.route(request)) ??
        (yield* realtimeTokenRoute(request)) ??
        Response.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 })
      );
    });

  const handle = (incoming: Request): Effect.Effect<Response, never, EdgeServices> =>
    Effect.gen(function* () {
      const b = yield* Bindings;
      const env = yield* PlatformEnv;
      const sink = yield* TelemetrySink;
      const clock = yield* Clock.Clock;
      const t0 = clock.currentTimeNanosUnsafe();
      // The platform's own header names a trace only; a W3C traceparent (the analytics
      // agent's, from a page view) also names the span the request belongs under.
      const platformTrace = incoming.headers.get(TRACE_HEADER);
      const traceparent = platformTrace ? undefined : parseTraceparent(incoming.headers.get('traceparent'));
      const ctx = startRoot(sink, t0, platformTrace ?? traceparent?.trace, traceparent?.parent);
      const sid = incoming.headers.get(SESSION_HEADER);
      if (sid && SESSION_ID_PATTERN.test(sid)) ctx.sid = sid;
      const wasCold = cold;
      cold = false;

      const request = publicRequest(b, incoming);
      const url = new URL(request.url);
      ctx.request = { method: request.method, path: url.pathname };
      let errorEmitted = false;
      let response = yield* Effect.gen(function* () {
        if (url.pathname.startsWith(PLATFORM_PATH_PREFIX)) return yield* platformRoute(b, request);
        const gated = yield* (yield* AuthSessions).gate(request);
        if (gated) return gated;
        const answered = yield* appFetch(ctx, request);
        return b.analytics ? withAgent(request, answered, b.analytics, b.revision) : answered;
      }).pipe(
        Effect.provideService(RequestContext, ctx),
        Effect.withParentSpan(rootSpan(ctx)),
        // `toFetchHandler` answers the app's own failures; this is the wrapper's.
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            emitError(sink, ctx, Cause.squash(cause), 'http', {
              route: routeOf(ctx),
              ts: clock.currentTimeMillisUnsafe(),
            });
            errorEmitted = true;
            return Response.json(
              { error: { code: 'internal', message: 'Internal Server Error', trace: ctx.trace } },
              { status: 500 },
            );
          }),
        ),
      );

      response = finalize(
        response,
        ctx.trace,
        ctx.cookies,
        responseHeaders(b, env.endpoint !== undefined, url.origin),
      );
      const route = routeOf(ctx);
      const ts = clock.currentTimeMillisUnsafe();
      if (response.status >= 500 && !errorEmitted) {
        if (ctx.error !== undefined) emitError(sink, ctx, ctx.error, 'http', { route, ts });
        else {
          const e = new Error(`HTTP ${response.status} ${request.method} ${route}`);
          e.name = 'HttpError';
          emitError(sink, ctx, e, 'http', { route, ts });
        }
      }
      const length = lengthOf(response);
      const country = incoming.headers.get(VIEWER_COUNTRY_HEADER);
      endRoot(ctx, 'req', {
        ts,
        method: request.method,
        route,
        path: url.pathname,
        status: response.status,
        dur: Math.round(Number(clock.currentTimeNanosUnsafe() - t0) / 100_000) / 10,
        ...(length !== undefined ? { bytes: length } : {}),
        ...(country ? { country } : {}),
        ...(ctx.user ? { user: fingerprint([ctx.user.id]) } : {}),
        ...(ctx.sid ? { sid: ctx.sid } : {}),
        ...(wasCold ? { cold: true } : {}),
      });
      return response;
    });

  return { handle };
}

/** Rewrite the request onto the app's public origin (scheme/port from bindings, host from the router). */
function publicRequest(b: StageBindings, incoming: Request): Request {
  const inUrl = new URL(incoming.url);
  const origin = new URL(b.url);
  const forwarded = incoming.headers.get(HOST_HEADER);
  if (forwarded && /^[a-z0-9.-]+$/i.test(forwarded.replace(/:\d+$/, '')))
    origin.hostname = forwarded.replace(/:\d+$/, '');
  const target = `${origin.origin}${inUrl.pathname}${inUrl.search}`;
  if (target === incoming.url) return incoming;
  const hasBody = incoming.method !== 'GET' && incoming.method !== 'HEAD';
  return new Request(target, {
    method: incoming.method,
    headers: incoming.headers,
    signal: incoming.signal,
    redirect: incoming.redirect,
    ...(hasBody ? { body: incoming.body, duplex: 'half' } : {}),
  });
}

function finalize(
  response: Response,
  trace: string,
  cookies: string[],
  responseHeaders: Readonly<Record<string, string>>,
): Response {
  const headers = new Headers(response.headers);
  headers.set(TRACE_HEADER, trace);
  if (!headers.has('cache-control')) headers.set('cache-control', 'private, no-store');
  // The app's own copy of a header wins, as at the edge.
  applyResponseHeaders(headers, responseHeaders);
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function lengthOf(r: Response): number | undefined {
  const v = r.headers.get('content-length');
  return v ? Number(v) : undefined;
}

// ---------------------------------------------------------------- runtimes

/**
 * The wrapper over `handler` on the stage's infrastructure (`EdgeLive`, from
 * the environment, unless given), built through the app's memo map so both
 * share it.
 */
export function edgeRuntime(
  handler: FetchHandlerLike,
  options: ServeOptions,
  live: Layer.Layer<EdgeServices, Config.ConfigError> = EdgeLive,
) {
  const app = isPlatformApp(handler) ? handler[PlatformAppId] : undefined;
  const runtime = ManagedRuntime.make(live, app ? { memoMap: app.memoMap } : undefined);
  let instance: AppInstance | undefined;
  const edge = makeEdge(handler, options, (sink) => {
    // Built once, with the stage's telemetry for what it logs outside requests.
    if (app) instance ??= app.instantiate(Layer.succeed(TelemetrySink, sink));
    return instance;
  });
  return {
    runtime,
    fetch: (request: Request) => runtime.runPromise(edge.handle(request)),
    dispose: async () => {
      await instance?.dispose();
      await runtime.dispose();
    },
  };
}

/**
 * The wrapped fetch (platform routes + instrumentation), without listening.
 * The stage's bindings come from `PLATFORM_BINDINGS`; tests use
 * `PlatformTest.fetch` from the testing module, which takes its own.
 */
export function createPlatformFetch(
  handler: FetchHandlerLike,
  options: ServeOptions = {},
): (request: Request) => Promise<Response> {
  return edgeRuntime(handler, options).fetch;
}

// ---------------------------------------------------------------- route patterns

/** `/api/todos/42` → `/api/todos/:id`, for requests whose route pattern wasn't recorded (no route matched). */
export { normalizePath } from '@ericminassian/platform-core';

// ---------------------------------------------------------------- server

export type { FunctionUrlEvent, RequestModeHandler } from './lambda-http.ts';

/** Where Lambda gives a Web Function's process its HTTP endpoint (and `plat dev` its own). */
const LambdaHttpEndpoint = Config.String('AWS_LAMBDA_HTTP_ENDPOINT').pipe(Config.withDefault(undefined));

/**
 * The server bundle's entry. Where Lambda gives the process an HTTP endpoint
 * (`AWS_LAMBDA_HTTP_ENDPOINT`: a Web Function, or `plat dev`) it starts the
 * server there and answers undefined. Otherwise the bundle runs as a
 * request-mode function, and this answers the streaming handler Lambda calls
 * for each request.
 */
export async function serve(
  handler: FetchHandlerLike,
  options: ServeOptions = {},
): Promise<RequestModeHandler | undefined> {
  if (await Effect.runPromise(LambdaHttpEndpoint)) {
    await startServer(handler, options);
    return undefined;
  }
  return requestModeHandler(handler, undefined, options);
}

/** The edge's infrastructure, built now: a stage with broken bindings fails while it starts. */
const started = (edge: ReturnType<typeof edgeRuntime>) =>
  edge.runtime.runPromise(
    Effect.all({ sink: TelemetrySink, bindings: Bindings, env: PlatformEnv }).pipe(
      Effect.tap(({ sink }) =>
        Effect.sync(() => {
          installConsoleCapture(sink);
          installFetchInstrumentation();
          reportUnhandledRejections(sink);
        }),
      ),
    ),
  );

/**
 * The request-mode handler on its own (`serve` outside a Web Function).
 * `streaming` is the Lambda runtime's `awslambda` global unless given (tests).
 */
export async function requestModeHandler(
  handler: FetchHandlerLike,
  streaming: LambdaStreaming | undefined = (globalThis as { awslambda?: LambdaStreaming }).awslambda,
  options: ServeOptions = {},
): Promise<RequestModeHandler> {
  // The AWS SDK's invoke store creates an empty `awslambda` outside Lambda too.
  if (typeof streaming?.streamifyResponse !== 'function')
    throw new Error(
      'the server bundle runs as a Web Function (AWS_LAMBDA_HTTP_ENDPOINT) or a Lambda function with response streaming; this is neither',
    );
  return requestModeOn(edgeRuntime(handler, options), streaming);
}

/** The request-mode handler over the wrapper `edge`, which this builds. */
export async function requestModeOn(
  edge: ReturnType<typeof edgeRuntime>,
  streaming: LambdaStreaming,
): Promise<RequestModeHandler> {
  const { sink, bindings } = await started(edge);
  prepareRequestPath(bindings.stageKey);
  const result = createRequestModeHandler(edge.fetch, streaming, bindings.stageKey);
  // INIT ends with the module loaded; the first request is the one marked cold.
  emit(sink, undefined, 'env', {
    event: 'start',
    runtime: 'web',
    compute: 'request',
    initMs: Math.round(performance.now()),
  });
  return result;
}

/** Web Functions allow ~1 s for cleanup after SIGTERM. */
const STOP_BUDGET_MS = 900;

/**
 * Start the HTTP server. Resolves once listening. On SIGTERM it stops taking
 * requests and disposes the app, so its finalizers (`acquireRelease`,
 * `forkScoped`) run within the budget a Web Function allows.
 */
export async function startServer(
  handler: FetchHandlerLike,
  options: ServeOptions = {},
): Promise<{ close(): Promise<void> }> {
  const edge = edgeRuntime(handler, options);
  const { sink, env } = await started(edge);
  const { lambda, port: portEnv } = await Effect.runPromise(
    Config.all({
      lambda: LambdaHttpEndpoint,
      port: Config.String('PORT').pipe(Config.withDefault(undefined)),
    }),
  );
  const endpoint = lambda ?? (portEnv ? `127.0.0.1:${portEnv}` : '127.0.0.1:8080');
  const { host, port } = parseEndpoint(endpoint);
  // A Web Function, unless `plat dev` runs it.
  const local = env.local || !lambda;
  const server = createNodeServer(edge.fetch, { signedByEdge: !local });
  server.keepAliveTimeout = 65_000;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  emit(sink, undefined, 'env', {
    event: 'start',
    runtime: 'web',
    ...(local ? {} : { compute: 'instance' as const }),
    initMs: Math.round(performance.now()),
  });

  const close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
    });

  process.once('SIGTERM', () => {
    emit(sink, undefined, 'env', { event: 'stop', runtime: 'web' });
    const force = setTimeout(() => process.exit(0), STOP_BUDGET_MS);
    force.unref();
    void Promise.all([close(), edge.dispose()]).finally(() => process.exit(0));
  });
  return { close };
}

let reportingRejections = false;

function reportUnhandledRejections(sink: Sink): void {
  if (reportingRejections) return;
  reportingRejections = true;
  process.on('unhandledRejection', (reason) => emitError(sink, undefined, toError(reason), 'unhandled'));
}
