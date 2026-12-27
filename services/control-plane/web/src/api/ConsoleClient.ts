/**
 * The control plane API client, generated from `PlatformApi`: paths, payloads,
 * responses and errors are checked against the contract the server implements.
 * Queries and Commands call it through `call`, which turns any failure into an
 * `ApiFailure` they can carry as data.
 */
import { CSRF_HEADER, PlatformApi } from '@ericminassian/platform-core/platform-api';
import { Cause, Console, Context, Deferred, Duration, Effect, Exit, Layer, Schedule, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { HttpApi, HttpApiClient } from 'effect/http-api';
import { Router } from 'effect/ui';
import { ApiFailure, toApiFailure } from '#domain/errors';
import { ApiActivity, type Outcome } from './ApiActivity.ts';

/**
 * What the server sends with any refusal or failure, declared or not: 5xx bodies and statuses an
 * endpoint doesn't declare aren't part of `PlatformApi`, but they come in this shape too.
 */
const ServerErrorBody = Schema.Struct({ error: Schema.Struct({ message: Schema.String }) });

/** Each endpoint's method, path (as a pattern) and every status its contract answers with, middleware's included. */
const endpoints: ReadonlyArray<{ method: string; path: RegExp; statuses: ReadonlySet<number> }> = (() => {
  const found: Array<{ method: string; path: RegExp; statuses: ReadonlySet<number> }> = [];
  HttpApi.reflect(PlatformApi, {
    onGroup: () => {},
    // The contract's paths are letters, digits, hyphens and `:params`: nothing to escape.
    onEndpoint: ({ endpoint, successes, errors }) =>
      found.push({
        method: endpoint.method,
        path: new RegExp(`^${endpoint.path.replace(/:\w+/g, '[^/]+')}$`),
        statuses: new Set([...successes.keys(), ...errors.keys()]),
      }),
  });
  return found;
})();

/** Whether the endpoint a response answers declares its status, so the typed client decodes it. */
const declares = (response: HttpClientResponse.HttpClientResponse): boolean => {
  const { method, url } = response.request;
  // Same-origin paths in a browser; the test host's client has prepended its origin.
  const path = new URL(url, 'http://console').pathname;
  return endpoints.some((e) => e.method === method && e.statuses.has(response.status) && e.path.test(path));
};

/** How a read ended, for the toolbar: answered, nothing answered, the API failed, or it refused this request. */
const outcomeOf = (exit: Exit.Exit<unknown, unknown>): Outcome => {
  if (Exit.isSuccess(exit)) return 'ok';
  if (Cause.hasInterruptsOnly(exit.cause)) return 'cancelled';
  const error = Cause.squash(exit.cause);
  if (HttpClientError.isHttpClientError(error) && error.reason._tag === 'StatusCodeError')
    // A 4xx (a 429 too) is an answer: the request was refused, the API didn't fail.
    return error.reason.response.status >= 500 ? 'server' : 'refused';
  return HttpClient.isTransientError(error) ? 'offline' : 'refused';
};

export const signInHref = (redirect: string): string => `/login?redirect=${encodeURIComponent(redirect)}`;

/** `/v1/apps/:app` (the app's lookup), and with more after it, a read of something of that app's. */
const APP_PATH = /^\/v1\/apps\/([^/]+)(\/.+)?$/;

/** The app a request is about, and whether it's the app's own lookup. */
const appOf = (request: HttpClientRequest.HttpClientRequest) => {
  const found = APP_PATH.exec(new URL(request.url, 'http://console').pathname);
  return found === null ? undefined : { app: found[1]!, lookup: found[2] === undefined };
};

/**
 * Stops an app's reads once its lookup answers 404. A page's reads start alongside the lookup, so a
 * mistyped `/apps/nope` would otherwise send a dozen, each a 404 the browser logs. One in flight is
 * let go, its fetch aborted; one asked for after fails as the platform would answer it, without a
 * request. The lookup asked again, or a write going through (an app made by that name), forgets it.
 */
const missingApps = (client: HttpClient.HttpClient): HttpClient.HttpClient => {
  // Each app's lookup: done once it answered 404, pending until then (or until it answers otherwise,
  // when it's dropped). A read can start before the lookup does, so either may add it.
  const lookups = new Map<string, Deferred.Deferred<void>>();
  const pending = (app: string) => {
    let lookup = lookups.get(app);
    if (lookup === undefined) {
      lookup = Deferred.makeUnsafe<void>();
      lookups.set(app, lookup);
    }
    return lookup;
  };
  const notFound = (request: HttpClientRequest.HttpClientRequest, app: string) =>
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.StatusCodeError({
        request,
        response: HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
        description: `No app ${app}`,
      }),
    });
  return HttpClient.transform(client, (effect, request) => {
    const about = appOf(request);
    if (request.method !== 'GET')
      return Effect.tap(effect, (response) =>
        Effect.sync(() => {
          if (response.status < 400) lookups.clear();
        }),
      );
    if (about === undefined) return effect;
    const { app } = about;
    if (about.lookup)
      return Effect.suspend(() => {
        // Asked again, the app may be there now.
        const last = lookups.get(app);
        if (last !== undefined && Deferred.isDoneUnsafe(last)) lookups.delete(app);
        const lookup = pending(app);
        return Effect.onExit(effect, (exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit) && exit.value.status === 404) Deferred.doneUnsafe(lookup, Effect.void);
            else if (lookups.get(app) === lookup) lookups.delete(app);
          }),
        );
      });
    return Effect.suspend(() => {
      const lookup = pending(app);
      const stopped = Effect.fail(notFound(request, app));
      return Deferred.isDoneUnsafe(lookup)
        ? stopped
        : Effect.raceFirst(effect, Deferred.await(lookup).pipe(Effect.andThen(stopped)));
    });
  });
};

