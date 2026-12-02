import { it } from '@effect/vitest';
import { ACCOUNT_SCOPE, type AuthBindings, MFA_CLAIM } from '@ericminassian/platform-core';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServerRequest } from 'effect/http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, assert, beforeAll, beforeEach, describe, expect } from 'vitest';
import {
  AccountClient,
  AccountRoutesOff,
  CrossOriginRequest,
  InvalidCode,
  MethodNotAllowed,
  ReauthRequired,
} from '../src/api.ts';
import { layerMemory } from '../src/platform.ts';
import { AuthSessions } from '../src/runtime/auth/index.ts';
import { toUser } from '../src/runtime/auth/tokens.ts';
import type { AwsCommand } from '../src/runtime/clients.ts';
import { Auth } from '../src/services.ts';
import { PlatformTest, totpCode } from '../src/testing.ts';
import { stage } from './support.ts';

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
  /** Cognito user API calls, by command, with their input. */
  let cognito: Array<{ command: string; input: Record<string, unknown> }>;
  let verify: () => unknown;

  beforeEach(() => {
    tokenCalls.length = 0;
    tokenFailure = undefined;
    issue = { scope: `openid email profile ${ACCOUNT_SCOPE}`, authTime: now(), mfa: false };
    cognito = [];
    verify = () => ({ Status: 'SUCCESS' });
  });

  const cognitoFake = (cmd: AwsCommand) => {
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
  };

  /** The server wrapper on a stage with `appAuth` (`null`: no auth), its sessions on the Cognito fake. */
  const serving = (appAuth: AuthBindings | null = auth) =>
    Effect.gen(function* () {
      const bindings = { url: ORIGIN, host: 'orbit.example.com', ...(appAuth && { auth: appAuth }) };
      const infra = yield* Layer.build(stage({ bindings, aws: { cognito: cognitoFake } }));
      const { fetch } = yield* PlatformTest.fetch(() => new Response('app'), {
        bindings,
        sessions: Context.get(infra, AuthSessions),
      });
      return fetch;
    });

  /**
   * Runs `body` against the wrapper on a stage with `auth` (with `it.live`: the
   * tokens are signed with real time).
   */
  const withServer = (body: (f: (request: Request) => Promise<Response>) => Promise<void>) =>
    Effect.flatMap(serving(), (f) => Effect.promise(() => body(f)));

  const cookie = { cookie: '__plat_id=old; __plat_rt=refresh-a' };
  const change = (
    f: (request: Request) => Promise<Response>,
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

  it.live(
    'shows the sign-in security with an access token from the refresh cookie, which never reaches the browser',
    () =>
      withServer(async (f) => {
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
      }),
  );

  it.live('asks a session from before the app had `auth.account` to sign in again', () =>
    withServer(async (f) => {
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
    }),
  );

  it.live('refuses a cookie-authenticated change from another origin, or after an old sign-in', () =>
    withServer(async (f) => {
      const cross = await change(f, '/__platform/auth/account/authenticator', 'POST', {
        headers: { origin: 'https://evil.example' },
      });
      expect(cross.status).toBe(403);
      expect(await cross.json()).toMatchObject({ _tag: 'CrossOriginRequest' });
      const missing = await f(
        new Request(`${ORIGIN}/__platform/auth/account/authenticator`, { method: 'POST', headers: cookie }),
      );
      expect(missing.status).toBe(403);
      issue.authTime = now() - 16 * 60;
      const old = await change(f, '/__platform/auth/account/authenticator', 'POST');
      expect(old.status).toBe(403);
      expect(await old.json()).toMatchObject({ _tag: 'ReauthRequired' });
      expect(cognito.filter((c) => c.command === 'AssociateSoftwareToken')).toEqual([]);
      // Reading needs no recent sign-in.
      const status = await f(new Request(`${ORIGIN}/__platform/auth/account`, { headers: cookie }));
      expect(((await status.json()) as { recentSignIn: boolean }).recentSignIn).toBe(false);
    }),
  );

  it.live('turns an authenticator app on with its code, then issues the session again with mfa', () =>
    withServer(async (f) => {
      const begin = await change(f, '/__platform/auth/account/authenticator', 'POST');
      expect(await begin.json()).toEqual({
        secret: 'JBSWY3DPEHPK3PXP',
        uri: 'otpauth://totp/example.com:eric%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=example.com',
      });

      verify = () => {
        throw Object.assign(new Error('Code mismatch'), { name: 'EnableSoftwareTokenMFAException' });
      };
      const wrong = await change(f, '/__platform/auth/account/authenticator/confirm', 'POST', {
        body: JSON.stringify({ code: '123456' }),
      });
      expect(wrong.status).toBe(400);
      expect(await wrong.json()).toMatchObject({ _tag: 'InvalidCode' });
      const malformed = await change(f, '/__platform/auth/account/authenticator/confirm', 'POST', {
        body: '{"code":"12"}',
      });
      expect(malformed.status).toBe(400);

      verify = () => ({ Status: 'SUCCESS' });
      tokenCalls.length = 0;
      const confirmed = await change(f, '/__platform/auth/account/authenticator/confirm', 'POST', {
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
    }),
  );

  it.live('turns it off and removes passkeys, a gone one included', () =>
    withServer(async (f) => {
      expect((await change(f, '/__platform/auth/account/authenticator', 'DELETE')).status).toBe(204);
      expect(cognito.find((c) => c.command === 'SetUserMFAPreference')?.input).toMatchObject({
        SoftwareTokenMfaSettings: { Enabled: false, PreferredMfa: false },
      });
      expect((await change(f, '/__platform/auth/account/passkeys/pk-1', 'DELETE')).status).toBe(204);
      expect((await change(f, '/__platform/auth/account/passkeys/gone', 'DELETE')).status).toBe(204);
      expect(
        cognito.filter((c) => c.command === 'DeleteWebAuthnCredential').map((c) => c.input.CredentialId),
      ).toEqual(['pk-1', 'gone']);
      expect((await change(f, '/__platform/auth/account/passkeys/pk-1', 'POST')).status).toBe(405);
    }),
  );

  it.live('takes a bearer access token with the scope, without an Origin, and refuses an ID token', () =>
    withServer(async (f) => {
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
    }),
  );

  it.live(
    'sends reauth and add-passkey through managed login with PKCE, and the account scope to sign-ins',
    () =>
      withServer(async (f) => {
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
      }),
  );

  it.live('serves native sign-in’s config to anyone, briefly cached', () =>
    withServer(async (f) => {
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
    }),
  );

  it.live(
    'keeps a session through Cognito’s failures, and ends it only for a refresh token that’s no good',
    () =>
      withServer(async (f) => {
        const expired = await new SignJWT({ token_use: 'id', 'cognito:username': 'user-a' })
          .setProtectedHeader({ alg: 'RS256', kid: 'a1' })
          .setIssuer(ISSUER)
          .setAudience('client-a')
          .setSubject('user-a')
          .setExpirationTime(now() - 60)
          .sign(privateKey);
        const visit = () =>
          f(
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
      }),
  );

  it.live(
    'comes back from managed login’s passkey page without a code to the app, the session as it was',
    () =>
      withServer(async (f) => {
        const start = await f(
          new Request(`${ORIGIN}/__platform/auth/account/add-passkey?redirect=/settings`),
        );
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
      }),
  );

  it.live(
    'signs in again on this app’s client when managed login’s passkey page refuses the session, then tries once more',
    () =>
      withServer(async (f) => {
        const flowOf = (res: Response) =>
          res.headers
            .getSetCookie()
            .find((c) => c.startsWith('__plat_flow='))!
            .split(';')[0]!;
        const back = (flow: string, query: string) =>
          f(new Request(`${ORIGIN}/__platform/auth/callback${query}`, { headers: { cookie: flow } }));
        const start = await f(
          new Request(`${ORIGIN}/__platform/auth/account/add-passkey?redirect=/settings`),
        );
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
      }),
  );

  it.live('answers every refusal with a body the typed client decodes', () =>
    Effect.gen(function* () {
      /** `AccountClient` as a page on `ORIGIN` calls the routes, through `f`, with `headers`. */
      const client = (f: (request: Request) => Promise<Response>, headers: Record<string, string>) =>
        AccountClient.layer.pipe(
          Layer.provide(
            Layer.effect(
              HttpClient.HttpClient,
              HttpClient.HttpClient.useSync((http) =>
                http.pipe(
                  HttpClient.mapRequest(HttpClientRequest.prependUrl(ORIGIN)),
                  HttpClient.mapRequest(HttpClientRequest.setHeaders(headers)),
                ),
              ),
            ),
          ),
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(Layer.succeed(FetchHttpClient.Fetch)((input, init) => f(new Request(input, init)))),
        );
      const failure = <A, E>(
        f: (request: Request) => Promise<Response>,
        call: (account: AccountClient['Service']) => Effect.Effect<A, E>,
        headers: Record<string, string>,
      ) => Effect.flip(AccountClient.use(call)).pipe(Effect.provide(client(f, headers)));
      const disable = (account: AccountClient['Service']) => account.disableAuthenticator();
      const status = (account: AccountClient['Service']) => account.status();

      const f = yield* serving();
      assert.instanceOf(
        yield* failure(f, disable, { ...cookie, origin: 'https://evil.example' }),
        CrossOriginRequest,
      );
      // The app's own pages pass.
      yield* AccountClient.use(disable).pipe(Effect.provide(client(f, { ...cookie, origin: ORIGIN })));
      issue.authTime = now() - 3600;
      assert.instanceOf(yield* failure(f, disable, { ...cookie, origin: ORIGIN }), ReauthRequired);
      assert.instanceOf(
        yield* failure(yield* serving({ ...auth, account: undefined }), status, cookie),
        AccountRoutesOff,
      );
      assert.instanceOf(yield* failure(yield* serving(null), status, cookie), AccountRoutesOff);
      // A method a route doesn't take (a server older than the client).
      const wrong = yield* Effect.promise(() =>
        f(new Request(`${ORIGIN}/__platform/auth/account`, { method: 'PUT', headers: cookie })),
      );
      expect(wrong.status).toBe(405);
      expect(wrong.headers.get('allow')).toBe('GET');
      const body = yield* Effect.promise(() => wrong.json());
      assert.instanceOf(yield* Schema.decodeUnknownEffect(MethodNotAllowed)(body), MethodNotAllowed);
    }),
  );

  it.live(
    'keeps the account routes off for an app without `auth.account`, and its sign-ins without the scope',
    () =>
      Effect.gen(function* () {
        const f = yield* serving({ ...auth, account: undefined });
        yield* Effect.promise(async () => {
          for (const path of ['/__platform/auth/account', '/__platform/auth/account/add-passkey'])
            expect((await f(new Request(`${ORIGIN}${path}`, { headers: cookie }))).status).toBe(404);
          const login = new URL(
            (await f(new Request(`${ORIGIN}/__platform/auth/login`))).headers.get('location')!,
          );
          expect(login.searchParams.get('scope')).toBe('openid email profile');
          expect(tokenCalls).toEqual([]);
        });
      }),
  );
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

  /** The platform wrapper on a built in-memory platform (built first, as the template's tests do). */
  const setup = (options: Parameters<typeof layerMemory>[0]) =>
    Effect.gen(function* () {
      const platform = yield* Layer.build(layerMemory(options));
      const { fetch } = yield* PlatformTest.fetch(() => new Response('app'), {
        bindings: { app: 'orbit' },
        sessions: Context.get(platform, AuthSessions),
      });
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

  it.live('turns an authenticator app on with its code, and the user’s mfa follows at once', () =>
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
    }),
  );

  it.live('asks for a recent sign-in, and adds and removes passkeys as managed login would', () =>
    Effect.gen(function* () {
      const { fetch, currentUser } = yield* setup({
        users: [{ id: 'bob', groups: [], mfa: true, recentSignIn: false }],
      });
      assert.strictEqual((yield* currentUser('bob')).mfa, true);
      // `AccountClient`, as a page calls the routes (same origin, so relative URLs).
      const http = AccountClient.layer.pipe(
        Layer.provide(
          Layer.effect(
            HttpClient.HttpClient,
            HttpClient.HttpClient.useSync(HttpClient.mapRequest(HttpClientRequest.prependUrl(base))),
          ),
        ),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(
          Layer.succeed(FetchHttpClient.Fetch)((input, init) => {
            const request = new Request(input, init);
            request.headers.set('authorization', 'Bearer bob');
            return fetch(request);
          }),
        ),
      );
      const run = <A, E>(call: (account: AccountClient['Service']) => Effect.Effect<A, E>) =>
        Effect.provide(AccountClient.use(call), http);

      assert.deepStrictEqual(yield* run((account) => account.status()), {
        mfa: true,
        passkeys: [],
        recentSignIn: false,
      });
      const refused = yield* Effect.flip(run((account) => account.disableAuthenticator()));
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
      const [passkey] = (yield* run((account) => account.status())).passkeys;
      assert.strictEqual(passkey?.name, 'Passkey');
      yield* run((account) => account.deletePasskey({ params: { id: passkey!.id } }));
      assert.deepStrictEqual((yield* run((account) => account.status())).passkeys, []);
      const invalid = yield* Effect.flip(
        run((account) => account.confirmAuthenticator({ payload: { code: '000000' } })),
      );
      assert.instanceOf(invalid, InvalidCode);
      yield* run((account) => account.disableAuthenticator());
      assert.strictEqual((yield* currentUser('bob')).mfa, false);
    }),
  );
});
