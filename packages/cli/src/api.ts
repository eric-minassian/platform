/**
 * The control plane API (`/v1`) as the CLI calls it: a client generated from
 * `PlatformApi`, so paths, payloads, responses and errors are the contract's.
 *
 * Auth, in order: an explicit token, GitHub Actions OIDC (CI), the token
 * stored by `plat login`.
 */
import { PLATFORM_DEFAULTS } from '@ericminassian/platform-core';
import {
  BadRequest,
  Conflict,
  Forbidden,
  InvalidManifest,
  LimitReached,
  NotFound,
  PlatformApi,
  Unauthenticated,
} from '@ericminassian/platform-core/platform-api';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { HttpClient, type HttpClientError, HttpClientRequest, type HttpClientResponse } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';
import { Credentials, hasExpired } from './credentials.ts';
import { canUseOidc, fetchOidcToken } from './github.ts';
import { Env, type EnvRecord } from './runtime/env.ts';
import { CliError, EXIT } from './util/output.ts';

export function apiBaseUrl(env: EnvRecord = process.env): string {
  return (env.PLATFORM_API_URL || PLATFORM_DEFAULTS.apiUrl).replace(/\/$/, '');
}

/**
 * The API didn't answer the call: it couldn't be reached (no `status`), or it
 * failed (a 5xx, a status the contract doesn't declare, or a refusal without
 * the API's error body), with the server's message when it sent one.
 */
export class ApiFailure extends Schema.TaggedError<ApiFailure, { readonly brand: unique symbol }>()(
  'ApiFailure',
  {
    message: Schema.String,
    hint: Schema.optional(Schema.String),
    status: Schema.optional(Schema.Int),
  },
) {}

/** A failure asking again may get past: the API unreachable, or failing (5xx). */
export const isTransient = (error: unknown): boolean =>
  error instanceof ApiFailure && (error.status === undefined || error.status >= 500);

/** An error the API answered with, as `PlatformApi` declares it (`{ error: { code, message } }`). */
export type Refusal =
  | BadRequest
  | Unauthenticated
  | Forbidden
  | NotFound
  | Conflict
  | InvalidManifest
  | LimitReached;

const REFUSALS = [BadRequest, Unauthenticated, Forbidden, NotFound, Conflict, InvalidManifest, LimitReached];

export const isRefusal = (error: unknown): error is Refusal =>
  REFUSALS.some((Class) => error instanceof Class);

/** The status each refusal is answered with. */
export const REFUSAL_STATUS: Readonly<Record<Refusal['_tag'], number>> = {
  BadRequest: 400,
  Unauthenticated: 401,
  Forbidden: 403,
  NotFound: 404,
  Conflict: 409,
  InvalidManifest: 422,
  LimitReached: 429,
};

const DECLARED = new Set(Object.values(REFUSAL_STATUS));

/** Any failure of a call: a refusal, the API not answering, signing in, or an answer off the contract. */
export type ApiCallError =
  | Refusal
  | ApiFailure
  | CliError
  | HttpClientError.HttpClientError
  | Schema.SchemaError;

export type PlatformClient = HttpApiClient.ForApi<typeof PlatformApi, CliError | ApiFailure>;

const ApiErrorBody = Schema.Struct({
  error: Schema.Struct({ code: Schema.String, message: Schema.String }),
});
const ServerErrorBody = Schema.Struct({ error: Schema.Struct({ message: Schema.String }) });
const decodeRefusal = Schema.decodeUnknownOption(Schema.fromJsonString(ApiErrorBody));
const decodeServerError = Schema.decodeUnknownOption(Schema.fromJsonString(ServerErrorBody));

/**
 * A refusal the contract declares passes on for the client to decode (the body
 * stays readable: it is cached). Anything else fails here with the server's
 * message, which `PlatformApi` would only call an undeclared status.
 */
