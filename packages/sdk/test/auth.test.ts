import { it } from '@effect/vitest';
import {
  AUTH_SESSION_SECONDS,
  type AuthBindings,
  edgeSessionKey,
  SESSION_COOKIE,
  SESSION_COOKIE_LOCAL,
  safeRedirect,
  signSessionCookie,
} from '@ericminassian/platform-core';
import { Context, Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect } from 'vitest';
import { loginUrl, logoutUrl } from '../src/api.ts';
import { toFetchHandler } from '../src/http.ts';
import { parseCookies, serializeCookie } from '../src/runtime/auth/cookies.ts';
import { AuthSessions } from '../src/runtime/auth/index.ts';
import { challengeFor, decodeFlow, encodeFlow } from '../src/runtime/auth/pkce.ts';
import { acceptedIssuers } from '../src/runtime/auth/tokens.ts';
import { Auth } from '../src/services.ts';
import { PlatformTest, testBindings } from '../src/testing.ts';
import { stage } from './support.ts';

/**
 * The server wrapper over an app that answers every path with `Auth.currentUser`, on a stage with
 * `auth`: the wrapper and the app share the stage's sessions, as they do deployed.
 */
const serving = (
  auth: AuthBindings,
  answer: (user: Option.Option<{ id: string }>) => unknown = Option.getOrNull,
  url = 'https://todo.example.com',
) =>
  Effect.gen(function* () {
    const bindings = { url, auth };
    const infra = yield* Layer.build(stage({ bindings }));
    const app = toFetchHandler(
      HttpRouter.use((router) =>
        Effect.flatMap(Auth, (a) =>
          router.add(
            '*',
            '/*',
            a.currentUser.pipe(Effect.map((user) => HttpServerResponse.jsonUnsafe(answer(user)))),
          ),
        ),
      ).pipe(Layer.provide(Auth.layer), Layer.provide(Layer.succeedContext(infra))),
    );
    return yield* PlatformTest.fetch(app, { bindings, sessions: Context.get(infra, AuthSessions) });
  });

describe('cookie + pkce helpers', () => {
  it('parses and serializes cookies', () => {
    expect(parseCookies('a=1; b=hello%20world; a=2; bad')).toEqual({ a: '1', b: 'hello world' });
    expect(serializeCookie('x', 'v v', { maxAge: 10, secure: true })).toBe(
      'x=v%20v; Path=/; Max-Age=10; HttpOnly; Secure; SameSite=Lax',
    );
  });

  it('computes the S256 challenge as base64url(sha256(verifier))', async () => {
    const verifier = 'dBjftJeZ4CVP-mJ92K9WdkTTu6tLiGb6UqxCC6XqP2c';
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    expect(challengeFor(verifier)).toBe(Buffer.from(digest).toString('base64url'));
    expect(challengeFor(verifier)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('round-trips flow state and only allows same-origin redirects', () => {
    expect(decodeFlow(encodeFlow({ v: 'a', s: 'b', r: '/x' }))).toEqual({ v: 'a', s: 'b', r: '/x' });
    expect(decodeFlow('garbage')).toBeNull();
    expect(decodeFlow(encodeFlow({ v: 'a', s: 'b', r: '/x', k: 'passkey-again' }))?.k).toBe('passkey-again');
    expect(
      decodeFlow(Buffer.from(JSON.stringify({ v: 'a', s: 'b', r: '/x', k: 'other' })).toString('base64url')),
    ).toEqual({ v: 'a', s: 'b', r: '/x' });
    expect(safeRedirect('/ok?a=1')).toBe('/ok?a=1');
    expect(safeRedirect('//evil.com')).toBe('/');
    expect(safeRedirect('https://evil.com')).toBe('/');
    expect(safeRedirect('/\\evil')).toBe('/');
    expect(safeRedirect('/\t/evil.com')).toBe('/');
    expect(safeRedirect('/\n/evil.com')).toBe('/');
    expect(safeRedirect(' /x')).toBe('/');
  });
});

describe('token issuers', () => {
  const pool = 'us-east-1_abc';
  const cognito = `https://cognito-idp.us-east-1.amazonaws.com/${pool}`;

  it('takes only Cognito in AWS', () => {
    expect(
      acceptedIssuers({ mode: 'cognito', issuer: cognito, jwksUri: `${cognito}/.well-known/jwks.json` }),
    ).toBe(cognito);
  });

  it("takes Cognito's or either of the emulator's issuers locally", () => {
    const emulator = `https://127.0.0.1:4566/${pool}`;
    expect(
      acceptedIssuers({ mode: 'local', issuer: cognito, jwksUri: `${emulator}/.well-known/jwks.json` }),
    ).toEqual([cognito, emulator, `https://cognito-idp.us-east-1.localhost:4566/${pool}`]);
  });
});

describe('signing keys', () => {
  it.live('are read while the server starts, and the first token check uses that read', () =>
    Effect.gen(function* () {
      const issuer = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_warm';
      const jwksUri = `${issuer}/.well-known/jwks.json`;
      const { privateKey, publicKey } = yield* Effect.promise(() => generateKeyPair('RS256'));
      const jwk = {
        ...(yield* Effect.promise(() => exportJWK(publicKey))),
        kid: 'w1',
        alg: 'RS256',
        use: 'sig',
      };
      const realFetch = globalThis.fetch;
      let reads = 0;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
            if (String(input instanceof Request ? input.url : input) !== jwksUri)
              return realFetch(input, init);
            reads++;
            return Response.json({ keys: [jwk] });
          };
        }),
        () => Effect.sync(() => void (globalThis.fetch = realFetch)),
      );
      const auth: AuthBindings = {
        mode: 'cognito',
        userPoolId: 'us-east-1_warm',
        clientId: 'client-w',
        issuer,
        jwksUri,
        loginUrl: 'https://login.example.com',
        required: false,
      };
      const sessions = yield* Effect.provide(AuthSessions, stage({ bindings: { auth } }));
      yield* Effect.sleep('1 millis').pipe(Effect.repeat({ until: () => reads > 0 }));
      const token = yield* Effect.promise(() =>
        new SignJWT({ token_use: 'id' })
          .setProtectedHeader({ alg: 'RS256', kid: 'w1' })
          .setIssuer(issuer)
          .setAudience('client-w')
          .setSubject('user-w')
          .setExpirationTime('1h')
          .sign(privateKey),
      );
      const user = yield* sessions.user(
        new Request('https://todo.example.com/', { headers: { authorization: `Bearer ${token}` } }),
      );
      expect(user?.id).toBe('user-w');
      expect(reads).toBe(1);
    }),
  );
});

