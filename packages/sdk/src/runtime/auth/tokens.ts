import { randomBytes } from 'node:crypto';
import type { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { type AuthBindings, MFA_CLAIM, type PlatformUser } from '@ericminassian/platform-core';
import { Data, Effect, Option, Predicate, Schema } from 'effect';
import { createRemoteJWKSet, type JWTPayload, errors as joseErrors, jwtVerify } from 'jose';
import { aws, type AwsError, catchAws, orDieAws } from '../clients.ts';

export interface Tokens {
  idToken: string;
  /** Never sent to the browser: the account routes call Cognito's user APIs with it. */
  accessToken?: string;
  refreshToken?: string;
}

/** A token that doesn't verify for this app's client; `expired` when only its time ran out. */
export class TokenRejected extends Data.TaggedError('TokenRejected')<{
  readonly expired: boolean;
  readonly reason: string;
}> {}

/** The token endpoint's answer to a grant it didn't make, with OAuth's `error` code when it gave one. */
export class TokenEndpointError extends Data.TaggedError('TokenEndpointError')<{
  readonly status: number;
  readonly error: string | undefined;
  readonly message: string;
}> {}

/** What the token endpoint (`error`) and the API (`NotAuthorizedException`) say of a refresh token that will never work. */
const REFUSED_GRANTS = new Set(['invalid_grant', 'invalid_client', 'unauthorized_client']);

/**
 * Whether a refresh failed because its token is no good (expired, revoked,
 * or its client gone), so the session is over. Anything else (Cognito's 5xx
 * or throttling, a trigger it couldn't run, the network) leaves the session
 * to try again on the next request: clearing it then would sign the user out
 * of every app at once during an outage.
 */
export function isRefreshRefused(e: TokenEndpointError | AwsError): boolean {
  if (e._tag === 'TokenEndpointError') return e.error !== undefined && REFUSED_GRANTS.has(e.error);
  return e.code === 'NotAuthorizedException';
}

/** Why a refresh or exchange failed, for a log line. */
export const failureReason = (e: TokenEndpointError | AwsError): string =>
  e._tag === 'TokenEndpointError' ? e.message : e.cause instanceof Error ? e.cause.message : String(e.cause);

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

/** The Cognito user name a token names (`sub` in a pool that signs in by email). */
export function cognitoUsername(p: JWTPayload): string {
  const name = p['cognito:username'] ?? p.username;
  return Predicate.isString(name) ? name : String(p.sub);
}

export function toUser(p: JWTPayload): PlatformUser {
  const str = (k: string) => (Predicate.isString(p[k]) ? p[k] : undefined);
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

/** The token endpoint's answer: tokens, or OAuth's `error`. */
const TokenAnswer = Schema.Struct({
  error: Schema.optionalKey(Schema.String),
  id_token: Schema.optionalKey(Schema.String),
  access_token: Schema.optionalKey(Schema.String),
  refresh_token: Schema.optionalKey(Schema.String),
});
const decodeTokenAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(TokenAnswer));

type CognitoModule = typeof import('@aws-sdk/client-cognito-identity-provider');

/** Cognito's client and its command module, loaded on first use. */
export type Cognito = Effect.Effect<readonly [CognitoIdentityProviderClient, CognitoModule]>;

/**
 * Token checks and grants for one stage's client: its signing keys (read
 * once, then refreshed by `jose` as it rotates them), the token endpoint, and
 * under `plat dev` the emulator's Cognito.
 */
export function makeTokens(auth: AuthBindings, cognito: Cognito) {
  const jwks = createRemoteJWKSet(new URL(auth.jwksUri), {
    cooldownDuration: 30_000,
    cacheMaxAge: 3_600_000,
  });

  /**
   * Starts reading the signing keys while the server starts, so the first
   * signed-in request of a cold start doesn't wait 50–150 ms for Cognito. The
   * request's own read joins this one; a failed one is retried by it.
   */
  const prefetch = Effect.promise(() => jwks.reload().catch(() => {}));

  /**
   * `plat dev` only: the emulator runs no pre-token-generation trigger, so its
   * tokens never carry `MFA_CLAIM`. The local server asks the emulator
   * instead, once per user until the account routes change it (one process
   * serves every local request, so that's exact).
   */
  const localMfa = new Map<string, boolean>();
  const mfaOf = Effect.fnUntraced(function* (username: string) {
    const known = localMfa.get(username);
    if (known !== undefined) return known;
    const [client, api] = yield* cognito;
    const out = yield* aws((signal) =>
      client.send(new api.AdminGetUserCommand({ UserPoolId: auth.userPoolId, Username: username }), {
        abortSignal: signal,
      }),
    ).pipe(orDieAws);
    const mfa = (out.UserMFASettingList ?? []).includes('SOFTWARE_TOKEN_MFA');
    localMfa.set(username, mfa);
    return mfa;
  });

  /** Verify a Cognito ID (or access) token for this app's client: the user it names, and its claims. */
  const verifyClaims = Effect.fnUntraced(function* (token: string) {
    const { payload } = yield* Effect.tryPromise({
      try: () => jwtVerify(token, jwks, { issuer: acceptedIssuers(auth) }),
      catch: (e) =>
        new TokenRejected({
          expired: e instanceof joseErrors.JWTExpired,
          reason: e instanceof Error ? e.message : String(e),
        }),
    });
    const use = payload.token_use;
    if (use === 'id') {
      const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
      if (!aud.includes(auth.clientId))
        return yield* new TokenRejected({ expired: false, reason: 'unexpected "aud" claim value' });
    } else if (use === 'access') {
      if (payload.client_id !== auth.clientId)
        return yield* new TokenRejected({ expired: false, reason: 'unexpected "client_id" claim value' });
    } else {
      return yield* new TokenRejected({ expired: false, reason: 'unexpected "token_use" claim value' });
    }
    const user = toUser(payload);
    if (auth.mode === 'local') user.mfa = yield* mfaOf(cognitoUsername(payload));
    return { user, claims: payload };
  });

  const verify = (token: string): Effect.Effect<PlatformUser, TokenRejected> =>
    Effect.map(verifyClaims(token), ({ user }) => user);

  const tokenRequest = Effect.fnUntraced(function* (params: Record<string, string>) {
    const { status, ok, body } = yield* Effect.tryPromise({
      try: async (signal) => {
        const res = await fetch(`${auth.loginUrl.replace(/\/$/, '')}/oauth2/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: auth.clientId, ...params }),
          signal,
        });
        return { status: res.status, ok: res.ok, body: await res.text() };
      },
      // The network: like a 5xx, the session stays.
      catch: (e) =>
        new TokenEndpointError({
          status: 0,
          error: undefined,
          message: e instanceof Error ? e.message : String(e),
        }),
    });
    // Not JSON (a gateway's error page): no OAuth error code.
    const json: typeof TokenAnswer.Type = Option.getOrElse(decodeTokenAnswer(body), () => ({}));
    if (!ok)
      return yield* new TokenEndpointError({
        status,
        error: json.error,
        message: `Cognito token endpoint returned ${status}: ${body.slice(0, 200)}`,
      });
    if (json.id_token === undefined)
      return yield* Effect.die(new Error('Cognito token endpoint returned no id_token'));
    const tokens: Tokens = {
      idToken: json.id_token,
      ...(json.access_token !== undefined ? { accessToken: json.access_token } : {}),
      ...(json.refresh_token !== undefined ? { refreshToken: json.refresh_token } : {}),
    };
    return tokens;
  });

  const exchangeCode = (code: string, verifier: string, redirectUri: string) =>
    tokenRequest({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    });

  const refresh = Effect.fnUntraced(function* (refreshToken: string) {
    if (auth.mode !== 'local')
      return yield* tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
    const [client, api] = yield* cognito;
    const out = yield* aws((signal) =>
      client.send(
        new api.InitiateAuthCommand({
          ClientId: auth.clientId,
          AuthFlow: 'REFRESH_TOKEN_AUTH',
          AuthParameters: { REFRESH_TOKEN: refreshToken },
        }),
        { abortSignal: signal },
      ),
    );
    const id = out.AuthenticationResult?.IdToken;
    if (!id) return yield* Effect.die(new Error('refresh returned no id token'));
    const access = out.AuthenticationResult?.AccessToken;
    const tokens: Tokens = { idToken: id, ...(access ? { accessToken: access } : {}) };
    return tokens;
  });

  // ---------------------------------------------------------------- local sign-in (plat dev)

  const signedIn = (result: AuthResult): Effect.Effect<Tokens> =>
    result?.IdToken
      ? Effect.succeed({
          idToken: result.IdToken,
          ...(result.AccessToken ? { accessToken: result.AccessToken } : {}),
          ...(result.RefreshToken ? { refreshToken: result.RefreshToken } : {}),
        })
      : Effect.die(new Error('Local sign-in returned no tokens'));

  /**
   * `plat dev` sign-in against the AWS Emulator's Cognito (no hosted UI there):
   * create the user if needed, set a throwaway password, and authenticate. A
   * user with an authenticator app on is then asked for its code, as managed
   * login would (`localAnswerCode`).
   */
  const localSignIn = Effect.fnUntraced(function* (email: string, name?: string) {
    const [client, api] = yield* cognito;
    yield* aws((signal) =>
      client.send(
        new api.AdminCreateUserCommand({
          UserPoolId: auth.userPoolId,
          Username: email,
          MessageAction: 'SUPPRESS',
          UserAttributes: [
            { Name: 'email', Value: email },
            { Name: 'email_verified', Value: 'true' },
            ...(name ? [{ Name: 'name', Value: name }] : []),
          ],
        }),
        { abortSignal: signal },
      ),
    ).pipe(
      catchAws(['UsernameExistsException'], () => Effect.void),
      orDieAws,
    );
    const password = `Pp1!${randomBytes(18).toString('base64url')}`;
    yield* aws((signal) =>
      client.send(
        new api.AdminSetUserPasswordCommand({
          UserPoolId: auth.userPoolId,
          Username: email,
          Password: password,
          Permanent: true,
        }),
        { abortSignal: signal },
      ),
    ).pipe(orDieAws);
    const params = { USERNAME: email, PASSWORD: password };
    const out = yield* aws((signal) =>
      client.send(
        new api.AdminInitiateAuthCommand({
          UserPoolId: auth.userPoolId,
          ClientId: auth.clientId,
          AuthFlow: 'ADMIN_USER_PASSWORD_AUTH',
          AuthParameters: params,
        }),
        { abortSignal: signal },
      ),
    ).pipe(
      Effect.catchTag('AwsError', () =>
        aws((signal) =>
          client.send(
            new api.InitiateAuthCommand({
              ClientId: auth.clientId,
              AuthFlow: 'USER_PASSWORD_AUTH',
              AuthParameters: params,
            }),
            { abortSignal: signal },
          ),
        ),
      ),
      orDieAws,
    );
    if (out.ChallengeName === 'SOFTWARE_TOKEN_MFA' && out.Session)
      return { challenge: 'SOFTWARE_TOKEN_MFA', session: out.Session } as const;
    return { tokens: yield* signedIn(out.AuthenticationResult) } as const;
  });

  /** The second step of a local sign-in: the authenticator app's `code`. Fails `CodeMismatchException` and the like. */
  const localAnswerCode = Effect.fnUntraced(function* (email: string, session: string, code: string) {
    const [client, api] = yield* cognito;
    const out = yield* aws((signal) =>
      client.send(
        new api.AdminRespondToAuthChallengeCommand({
          UserPoolId: auth.userPoolId,
          ClientId: auth.clientId,
          ChallengeName: 'SOFTWARE_TOKEN_MFA',
          Session: session,
          ChallengeResponses: { USERNAME: email, SOFTWARE_TOKEN_MFA_CODE: code },
        }),
        { abortSignal: signal },
      ),
    );
    return yield* signedIn(out.AuthenticationResult);
  });

  /** The account routes changed `username`'s authenticator app (`plat dev`). */
  const forgetLocalMfa = (username: string) => Effect.sync(() => void localMfa.delete(username));

  return {
    prefetch,
    verify,
    verifyClaims,
    exchangeCode,
    refresh,
    localSignIn,
    localAnswerCode,
    forgetLocalMfa,
  };
}

export type StageTokens = ReturnType<typeof makeTokens>;

type AuthResult = { IdToken?: string; AccessToken?: string; RefreshToken?: string } | undefined;
