/**
 * The browser-safe half of the SDK (`@ericminassian/platform/api`).
 * An app's `HttpApi` definition imports it, and so does the web client generated
 * from that definition, so nothing here may reach Node or AWS code.
 *
 *   export class TodosApi extends HttpApiGroup.make('todos')
 *     .add(...)
 *     .middleware(Authentication) {}
 *
 * The server side (`AuthenticationLayer`, part of `Platform.layer`) resolves the
 * session and provides `CurrentUser` to every endpoint behind the middleware.
 */
import {
  ACCOUNT_ROUTES_OFF_BODY,
  addPasskeyPath,
  AUTH_ROUTES,
  CROSS_ORIGIN_BODY,
  INVALID_CODE_BODY,
  loginPath,
  logoutPath,
  reauthPath,
  UNAUTHORIZED_BODY,
} from '@ericminassian/platform-core/auth';
import { Context, Duration, Effect, Schema } from 'effect';
import { HttpApi, HttpApiClient, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware } from 'effect/http-api';

/** A signed-in user. `id` is stable and shared across all platform apps. */
export const User = Schema.Struct({
  id: Schema.String,
  email: Schema.optionalKey(Schema.String),
  emailVerified: Schema.optionalKey(Schema.Boolean),
  name: Schema.optionalKey(Schema.String),
  /** Cognito groups, e.g. `foo:admin`. */
  groups: Schema.Array(Schema.String),
  /**
   * An authenticator app is on: signing in takes a passkey or a password plus
   * a code. It comes with the session's tokens, so it changes when they're
   * next issued; the account routes issue them again after a change.
   * Absent (from a server before it) decodes as `false`.
   */
  mfa: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
});
export type User = typeof User.Type;

/** The signed-in user, provided by `Authentication` to the endpoints behind it. */
export class CurrentUser extends Context.Service<CurrentUser, User>()(
  '@ericminassian/platform/CurrentUser',
) {}

/** 401 for a signed-out request. Encodes to the same body as the platform's own 401s. */
export class Unauthorized extends Schema.TaggedError<Unauthorized, { readonly brand: unique symbol }>()(
  UNAUTHORIZED_BODY._tag,
  { message: Schema.String, loginUrl: Schema.String },
  { httpApiStatus: 401 },
) {
  static readonly signedOut = (): Unauthorized =>
    new Unauthorized({ message: UNAUTHORIZED_BODY.message, loginUrl: UNAUTHORIZED_BODY.loginUrl });
}

/**
 * A `Db` query got a cursor it didn't issue: malformed, edited, or from another
 * query. List it in the `error` of an endpoint that takes a cursor to answer 400.
 */
