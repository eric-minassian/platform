import { ACCOUNT_SCOPE, type AuthBindings, MFA_CLAIM } from '@ericminassian/platform-core';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServerRequest } from 'effect/http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, afterEach, assert, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AccountClient,
  AccountRoutesOff,
  CrossOriginRequest,
  InvalidCode,
  MethodNotAllowed,
  ReauthRequired,
} from '../src/api.ts';
import { layerMemory } from '../src/platform.ts';
import { toUser } from '../src/runtime/auth/tokens.ts';
import { Auth } from '../src/services.ts';
import {
  captureTelemetry,
  createPlatformFetch,
  mockClient,
  resetPlatform,
  totpCode,
  useTestBindings,
} from '../src/testing.ts';

const ISSUER = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_acct';
const JWKS = `${ISSUER}/.well-known/jwks.json`;
const LOGIN = 'https://login.example.com';
const ORIGIN = 'https://orbit.example.com';
const auth: AuthBindings = {
  mode: 'cognito',
  userPoolId: 'us-east-1_acct',
  clientId: 'client-a',
  issuer: ISSUER,
  jwksUri: JWKS,
  loginUrl: LOGIN,
  required: false,
  account: true,
  native: ['com.example.orbit:/callback', `${ORIGIN}/native/callback`],
  domain: 'example.com',
};

let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
const realFetch = globalThis.fetch;
/** What the token endpoint was asked for, and what it hands out next. */
const tokenCalls: URLSearchParams[] = [];
/** What the token endpoint answers instead of tokens. */
let tokenFailure: { status: number; body: string } | undefined;
let issue: { scope: string; authTime: number; mfa: boolean } = { scope: '', authTime: 0, mfa: false };

const now = () => Math.floor(Date.now() / 1000);

const sign = (claims: Record<string, unknown>) =>
  new SignJWT({ auth_time: issue.authTime, ...(issue.mfa ? { [MFA_CLAIM]: true } : {}), ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'a1' })
    .setIssuer(ISSUER)
    .setSubject('user-a')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(privateKey);
const idToken = () =>
  new SignJWT({
    token_use: 'id',
    email: 'eric@example.com',
    'cognito:username': 'user-a',
    auth_time: issue.authTime,
    ...(issue.mfa ? { [MFA_CLAIM]: true } : {}),
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'a1' })
    .setIssuer(ISSUER)
    .setAudience('client-a')
    .setSubject('user-a')
    .setExpirationTime('1h')
    .sign(privateKey);
const accessToken = () =>
  sign({ token_use: 'access', client_id: 'client-a', username: 'user-a', scope: issue.scope });

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'a1', alg: 'RS256', use: 'sig' };
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === JWKS) return Response.json({ keys: [jwk] });
    if (url === `${LOGIN}/oauth2/token`) {
      tokenCalls.push(new URLSearchParams(init?.body as URLSearchParams));
      if (tokenFailure) return new Response(tokenFailure.body, { status: tokenFailure.status });
      return Response.json({ id_token: await idToken(), access_token: await accessToken() });
    }
    return realFetch(input, init);
  };
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