const checkStatus = (
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<HttpClientResponse.HttpClientResponse, ApiFailure | HttpClientError.HttpClientError> => {
  if (response.status < 400) return Effect.succeed(response);
  return Effect.flatMap(response.text, (text) => {
    if (DECLARED.has(response.status) && Option.isSome(decodeRefusal(text))) return Effect.succeed(response);
    const { method, url } = response.request;
    return Effect.fail(
      new ApiFailure({
        status: response.status,
        message: Option.match(decodeServerError(text), {
          onNone: () => `${method} ${new URL(url).pathname} failed (HTTP ${response.status})`,
          onSome: (body) => body.error.message,
        }),
      }),
    );
  });
};

/** The fetch error under a transport failure ("fetch failed"), as the CLI always showed it. */
const transportMessage = (cause: unknown, fallback: string): string =>
  cause instanceof Error ? cause.message : fallback;

/**
 * A client of `PlatformApi` at `baseUrl` on the `HttpClient` service, sending
 * the bearer token `authorization` resolves (none for `plat login`).
 */
export const platformClient = Effect.fnUntraced(function* (opts: {
  readonly baseUrl: string;
  readonly authorization?: Effect.Effect<string | undefined, CliError> | undefined;
}) {
  const { baseUrl, authorization } = opts;
  const http = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequestEffect((request) =>
      authorization === undefined
        ? Effect.succeed(request)
        : Effect.map(authorization, (token) =>
            token === undefined ? request : HttpClientRequest.bearerToken(request, token),
          ),
    ),
    HttpClient.transformResponse((response) =>
      Effect.catchReason(response, 'HttpClientError', 'TransportError', (reason) =>
        Effect.fail(
          new ApiFailure({
            message: `can't reach the platform API at ${baseUrl}: ${transportMessage(reason.cause, reason.message)}`,
            hint: 'set PLATFORM_API_URL if the API lives elsewhere',
          }),
        ),
      ).pipe(Effect.flatMap(checkStatus)),
    ),
  );
  const client: PlatformClient = yield* HttpApiClient.makeWith(PlatformApi, { httpClient: http, baseUrl });
  return client;
});

/**
 * The bearer token for calls to `baseUrl`: `token`, else a GitHub Actions
 * OIDC token in CI, else the stored login (which must be for `baseUrl` and
 * unexpired).
 */
export const authorization = Effect.fnUntraced(function* (baseUrl: string, token?: string) {
  if (token) return token;
  const env = yield* Env;
  if (canUseOidc(env)) return yield* fetchOidcToken(PLATFORM_DEFAULTS.oidcAudience, env);
  const creds = yield* (yield* Credentials).load;
  if (!creds) return yield* new CliError('not logged in', { hint: 'run `plat login`', exitCode: EXIT.auth });
  if (yield* hasExpired(creds))
    return yield* new CliError('your platform login has expired', {
      hint: 'run `plat login`',
      exitCode: EXIT.auth,
    });
  if (creds.apiUrl.replace(/\/$/, '') !== baseUrl)
    return yield* new CliError(`stored login is for ${creds.apiUrl}, not ${baseUrl}`, {
      hint: 'run `plat login` again',
      exitCode: EXIT.auth,
    });
  return creds.token;
});

/** The platform API, signed in. */
export class Api extends Context.Service<Api, PlatformClient>()('@ericminassian/plat/Api') {
  /**
   * At `baseUrl` (default: PLATFORM_API_URL, else the platform's), with
   * `token` or the caller's credentials, resolved on the first call.
   */
  static layer(
    opts: { readonly baseUrl?: string | undefined; readonly token?: string | undefined } = {},
  ): Layer.Layer<Api, never, HttpClient.HttpClient | Credentials> {
    return Layer.effect(
      Api,
      Effect.gen(function* () {
        const baseUrl = (opts.baseUrl ?? apiBaseUrl(yield* Env)).replace(/\/$/, '');
        const context = yield* Effect.context<HttpClient.HttpClient | Credentials>();
        // Once per command, as later calls reuse it.
        const token = yield* Effect.cached(
          authorization(baseUrl, opts.token).pipe(Effect.provideContext(context)),
        );
        return yield* platformClient({ baseUrl, authorization: token });
      }),
    );
  }
}
