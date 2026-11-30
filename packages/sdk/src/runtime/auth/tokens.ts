import { randomBytes } from 'node:crypto';
import { type AuthBindings, MFA_CLAIM, type PlatformUser } from '@ericminassian/platform-core';
import { createRemoteJWKSet, type JWTPayload, errors as joseErrors, jwtVerify } from 'jose';
import { client } from '../clients.ts';

export interface Tokens {
  idToken: string;
  /** Never sent to the browser: the account routes call Cognito's user APIs with it. */
  accessToken?: string;
  refreshToken?: string;
}

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function jwks(uri: string) {
  let set = jwksCache.get(uri);
  if (!set) {
    set = createRemoteJWKSet(new URL(uri), { cooldownDuration: 30_000, cacheMaxAge: 3_600_000 });
    jwksCache.set(uri, set);
  }
  return set;
}

/**
 * Starts reading the stage's signing keys while the server starts, so the
 * first signed-in request of a cold start doesn't wait 50–150 ms for Cognito.
 * The request's own read joins this one; a failed one is retried by it.
 */
export function prefetchSigningKeys(auth: Pick<AuthBindings, 'jwksUri'> | undefined): void {
  if (!auth) return;
  jwks(auth.jwksUri)
    .reload()
    .catch(() => {});
}

/**
 * The issuers a token may name. Cognito's keys live at
 * `<issuer>/.well-known/jwks.json`, so in AWS the two agree. Locally the keys
 * are the emulator's, which has named the issuer three ways: Cognito's
 * (1.0.385), its own endpoint (1.0.471), and Cognito's host under `.localhost`
 * on its own port (1.0.610: `https://cognito-idp.us-east-1.localhost:4566/<pool>`).
 * A local stage takes any of them; the signature is still checked against
 * the emulator's keys.
 */
export function acceptedIssuers(auth: Pick<AuthBindings, 'mode' | 'issuer' | 'jwksUri'>): string | string[] {
  if (auth.mode !== 'local') return auth.issuer;
  const ofKeys = auth.jwksUri.replace(/\/\.well-known\/jwks\.json$/, '');
  if (ofKeys === auth.issuer || ofKeys === auth.jwksUri) return auth.issuer;
  const local = new URL(ofKeys);
  local.hostname = new URL(auth.issuer).hostname.replace(/\.amazonaws\.com$/, '.localhost');
  return [auth.issuer, ofKeys, local.href];
}

/** Verify a Cognito ID (or access) token for this app's client and map it to a user. */
export async function verifyToken(auth: AuthBindings, token: string): Promise<PlatformUser> {
  return (await verifyTokenClaims(auth, token)).user;
}

/** `verifyToken`, with the token's claims (`auth_time`, an access token's `scope`). */
export async function verifyTokenClaims(
  auth: AuthBindings,
  token: string,
): Promise<{ user: PlatformUser; claims: JWTPayload }> {
  const { payload } = await jwtVerify(token, jwks(auth.jwksUri), { issuer: acceptedIssuers(auth) });
  const use = payload.token_use;
  if (use === 'id') {
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(auth.clientId))
      throw new joseErrors.JWTClaimValidationFailed('unexpected "aud" claim value', payload, 'aud');
  } else if (use === 'access') {
    if (payload.client_id !== auth.clientId)
      throw new joseErrors.JWTClaimValidationFailed(
        'unexpected "client_id" claim value',
        payload,
        'client_id',
      );
  } else {
    throw new joseErrors.JWTClaimValidationFailed('unexpected "token_use" claim value', payload, 'token_use');
  }
  const user = toUser(payload);
  if (auth.mode === 'local') user.mfa = await localMfa(auth, cognitoUsername(payload));
  return { user, claims: payload };
}

/** The Cognito user name a token names (`sub` in a pool that signs in by email). */
export function cognitoUsername(p: JWTPayload): string {
  const name = p['cognito:username'] ?? p.username;
  return typeof name === 'string' ? name : String(p.sub);
}

export function isExpiredError(e: unknown): boolean {
  return e instanceof joseErrors.JWTExpired;
}

