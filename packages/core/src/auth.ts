/**
 * End-user auth contract shared by the SDK server wrapper (which implements
 * the routes) and `plat dev` (which swaps in a local sign-in page). Sessions
 * are Cognito tokens in HttpOnly cookies scoped to the app's own host.
 */
export const AUTH_ROUTES = {
  login: '/__platform/auth/login',
  callback: '/__platform/auth/callback',
  logout: '/__platform/auth/logout',
  me: '/__platform/auth/me',
  /** Public: the OAuth endpoints and client a native app signs in with (`NativeAuthConfig`). */
  config: '/__platform/auth/config',
  /** Sign-in again, even with a managed-login session (`prompt=login`): a fresh `auth_time`. */
  reauth: '/__platform/auth/reauth',
  /** `auth.account`: the signed-in user's sign-in security (`AccountStatusBody`). */
  account: '/__platform/auth/account',
  /** `auth.account`: managed login's page for adding a passkey, back through `callback`. */
  addPasskey: '/__platform/auth/account/add-passkey',
  /** `auth.account`: `DELETE <passkeys>/<id>`. */
  passkeys: '/__platform/auth/account/passkeys',
  /** `auth.account`: `POST` starts setting up an authenticator app, `DELETE` turns it off. */
  authenticator: '/__platform/auth/account/authenticator',
  /** `auth.account`: `POST { code }` turns the authenticator app on. */
  confirmAuthenticator: '/__platform/auth/account/authenticator/confirm',
} as const;

export const AUTH_COOKIES = {
  /** Cognito ID token (JWT). */
  id: '__plat_id',
  /** Cognito refresh token. */
  refresh: '__plat_rt',
  /** PKCE verifier + state + post-login redirect, during the login round trip. */
  flow: '__plat_flow',
} as const;

/**
 * How long a session's cookies last (`AUTH_COOKIES`, and `SESSION_COOKIE` on
 * an `auth.required` app): each refresh sets them again for this long.
 */
export const AUTH_SESSION_SECONDS = 30 * 24 * 3600;

export const AUTH_SCOPES = ['openid', 'email', 'profile'] as const;

/**
 * The scope that lets an access token call Cognito's user APIs (passkeys,
 * authenticator apps, and deleting the user). The pool is shared by every
 * app, so a token with it acts on the user's account everywhere:
 *
 * - Through managed login, only clients of apps with `auth.account` may
 *   request it, and the control plane deploys `auth.account` only for apps a
 *   platform admin owns. A managed login session keeps the scopes it was
 *   signed in with when it's refreshed, by the token endpoint or the API.
 * - The API's own sign-in (`InitiateAuth` with `USER_AUTH`, which managed
 *   login needs a client to allow for passkeys) gets it on every client, but
 *   only with the user's password or passkey.
 * - No client may write `email` (`CLIENT_WRITE_ATTRIBUTES`), so no token
 *   can move the account to another address and reset its password, and the
 *   pool changes an address only once the new one is verified.
 */
export const ACCOUNT_SCOPE = 'aws.cognito.signin.user.admin';

/**
 * The attributes a stage's client may write: the standard ones but `email`
 * and `phone_number`. Managed login's sign-up sends the address as the
 * username, which needs no write permission (checked 2026-11-30), and the
 * platform writes no attribute through a client.
 */
export const CLIENT_WRITE_ATTRIBUTES = [
  'address',
  'birthdate',
  'family_name',
  'gender',
  'given_name',
  'locale',
  'middle_name',
  'name',
  'nickname',
  'picture',
  'preferred_username',
  'profile',
  'updated_at',
  'website',
  'zoneinfo',
] as const;

/** The scopes a stage's client allows and its sign-ins request. */
export function authScopes(account: boolean): string[] {
  return account ? [...AUTH_SCOPES, ACCOUNT_SCOPE] : [...AUTH_SCOPES];
}

/**
 * The claim the pool's pre-token-generation trigger adds to ID and access
 * tokens (`true`) when the user has an authenticator app on. Cognito reserves
 * `amr`, `acr` and `auth_time`, hence a name of the platform's own.
 */
