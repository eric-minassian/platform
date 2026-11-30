/**
 * The account routes (`auth.account`): the signed-in user's sign-in security,
 * as JSON for the app's own settings page or a native app.
 *
 *   GET    AUTH_ROUTES.account                → AccountStatusBody
 *   DELETE AUTH_ROUTES.passkeys/<id>          → 204
 *   POST   AUTH_ROUTES.authenticator          → AuthenticatorSetupBody
 *   POST   AUTH_ROUTES.confirmAuthenticator   { code } → 204, the session's tokens issued again
 *   DELETE AUTH_ROUTES.authenticator          → 204, the session's tokens issued again
 *
 * They act with the user's access token: a bearer access token, or one the
 * refresh-token cookie gets from the token endpoint, which never reaches the
 * browser. It needs `ACCOUNT_SCOPE` (a session from before the app had
 * `auth.account` doesn't). A change also needs a recent sign-in
 * (`RECENT_SIGN_IN_SECONDS`), and, by cookie, the app's own `Origin` (CSRF).
 *
 * The rules here are shared: `cognitoAccountRoutes` acts through Cognito
 * (the emulator's under `plat dev`), and `Platform.layerMemory` in memory.
 */
import type { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import {
  ACCOUNT_SCOPE,
  type AccountPasskey,
  type AccountStatusBody,
  AUTH_COOKIES,
  AUTH_ROUTES,
  type AuthBindings,
  type AuthenticatorSetupBody,
  CROSS_ORIGIN_BODY,
  INVALID_CODE_BODY,
  methodNotAllowedBody,
  otpauthUri,
  type PlatformUser,
  RECENT_SIGN_IN_SECONDS,
  reauthRequiredBody,
  UNAUTHORIZED_BODY,
} from '@ericminassian/platform-core';
import type { JWTPayload } from 'jose';
import { client } from '../clients.ts';
import { log } from '../telemetry.ts';
import { parseCookies } from './cookies.ts';
import {
  cognitoUsername,
  errorName,
  forgetLocalMfa,
  isRefreshRefused,
  refreshTokens,
  type Tokens,
  verifyTokenClaims,
} from './tokens.ts';

/** Who is asking. */
export interface AccountSession {
  readonly user: Readonly<Pick<PlatformUser, 'id' | 'email'>>;
  /** What the backend acts with: never sent to the browser. */
  readonly accessToken: string;
  /** The user's name in the pool. */
  readonly username: string;
  /** When the user last signed in, seconds since the epoch. */
  readonly authTime: number | undefined;
  /** Signed in by the session cookie (so a change needs the app's own `Origin`), not a bearer token. */
  readonly viaCookie: boolean;
  /** The cookie session's refresh token, to issue its tokens again after a change. */
  readonly refreshToken?: string;
}

/** What reads and changes a user's sign-in security. */
export interface AccountBackend {
  status(session: AccountSession): Promise<Omit<AccountStatusBody, 'recentSignIn'>>;
  /** Deleting one that's gone already is no failure. */
  deletePasskey(session: AccountSession, id: string): Promise<void>;
  /** A new secret for an authenticator app, not yet on. */
  beginAuthenticator(session: AccountSession): Promise<string>;
  /** Turns the authenticator app on if `code` is its current code; false if it isn't. */
  confirmAuthenticator(session: AccountSession, code: string): Promise<boolean>;
  disableAuthenticator(session: AccountSession): Promise<void>;
}

export interface AccountRoutes {
  /** The session behind `request`; throws `AccountRefusal` when there's none fit for these routes. */
  session(request: Request): Promise<AccountSession>;
  backend: AccountBackend;
  /** The authenticator app's issuer: the platform's domain, since the account is every app's. */
  issuer: string;
  /** After the authenticator app changed: issue the session's tokens again, so `mfa` follows at once. */
  changed(session: AccountSession): Promise<void>;
  nowSeconds(): number;
}

/** A request the account routes answer with a body of their own. */
export class AccountRefusal extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string>>;
  constructor(status: number, body: unknown, headers: Readonly<Record<string, string>> = {}) {
    super(`account route refused the request (${status})`);
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

const RETRY_AFTER_SECONDS = 30;

export const refuse = {
  signedOut: () => new AccountRefusal(401, UNAUTHORIZED_BODY),
  /** The sign-in is too old for a change, or the session's tokens lack `ACCOUNT_SCOPE`. */
  reauth: (request: Request) => new AccountRefusal(403, reauthRequiredBody(pageOf(request))),
  invalidCode: () => new AccountRefusal(400, INVALID_CODE_BODY),
  rateLimited: () =>
    new AccountRefusal(
      429,
      {
        _tag: 'RateLimited',
        message: `Too many requests. Try again in ${RETRY_AFTER_SECONDS} seconds.`,
        retryAfter: RETRY_AFTER_SECONDS,
      },
      { 'retry-after': String(RETRY_AFTER_SECONDS) },
    ),
};

/** The app page a request came from (same-origin `Referer`), to come back to after signing in again. */
function pageOf(request: Request): string {
  const referer = request.headers.get('referer');
  if (!referer) return '/';
  try {
    const page = new URL(referer);
    return page.origin === new URL(request.url).origin ? page.pathname + page.search : '/';
  } catch {
    return '/';
  }
}

export type AccountRoute =
  | { readonly kind: 'status' }
  | { readonly kind: 'passkey'; readonly id: string }
  | { readonly kind: 'authenticator' }
  | { readonly kind: 'confirm' };

/** The account route at `pathname`, if it is one. */
export function accountRoute(pathname: string): AccountRoute | undefined {
  if (pathname === AUTH_ROUTES.account) return { kind: 'status' };
  if (pathname === AUTH_ROUTES.authenticator) return { kind: 'authenticator' };
  if (pathname === AUTH_ROUTES.confirmAuthenticator) return { kind: 'confirm' };
  const prefix = `${AUTH_ROUTES.passkeys}/`;
  if (pathname.startsWith(prefix) && pathname.length > prefix.length) {
    try {
      const id = decodeURIComponent(pathname.slice(prefix.length));
      if (!id.includes('/')) return { kind: 'passkey', id };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

const METHODS: Record<AccountRoute['kind'], readonly string[]> = {
  status: ['GET'],
  passkey: ['DELETE'],
  authenticator: ['POST', 'DELETE'],
  confirm: ['POST'],
};

const noStore = { 'cache-control': 'no-store' };

function json(body: unknown, status = 200, headers: Readonly<Record<string, string>> = {}): Response {
  return Response.json(body, { status, headers: { ...noStore, ...headers } });
}

/** Whether a cookie-authenticated change comes from the app's own pages: browsers send `Origin` with every POST and DELETE. */
function sameOrigin(request: Request): boolean {
  return request.headers.get('origin') === new URL(request.url).origin;
}

async function codeOf(request: Request): Promise<string | undefined> {
  try {
    const body = (await request.json()) as { code?: unknown };
    return typeof body?.code === 'string' ? body.code.trim() : undefined;
  } catch {
    return undefined;
  }
}

export async function handleAccountRoute(
  request: Request,
  route: AccountRoute,
  routes: AccountRoutes,
): Promise<Response> {
  const allowed = METHODS[route.kind];
  if (!allowed.includes(request.method))
    return json(methodNotAllowedBody(allowed), 405, { allow: allowed.join(', ') });
  try {
    const session = await routes.session(request);
    const recent =
      session.authTime !== undefined && routes.nowSeconds() - session.authTime <= RECENT_SIGN_IN_SECONDS;
    const { backend } = routes;
    if (route.kind === 'status') {
      const status = await backend.status(session);
      const body: AccountStatusBody = { ...status, recentSignIn: recent };
      return json(body);
    }
    if (session.viaCookie && !sameOrigin(request)) return json(CROSS_ORIGIN_BODY, 403);
    if (!recent) throw refuse.reauth(request);
    if (route.kind === 'passkey') {
      await backend.deletePasskey(session, route.id);
      return new Response(null, { status: 204, headers: noStore });
    }
    if (route.kind === 'confirm') {
      const code = await codeOf(request);
      if (!code || !/^\d{6}$/.test(code) || !(await backend.confirmAuthenticator(session, code)))
        throw refuse.invalidCode();
      await routes.changed(session);
      return new Response(null, { status: 204, headers: noStore });
    }
    if (request.method === 'DELETE') {
      await backend.disableAuthenticator(session);
      await routes.changed(session);
      return new Response(null, { status: 204, headers: noStore });
    }
    const secret = await backend.beginAuthenticator(session);
    // An access token has no email claim; the account's address names it in the authenticator app.
    const account = session.user.email ?? (await backend.status(session)).email ?? session.user.id;
    const body: AuthenticatorSetupBody = {
      secret,
      uri: otpauthUri({ secret, issuer: routes.issuer, account }),
    };
    return json(body);
  } catch (e) {
    if (e instanceof AccountRefusal) return json(e.body, e.status, e.headers);
    throw e;
  }
}

// ---------------------------------------------------------------- Cognito (deployed, and `plat dev`'s emulator)

function bearer(request: Request): string | undefined {
  const h = request.headers.get('authorization');
  return (h ? /^Bearer\s+(.+)$/i.exec(h) : null)?.[1];
}

const hasAccountScope = (claims: JWTPayload) =>
  typeof claims.scope === 'string' && claims.scope.split(' ').includes(ACCOUNT_SCOPE);

const authTimeOf = (claims: JWTPayload) =>
  typeof claims.auth_time === 'number' ? claims.auth_time : undefined;

/** Cognito's answers that are the caller's, not a defect. */
function cognitoRefusal(e: unknown): AccountRefusal | undefined {
  const name = errorName(e);
  // A revoked token (signed out everywhere, a deleted user).
  if (name === 'NotAuthorizedException' || name === 'UserNotFoundException') return refuse.signedOut();
  if (name === 'TooManyRequestsException' || name === 'LimitExceededException') return refuse.rateLimited();
  return undefined;
}

type CognitoModule = typeof import('@aws-sdk/client-cognito-identity-provider');

/** A user API call, with Cognito's refusals as the routes'. */
async function cognitoCall<T>(
  call: (cognito: CognitoIdentityProviderClient, api: CognitoModule) => Promise<T>,
): Promise<T> {
  const [cognito, api] = await Promise.all([
    client('cognito'),
    import('@aws-sdk/client-cognito-identity-provider'),
  ]);
  try {
    return await call(cognito, api);
  } catch (e) {
    throw cognitoRefusal(e) ?? e;
  }
}

export const cognitoBackend: AccountBackend = {
  status: (s) =>
    cognitoCall(async (cognito, api) => {
      const passkeys: AccountPasskey[] = [];
      const listing = (async () => {
        let NextToken: string | undefined;
        do {
          const page = await cognito.send(
            new api.ListWebAuthnCredentialsCommand({ AccessToken: s.accessToken, MaxResults: 20, NextToken }),
          );
          for (const c of page.Credentials ?? [])
            passkeys.push({
              id: c.CredentialId ?? '',
              name: c.FriendlyCredentialName ?? '',
              createdAt: (c.CreatedAt ?? new Date(0)).toISOString(),
              ...(c.AuthenticatorAttachment ? { attachment: c.AuthenticatorAttachment } : {}),
            });
          NextToken = page.NextToken;
        } while (NextToken);
      })();
      const [user] = await Promise.all([
        cognito.send(new api.GetUserCommand({ AccessToken: s.accessToken })),
        listing,
      ]);
      const email = user.UserAttributes?.find((a) => a.Name === 'email')?.Value;
      return {
        ...(email ? { email } : {}),
        mfa: (user.UserMFASettingList ?? []).includes('SOFTWARE_TOKEN_MFA'),
        passkeys,
      };
    }),
  deletePasskey: (s, id) =>
    cognitoCall(async (cognito, api) => {
      try {
        await cognito.send(
          new api.DeleteWebAuthnCredentialCommand({ AccessToken: s.accessToken, CredentialId: id }),
        );
      } catch (e) {
        if (errorName(e) !== 'ResourceNotFoundException') throw e;
      }
    }),
  beginAuthenticator: (s) =>
    cognitoCall(async (cognito, api) => {
      const out = await cognito.send(new api.AssociateSoftwareTokenCommand({ AccessToken: s.accessToken }));
      if (!out.SecretCode) throw new Error('AssociateSoftwareToken returned no secret');
      return out.SecretCode;
    }),
  confirmAuthenticator: (s, code) =>
    cognitoCall(async (cognito, api) => {
      try {
        const out = await cognito.send(
          new api.VerifySoftwareTokenCommand({
            AccessToken: s.accessToken,
            UserCode: code,
            FriendlyDeviceName: 'Authenticator app',
          }),
        );
        if (out.Status !== 'SUCCESS') return false;
      } catch (e) {
        // A wrong or reused code, or no setup begun.
        const name = errorName(e);
        if (
          name === 'EnableSoftwareTokenMFAException' ||
          name === 'CodeMismatchException' ||
          name === 'ExpiredCodeException' ||
          name === 'InvalidParameterException'
        )
          return false;
        throw e;
      }
      await cognito.send(
        new api.SetUserMFAPreferenceCommand({
          AccessToken: s.accessToken,
          SoftwareTokenMfaSettings: { Enabled: true, PreferredMfa: true },
        }),
      );
      return true;
    }),
  disableAuthenticator: (s) =>
    cognitoCall(async (cognito, api) => {
      await cognito.send(
        new api.SetUserMFAPreferenceCommand({
          AccessToken: s.accessToken,
          SoftwareTokenMfaSettings: { Enabled: false, PreferredMfa: false },
        }),
      );
    }),
};

/** How the routes set and clear the session cookies (`auth/index.ts` owns them). */
export interface SessionCookies {
  set(tokens: Tokens): void;
  clear(): void;
}

/**
 * The routes against the stage's client. A cookie session gets its access
 * token from the refresh-token cookie each time (one token endpoint call),
 * and the fresh ID token becomes the cookie.
 */
export function cognitoAccountRoutes(a: AuthBindings, cookies: SessionCookies): AccountRoutes {
  return {
    backend: cognitoBackend,
    issuer: a.domain ?? new URL(a.loginUrl).hostname,
    nowSeconds: () => Math.floor(Date.now() / 1000),
    session: async (request) => {
      const refresh = parseCookies(request.headers.get('cookie'))[AUTH_COOKIES.refresh];
      if (refresh) {
        let tokens: Tokens;
        try {
          tokens = await refreshTokens(a, refresh);
        } catch (e) {
          // A failure of Cognito's leaves the session alone (a 500, which the client can retry).
          if (!isRefreshRefused(e)) throw e;
          log.debug('auth: refresh refused', { reason: (e as Error).message });
          cookies.clear();
          throw refuse.signedOut();
        }
        if (!tokens.accessToken) throw refuse.signedOut();
        const [id, access] = await Promise.all([
          verifyTokenClaims(a, tokens.idToken),
          verifyTokenClaims(a, tokens.accessToken),
        ]);
        cookies.set({ ...tokens, refreshToken: tokens.refreshToken ?? refresh });
        if (!hasAccountScope(access.claims)) throw refuse.reauth(request);
        return {
          user: id.user,
          accessToken: tokens.accessToken,
          username: cognitoUsername(id.claims),
          authTime: authTimeOf(id.claims),
          viaCookie: true,
          refreshToken: tokens.refreshToken ?? refresh,
        };
      }
      const token = bearer(request);
      if (!token) throw refuse.signedOut();
      let verified: Awaited<ReturnType<typeof verifyTokenClaims>>;
      try {
        verified = await verifyTokenClaims(a, token);
      } catch {
        throw refuse.signedOut();
      }
      // An ID token can't call Cognito's user APIs: sign in again for an access token with the scope.
      if (verified.claims.token_use !== 'access' || !hasAccountScope(verified.claims))
        throw refuse.reauth(request);
      return {
        user: verified.user,
        accessToken: token,
        username: cognitoUsername(verified.claims),
        authTime: authTimeOf(verified.claims),
        viaCookie: false,
      };
    },
    changed: async (session) => {
      if (a.mode === 'local') forgetLocalMfa(session.username);
      // A bearer token's holder refreshes it at the token endpoint itself.
      if (!session.refreshToken) return;
      const tokens = await refreshTokens(a, session.refreshToken);
      cookies.set({ ...tokens, refreshToken: tokens.refreshToken ?? session.refreshToken });
    },
  };
}
