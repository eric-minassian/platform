/**
 * The control plane API client, generated from `PlatformApi`: paths, payloads,
 * responses and errors are checked against the contract the server implements.
 * Queries and Commands call it through `call`, which turns any failure into an
 * `ApiFailure` they can carry as data.
 */
import { CSRF_HEADER, PlatformApi } from '@ericminassian/platform-core/platform-api';
import { Cause, Context, Effect, Exit, Layer, Schedule, Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientRequest } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';
import { Router } from 'effect/ui';
import { type ApiFailure, toApiFailure } from '#domain/errors';
import { ApiActivity, type Outcome } from './ApiActivity.ts';

/** 5xx bodies aren't part of `PlatformApi`, but the server still sends its `{ error: { message } }` shape. */
const ServerErrorBody = Schema.Struct({ error: Schema.Struct({ message: Schema.String }) });

/** How a read ended, for the toolbar: answered, nothing answered, the API failed, or it refused this request. */
const outcomeOf = (exit: Exit.Exit<unknown, unknown>): Outcome => {
  if (Exit.isSuccess(exit)) return 'ok';
  if (Cause.hasInterruptsOnly(exit.cause)) return 'cancelled';
  const error = Cause.squash(exit.cause);
  if (!HttpClient.isTransientError(error)) return 'refused';
  return HttpClientError.isHttpClientError(error) && error.reason._tag === 'StatusCodeError'
    ? 'server'
    : 'offline';
};

export const signInHref = (redirect: string): string => `/login?redirect=${encodeURIComponent(redirect)}`;

/**
 * The console's HTTP pipeline, on whatever client the entry provides (fetch in the browser, the
 * demo API in tests and screenshots).
 */
const consoleHttp = (
  client: HttpClient.HttpClient,
  activity: ApiActivity['Service'],
  router: Router.Router,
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
    // An undeclared status would surface as "undeclared status code"; keep the server's message instead.
    HttpClient.transformResponse(
      Effect.flatMap((response) =>
        response.status < 500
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
    // Every read retries a network failure or 5xx once, half a second on, to ride out a blip; past
    // that it fails, so the page says so (with Retry) in about two round trips rather than sitting
    // on skeletons through a backoff. Writes never repeat.
    HttpClient.transform((effect, request) =>
      request.method === 'GET'
        ? Effect.retry(effect, {
            while: HttpClient.isTransientError,
            schedule: Schedule.spaced('500 millis'),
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

const makeClient = (http: HttpClient.HttpClient) => HttpApiClient.makeWith(PlatformApi, { httpClient: http });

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
      const http = consoleHttp(yield* HttpClient.HttpClient, activity, router);
      const api = yield* makeClient(http);
      return ConsoleClient.of({
        api,
        http,
        call: (effect) => Effect.mapError(effect, toApiFailure),
      });
    }),
  );
}