describe('cognito hosted-login flow', () => {
  const ISSUER = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_test';
  const JWKS = `${ISSUER}/.well-known/jwks.json`;
  const LOGIN = 'https://login.example.com';
  let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  let jwk: Record<string, unknown>;
  const realFetch = globalThis.fetch;
  const tokenCalls: URLSearchParams[] = [];
  let nextIdToken = '';
  const auth: AuthBindings = {
    mode: 'cognito',
    userPoolId: 'us-east-1_test',
    clientId: 'client123',
    issuer: ISSUER,
    jwksUri: JWKS,
    loginUrl: LOGIN,
    required: false,
  };

  const sign = (claims: Record<string, unknown>, expSeconds: number) =>
    new SignJWT({
      token_use: 'id',
      email: 'eric@example.com',
      name: 'Eric',
      'cognito:groups': ['todo:admin'],
      ...claims,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience('client123')
      .setSubject('user-1')
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + expSeconds)
      .sign(privateKey);

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === JWKS) return Response.json({ keys: [jwk] });
      if (url === `${LOGIN}/oauth2/token`) {
        tokenCalls.push(new URLSearchParams(init?.body as URLSearchParams));
        return Response.json({ id_token: nextIdToken, refresh_token: 'refresh-1', access_token: 'a' });
      }
      return realFetch(input, init);
    };
  });
  afterAll(() => {
    globalThis.fetch = realFetch;
  });
  beforeEach(() => {
    tokenCalls.length = 0;
  });

  const cookieHeader = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');

  it.live('signs in with PKCE, sets session cookies and resolves the user', () =>
    Effect.gen(function* () {
      const { fetch: f, telemetry: tel } = yield* serving(auth);
      yield* Effect.promise(async () => {
        const login = await f(new Request('https://todo.example.com/__platform/auth/login?redirect=/dash'));
        expect(login.status).toBe(302);
        const location = new URL(login.headers.get('location')!);
        expect(location.origin + location.pathname).toBe(`${LOGIN}/oauth2/authorize`);
        expect(location.searchParams.get('redirect_uri')).toBe(
          'https://todo.example.com/__platform/auth/callback',
        );
        expect(location.searchParams.get('code_challenge_method')).toBe('S256');
        const flowCookie = login.headers.getSetCookie()[0]!;
        expect(flowCookie).toMatch(/^__plat_flow=.*HttpOnly; Secure; SameSite=Lax$/);

        // Wrong state is rejected.
        const bad = await f(
          new Request('https://todo.example.com/__platform/auth/callback?code=c&state=wrong', {
            headers: { cookie: cookieHeader(login) },
          }),
        );
        expect(bad.status).toBe(400);

        nextIdToken = await sign({}, 3600);
        const cb = await f(
          new Request(
            `https://todo.example.com/__platform/auth/callback?code=the-code&state=${location.searchParams.get('state')}`,
            {
              headers: { cookie: cookieHeader(login) },
            },
          ),
        );
        expect(cb.status).toBe(302);
        expect(cb.headers.get('location')).toBe('/dash');
        expect(tokenCalls[0]?.get('grant_type')).toBe('authorization_code');
        expect(tokenCalls[0]?.get('code_verifier')).toBeTruthy();
        const session = cookieHeader(cb);
        expect(session).toContain('__plat_id=');
        expect(session).toContain('__plat_rt=refresh-1');

        const me = await f(
          new Request('https://todo.example.com/__platform/auth/me', { headers: { cookie: session } }),
        );
        expect(await me.json()).toEqual({
          id: 'user-1',
          email: 'eric@example.com',
          name: 'Eric',
          groups: ['todo:admin'],
          mfa: false,
        });
        const app = await f(
          new Request('https://todo.example.com/anything', { headers: { cookie: session } }),
        );
        expect(((await app.json()) as { id: string }).id).toBe('user-1');
        expect(tel.events.find((e) => e.t === 'req' && e.route === '/*')).toHaveProperty('user');
      });
    }),
  );

  it.live('refreshes an expired id token and sets the new cookie on the response', () =>
    Effect.gen(function* () {
      const { fetch: f } = yield* serving(auth, (u) => ({ user: Option.getOrNull(u)?.id ?? null }));
      yield* Effect.promise(async () => {
        const expired = await sign({}, -60);
        nextIdToken = await sign({}, 3600);
        const res = await f(
          new Request('https://todo.example.com/x', {
            headers: { cookie: `__plat_id=${expired}; __plat_rt=r0` },
          }),
        );
        expect(await res.json()).toEqual({ user: 'user-1' });
        expect(tokenCalls[0]?.get('grant_type')).toBe('refresh_token');
        expect(res.headers.getSetCookie().some((c) => c.startsWith('__plat_id='))).toBe(true);
      });
    }),
  );

  it.live('rejects tokens for another client and logs out to the hosted logout', () =>
    Effect.gen(function* () {
      const { fetch: f } = yield* serving(auth);
      yield* Effect.promise(async () => {
        const other = await new SignJWT({ token_use: 'id' })
          .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
          .setIssuer(ISSUER)
          .setAudience('someone-else')
          .setSubject('u')
          .setExpirationTime('1h')
          .sign(privateKey);
        expect(
          (
            await f(
              new Request('https://todo.example.com/__platform/auth/me', {
                headers: { cookie: `__plat_id=${other}` },
              }),
            )
          ).status,
        ).toBe(401);
        const out = await f(new Request('https://todo.example.com/__platform/auth/logout'));
        expect(out.headers.get('location')).toBe(
          `${LOGIN}/logout?client_id=client123&logout_uri=${encodeURIComponent('https://todo.example.com/')}`,
        );
        expect(out.headers.getSetCookie().every((c) => c.includes('Max-Age=0'))).toBe(true);
      });
    }),
  );

  describe('on an auth.required stage', () => {
    const required: AuthBindings = { ...auth, required: true };
    const edgeCookie = (res: Response, name = SESSION_COOKIE) =>
      res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
    /** Whether `value` is the edge's cookie for this stage, good for a session's whole life. */
    const edgeValid = async (value: string) => {
      const exp = Number(value.split('.')[0]);
      const key = await edgeSessionKey(testBindings().stageKey!);
      const now = Math.floor(Date.now() / 1000);
      return value === (await signSessionCookie(key, exp)) && Math.abs(exp - now - AUTH_SESSION_SECONDS) < 5;
    };
    const signIn = async (f: (r: Request) => Promise<Response>, origin = 'https://todo.example.com') => {
      const login = await f(new Request(`${origin}/__platform/auth/login?redirect=/dash`));
      const state = new URL(login.headers.get('location')!).searchParams.get('state');
      nextIdToken = await sign({}, 3600);
      return f(
        new Request(`${origin}/__platform/auth/callback?code=the-code&state=${state}`, {
          headers: { cookie: cookieHeader(login) },
        }),
      );
    };

    it.live('sets the edge’s session cookie with the session, and clears it with it', () =>
      Effect.gen(function* () {
        const { fetch: f } = yield* serving(required);
        yield* Effect.promise(async () => {
          const cb = await signIn(f);
          expect(cb.headers.get('location')).toBe('/dash');
          const set = edgeCookie(cb);
          expect(set).toMatch(
            new RegExp(
              `^${SESSION_COOKIE}=[0-9]+\\.[A-Za-z0-9_-]{43}; Path=/; Max-Age=${AUTH_SESSION_SECONDS}; HttpOnly; Secure; SameSite=Lax$`,
            ),
          );
          expect(await edgeValid(set!.split(';')[0]!.slice(SESSION_COOKIE.length + 1))).toBe(true);

          const out = await f(
            new Request('https://todo.example.com/__platform/auth/logout', {
              headers: { cookie: cookieHeader(cb) },
            }),
          );
          expect(edgeCookie(out)).toBe(
            `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
          );
        });
      }),
    );

    it.live('sets it again with each refresh', () =>
      Effect.gen(function* () {
        const { fetch: f } = yield* serving(required, (u) => ({ user: Option.getOrNull(u)?.id ?? null }));
        yield* Effect.promise(async () => {
          const expired = await sign({}, -60);
          nextIdToken = await sign({}, 3600);
          const res = await f(
            new Request('https://todo.example.com/x', {
              headers: { cookie: `__plat_id=${expired}; __plat_rt=r0` },
            }),
          );
          expect(await res.json()).toEqual({ user: 'user-1' });
          expect(
            await edgeValid(
              edgeCookie(res)!
                .split(';')[0]!
                .slice(SESSION_COOKIE.length + 1),
            ),
          ).toBe(true);
        });
      }),
    );

    it.live('sends a browser with a session but not the edge’s cookie straight back with it', () =>
      Effect.gen(function* () {
        const { fetch: f } = yield* serving(required);
        yield* Effect.promise(async () => {
          // Signed in before the stage had the edge's cookie, or holding the session's alone.
          const session = `__plat_id=${await sign({}, 3600)}; __plat_rt=r0`;
          const back = await f(
            new Request('https://todo.example.com/__platform/auth/login?redirect=%2Fsearch%3Fq%3Da', {
              headers: { cookie: session },
            }),
          );
          expect(back.status).toBe(302);
          expect(back.headers.get('location')).toBe('/search?q=a');
          expect(
            await edgeValid(
              edgeCookie(back)!
                .split(';')[0]!
                .slice(SESSION_COOKIE.length + 1),
            ),
          ).toBe(true);
          expect(tokenCalls).toEqual([]);
          // Never off the host, and without a session it's managed login as before.
          const offHost = await f(
            new Request('https://todo.example.com/__platform/auth/login?redirect=//evil.example', {
              headers: { cookie: session },
            }),
          );
          expect(offHost.headers.get('location')).toBe('/');
          const signedOut = await f(
            new Request('https://todo.example.com/__platform/auth/login?redirect=/dash'),
          );
          expect(new URL(signedOut.headers.get('location')!).pathname).toBe('/oauth2/authorize');
          expect(edgeCookie(signedOut)).toBeUndefined();
          // Signing in again (`reauth`) always asks.
          const reauth = await f(
            new Request('https://todo.example.com/__platform/auth/reauth?redirect=/dash', {
              headers: { cookie: session },
            }),
          );
          expect(new URL(reauth.headers.get('location')!).searchParams.get('prompt')).toBe('login');
        });
      }),
    );

    it.live('names it without `__Host-` over plat dev’s http, which can’t keep one', () =>
      Effect.gen(function* () {
        const { fetch: f } = yield* serving(required, Option.getOrNull, 'http://todo.localhost:3000');
        yield* Effect.promise(async () => {
          const cb = await signIn(f, 'http://todo.localhost:3000');
          expect(edgeCookie(cb, SESSION_COOKIE)).toBeUndefined();
          expect(edgeCookie(cb, SESSION_COOKIE_LOCAL)).toMatch(/; HttpOnly; SameSite=Lax$/);
        });
      }),
    );
  });

  it.live('leaves the edge’s cookie off a stage that doesn’t require sign-in', () =>
    Effect.gen(function* () {
      const { fetch: f } = yield* serving(auth);
      yield* Effect.promise(async () => {
        const login = await f(new Request('https://todo.example.com/__platform/auth/login?redirect=/dash'));
        const state = new URL(login.headers.get('location')!).searchParams.get('state');
        nextIdToken = await sign({}, 3600);
        const cb = await f(
          new Request(`https://todo.example.com/__platform/auth/callback?code=the-code&state=${state}`, {
            headers: { cookie: cookieHeader(login) },
          }),
        );
        expect(cb.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
        // A session's sign-in goes through managed login as it always has.
        const again = await f(
          new Request('https://todo.example.com/__platform/auth/login?redirect=/dash', {
            headers: { cookie: cookieHeader(cb) },
          }),
        );
        expect(new URL(again.headers.get('location')!).pathname).toBe('/oauth2/authorize');
      });
    }),
  );

  it('builds login/logout paths', () => {
    expect(loginUrl('/a?b=1')).toBe('/__platform/auth/login?redirect=%2Fa%3Fb%3D1');
    expect(logoutUrl('//evil')).toBe('/__platform/auth/logout?redirect=%2F');
  });
});