describe('account routes (cognito)', () => {
  let tel: ReturnType<typeof captureTelemetry>;
  /** Cognito user API calls, by command, with their input. */
  let cognito: Array<{ command: string; input: Record<string, unknown> }>;
  let verify: () => unknown;
  const f = createPlatformFetch(() => new Response('app'));

  beforeEach(() => {
    tel = captureTelemetry();
    tokenCalls.length = 0;
    tokenFailure = undefined;
    issue = { scope: `openid email profile ${ACCOUNT_SCOPE}`, authTime: now(), mfa: false };
    useTestBindings({ url: ORIGIN, host: 'orbit.example.com', auth });
    cognito = [];
    verify = () => ({ Status: 'SUCCESS' });
    mockClient('cognito', (cmd) => {
      const command = cmd.constructor.name.replace(/Command$/, '');
      cognito.push({ command, input: cmd.input });
      if (command === 'GetUser')
        return {
          UserAttributes: [{ Name: 'email', Value: 'eric@example.com' }],
          UserMFASettingList: issue.mfa ? ['SOFTWARE_TOKEN_MFA'] : [],
        };
      if (command === 'ListWebAuthnCredentials')
        return cmd.input.NextToken
          ? { Credentials: [] }
          : {
              Credentials: [
                {
                  CredentialId: 'pk-1',
                  FriendlyCredentialName: 'iCloud Keychain',
                  RelyingPartyId: 'login.example.com',
                  AuthenticatorAttachment: 'platform',
                  AuthenticatorTransports: ['internal'],
                  CreatedAt: new Date('2026-11-01T00:00:00Z'),
                },
              ],
              NextToken: 'n1',
            };
      if (command === 'AssociateSoftwareToken') return { SecretCode: 'JBSWY3DPEHPK3PXP' };
      if (command === 'VerifySoftwareToken') return verify();
      // As the trigger does, tokens issued from now on say so.
      if (command === 'SetUserMFAPreference')
        issue.mfa = (cmd.input.SoftwareTokenMfaSettings as { Enabled: boolean }).Enabled;
      if (command === 'DeleteWebAuthnCredential' && cmd.input.CredentialId === 'gone')
        throw Object.assign(new Error('no such credential'), { name: 'ResourceNotFoundException' });
      return {};
    });
  });
  afterEach(() => {
    tel.stop();
    resetPlatform();
  });

  const cookie = { cookie: '__plat_id=old; __plat_rt=refresh-a' };
  const change = (
    path: string,
    method: string,
    init: { headers?: Record<string, string>; body?: string } = {},
  ) =>
    f(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: { ...cookie, origin: ORIGIN, 'content-type': 'application/json', ...init.headers },
        ...(init.body !== undefined ? { body: init.body } : {}),
      }),
    );

  it('shows the sign-in security with an access token from the refresh cookie, which never reaches the browser', async () => {
    const res = await f(new Request(`${ORIGIN}/__platform/auth/account`, { headers: cookie }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      email: 'eric@example.com',
      mfa: false,
      passkeys: [
        {
          id: 'pk-1',
          name: 'iCloud Keychain',
          createdAt: '2026-11-01T00:00:00.000Z',
          attachment: 'platform',
        },
      ],
      recentSignIn: true,
    });
    expect(tokenCalls.map((c) => c.get('grant_type'))).toEqual(['refresh_token']);
    const access = cognito.find((c) => c.command === 'GetUser')!.input.AccessToken as string;
    expect(cognito.filter((c) => c.command === 'ListWebAuthnCredentials')).toHaveLength(2);
    // The fresh ID token is the cookie now; the access token is in no header.
    const setCookies = res.headers.getSetCookie();
    expect(setCookies.some((c) => c.startsWith('__plat_id=ey'))).toBe(true);
    expect([...res.headers.values()].join(' ')).not.toContain(access);
  });

  it('asks a session from before the app had `auth.account` to sign in again', async () => {
    issue.scope = 'openid email profile';
    const res = await f(
      new Request(`${ORIGIN}/__platform/auth/account`, {
        headers: { ...cookie, referer: `${ORIGIN}/settings/security?tab=2` },
      }),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      _tag: 'ReauthRequired',
      message: 'Sign in again to change how you sign in',
      loginUrl: '/__platform/auth/reauth?redirect=%2Fsettings%2Fsecurity%3Ftab%3D2',
    });
    expect(cognito).toEqual([]);
  });

  it('refuses a cookie-authenticated change from another origin, or after an old sign-in', async () => {
    const cross = await change('/__platform/auth/account/authenticator', 'POST', {
      headers: { origin: 'https://evil.example' },
    });
    expect(cross.status).toBe(403);
    expect(await cross.json()).toMatchObject({ _tag: 'CrossOriginRequest' });
    const missing = await f(
      new Request(`${ORIGIN}/__platform/auth/account/authenticator`, { method: 'POST', headers: cookie }),
    );
    expect(missing.status).toBe(403);
    issue.authTime = now() - 16 * 60;
    const old = await change('/__platform/auth/account/authenticator', 'POST');
    expect(old.status).toBe(403);
    expect(await old.json()).toMatchObject({ _tag: 'ReauthRequired' });
    expect(cognito.filter((c) => c.command === 'AssociateSoftwareToken')).toEqual([]);
    // Reading needs no recent sign-in.
    const status = await f(new Request(`${ORIGIN}/__platform/auth/account`, { headers: cookie }));
    expect(((await status.json()) as { recentSignIn: boolean }).recentSignIn).toBe(false);
  });

  it('turns an authenticator app on with its code, then issues the session again with mfa', async () => {
    const begin = await change('/__platform/auth/account/authenticator', 'POST');
    expect(await begin.json()).toEqual({
      secret: 'JBSWY3DPEHPK3PXP',
      uri: 'otpauth://totp/example.com:eric%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=example.com',
    });

    verify = () => {
      throw Object.assign(new Error('Code mismatch'), { name: 'EnableSoftwareTokenMFAException' });
    };
    const wrong = await change('/__platform/auth/account/authenticator/confirm', 'POST', {
      body: JSON.stringify({ code: '123456' }),
    });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ _tag: 'InvalidCode' });
    const malformed = await change('/__platform/auth/account/authenticator/confirm', 'POST', {
      body: '{"code":"12"}',
    });
    expect(malformed.status).toBe(400);

    verify = () => ({ Status: 'SUCCESS' });
    tokenCalls.length = 0;
    const confirmed = await change('/__platform/auth/account/authenticator/confirm', 'POST', {
      body: JSON.stringify({ code: '654321' }),
    });
    expect(confirmed.status).toBe(204);
    expect(cognito.find((c) => c.command === 'SetUserMFAPreference')?.input).toMatchObject({
      SoftwareTokenMfaSettings: { Enabled: true, PreferredMfa: true },
    });
    // Once for the access token, once after the change: the trigger adds the claim to what it issues.
    expect(tokenCalls).toHaveLength(2);
    const session = confirmed.headers
      .getSetCookie()
      .map((c) => c.split(';')[0]!)
      .findLast((c) => c.startsWith('__plat_id='))!;
    const me = await f(new Request(`${ORIGIN}/__platform/auth/me`, { headers: { cookie: session } }));
    expect(((await me.json()) as { mfa: boolean }).mfa).toBe(true);
  });

  it('turns it off and removes passkeys, a gone one included', async () => {
    expect((await change('/__platform/auth/account/authenticator', 'DELETE')).status).toBe(204);
    expect(cognito.find((c) => c.command === 'SetUserMFAPreference')?.input).toMatchObject({
      SoftwareTokenMfaSettings: { Enabled: false, PreferredMfa: false },
    });
    expect((await change('/__platform/auth/account/passkeys/pk-1', 'DELETE')).status).toBe(204);
    expect((await change('/__platform/auth/account/passkeys/gone', 'DELETE')).status).toBe(204);
    expect(
      cognito.filter((c) => c.command === 'DeleteWebAuthnCredential').map((c) => c.input.CredentialId),
    ).toEqual(['pk-1', 'gone']);
    expect((await change('/__platform/auth/account/passkeys/pk-1', 'POST')).status).toBe(405);
  });

  it('takes a bearer access token with the scope, without an Origin, and refuses an ID token', async () => {
    const res = await f(
      new Request(`${ORIGIN}/__platform/auth/account/authenticator`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await accessToken()}` },
      }),
    );
    expect(res.status).toBe(200);
    // An access token has no email: the account's comes from Cognito.
    expect(((await res.json()) as { uri: string }).uri).toContain('eric%40example.com');
    expect(tokenCalls).toEqual([]);
    const byId = await f(
      new Request(`${ORIGIN}/__platform/auth/account`, {
        headers: { authorization: `Bearer ${await idToken()}` },
      }),
    );
    expect(byId.status).toBe(403);
    expect((await f(new Request(`${ORIGIN}/__platform/auth/account`))).status).toBe(401);
  });

  it('sends reauth and add-passkey through managed login with PKCE, and the account scope to sign-ins', async () => {
    for (const [path, target, prompt] of [
      ['/__platform/auth/reauth?redirect=/settings', '/oauth2/authorize', 'login'],
      ['/__platform/auth/account/add-passkey?redirect=/settings', '/passkeys/add', null],
      ['/__platform/auth/login?redirect=/settings', '/oauth2/authorize', null],
    ] as const) {
      const res = await f(new Request(`${ORIGIN}${path}`));
      expect(res.status).toBe(302);
      const location = new URL(res.headers.get('location')!);
      expect(location.origin + location.pathname).toBe(`${LOGIN}${target}`);
      expect(location.searchParams.get('prompt')).toBe(prompt);
      expect(location.searchParams.get('scope')).toBe(`openid email profile ${ACCOUNT_SCOPE}`);
      expect(location.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/__platform/auth/callback`);
      expect(location.searchParams.get('code_challenge_method')).toBe('S256');
      expect(res.headers.getSetCookie()[0]).toMatch(/^__plat_flow=/);
    }
  });

  it('serves native sign-in’s config to anyone, briefly cached', async () => {
    const res = await f(new Request(`${ORIGIN}/__platform/auth/config`));
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await res.json()).toEqual({
      issuer: ISSUER,
      authorizationEndpoint: `${LOGIN}/oauth2/authorize`,
      tokenEndpoint: `${LOGIN}/oauth2/token`,
      endSessionEndpoint: `${LOGIN}/logout`,
      revocationEndpoint: `${LOGIN}/oauth2/revoke`,
      clientId: 'client-a',
      scopes: ['openid', 'email', 'profile', ACCOUNT_SCOPE],
      redirectUris: auth.native,
    });
  });

  it('keeps a session through Cognito’s failures, and ends it only for a refresh token that’s no good', async () => {
    const expired = await new SignJWT({ token_use: 'id', 'cognito:username': 'user-a' })
      .setProtectedHeader({ alg: 'RS256', kid: 'a1' })
      .setIssuer(ISSUER)
      .setAudience('client-a')
      .setSubject('user-a')
      .setExpirationTime(now() - 60)
      .sign(privateKey);
    const app = createPlatformFetch(() => new Response('app'));
    const visit = () =>
      app(
        new Request(`${ORIGIN}/__platform/auth/me`, {
          headers: { cookie: `__plat_id=${expired}; __plat_rt=r1` },
        }),
      );
    const cleared = (res: Response) => res.headers.getSetCookie().some((c) => c.includes('Max-Age=0'));
    // A 5xx, throttling, or a trigger Cognito couldn't run: signed out for now, the session kept.
    for (const failure of [
      { status: 500, body: 'Internal Server Error' },
      { status: 400, body: '{"error":"invalid_request"}' },
      { status: 429, body: '{"error":"too_many_requests"}' },
    ]) {
      tokenFailure = failure;
      const res = await visit();
      expect(res.status).toBe(401);
      expect(cleared(res), failure.body).toBe(false);
    }
    const account = await f(new Request(`${ORIGIN}/__platform/auth/account`, { headers: cookie }));
    expect(account.status).toBe(500);
    expect(cleared(account)).toBe(false);
    // A revoked or expired refresh token ends the session.
    tokenFailure = { status: 400, body: '{"error":"invalid_grant"}' };
    expect(cleared(await visit())).toBe(true);
    const ended = await f(new Request(`${ORIGIN}/__platform/auth/account`, { headers: cookie }));
    expect(ended.status).toBe(401);
    expect(cleared(ended)).toBe(true);
  });

  it('comes back from managed login’s passkey page without a code to the app, the session as it was', async () => {
    const start = await f(new Request(`${ORIGIN}/__platform/auth/account/add-passkey?redirect=/settings`));
    const flow = start.headers.getSetCookie()[0]!.split(';')[0]!;
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const back = (query: string) =>
      f(
        new Request(`${ORIGIN}/__platform/auth/callback${query}`, {
          headers: { cookie: `${cookie.cookie}; ${flow}` },
        }),
      );
    for (const query of ['', '?state=other', `?code=c1&state=wrong`]) {
      const res = await back(query);
      expect(res.status, query).toBe(302);
      expect(res.headers.get('location')).toBe('/settings');
      expect(res.headers.getSetCookie().map((c) => c.split('=')[0])).toEqual(['__plat_flow']);
    }
    expect(tokenCalls).toEqual([]);
    // With its code, the session is issued again, as after a sign-in.
    const signedIn = await back(`?code=c2&state=${state}`);
    expect(signedIn.headers.get('location')).toBe('/settings');
    expect(tokenCalls.map((c) => c.get('grant_type'))).toEqual(['authorization_code']);
    expect(signedIn.headers.getSetCookie().some((c) => c.startsWith('__plat_id=ey'))).toBe(true);
    // A sign-in that comes back without a code is still refused.
    const login = await f(new Request(`${ORIGIN}/__platform/auth/login?redirect=/x`));
    const loginFlow = login.headers.getSetCookie()[0]!.split(';')[0]!;
    const refused = await f(
      new Request(`${ORIGIN}/__platform/auth/callback`, { headers: { cookie: loginFlow } }),
    );
    expect(refused.status).toBe(400);
  });

  it('signs in again on this app’s client when managed login’s passkey page refuses the session, then tries once more', async () => {
    const flowOf = (res: Response) =>
      res.headers
        .getSetCookie()
        .find((c) => c.startsWith('__plat_flow='))!
        .split(';')[0]!;
    const back = (flow: string, query: string) =>
      f(new Request(`${ORIGIN}/__platform/auth/callback${query}`, { headers: { cookie: flow } }));
    const start = await f(new Request(`${ORIGIN}/__platform/auth/account/add-passkey?redirect=/settings`));
    // Added, or "Not now": back to the app.
    for (const query of ['?result=success', '']) {
      const res = await back(flowOf(start), query);
      expect(res.headers.get('location'), query).toBe('/settings');
    }
    // Refused (a session another app's sign-in started, or none): a sign-in on this app's client.
    const refused = await back(flowOf(start), '?result=application_error');
    expect(refused.status).toBe(302);
    const signIn = new URL(refused.headers.get('location')!);
    expect(signIn.origin + signIn.pathname).toBe(`${LOGIN}/oauth2/authorize`);
    expect(signIn.searchParams.get('prompt')).toBe('login');
    expect(signIn.searchParams.get('client_id')).toBe('client-a');
    expect(tokenCalls).toEqual([]);
    // Signed in: the session is issued again, and the passkey page is next.
    const signedIn = await back(flowOf(refused), `?code=c3&state=${signIn.searchParams.get('state')}`);
    expect(tokenCalls.map((c) => c.get('grant_type'))).toEqual(['authorization_code']);
    const again = new URL(signedIn.headers.get('location')!);
    expect(again.origin + again.pathname).toBe(`${LOGIN}/passkeys/add`);
    expect(signedIn.headers.getSetCookie().some((c) => c.startsWith('__plat_id=ey'))).toBe(true);
    // Refused again: back to the app, not round again.
    const gaveUp = await back(flowOf(signedIn), '?result=invalid_session');
    expect(gaveUp.headers.get('location')).toBe('/settings');
    expect(gaveUp.headers.getSetCookie().map((c) => c.split('=')[0])).toEqual(['__plat_flow']);
    expect(tokenCalls).toHaveLength(1);
  });

  it('answers every refusal with a body the typed client decodes', async () => {
    const http = (headers: Record<string, string>) =>
      Layer.effect(
        HttpClient.HttpClient,
        Effect.gen(function* () {
          return (yield* HttpClient.HttpClient).pipe(
            HttpClient.mapRequest(HttpClientRequest.prependUrl(ORIGIN)),
            HttpClient.mapRequest(HttpClientRequest.setHeaders(headers)),
          );
        }),
      ).pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch)((input, init) => f(new Request(input, init)))),
      );
    const failure = <A, E>(
      effect: Effect.Effect<A, E, HttpClient.HttpClient>,
      headers: Record<string, string>,
    ) => Effect.runPromise(Effect.flip(Effect.provide(effect, http(headers))));
    expect(
      await failure(AccountClient.disableAuthenticator, { ...cookie, origin: 'https://evil.example' }),
    ).toBeInstanceOf(CrossOriginRequest);
    // The app's own pages pass.
    await Effect.runPromise(
      Effect.provide(AccountClient.disableAuthenticator, http({ ...cookie, origin: ORIGIN })),
    );
    issue.authTime = now() - 3600;
    expect(await failure(AccountClient.disableAuthenticator, { ...cookie, origin: ORIGIN })).toBeInstanceOf(
      ReauthRequired,
    );
    useTestBindings({ url: ORIGIN, host: 'orbit.example.com', auth: { ...auth, account: undefined } });
    expect(await failure(AccountClient.status, cookie)).toBeInstanceOf(AccountRoutesOff);
    useTestBindings({ url: ORIGIN, host: 'orbit.example.com' });
    expect(await failure(AccountClient.status, cookie)).toBeInstanceOf(AccountRoutesOff);
    // A method a route doesn't take (a server older than the client).
    useTestBindings({ url: ORIGIN, host: 'orbit.example.com', auth });
    const wrong = await f(
      new Request(`${ORIGIN}/__platform/auth/account`, { method: 'PUT', headers: cookie }),
    );
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get('allow')).toBe('GET');
    expect(Schema.decodeUnknownSync(MethodNotAllowed)(await wrong.json())).toBeInstanceOf(MethodNotAllowed);
  });

  it('keeps the account routes off for an app without `auth.account`, and its sign-ins without the scope', async () => {
    useTestBindings({ url: ORIGIN, host: 'orbit.example.com', auth: { ...auth, account: undefined } });
    for (const path of ['/__platform/auth/account', '/__platform/auth/account/add-passkey'])
      expect((await f(new Request(`${ORIGIN}${path}`, { headers: cookie }))).status).toBe(404);
    const login = new URL((await f(new Request(`${ORIGIN}/__platform/auth/login`))).headers.get('location')!);
    expect(login.searchParams.get('scope')).toBe('openid email profile');
    expect(tokenCalls).toEqual([]);
  });
});