export const MFA_CLAIM = 'plat_mfa';

/** How recent a sign-in the account routes that change sign-in security need. */
export const RECENT_SIGN_IN_SECONDS = 15 * 60;

/**
 * Most native callbacks an app declares (`auth.native.callbacks`): each is a
 * callback and a sign-out URL of every stage's client, and the bindings
 * carry them.
 */
export const MAX_NATIVE_CALLBACKS = 5;

/**
 * Backslashes, spaces, and ASCII control characters (`<= ' '` covers C0 and space).
 * All of them are ASCII, so checking UTF-16 code units one by one is exact.
 */
const unsafeInRedirect = (c: string) => c === '\\' || c <= ' ' || c === '\u007f';

/**
 * Why `uri` can't be a native callback, or undefined. A callback is a
 * private-use scheme in reverse-domain form (`com.example.app:/callback`,
 * RFC 8252 §7.1: no scheme a browser or the OS gives meaning to, such as
 * `javascript:` or `file:`, has a dot), or a path, which is https on each
 * stage's own host. No wildcards, and no fragment (RFC 6749 §3.1.2).
 */
export function nativeCallbackIssue(uri: string): string | undefined {
  // The bindings carry them, and a worker's environment is at most 4 KB.
  if (uri.length > 200) return 'must be at most 200 characters';
  if (uri.includes('*')) return 'must not contain wildcards';
  if (uri.includes('#')) return 'must not have a fragment';
  if (uri.split('').some(unsafeInRedirect))
    return 'must not contain spaces, backslashes or control characters';
  if (uri.startsWith('/')) return uri.startsWith('//') ? 'a path must not start with //' : undefined;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(uri)?.[1]?.toLowerCase();
  if (scheme === 'https' || scheme === 'http')
    return "an https callback is a path on the app's own host: write '/native/callback', not a URL";
  if (!scheme || !scheme.includes('.') || !scheme.split('.').every(Boolean))
    return "must be a path on the app's host, or a private-use scheme in reverse-domain form, e.g. com.example.app:/callback";
  if (uri.length === scheme.length + 1) return 'must have a path after the scheme';
  return undefined;
}

/** A declared native callback as the stage's client lists it: a path is https on `origin`. */
export function nativeCallbackUrl(origin: string, callback: string): string {
  return callback.startsWith('/') ? `${origin}${callback}` : callback;
}

/**
 * Only same-origin absolute paths are allowed as post-login destinations.
 * Browsers drop tabs and newlines from URLs (`/\t/evil.com` becomes
 * `//evil.com`), so control characters and spaces are refused too.
 */
export function safeRedirect(target: string | null | undefined): string {
  if (!target?.startsWith('/') || target.startsWith('//') || target.split('').some(unsafeInRedirect))
    return '/';
  return target;
}

const withRedirect = (route: string, redirect: string) =>
  `${route}?redirect=${encodeURIComponent(safeRedirect(redirect))}`;

/** Path that starts sign-in and returns to `redirect` afterwards. */
export function loginPath(redirect = '/'): string {
  return withRedirect(AUTH_ROUTES.login, redirect);
}

/** Path that signs out and then goes to `redirect`. */
export function logoutPath(redirect = '/'): string {
  return withRedirect(AUTH_ROUTES.logout, redirect);
}

/** Path that has the user sign in again, then returns to `redirect`. */
export function reauthPath(redirect = '/'): string {
  return withRedirect(AUTH_ROUTES.reauth, redirect);
}

/** Path to managed login's page for adding a passkey, which returns to `redirect`. */
export function addPasskeyPath(redirect = '/'): string {
  return withRedirect(AUTH_ROUTES.addPasskey, redirect);
}

/**
 * Body of every platform 401 (the `auth.required` gate and the SDK's
 * `Unauthorized` error), so clients decode one shape.
 */
export const UNAUTHORIZED_BODY = {
  _tag: 'Unauthorized',
  message: 'Sign in required',
  loginUrl: AUTH_ROUTES.login,
} as const;