export function toUser(p: JWTPayload): PlatformUser {
  const str = (k: string) => (typeof p[k] === 'string' ? p[k] : undefined);
  const name =
    str('name') ?? ([str('given_name'), str('family_name')].filter(Boolean).join(' ') || undefined);
  const groups = Array.isArray(p['cognito:groups']) ? (p['cognito:groups'] as unknown[]).map(String) : [];
  const mfa = p[MFA_CLAIM] === true || p[MFA_CLAIM] === 'true';
  const user: PlatformUser = { id: String(p.sub), groups, mfa };
  const email = str('email');
  if (email) user.email = email;
  if (p.email_verified !== undefined)
    user.emailVerified = p.email_verified === true || p.email_verified === 'true';
  if (name) user.name = name;
  return user;
}

// ---------------------------------------------------------------- mfa under `plat dev`

/**
 * `plat dev` only: the emulator runs no pre-token-generation trigger, so its
 * tokens never carry `MFA_CLAIM`. The local server asks the emulator
 * instead, once per user until the account routes change it (one process
 * serves every local request, so that's exact).
 */
const localMfaCache = new Map<string, Promise<boolean>>();

function localMfa(auth: AuthBindings, username: string): Promise<boolean> {
  let known = localMfaCache.get(username);
  if (!known) {
    known = (async () => {
      const { AdminGetUserCommand } = await import('@aws-sdk/client-cognito-identity-provider');
      const cognito = await client('cognito');
      const out = await cognito.send(
        new AdminGetUserCommand({ UserPoolId: auth.userPoolId, Username: username }),
      );
      return (out.UserMFASettingList ?? []).includes('SOFTWARE_TOKEN_MFA');
    })();
    known.catch(() => localMfaCache.delete(username));
    localMfaCache.set(username, known);
  }
  return known;
}

/** The account routes changed `username`'s authenticator app (`plat dev`). */
export function forgetLocalMfa(username?: string): void {
  if (username === undefined) localMfaCache.clear();
  else localMfaCache.delete(username);
}

// ---------------------------------------------------------------- hosted login (cognito mode)

/** The token endpoint's answer to a grant it didn't make, with OAuth's `error` code when it gave one. */
export class TokenEndpointError extends Error {
  readonly status: number;
  readonly error: string | undefined;
  constructor(status: number, error: string | undefined, body: string) {
    super(`Cognito token endpoint returned ${status}: ${body.slice(0, 200)}`);
    this.name = 'TokenEndpointError';
    this.status = status;
    this.error = error;
  }
}

/** What the token endpoint (`error`) and the API (`NotAuthorizedException`) say of a refresh token that will never work. */
const REFUSED_GRANTS = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client']);

/**
 * Whether a refresh failed because its token is no good (expired, revoked,
 * or its client gone), so the session is over. Anything else (Cognito's 5xx
 * or throttling, a trigger it couldn't run, the network) leaves the session
 * to try again on the next request: clearing it then would sign the user out
 * of every app at once during an outage.
 */
export function isRefreshRefused(e: unknown): boolean {
  if (e instanceof TokenEndpointError) return e.error !== undefined && REFUSED_GRANTS.has(e.error);
  return errorName(e) === 'NotAuthorizedException';
}