export class InvalidCursor extends Schema.TaggedError<InvalidCursor, { readonly brand: unique symbol }>()(
  'InvalidCursor',
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

/** The body of a `RateLimited` 429. */
const RateLimitedBody = Schema.TaggedStruct('RateLimited', {
  message: Schema.String,
  retryAfter: Schema.Int,
}).annotate({ httpApiStatus: 429 });

/** Optional when decoding, so a proxy that drops the header can't turn a 429 into a decode error. */
const RetryAfterHeader = Schema.Struct({ 'retry-after': Schema.optionalKey(Schema.String) });

/**
 * 429 for a request over a rate limit (`RateLimits`), with a `Retry-After`
 * header. List it in an endpoint's `error` to answer with it, or declare a
 * middleware with it for `RateLimits.middleware`:
 *
 *   class WriteLimit extends HttpApiMiddleware.Service<WriteLimit>()('WriteLimit', { error: RateLimited }) {}
 */
export class RateLimited extends Schema.TaggedError<RateLimited, { readonly brand: unique symbol }>()(
  'RateLimited',
  {
    message: Schema.String,
    /** Whole seconds until a retry can succeed, as in the `Retry-After` header. */
    retryAfter: Schema.Int,
  },
  {
    httpApiStatus: 429,
    // What HttpApiSchema.encodeToWithHeaders would attach, on the class itself, so the one
    // class both is the error handlers fail with and carries the header on the wire.
    '~httpApiWithHeaders': {
      body: RateLimitedBody,
      headers: RetryAfterHeader,
      bodyCodec: RateLimitedBody,
      headersCodec: RetryAfterHeader,
      transformation: {
        decode: ({ body }: { readonly body: unknown }) => {
          const { message, retryAfter } = body as typeof RateLimitedBody.Type;
          return new RateLimited({ message, retryAfter });
        },
        encode: (value: unknown) => {
          const { message, retryAfter } = value as RateLimited;
          return {
            body: { _tag: 'RateLimited', message, retryAfter },
            headers: { 'retry-after': String(retryAfter) },
          };
        },
      },
    },
  },
) {
  /** A `RateLimited` asking the client to wait `retryAfter`, rounded up to whole seconds (at least 1). */
  static readonly after = (retryAfter: Duration.Input): RateLimited => {
    const seconds = Math.max(1, Math.ceil(Duration.toSeconds(retryAfter)));
    return new RateLimited({
      message: `Too many requests. Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`,
      retryAfter: seconds,
    });
  };
}

/**
 * Requires a signed-in user (the platform session cookie, or a bearer ID token)
 * and provides it as `CurrentUser`. Fails with `Unauthorized` otherwise.
 */
export class Authentication extends HttpApiMiddleware.Service<Authentication, { provides: CurrentUser }>()(
  '@ericminassian/platform/Authentication',
  { error: Unauthorized },
) {}

/** Path that starts sign-in and returns to `redirect` (a same-origin path) afterwards. */
export const loginUrl: (redirect?: string) => string = loginPath;
/** Path that signs out, then goes to `redirect`. */
export const logoutUrl: (redirect?: string) => string = logoutPath;
/**
 * Path that has the user sign in again, even with a session, then returns to
 * `redirect`: what a `ReauthRequired`'s `loginUrl` is, and how a page asks
 * for a fresh sign-in before something sensitive.
 */
export const reauthUrl: (redirect?: string) => string = reauthPath;
/**
 * Path to managed login's page for adding a passkey (`auth.account`), which
 * returns to `redirect` signed in. Navigate to it; it isn't a fetch.
 */
export const addPasskeyUrl: (redirect?: string) => string = addPasskeyPath;

// ---------------------------------------------------------------- account security (`auth.account`)

/** A passkey the user signs in with. */
export const Passkey = Schema.Struct({
  id: Schema.String,
  /** What the authenticator calls itself, e.g. `iCloud Keychain`. */
  name: Schema.String,
  /** ISO 8601. */
  createdAt: Schema.String,
  /** `platform` (built into the device) or `cross-platform` (a security key, another phone). */
  attachment: Schema.optionalKey(Schema.String),
});
export type Passkey = typeof Passkey.Type;

/** The signed-in user's sign-in security (`GET /__platform/auth/account`). */
export const AccountStatus = Schema.Struct({
  email: Schema.optionalKey(Schema.String),
  /** An authenticator app is on, as of now (`User.mfa` is as of the session's tokens). */
  mfa: Schema.Boolean,
  passkeys: Schema.Array(Passkey),
  /** Signed in within the last 15 minutes: changes go through without signing in again. */
  recentSignIn: Schema.Boolean,
});
export type AccountStatus = typeof AccountStatus.Type;

/** An authenticator app's secret, and the same as an `otpauth:` URI to show as a QR code. */
export const AuthenticatorSetup = Schema.Struct({ secret: Schema.String, uri: Schema.String });
export type AuthenticatorSetup = typeof AuthenticatorSetup.Type;

/**
 * 403 from an account change: the sign-in is older than 15 minutes, or the
 * session is from before the app had `auth.account`. Send the browser to
 * `loginUrl` (`reauthUrl`), which comes back after the user signs in again.
 */
export class ReauthRequired extends Schema.TaggedError<ReauthRequired, { readonly brand: unique symbol }>()(
  'ReauthRequired',
  { message: Schema.String, loginUrl: Schema.String },
  { httpApiStatus: 403 },
) {}

/** 400 from confirming an authenticator app: the code isn't its current one. */
export class InvalidCode extends Schema.TaggedError<InvalidCode, { readonly brand: unique symbol }>()(
  INVALID_CODE_BODY._tag,
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

/** 403 from an account change by cookie without the app's own `Origin` (a cross-site request). */
export class CrossOriginRequest extends Schema.TaggedError<
  CrossOriginRequest,
  { readonly brand: unique symbol }
>()(CROSS_ORIGIN_BODY._tag, { message: Schema.String }, { httpApiStatus: 403 }) {}

/** 404 from the account routes of an app without `auth: { account: true }`. */
export class AccountRoutesOff extends Schema.TaggedError<
  AccountRoutesOff,
  { readonly brand: unique symbol }
>()(ACCOUNT_ROUTES_OFF_BODY._tag, { message: Schema.String }, { httpApiStatus: 404 }) {}

/** 405 from an account route asked with a method it doesn't take (a server older than the client). */
export class MethodNotAllowed extends Schema.TaggedError<
  MethodNotAllowed,
  { readonly brand: unique symbol }
>()('MethodNotAllowed', { message: Schema.String }, { httpApiStatus: 405 }) {}

const accountErrors = [
  Unauthorized,
  ReauthRequired,
  CrossOriginRequest,
  AccountRoutesOff,
  MethodNotAllowed,
  RateLimited,
] as const;

/**
 * The account routes (`auth.account`) as an `HttpApi`, for a generated
 * client (`AtomHttpApi.Service`, `HttpApiClient.make`). The platform serves
 * them; an app doesn't implement them. `AccountClient` calls them directly.
 */
export class AccountApiGroup extends HttpApiGroup.make('account').add(
  HttpApiEndpoint.get('status', AUTH_ROUTES.account, { success: AccountStatus, error: accountErrors }),
  HttpApiEndpoint.delete('deletePasskey', `${AUTH_ROUTES.passkeys}/:id`, {
    params: { id: Schema.String },
    error: accountErrors,
  }),
  HttpApiEndpoint.post('beginAuthenticator', AUTH_ROUTES.authenticator, {
    success: AuthenticatorSetup,
    error: accountErrors,
  }),
  HttpApiEndpoint.post('confirmAuthenticator', AUTH_ROUTES.confirmAuthenticator, {
    payload: Schema.Struct({ code: Schema.String }),
    error: [...accountErrors, InvalidCode],
  }),
  HttpApiEndpoint.delete('disableAuthenticator', AUTH_ROUTES.authenticator, { error: accountErrors }),
) {}

export class AccountApi extends HttpApi.make('platform-account').add(AccountApiGroup) {}

/** Calls the routes with a client made when the call runs. */
const account = <A, E, R>(
  use: (client: HttpApiClient.ForApi<typeof AccountApi>['account']) => Effect.Effect<A, E, R>,
) => Effect.flatMap(HttpApiClient.make(AccountApi), (client) => use(client.account));

/**
 * The account routes from the app's own pages, with the session cookie (same
 * origin, so relative URLs). Each needs an `HttpClient`, e.g.
 * `FetchHttpClient.layer`, and fails with the route's errors (`Unauthorized`,
 * `ReauthRequired`, `CrossOriginRequest`, `AccountRoutesOff`,
 * `MethodNotAllowed`, `RateLimited`, `InvalidCode`) or the client's.
 *
 *   const status = yield* AccountClient.status;
 *   const { uri } = yield* AccountClient.beginAuthenticator;   // show `uri` as a QR code
 *   yield* AccountClient.confirmAuthenticator(code);           // the session's `mfa` is true now
 *
 * Built purely, so a server bundle that imports this module for `User` leaves the HTTP client out.
 */
export const AccountClient = {
  /** Email, whether an authenticator app is on, the passkeys, and whether the sign-in is recent. */
  status: /* @__PURE__ */ account((c) => c.status()),
  /** Removes a passkey (`Passkey.id`). Removing one that's gone succeeds. */
  deletePasskey: (id: string) => account((c) => c.deletePasskey({ params: { id } })),
  /** A new secret for an authenticator app; it's on only once `confirmAuthenticator` takes one of its codes. */
  beginAuthenticator: /* @__PURE__ */ account((c) => c.beginAuthenticator()),
  /** Turns the authenticator app on with its current 6-digit code; fails `InvalidCode` for another. */
  confirmAuthenticator: (code: string) => account((c) => c.confirmAuthenticator({ payload: { code } })),
  /** Turns the authenticator app off. */
  disableAuthenticator: /* @__PURE__ */ account((c) => c.disableAuthenticator()),
};