describe('the mfa claim', () => {
  it('is the user’s mfa, `true` or `"true"`, and false without it', () => {
    expect(toUser({ sub: 'u', [MFA_CLAIM]: true }).mfa).toBe(true);
    expect(toUser({ sub: 'u', [MFA_CLAIM]: 'true' }).mfa).toBe(true);
    expect(toUser({ sub: 'u' }).mfa).toBe(false);
  });
});

describe('account routes (memory)', () => {
  const base = 'http://test-app.localhost';
  let tel: ReturnType<typeof captureTelemetry>;
  beforeEach(() => {
    useTestBindings({ app: 'orbit' });
    tel = captureTelemetry();
  });
  afterEach(() => {
    tel.stop();
    resetPlatform();
  });

  /** The platform wrapper on a built in-memory platform (built first, as the template's tests do). */
  const setup = (options: Parameters<typeof layerMemory>[0]) =>
    Effect.gen(function* () {
      const platform = yield* Layer.build(layerMemory(options));
      const fetch = createPlatformFetch(() => new Response('app'));
      /** `CurrentUser` as `Authentication` would provide it, for a request signed in as `id`. */
      const currentUser = (id: string) =>
        Context.get(platform, Auth).currentUser.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request(`${base}/`, { headers: { authorization: `Bearer ${id}` } }),
            ),
          ),
          Effect.map(Option.getOrThrow),
        );
      return { fetch, currentUser };
    });

  it('turns an authenticator app on with its code, and the user’s mfa follows at once', () =>
    Effect.gen(function* () {
      const { fetch, currentUser } = yield* setup({
        users: [{ id: 'alice', email: 'alice@example.com', groups: [] }],
      });
      const as = (path: string, init: RequestInit = {}) =>
        Effect.promise(() =>
          fetch(
            new Request(`${base}${path}`, {
              ...init,
              headers: { authorization: 'Bearer alice', 'content-type': 'application/json' },
            }),
          ),
        );
      const json = (res: Response) => Effect.promise(() => res.json() as Promise<Record<string, unknown>>);
      assert.strictEqual((yield* currentUser('alice')).mfa, false);
      assert.deepStrictEqual(yield* json(yield* as('/__platform/auth/account')), {
        email: 'alice@example.com',
        mfa: false,
        passkeys: [],
        recentSignIn: true,
      });
      const setup_ = yield* json(yield* as('/__platform/auth/account/authenticator', { method: 'POST' }));
      const secret = setup_.secret as string;
      assert.match(setup_.uri as string, /^otpauth:\/\/totp\/test\.localhost:alice%40example\.com\?secret=/);
      const stale = yield* as('/__platform/auth/account/authenticator/confirm', {
        method: 'POST',
        body: JSON.stringify({ code: totpCode(secret, Date.now() - 10 * 60_000) }),
      });
      assert.strictEqual(stale.status, 400);
      const ok = yield* as('/__platform/auth/account/authenticator/confirm', {
        method: 'POST',
        body: JSON.stringify({ code: totpCode(secret) }),
      });
      assert.strictEqual(ok.status, 204);
      assert.strictEqual((yield* currentUser('alice')).mfa, true);
      assert.strictEqual(((yield* json(yield* as('/__platform/auth/me'))) as { mfa: boolean }).mfa, true);
      assert.strictEqual(
        (yield* as('/__platform/auth/account/authenticator', { method: 'DELETE' })).status,
        204,
      );
      assert.strictEqual((yield* currentUser('alice')).mfa, false);
    }).pipe(Effect.scoped, Effect.runPromise));

  it('asks for a recent sign-in, and adds and removes passkeys as managed login would', () =>
    Effect.gen(function* () {
      const { fetch, currentUser } = yield* setup({
        users: [{ id: 'bob', groups: [], mfa: true, recentSignIn: false }],
      });
      assert.strictEqual((yield* currentUser('bob')).mfa, true);
      // `AccountClient`, as a page calls the routes (same origin, so relative URLs).
      const http = Layer.effect(
        HttpClient.HttpClient,
        Effect.gen(function* () {
          return (yield* HttpClient.HttpClient).pipe(
            HttpClient.mapRequest(HttpClientRequest.prependUrl(base)),
          );
        }),
      ).pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(
          Layer.succeed(FetchHttpClient.Fetch)((input, init) => {
            const request = new Request(input, init);
            request.headers.set('authorization', 'Bearer bob');
            return fetch(request);
          }),
        ),
      );
      const run = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) => Effect.provide(effect, http);

      assert.deepStrictEqual(yield* run(AccountClient.status), {
        mfa: true,
        passkeys: [],
        recentSignIn: false,
      });
      const refused = yield* Effect.flip(run(AccountClient.disableAuthenticator));
      assert.instanceOf(refused, ReauthRequired);
      assert.strictEqual(refused.loginUrl, '/__platform/auth/reauth?redirect=%2F');

      const headers = { authorization: 'Bearer bob' };
      const back = yield* Effect.promise(() =>
        fetch(new Request(`${base}/__platform/auth/reauth?redirect=/settings`, { headers })),
      );
      assert.strictEqual(back.headers.get('location'), '/settings');
      yield* Effect.promise(() =>
        fetch(new Request(`${base}/__platform/auth/account/add-passkey`, { headers })),
      );
      const [passkey] = (yield* run(AccountClient.status)).passkeys;
      assert.strictEqual(passkey?.name, 'Passkey');
      yield* run(AccountClient.deletePasskey(passkey!.id));
      assert.deepStrictEqual((yield* run(AccountClient.status)).passkeys, []);
      const invalid = yield* Effect.flip(run(AccountClient.confirmAuthenticator('000000')));
      assert.instanceOf(invalid, InvalidCode);
      yield* run(AccountClient.disableAuthenticator);
      assert.strictEqual((yield* currentUser('bob')).mfa, false);
    }).pipe(Effect.scoped, Effect.runPromise));
});