async function tokenRequest(auth: AuthBindings, params: Record<string, string>): Promise<Tokens> {
  const res = await fetch(`${auth.loginUrl.replace(/\/$/, '')}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: auth.clientId, ...params }),
  });
  if (!res.ok) {
    const body = await res.text();
    let error: unknown;
    try {
      error = (JSON.parse(body) as { error?: unknown }).error;
    } catch {
      // Not JSON (a gateway's error page): no OAuth error code.
    }
    throw new TokenEndpointError(res.status, typeof error === 'string' ? error : undefined, body);
  }
  const json = (await res.json()) as { id_token?: string; access_token?: string; refresh_token?: string };
  if (!json.id_token) throw new Error('Cognito token endpoint returned no id_token');
  return {
    idToken: json.id_token,
    ...(json.access_token ? { accessToken: json.access_token } : {}),
    ...(json.refresh_token ? { refreshToken: json.refresh_token } : {}),
  };
}

export function exchangeCode(
  auth: AuthBindings,
  code: string,
  verifier: string,
  redirectUri: string,
): Promise<Tokens> {
  return tokenRequest(auth, {
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  });
}

export async function refreshTokens(auth: AuthBindings, refreshToken: string): Promise<Tokens> {
  if (auth.mode === 'local') {
    const { InitiateAuthCommand } = await import('@aws-sdk/client-cognito-identity-provider');
    const cognito = await client('cognito');
    const out = await cognito.send(
      new InitiateAuthCommand({
        ClientId: auth.clientId,
        AuthFlow: 'REFRESH_TOKEN_AUTH',
        AuthParameters: { REFRESH_TOKEN: refreshToken },
      }),
    );
    const id = out.AuthenticationResult?.IdToken;
    if (!id) throw new Error('refresh returned no id token');
    const access = out.AuthenticationResult?.AccessToken;
    return { idToken: id, ...(access ? { accessToken: access } : {}) };
  }
  return tokenRequest(auth, { grant_type: 'refresh_token', refresh_token: refreshToken });
}

// ---------------------------------------------------------------- local sign-in (plat dev)

export function errorName(e: unknown): string {
  return (e as { name?: string })?.name ?? '';
}

/** A local sign-in's outcome: tokens, or the code of the user's authenticator app to ask for. */
export type LocalSignIn =
  | { readonly tokens: Tokens }
  | { readonly challenge: 'SOFTWARE_TOKEN_MFA'; readonly session: string };

type AuthResult = { IdToken?: string; AccessToken?: string; RefreshToken?: string } | undefined;

function signedIn(result: AuthResult): Tokens {
  if (!result?.IdToken) throw new Error('Local sign-in returned no tokens');
  return {
    idToken: result.IdToken,
    ...(result.AccessToken ? { accessToken: result.AccessToken } : {}),
    ...(result.RefreshToken ? { refreshToken: result.RefreshToken } : {}),
  };
}

/**
 * `plat dev` sign-in against the AWS Emulator's Cognito (no hosted UI there):
 * create the user if needed, set a throwaway password, and authenticate. A
 * user with an authenticator app on is then asked for its code, as managed
 * login would (`localAnswerCode`).
 */
export async function localSignIn(auth: AuthBindings, email: string, name?: string): Promise<LocalSignIn> {
  const cognito = await client('cognito');
  const {
    AdminCreateUserCommand,
    AdminInitiateAuthCommand,
    AdminSetUserPasswordCommand,
    InitiateAuthCommand,
  } = await import('@aws-sdk/client-cognito-identity-provider');
  try {
    await cognito.send(
      new AdminCreateUserCommand({
        UserPoolId: auth.userPoolId,
        Username: email,
        MessageAction: 'SUPPRESS',
        UserAttributes: [
          { Name: 'email', Value: email },
          { Name: 'email_verified', Value: 'true' },
          ...(name ? [{ Name: 'name', Value: name }] : []),
        ],
      }),
    );
  } catch (e) {
    if (errorName(e) !== 'UsernameExistsException') throw e;
  }
  const password = `Pp1!${randomBytes(18).toString('base64url')}`;
  await cognito.send(
    new AdminSetUserPasswordCommand({
      UserPoolId: auth.userPoolId,
      Username: email,
      Password: password,
      Permanent: true,
    }),
  );
  const params = { USERNAME: email, PASSWORD: password };
  let out: { AuthenticationResult?: AuthResult; ChallengeName?: string; Session?: string };
  try {
    out = await cognito.send(
      new AdminInitiateAuthCommand({
        UserPoolId: auth.userPoolId,
        ClientId: auth.clientId,
        AuthFlow: 'ADMIN_USER_PASSWORD_AUTH',
        AuthParameters: params,
      }),
    );
  } catch {
    out = await cognito.send(
      new InitiateAuthCommand({
        ClientId: auth.clientId,
        AuthFlow: 'USER_PASSWORD_AUTH',
        AuthParameters: params,
      }),
    );
  }
  if (out.ChallengeName === 'SOFTWARE_TOKEN_MFA' && out.Session)
    return { challenge: 'SOFTWARE_TOKEN_MFA', session: out.Session };
  return { tokens: signedIn(out.AuthenticationResult) };
}

/** The second step of a local sign-in: the authenticator app's `code`. Fails `CodeMismatchException` and the like. */
export async function localAnswerCode(
  auth: AuthBindings,
  email: string,
  session: string,
  code: string,
): Promise<Tokens> {
  const cognito = await client('cognito');
  const { AdminRespondToAuthChallengeCommand } = await import('@aws-sdk/client-cognito-identity-provider');
  const out = await cognito.send(
    new AdminRespondToAuthChallengeCommand({
      UserPoolId: auth.userPoolId,
      ClientId: auth.clientId,
      ChallengeName: 'SOFTWARE_TOKEN_MFA',
      Session: session,
      ChallengeResponses: { USERNAME: email, SOFTWARE_TOKEN_MFA_CODE: code },
    }),
  );
  return signedIn(out.AuthenticationResult);
}