/**
 * How long a read waits before it's asked again, long enough to ride out a blip. Tests ask at once, so
 * none of them depends on how fast the machine is.
 */
export const RetryAfter = Context.Reference<Duration.Duration>('console/api/RetryAfter', {
  defaultValue: () => Duration.millis(500),
});

/**
 * The console's HTTP pipeline, on whatever client the entry provides (fetch in the browser, the
 * demo API in tests and screenshots).
 */
const consoleHttp = (
  client: HttpClient.HttpClient,
  activity: ApiActivity['Service'],
  router: Router.Router,
  retryAfter: Duration.Duration,
) =>
  client.pipe(
    // The console exports no spans: a `traceparent` would hand the server a parent span that doesn't exist.
    HttpClient.transform((effect) =>
      Effect.provideService(effect, HttpClient.TracerPropagationEnabled, false),
    ),
    // The server refuses cookie-authenticated writes without it (CSRF guard).
    HttpClient.mapRequest(HttpClientRequest.setHeader(CSRF_HEADER, '1')),
    // A session that ran out sends the browser to sign in, and back here after.
    HttpClient.tap((response) => {
      if (response.status !== 401) return Effect.void;
      const { route, url } = router.location();
      return route._tag === 'Login' ? Effect.void : router.navigate(signInHref(url));
    }),
    missingApps,
    // A status the endpoint doesn't declare (any 5xx; a 4xx from a proxy, a rate limit, or a server
    // newer than this contract) would fail the typed client's decoding as "undeclared status code".
    // The server still said what went wrong, so that's what the console shows; declared errors pass
    // through to decode with their code.
    HttpClient.transformResponse(
      Effect.flatMap((response) =>
        response.status < 400 || (response.status < 500 && declares(response))
          ? Effect.succeed(response)
          : response.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(ServerErrorBody)),
              Effect.match({ onFailure: () => undefined, onSuccess: (body) => body.error.message }),
              Effect.flatMap((description) =>
                Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.StatusCodeError({
                      request: response.request,
                      response,
                      description,
                    }),
                  }),
                ),
              ),
            ),
      ),
    ),
    // Every read retries a network failure or 5xx once, a moment on (`RetryAfter`); past that it
    // fails, so the page says so (with Retry) in about two round trips rather than sitting on
    // skeletons through a backoff. Writes never repeat.
    HttpClient.transform((effect, request) =>
      request.method === 'GET'
        ? Effect.retry(effect, {
            while: HttpClient.isTransientError,
            schedule: Schedule.spaced(retryAfter),
            times: 1,
          })
        : effect,
    ),
    // Each read counts once, retries included, for the toolbar (`ApiActivity`).
    HttpClient.transform((effect, request) =>
      request.method === 'GET'
        ? activity
            .started(request.url)
            .pipe(
              Effect.andThen(Effect.onExit(effect, (exit) => activity.settled(request.url, outcomeOf(exit)))),
            )
        : effect,
    ),
  );

/** The `code` of a failure whose answer didn't fit the contract (`unreadable`), set by the console. */
const UNREADABLE = 'unreadable';

/**
 * The answer didn't fit this console's contract: asking again gets the same answer, so what helps
 * is loading the console the platform serves now, which is what a failure state offers instead of
 * Retry.
 */
export const isUnreadable = (failure: ApiFailure | undefined): boolean =>
  failure?.kind === 'invalid' && failure.code === UNREADABLE;

/**
 * An answer that doesn't fit the contract, as when the console and the API are briefly out of step
 * during a deploy. The decoder's words ("Expected array") mean nothing to a person: they go to the
 * browser's console, and the page says what helps. A payload the console refuses to send is
 * checked before any request, so its words (what a field must be) still reach the form.
 */
const unreadable = (effect: Effect.Effect<unknown, unknown, unknown>) =>
  Effect.catchIf(effect, Schema.isSchemaError, (error) =>
    Console.error('The platform’s response doesn’t match this console’s contract.', error).pipe(
      Effect.andThen(
        Effect.fail(
          new ApiFailure({
            kind: 'invalid',
            code: UNREADABLE,
            message: 'Unexpected response from the platform. Reload the console.',
          }),
        ),
      ),
    ),
  );

const makeClient = (http: HttpClient.HttpClient) =>
  HttpApiClient.makeWith(PlatformApi, { httpClient: http, transformResponse: unreadable });

export type PlatformClient = Effect.Success<ReturnType<typeof makeClient>>;

export class ConsoleClient extends Context.Service<
  ConsoleClient,
  {
    /** The typed client. Call it through `call`. */
    readonly api: PlatformClient;
    /** Runs a call to the API, with any failure as an `ApiFailure`. */
    readonly call: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, ApiFailure, R>;
    /** The pipeline itself, for the few requests outside `/v1` (signing out). */
    readonly http: HttpClient.HttpClient;
  }
>()('console/api/ConsoleClient') {
  /** Needs the entry's `HttpClient` and the Router; the API is same-origin, so the session cookie rides along. */
  static readonly layer = Layer.effect(
    ConsoleClient,
    Effect.gen(function* () {
      const activity = yield* ApiActivity;
      const router = yield* Router.Router;
      const http = consoleHttp(yield* HttpClient.HttpClient, activity, router, yield* RetryAfter);
      const api = yield* makeClient(http);
      return ConsoleClient.of({
        api,
        http,
        call: (effect) => Effect.mapError(effect, toApiFailure),
      });
    }),
  );
}