/**
 * Body of the account routes' 403: the change needs a recent sign-in, or the
 * session predates the app's `auth.account` (its tokens lack `ACCOUNT_SCOPE`).
 * `loginUrl` signs in again and comes back.
 */
export interface ReauthRequiredBody {
  readonly _tag: 'ReauthRequired';
  readonly message: string;
  readonly loginUrl: string;
}

export function reauthRequiredBody(redirect = '/'): ReauthRequiredBody {
  return {
    _tag: 'ReauthRequired',
    message: 'Sign in again to change how you sign in',
    loginUrl: reauthPath(redirect),
  };
}

/** Body of the account routes' 400 for an authenticator code that doesn't match. */
export const INVALID_CODE_BODY = {
  _tag: 'InvalidCode',
  message: "That code didn't match. Enter the current code from the authenticator app.",
} as const;

/** Body of the account routes' 403 for a change by cookie from another origin (CSRF). */
export const CROSS_ORIGIN_BODY = {
  _tag: 'CrossOriginRequest',
  message: "Account changes must come from the app's own pages",
} as const;

/** Body of the account routes' 404 on an app without `auth.account`. */
export const ACCOUNT_ROUTES_OFF_BODY = {
  _tag: 'AccountRoutesOff',
  message: "This app's account routes are off (`auth: { account: true }` turns them on)",
} as const;

/** Body of the account routes' 405 for a method a route doesn't take. */
export function methodNotAllowedBody(allowed: readonly string[]) {
  return { _tag: 'MethodNotAllowed', message: `Use ${allowed.join(' or ')}` } as const;
}

/** A passkey the user can sign in with. */
export interface AccountPasskey {
  readonly id: string;
  /** What the authenticator calls itself, e.g. `iCloud Keychain`. */
  readonly name: string;
  /** ISO 8601. */
  readonly createdAt: string;
  /** `platform` (built into the device) or `cross-platform` (a security key, another phone). */
  readonly attachment?: string;
}

/** `GET AUTH_ROUTES.account`. */
export interface AccountStatusBody {
  readonly email?: string;
  /** An authenticator app is on (live, not from the session's token). */
  readonly mfa: boolean;
  readonly passkeys: readonly AccountPasskey[];
  /** Signed in within `RECENT_SIGN_IN_SECONDS`: changes need no sign-in again. */
  readonly recentSignIn: boolean;
}

/** `POST AUTH_ROUTES.authenticator`: the secret to add to an authenticator app, and the same as an `otpauth:` URI (a QR code). */
export interface AuthenticatorSetupBody {
  readonly secret: string;
  readonly uri: string;
}

/**
 * `GET AUTH_ROUTES.config`: what a native app needs to sign in with the
 * authorization code flow and PKCE in the system browser (RFC 8252), and to
 * refresh at the token endpoint. `redirectUris` are the app's declared
 * `auth.native.callbacks`.
 */
export interface NativeAuthConfig {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly endSessionEndpoint: string;
  readonly revocationEndpoint: string;
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly redirectUris: readonly string[];
}

/**
 * The `otpauth:` URI an authenticator app reads (a QR code): the account is
 * `email`, the issuer the platform's domain (the account is the same on every app).
 */
export function otpauthUri(opts: { secret: string; issuer: string; account: string }): string {
  const label = `${encodeURIComponent(opts.issuer)}:${encodeURIComponent(opts.account)}`;
  const query = new URLSearchParams({ secret: opts.secret, issuer: opts.issuer });
  return `otpauth://totp/${label}?${query.toString()}`;
}

/** The user object apps see. */
export interface PlatformUser {
  /** Stable user id (Cognito `sub`). Same across all platform apps. */
  id: string;
  email?: string;
  emailVerified?: boolean;
  name?: string;
  /** Cognito groups, e.g. `foo:admin`. */
  groups: string[];
  /**
   * An authenticator app is on: signing in takes a passkey or a password plus
   * a code. It comes with the session's tokens, so it changes when they are
   * next issued (the account routes refresh the session after a change).
   */
  mfa: boolean;
}
