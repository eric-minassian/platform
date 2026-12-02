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
import { Clock, Data, Effect, Predicate } from 'effect';
import type { JWTPayload } from 'jose';
import { aws, type AwsError, catchAws } from '../clients.ts';
import { parseCookies } from './cookies.ts';
import {
  type Cognito,
  cognitoUsername,
  failureReason,
  isRefreshRefused,
  type StageTokens,
  type Tokens,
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

/** A request the account routes answer with a body of their own. */
export class AccountRefusal extends Data.TaggedError('AccountRefusal')<{
  readonly status: number;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string>>;
}> {}

/** What reads and changes a user's sign-in security. */
export interface AccountBackend {
  status(session: AccountSession): Effect.Effect<Omit<AccountStatusBody, 'recentSignIn'>, AccountRefusal>;
  /** Deleting one that's gone already is no failure. */
  deletePasskey(session: AccountSession, id: string): Effect.Effect<void, AccountRefusal>;
  /** A new secret for an authenticator app, not yet on. */
  beginAuthenticator(session: AccountSession): Effect.Effect<string, AccountRefusal>;
  /** Turns the authenticator app on if `code` is its current code; false if it isn't. */
  confirmAuthenticator(session: AccountSession, code: string): Effect.Effect<boolean, AccountRefusal>;
  disableAuthenticator(session: AccountSession): Effect.Effect<void, AccountRefusal>;
}

export interface AccountRoutes {
  /** The session behind `request`; fails with `AccountRefusal` when there's none fit for these routes. */
  session(request: Request): Effect.Effect<AccountSession, AccountRefusal>;
  backend: AccountBackend;
  /** The authenticator app's issuer: the platform's domain, since the account is every app's. */
  issuer: string;
  /** After the authenticator app changed: issue the session's tokens again, so `mfa` follows at once. */
  changed(session: AccountSession): Effect.Effect<void>;
}

const RETRY_AFTER_SECONDS = 30;

const refusal = (status: number, body: unknown, headers: Readonly<Record<string, string>> = {}) =>
  new AccountRefusal({ status, body, headers });

export const refuse = {
  signedOut: () => refusal(401, UNAUTHORIZED_BODY),
  /** The sign-in is too old for a change, or the session's tokens lack `ACCOUNT_SCOPE`. */
  reauth: (request: Request) => refusal(403, reauthRequiredBody(pageOf(request))),
  invalidCode: () => refusal(400, INVALID_CODE_BODY),
  rateLimited: () =>
    refusal(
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

const codeOf = (request: Request): Effect.Effect<string | undefined> =>
  Effect.promise(async () => {
    try {
      const body: unknown = await request.json();
      const code = Predicate.hasProperty(body, 'code') ? body.code : undefined;
      return Predicate.isString(code) ? code.trim() : undefined;
    } catch {
      return undefined;
    }
  });

const noContent = () => new Response(null, { status: 204, headers: noStore });

export const handleAccountRoute = (
  request: Request,
  route: AccountRoute,
  routes: AccountRoutes,
): Effect.Effect<Response> => {
  const allowed = METHODS[route.kind];
  if (!allowed.includes(request.method))
    return Effect.succeed(json(methodNotAllowedBody(allowed), 405, { allow: allowed.join(', ') }));
  return Effect.gen(function* () {
    const session = yield* routes.session(request);
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const recent = session.authTime !== undefined && now - session.authTime <= RECENT_SIGN_IN_SECONDS;
    const { backend } = routes;
    if (route.kind === 'status') {
      const status = yield* backend.status(session);
      const body: AccountStatusBody = { ...status, recentSignIn: recent };
      return json(body);
    }
    if (session.viaCookie && !sameOrigin(request)) return json(CROSS_ORIGIN_BODY, 403);
    if (!recent) return yield* refuse.reauth(request);
    if (route.kind === 'passkey') {
      yield* backend.deletePasskey(session, route.id);
      return noContent();
    }
    if (route.kind === 'confirm') {
      const code = yield* codeOf(request);
      if (!code || !/^\d{6}$/.test(code) || !(yield* backend.confirmAuthenticator(session, code)))
        return yield* refuse.invalidCode();
      yield* routes.changed(session);
      return noContent();
    }
    if (request.method === 'DELETE') {
      yield* backend.disableAuthenticator(session);
      yield* routes.changed(session);
      return noContent();
    }
    const secret = yield* backend.beginAuthenticator(session);
    // An access token has no email claim; the account's address names it in the authenticator app.
    const account = session.user.email ?? (yield* backend.status(session)).email ?? session.user.id;
    const body: AuthenticatorSetupBody = {
      secret,
      uri: otpauthUri({ secret, issuer: routes.issuer, account }),
    };
    return json(body);
  }).pipe(Effect.catchTag('AccountRefusal', (e) => Effect.succeed(json(e.body, e.status, e.headers))));
};

// ---------------------------------------------------------------- Cognito (deployed, and `plat dev`'s emulator)

function bearer(request: Request): string | undefined {
  const h = request.headers.get('authorization');
  return (h ? /^Bearer\s+(.+)$/i.exec(h) : null)?.[1];
}

const hasAccountScope = (claims: JWTPayload) =>
  Predicate.isString(claims.scope) && claims.scope.split(' ').includes(ACCOUNT_SCOPE);

const authTimeOf = (claims: JWTPayload) =>
  Predicate.isNumber(claims.auth_time) ? claims.auth_time : undefined;

/** Cognito's answers that are the caller's, not a defect: a revoked token, or throttling. */
const cognitoRefusals = <A, R>(self: Effect.Effect<A, AwsError, R>): Effect.Effect<A, AccountRefusal, R> =>
  Effect.catchTag(self, 'AwsError', (e) =>
    // A revoked token (signed out everywhere, a deleted user).
    e.code === 'NotAuthorizedException' || e.code === 'UserNotFoundException'
      ? Effect.fail(refuse.signedOut())
      : e.code === 'TooManyRequestsException' || e.code === 'LimitExceededException'
        ? Effect.fail(refuse.rateLimited())
        : Effect.die(e.cause),
  );

export function cognitoBackend(cognito: Cognito): AccountBackend {
  return {
    status: (s) =>
      Effect.gen(function* () {
        const [client, api] = yield* cognito;
        const listing = Effect.gen(function* () {
          const passkeys: AccountPasskey[] = [];
          let NextToken: string | undefined;
          do {
            const page = yield* aws((signal) =>
              client.send(
                new api.ListWebAuthnCredentialsCommand({
                  AccessToken: s.accessToken,
                  MaxResults: 20,
                  NextToken,
                }),
                { abortSignal: signal },
              ),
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
          return passkeys;
        });
        const [user, passkeys] = yield* Effect.all(
          [
            aws((signal) =>
              client.send(new api.GetUserCommand({ AccessToken: s.accessToken }), { abortSignal: signal }),
            ),
            listing,
          ],
          { concurrency: 2 },
        );
        const email = user.UserAttributes?.find((a) => a.Name === 'email')?.Value;
        return {
          ...(email ? { email } : {}),
          mfa: (user.UserMFASettingList ?? []).includes('SOFTWARE_TOKEN_MFA'),
          passkeys,
        };
      }).pipe(cognitoRefusals),
    deletePasskey: (s, id) =>
      Effect.gen(function* () {
        const [client, api] = yield* cognito;
        yield* aws((signal) =>
          client.send(
            new api.DeleteWebAuthnCredentialCommand({ AccessToken: s.accessToken, CredentialId: id }),
            {
              abortSignal: signal,
            },
          ),
        ).pipe(catchAws(['ResourceNotFoundException'], () => Effect.void));
      }).pipe(cognitoRefusals),
    beginAuthenticator: (s) =>
      Effect.gen(function* () {
        const [client, api] = yield* cognito;
        const out = yield* aws((signal) =>
          client.send(new api.AssociateSoftwareTokenCommand({ AccessToken: s.accessToken }), {
            abortSignal: signal,
          }),
        );
        if (!out.SecretCode) return yield* Effect.die(new Error('AssociateSoftwareToken returned no secret'));
        return out.SecretCode;
      }).pipe(cognitoRefusals),
    confirmAuthenticator: (s, code) =>
      Effect.gen(function* () {
        const [client, api] = yield* cognito;
        const verified = yield* aws((signal) =>
          client.send(
            new api.VerifySoftwareTokenCommand({
              AccessToken: s.accessToken,
              UserCode: code,
              FriendlyDeviceName: 'Authenticator app',
            }),
            { abortSignal: signal },
          ),
        ).pipe(
          Effect.map((out) => out.Status === 'SUCCESS'),
          // A wrong or reused code, or no setup begun.
          catchAws(
            [
              'EnableSoftwareTokenMFAException',
              'CodeMismatchException',
              'ExpiredCodeException',
              'InvalidParameterException',
            ],
            () => Effect.succeed(false),
          ),
        );
        if (!verified) return false;
        yield* aws((signal) =>
          client.send(
            new api.SetUserMFAPreferenceCommand({
              AccessToken: s.accessToken,
              SoftwareTokenMfaSettings: { Enabled: true, PreferredMfa: true },
            }),
            { abortSignal: signal },
          ),
        );
        return true;
      }).pipe(cognitoRefusals),
    disableAuthenticator: (s) =>
      Effect.gen(function* () {
        const [client, api] = yield* cognito;
        yield* aws((signal) =>
          client.send(
            new api.SetUserMFAPreferenceCommand({
              AccessToken: s.accessToken,
              SoftwareTokenMfaSettings: { Enabled: false, PreferredMfa: false },
            }),
            { abortSignal: signal },
          ),
        );
      }).pipe(cognitoRefusals),
  };
}

/** How the routes set and clear the session cookies (`auth/index.ts` owns them). */
export interface SessionCookies {
  set(tokens: Tokens): Effect.Effect<void>;
  clear: Effect.Effect<void>;
}

/**
 * The routes against the stage's client. A cookie session gets its access
 * token from the refresh-token cookie each time (one token endpoint call),
 * and the fresh ID token becomes the cookie.
 */
export function cognitoAccountRoutes(
  a: AuthBindings,
  tokens: StageTokens,
  cognito: Cognito,
  cookies: SessionCookies,
): AccountRoutes {
  return {
    backend: cognitoBackend(cognito),
    issuer: a.domain ?? new URL(a.loginUrl).hostname,
    session: (request) =>
      Effect.gen(function* () {
        const refresh = parseCookies(request.headers.get('cookie'))[AUTH_COOKIES.refresh];
        if (refresh) {
          const fresh = yield* tokens.refresh(refresh).pipe(
            Effect.catchIf(isRefreshRefused, (e) =>
              Effect.logDebug('auth: refresh refused').pipe(
                Effect.annotateLogs({ reason: failureReason(e) }),
                Effect.andThen(cookies.clear),
                Effect.andThen(Effect.fail(refuse.signedOut())),
              ),
            ),
            // A failure of Cognito's leaves the session alone (a 500, which the client can retry).
            Effect.catchTags({
              TokenEndpointError: (e) => Effect.die(new Error(e.message)),
              AwsError: (e) => Effect.die(e.cause),
            }),
          );
          const accessToken = fresh.accessToken;
          if (!accessToken) return yield* refuse.signedOut();
          const [id, access] = yield* Effect.all(
            [tokens.verifyClaims(fresh.idToken), tokens.verifyClaims(accessToken)],
            { concurrency: 2 },
          ).pipe(Effect.catchTag('TokenRejected', (e) => Effect.die(new Error(e.reason))));
          yield* cookies.set({ ...fresh, refreshToken: fresh.refreshToken ?? refresh });
          if (!hasAccountScope(access.claims)) return yield* refuse.reauth(request);
          return {
            user: id.user,
            accessToken,
            username: cognitoUsername(id.claims),
            authTime: authTimeOf(id.claims),
            viaCookie: true,
            refreshToken: fresh.refreshToken ?? refresh,
          };
        }
        const token = bearer(request);
        if (!token) return yield* refuse.signedOut();
        const verified = yield* tokens
          .verifyClaims(token)
          .pipe(Effect.catchTag('TokenRejected', () => Effect.fail(refuse.signedOut())));
        // An ID token can't call Cognito's user APIs: sign in again for an access token with the scope.
        if (verified.claims.token_use !== 'access' || !hasAccountScope(verified.claims))
          return yield* refuse.reauth(request);
        return {
          user: verified.user,
          accessToken: token,
          username: cognitoUsername(verified.claims),
          authTime: authTimeOf(verified.claims),
          viaCookie: false,
        };
      }),
    changed: (session) =>
      Effect.gen(function* () {
        if (a.mode === 'local') yield* tokens.forgetLocalMfa(session.username);
        // A bearer token's holder refreshes it at the token endpoint itself.
        if (!session.refreshToken) return;
        const fresh = yield* tokens.refresh(session.refreshToken).pipe(
          Effect.catchTags({
            TokenEndpointError: (e) => Effect.die(new Error(e.message)),
            AwsError: (e) => Effect.die(e.cause),
          }),
        );
        yield* cookies.set({ ...fresh, refreshToken: fresh.refreshToken ?? session.refreshToken });
      }),
  };
}
