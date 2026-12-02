import type { AppConfig } from '@ericminassian/platform-core';
import { type Context, Effect, Layer, Option } from 'effect';
import { HttpMiddleware, HttpRouter, HttpServer } from 'effect/http';
import { Authentication, CurrentUser, Unauthorized } from './api.ts';
import { observability } from './observability.ts';
import type { AppOptions } from './register.ts';
import { setRoute } from './runtime/context.ts';
import { payloadsLayer } from './runtime/payloads.ts';
import { Auth } from './services.ts';

/** Server side of `Authentication`: `Auth.currentUser`, or `Unauthorized`. */
export const AuthenticationLayer: Layer.Layer<Authentication, never, Auth> = Layer.effect(
  Authentication,
  Effect.gen(function* () {
    const auth = yield* Auth;
    return Authentication.of((httpEffect) =>
      Effect.gen(function* () {
        const user = yield* auth.currentUser;
        if (Option.isNone(user)) return yield* Unauthorized.signedOut();
        return yield* Effect.provideService(httpEffect, CurrentUser, user.value);
      }),
    );
  }),
);

/** Records the matched route pattern (`/api/todos/:id`) for the request's telemetry. */
const routePatterns = HttpRouter.middleware((httpEffect) =>
  Effect.flatMap(HttpRouter.RouteContext, ({ route }) => Effect.andThen(setRoute(route.path), httpEffect)),
);

/**
 * The server wrapper's request is the trace's root (`req` line), so the HTTP
 * server's own span per request is left out rather than written twice.
 */
const noServerSpan = Layer.succeed(HttpMiddleware.TracerDisabledWhen)(() => true);

/** What `HttpServer.layerServices` provides to the routes (platform, file system, etags). */
type ServerServices = Layer.Success<typeof HttpServer.layerServices>;

/** A running app: its handler, which takes each request's platform context. */
export interface AppInstance {
  readonly handler: (request: Request, context?: Context.Context<never>) => Promise<Response>;
  readonly dispose: () => Promise<void>;
}

export const PlatformAppId: unique symbol = Symbol.for('@ericminassian/platform/PlatformApp');

/** What `toFetchHandler` returns: a web-standard fetch handler, and how the server wrapper runs it. */
export interface PlatformApp {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly dispose: () => Promise<void>;
  /**
   * The server wrapper builds the app once, with its telemetry, and hands
   * each request the request's trace and context.
   */
  readonly [PlatformAppId]: {
    readonly memoMap: Layer.MemoMap;
    instantiate(platform: Layer.Layer<never>): AppInstance;
  };
}

export const isPlatformApp = (u: unknown): u is PlatformApp =>
  typeof u === 'object' && u !== null && PlatformAppId in u;

/**
 * The web server's entry: `export default toFetchHandler(layer, { app })` in
 * the app's `web.server` file, where `layer` registers routes (usually
 * `HttpApiBuilder.layer(Api)` with its handlers and `Platform.layer`) and
 * `app` is the default export of `plat.config.ts`, whose queue, event and
 * channel schemas encode what the server sends.
 *
 * The platform's server wrapper already logs every request (`req` lines), so
 * Effect's request logger is off. Route patterns and the error behind a 500
 * reach the platform's telemetry, `Effect.log*` writes platform log lines,
 * and spans are spans of the request's trace. Services are built on the
 * first request and live as long as the instance.
 */
export function toFetchHandler<E>(
  layer: Layer.Layer<never, E, HttpRouter.HttpRouter | ServerServices>,
  ...[options]: AppOptions
): PlatformApp {
  const app: AppConfig | undefined = options?.app;
  // Shared with the server wrapper, which builds the stage's infrastructure through it first.
  const memoMap = Layer.makeMemoMapUnsafe();
  const instances: AppInstance[] = [];
  const instantiate = (platform: Layer.Layer<never>): AppInstance => {
    const { handler, dispose } = HttpRouter.toWebHandler(
      layer.pipe(
        Layer.provide(routePatterns.layer),
        Layer.provideMerge(Layer.mergeAll(observability, payloadsLayer(app), noServerSpan, platform)),
        Layer.provide(HttpServer.layerServices),
      ),
      { disableLogger: true, memoMap },
    );
    const instance = { handler, dispose };
    instances.push(instance);
    return instance;
  };
  let standalone: AppInstance | undefined;
  return {
    fetch: (request) => {
      standalone ??= instantiate(Layer.empty);
      return standalone.handler(request);
    },
    dispose: async () => {
      await Promise.all(instances.splice(0).map((i) => i.dispose()));
    },
    [PlatformAppId]: { memoMap, instantiate },
  };
}
