import {
  ACCOUNT_ROUTES_OFF_BODY,
  APP_CONFIG_FILE,
  AUTH_COOKIES,
  AUTH_ROUTES,
  AUTH_SESSION_SECONDS,
  type AuthBindings,
  authScopes,
  type Bindings as StageBindings,
  edgeSessionKey,
  loginPath,
  type NativeAuthConfig,
  type PlatformUser,
  SESSION_COOKIE,
  SESSION_COOKIE_LOCAL,
  safeRedirect,
  signSessionCookie,
  UNAUTHORIZED_BODY,
} from '@ericminassian/platform-core';
import { Clock, Context, Effect, Layer } from 'effect';
import { Bindings } from '../bindings.ts';
import { AwsClients } from '../clients.ts';
import { RequestContext } from '../context.ts';
import { accountRoute, cognitoAccountRoutes, handleAccountRoute, type SessionCookies } from './account.ts';
import { clearCookie, parseCookies, serializeCookie } from './cookies.ts';
import { challengeFor, createVerifier, decodeFlow, encodeFlow, type FlowState, randomState } from './pkce.ts';
import {
  type Cognito,
  failureReason,
  isRefreshRefused,
  makeTokens,
  type StageTokens,
  type Tokens,
} from './tokens.ts';

const FLOW_MAX_AGE = 600;

function secure(b: StageBindings): boolean {
  return b.url.startsWith('https:');
}

export function sessionCookies(b: StageBindings, tokens: Tokens): string[] {
  const opts = { maxAge: AUTH_SESSION_SECONDS, secure: secure(b) };
  const out = [serializeCookie(AUTH_COOKIES.id, tokens.idToken, opts)];
  if (tokens.refreshToken) out.push(serializeCookie(AUTH_COOKIES.refresh, tokens.refreshToken, opts));
  return out;
}

export function clearSessionCookies(b: StageBindings): string[] {
  return [
    clearCookie(AUTH_COOKIES.id, { secure: secure(b) }),
    clearCookie(AUTH_COOKIES.refresh, { secure: secure(b) }),
  ];
}

/** The edge's session cookie on this stage: `__Host-` over https, which `plat dev`'s http can't keep. */
function edgeCookieName(b: StageBindings): string {
  return secure(b) ? SESSION_COOKIE : SESSION_COOKIE_LOCAL;
}

/**
 * The cookies a session is set and cleared with: its tokens', and on an
 * `auth.required` stage the edge's (`edge`), which the edge serves the
 * stage's pages and server for (core access.ts). It lasts as the session's
 * do, and each refresh sets it again with them.
 */
interface SessionCookieSet {
  /** The edge checks sessions on this stage: `edge` is a cookie, not nothing. */
  readonly gated: boolean;
  readonly set: (tokens: Tokens) => Effect.Effect<string[]>;
  readonly edge: Effect.Effect<string[]>;
  readonly clear: readonly string[];
}

function sessionCookieSet(b: StageBindings, edgeKey: string | undefined): SessionCookieSet {
  const edge: Effect.Effect<string[]> =
    edgeKey === undefined
      ? Effect.succeed([])
      : Effect.gen(function* () {
          const expires = Math.floor((yield* Clock.currentTimeMillis) / 1000) + AUTH_SESSION_SECONDS;
          const value = yield* Effect.promise(() => signSessionCookie(edgeKey, expires));
          return [
            serializeCookie(edgeCookieName(b), value, { maxAge: AUTH_SESSION_SECONDS, secure: secure(b) }),
          ];
        });
  return {
    gated: edgeKey !== undefined,
    set: (tokens) => Effect.map(edge, (cookie) => [...sessionCookies(b, tokens), ...cookie]),
    edge,
    clear: [
      ...clearSessionCookies(b),
      ...(edgeKey === undefined ? [] : [clearCookie(edgeCookieName(b), { secure: secure(b) })]),
    ],
  };
}

function bearer(request: Request): string | undefined {
  const h = request.headers.get('authorization');
  const m = h ? /^Bearer\s+(.+)$/i.exec(h) : null;
  return m?.[1];
}

export function unauthorized(): Response {
  return Response.json(UNAUTHORIZED_BODY, { status: 401, headers: { 'cache-control': 'no-store' } });
}

function redirect(location: string, cookies: ReadonlyArray<string> = [], status = 302): Response {
  const headers = new Headers({ location, 'cache-control': 'no-store' });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(null, { status, headers });
}

/** Set-Cookie values for the request's response (the server wrapper appends them). */
const setCookies = (cookies: ReadonlyArray<string>): Effect.Effect<void> =>
  Effect.map(RequestContext, (ctx) => void ctx?.cookies.push(...cookies));

/**
 * Sessions: who a request is signed in as, the `auth.required` gate, and the
 * `/__platform/auth/*` routes (sign-in, sign-out, the account routes). The
 * server wrapper answers its routes, and `Auth` reads its users; a request's
 * user is looked up once and kept on the request.
 */
export class AuthSessions extends Context.Service<
  AuthSessions,
  {
    /** The signed-in user for this request (session cookie or bearer ID token), or null. Refreshes an expired session. */
    user(request: Request): Effect.Effect<PlatformUser | null>;
    /**
     * `auth.required`: redirect signed-out browsers to sign-in and 401
     * everything else. A Response short-circuits; undefined continues.
     */
    gate(request: Request): Effect.Effect<Response | undefined>;
    /** The auth routes; undefined for other paths. */
    route(request: Request): Effect.Effect<Response | undefined>;
  }
>()('@ericminassian/platform/AuthSessions') {
  /** The stage's user pool (the emulator's under `plat dev`), through its bindings. */
  static readonly layer: Layer.Layer<AuthSessions, never, Bindings | AwsClients> = Layer.effect(
    AuthSessions,
    Effect.gen(function* () {
      const b = yield* Bindings;
      const clients = yield* AwsClients;
      const cognito: Cognito = Effect.all([
        clients.cognito,
        Effect.promise(() => import('@aws-sdk/client-cognito-identity-provider')),
      ]);
      const tokens = b.auth ? makeTokens(b.auth, cognito) : undefined;
      // Read while the server starts; a request that needs the keys joins or retries it.
      if (tokens) yield* Effect.forkDetach(tokens.prefetch);
      // `auth.required`: the edge checks the session cookie with the key the engine derived for
      // the route from the same stage key.
      const stageKey = b.auth?.required ? b.stageKey : undefined;
      const edgeKey = stageKey ? yield* Effect.promise(() => edgeSessionKey(stageKey)) : undefined;
      return AuthSessions.of(sessions(b, tokens, cognito, sessionCookieSet(b, edgeKey)));
    }),
  );
}

/** Where `AuthSessions` answers from: the stage's user pool. */
function sessions(
  b: StageBindings,
  tokens: StageTokens | undefined,
  cognito: Cognito,
  cookieSet: SessionCookieSet,
): AuthSessions['Service'] {
  const cookieWriter: SessionCookies = {
    set: (t) => Effect.flatMap(cookieSet.set(t), setCookies),
    clear: setCookies(cookieSet.clear),
  };

  const resolve = Effect.fnUntraced(function* (request: Request, t: StageTokens) {
    const cookies = parseCookies(request.headers.get('cookie'));
    const idToken = cookies[AUTH_COOKIES.id] ?? bearer(request);
    const refresh = cookies[AUTH_COOKIES.refresh];
    let user: PlatformUser | null = null;
    let expired = !idToken;
    if (idToken) {
      const verified = yield* Effect.result(t.verify(idToken));
      if (verified._tag === 'Success') user = verified.success;
      else {
        expired = verified.failure.expired;
        if (!expired)
          yield* Effect.logDebug('auth: rejected session token').pipe(
            Effect.annotateLogs({ reason: verified.failure.reason }),
          );
      }
    }
    if (!user && expired && refresh) {
      user = yield* t.refresh(refresh).pipe(
        Effect.flatMap((fresh) => Effect.tap(t.verify(fresh.idToken), () => cookieWriter.set(fresh))),
        // Signed out for this request either way; the session is over only if its token is no good.
        Effect.catchTag('TokenRejected', (e) =>
          Effect.as(
            Effect.logWarning('auth: refresh failed, keeping the session').pipe(
              Effect.annotateLogs({ reason: e.reason }),
            ),
            null,
          ),
        ),
        Effect.catchTags({
          TokenEndpointError: (e) => refreshFailed(e),
          AwsError: (e) => refreshFailed(e),
        }),
      );
    }
    return user;
  });

  const refreshFailed = (e: Parameters<typeof isRefreshRefused>[0]) =>
    isRefreshRefused(e)
      ? Effect.logDebug('auth: refresh refused').pipe(
          Effect.annotateLogs({ reason: failureReason(e) }),
          Effect.andThen(cookieWriter.clear),
          Effect.as(null),
        )
      : Effect.logWarning('auth: refresh failed, keeping the session').pipe(
          Effect.annotateLogs({ reason: failureReason(e) }),
          Effect.as(null),
        );

  const user = (request: Request): Effect.Effect<PlatformUser | null> =>
    Effect.gen(function* () {
      const ctx = yield* RequestContext;
      if (ctx && ctx.user !== undefined) return ctx.user;
      if (!b.auth || !tokens)
        return yield* Effect.die(
          new Error(`Auth is not enabled for this app. Add \`auth: true\` to ${APP_CONFIG_FILE}.`),
        );
      const found = yield* resolve(request, tokens);
      if (ctx) ctx.user = found;
      return found;
    });

  const gate = (request: Request): Effect.Effect<Response | undefined> =>
    Effect.gen(function* () {
      if (!b.auth?.required) return undefined;
      if (yield* user(request)) return undefined;
      const url = new URL(request.url);
      const wantsHtml =
        request.method === 'GET' && (request.headers.get('accept') ?? '').includes('text/html');
      return wantsHtml ? redirect(loginPath(url.pathname + url.search)) : unauthorized();
    });

  const route = (request: Request): Effect.Effect<Response | undefined> =>
    Effect.gen(function* () {
      const url = new URL(request.url);
      if (!url.pathname.startsWith(AUTH_PREFIX)) return undefined;
      const account = accountRoute(url.pathname);
      const pageRoute = account ? undefined : PAGE_ROUTES.find((p) => p === url.pathname);
      if (!pageRoute && !account) return undefined;
      const a = b.auth;
      const accountRoutesOff = () =>
        Response.json(ACCOUNT_ROUTES_OFF_BODY, { status: 404, headers: { 'cache-control': 'no-store' } });
      if (!a || !tokens)
        return account || pageRoute === AUTH_ROUTES.addPasskey
          ? accountRoutesOff()
          : notFound('Auth is not enabled');

      if (pageRoute === AUTH_ROUTES.me) {
        const u = yield* user(request);
        return u ? Response.json(u, { headers: { 'cache-control': 'no-store' } }) : unauthorized();
      }
      if (pageRoute === AUTH_ROUTES.logout) {
        const back = safeRedirect(url.searchParams.get('redirect'));
        if (a.mode === 'local') return redirect(back, cookieSet.clear);
        const target = new URL(`${a.loginUrl.replace(/\/$/, '')}/logout`);
        target.searchParams.set('client_id', a.clientId);
        target.searchParams.set('logout_uri', `${b.url}/`);
        return redirect(target.toString(), cookieSet.clear);
      }
      if (pageRoute === AUTH_ROUTES.config) return nativeConfig(a);
      if (account || pageRoute === AUTH_ROUTES.addPasskey) {
        if (!a.account) return accountRoutesOff();
        if (account)
          return yield* handleAccountRoute(
            request,
            account,
            cognitoAccountRoutes(a, tokens, cognito, cookieWriter),
          );
      }
      if (!pageRoute) return undefined;
      // On an `auth.required` stage the edge sends here every page load it can't see a session
      // for: one signed in before the stage had the edge's cookie, or holding only the session's
      // (a browser test's). A session that holds gets the cookie it lacks and goes straight back.
      if (
        pageRoute === AUTH_ROUTES.login &&
        request.method === 'GET' &&
        cookieSet.gated &&
        (yield* user(request))
      )
        return redirect(safeRedirect(url.searchParams.get('redirect')), yield* cookieSet.edge);
      if (a.mode === 'local') return yield* localRoute(request, b, tokens, pageRoute, cookieSet);

      const back = safeRedirect(url.searchParams.get('redirect'));
      if (pageRoute === AUTH_ROUTES.login) return authorize(b, a, '/oauth2/authorize', back);
      // Managed login asks for the password (or passkey) even with a session of its own.
      if (pageRoute === AUTH_ROUTES.reauth)
        return authorize(b, a, '/oauth2/authorize', back, { prompt: 'login' });
      // Managed login's page takes /oauth2/authorize's parameters and comes back through the callback,
      // which signs in again first when the page refuses the session (`callback`).
      if (pageRoute === AUTH_ROUTES.addPasskey) return authorize(b, a, '/passkeys/add', back, {}, 'passkey');
      return yield* callback(request, b, a, tokens, cookieSet);
    });

  return { user, gate, route };
}

// ---------------------------------------------------------------- /__platform/auth/*

/** Every auth route's path starts with it. */
export const AUTH_PREFIX = '/__platform/auth/';

const notFound = (message: string) =>
  Response.json(
    { error: { code: 'not_found', message } },
    { status: 404, headers: { 'cache-control': 'no-store' } },
  );

/** The auth routes that aren't account routes (`accountRoute`). */
const PAGE_ROUTES = [
  AUTH_ROUTES.login,
  AUTH_ROUTES.callback,
  AUTH_ROUTES.logout,
  AUTH_ROUTES.me,
  AUTH_ROUTES.config,
  AUTH_ROUTES.reauth,
  AUTH_ROUTES.addPasskey,
] as const;

/**
 * A round trip through managed login: PKCE and state in the flow cookie,
 * back at the callback, which sets the session and goes to `back`.
 */
function authorize(
  b: StageBindings,
  a: AuthBindings,
  path: '/oauth2/authorize' | '/passkeys/add',
  back: string,
  extra: Record<string, string> = {},
  kind?: FlowState['k'],
  cookies: readonly string[] = [],
): Response {
  const verifier = createVerifier();
  const state = randomState();
  const flow = encodeFlow({ v: verifier, s: state, r: back, ...(kind ? { k: kind } : {}) });
  const target = new URL(`${a.loginUrl.replace(/\/$/, '')}${path}`);
  target.search = new URLSearchParams({
    client_id: a.clientId,
    response_type: 'code',
    scope: authScopes(a.account === true).join(' '),
    redirect_uri: `${b.url}${AUTH_ROUTES.callback}`,
    state,
    code_challenge: challengeFor(verifier),
    code_challenge_method: 'S256',
    ...extra,
  }).toString();
  return redirect(target.toString(), [
    ...cookies,
    serializeCookie(AUTH_COOKIES.flow, flow, {
      maxAge: FLOW_MAX_AGE,
      secure: secure(b),
      path: '/__platform/auth',
    }),
  ]);
}

const callback = Effect.fnUntraced(function* (
  request: Request,
  b: StageBindings,
  a: AuthBindings,
  tokens: StageTokens,
  cookies: SessionCookieSet,
) {
  const url = new URL(request.url);
  const flow = decodeFlow(parseCookies(request.headers.get('cookie'))[AUTH_COOKIES.flow]);
  const code = url.searchParams.get('code');
  const clearFlow = clearCookie(AUTH_COOKIES.flow, { secure: secure(b), path: '/__platform/auth' });
  if (url.searchParams.get('error')) {
    return redirect(flow?.r ?? '/', [clearFlow]);
  }
  if (flow?.k === 'passkey' || flow?.k === 'passkey-again') {
    // Managed login's passkey page comes back with `result`: `success`, none for "Not now", or an
    // error. The pool's apps share one managed login session, which this app's sign-in reuses
    // without asking: one started on another app's client comes back at once with
    // `application_error` or `invalid_session`, as does none. The first time, sign in again on
    // this app's client, then try once more.
    const result = url.searchParams.get('result');
    if (flow.k === 'passkey' && result !== null && result !== 'success')
      return authorize(b, a, '/oauth2/authorize', flow.r, { prompt: 'login' }, 'passkey-sign-in');
    // Otherwise without a code (or with one this flow can't vouch for): the session stays as it
    // was, and the app's page reads the new list.
    if (!code || url.searchParams.get('state') !== flow.s) return redirect(flow.r, [clearFlow]);
  }
  if (!flow || !code || url.searchParams.get('state') !== flow.s) {
    return new Response('Sign-in expired or was tampered with. Please try again.', {
      status: 400,
      headers: { 'set-cookie': clearFlow, 'cache-control': 'no-store' },
    });
  }
  const callbackUrl = `${b.url}${AUTH_ROUTES.callback}`;
  const exchanged = yield* tokens
    .exchangeCode(code, flow.v, callbackUrl)
    .pipe(Effect.catchTag('TokenEndpointError', (e) => Effect.die(new Error(e.message))));
  const session = yield* cookies.set(exchanged);
  if (flow.k === 'passkey-sign-in')
    return authorize(b, a, '/passkeys/add', flow.r, {}, 'passkey-again', session);
  return redirect(flow.r, [...session, clearFlow]);
});

/** What a native app signs in with (RFC 8252): public, and the same for every caller. */
function nativeConfig(a: AuthBindings): Response {
  if (a.mode === 'local')
    return Response.json(
      {
        error: {
          code: 'not_available',
          message: 'plat dev has no managed login, so native sign-in needs a deployed stage (a preview).',
        },
      },
      { status: 501, headers: { 'cache-control': 'no-store' } },
    );
  const login = a.loginUrl.replace(/\/$/, '');
  const body: NativeAuthConfig = {
    issuer: a.issuer,
    authorizationEndpoint: `${login}/oauth2/authorize`,
    tokenEndpoint: `${login}/oauth2/token`,
    endSessionEndpoint: `${login}/logout`,
    revocationEndpoint: `${login}/oauth2/revoke`,
    clientId: a.clientId,
    scopes: authScopes(a.account === true),
    redirectUris: a.native ?? [],
  };
  // Short: a deploy can change the callbacks and scopes.
  return Response.json(body, { headers: { 'cache-control': 'public, max-age=300' } });
}

const localRoute = Effect.fnUntraced(function* (
  request: Request,
  b: StageBindings,
  tokens: StageTokens,
  route: string,
  cookies: SessionCookieSet,
) {
  const url = new URL(request.url);
  if (route === AUTH_ROUTES.login && request.method === 'POST') {
    // The login page's form posts application/x-www-form-urlencoded.
    const form = new URLSearchParams(yield* Effect.promise(() => request.text()));
    const email = (form.get('email') ?? '').trim().toLowerCase();
    const name = (form.get('name') ?? '').trim();
    const back = safeRedirect(form.get('redirect') ?? '/');
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) return html(loginPage(b, { back }, 'Enter an email address.'), 400);
    const session = form.get('session');
    if (session) {
      const code = (form.get('code') ?? '').trim();
      return yield* tokens.localAnswerCode(email, session, code).pipe(
        Effect.flatMap((t) => Effect.map(cookies.set(t), (set) => redirect(back, set, 303))),
        // A wrong (or already used) code can be tried again in the same sign-in; an expired one starts over.
        Effect.catchTag('AwsError', (e) =>
          Effect.succeed(
            e.code === 'NotAuthorizedException'
              ? html(loginPage(b, { back }, 'That sign-in expired. Sign in again.'), 400)
              : html(
                  loginPage(b, { back, email, session }, "That code didn't match. Enter the current code."),
                  400,
                ),
          ),
        ),
      );
    }
    const signedIn = yield* tokens.localSignIn(email, name || undefined);
    if ('challenge' in signedIn) return html(loginPage(b, { back, email, session: signedIn.session }));
    return redirect(back, yield* cookies.set(signedIn.tokens), 303);
  }
  if (route === AUTH_ROUTES.login)
    return html(loginPage(b, { back: safeRedirect(url.searchParams.get('redirect')) }));
  // Signing in on the local page again gives a fresh `auth_time`.
  if (route === AUTH_ROUTES.reauth)
    return redirect(loginPath(safeRedirect(url.searchParams.get('redirect'))));
  if (route === AUTH_ROUTES.addPasskey)
    return html(passkeysUnavailablePage(b, safeRedirect(url.searchParams.get('redirect'))), 501);
  // No hosted UI locally; callback is never used.
  return redirect('/');
});

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The local sign-in page's state: a first step, or the authenticator code of a sign-in under way. */
interface LoginStep {
  back: string;
  email?: string;
  /** Cognito's session for the code step. */
  session?: string;
}

/**
 * `plat dev`'s stand-in for managed login, in the same style (the engine's
 * `login-branding.ts`): the app's name over a form without a card, the
 * console's greys, and the device's light or dark mode. A user with an
 * authenticator app on is asked for its code next, as managed login does.
 */
function loginPage(b: StageBindings, step: LoginStep, error?: string): string {
  const app = escapeHtml(b.app);
  const fields = step.session
    ? `<h1>Enter your code</h1><p>Two-step sign-in is on for ${escapeHtml(step.email ?? '')}: enter the code from the authenticator app.</p>
${error ? `<p class="err" role="alert">${escapeHtml(error)}</p>` : ''}
<label>Code<input name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required autofocus></label>
<input type="hidden" name="email" value="${escapeHtml(step.email ?? '')}">
<input type="hidden" name="session" value="${escapeHtml(step.session)}">`
    : `<h1>Sign in</h1><p>Local development: any email works. Users live in the AWS Emulator.</p>
${error ? `<p class="err" role="alert">${escapeHtml(error)}</p>` : ''}
<label>Email address<input name="email" type="email" placeholder="you@example.com" required autofocus></label>
<label>Name (optional)<input name="name"></label>`;
  return page(
    `Sign in · ${app} (local)`,
    `<form method="post" action="${AUTH_ROUTES.login}">
<div class="app">${app}</div>${fields}
<input type="hidden" name="redirect" value="${escapeHtml(step.back)}">
<button type="submit">${step.session ? 'Continue' : 'Sign in'}</button></form>`,
  );
}

/** `plat dev`'s answer to adding a passkey: managed login holds passkeys, and the emulator has none. */
function passkeysUnavailablePage(b: StageBindings, back: string): string {
  const app = escapeHtml(b.app);
  return page(
    `Passkeys · ${app} (local)`,
    `<form><div class="app">${app}</div><h1>Passkeys aren't available locally</h1>
<p>Passkeys are added through managed login, which plat dev doesn't have. Deploy a preview to add one.</p>
<a class="button" href="${escapeHtml(back)}">Back</a></form>`,
  );
}

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><title>${title}</title>
<style>:root{color-scheme:light dark;--bg:light-dark(#fff,#0a0a0a);--fg:light-dark(#171717,#ededed);--muted:light-dark(#5f5f5f,#a1a1a1);--input:light-dark(#00000029,#ffffff2e);--ring:light-dark(#0068d6,#52a8ff);--bad:light-dark(#cd2b31,#ff6166)}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
form{display:grid;gap:1rem;width:min(22rem,100vw - 2rem)}
.app{margin:0 0 1rem;text-align:center;font-size:2.25rem;font-weight:600;letter-spacing:-.02em;line-height:1.2}
h1{margin:0;font-size:1.5rem;line-height:1.2}p{margin:-.5rem 0 0;color:var(--muted)}.err{margin:0;color:var(--bad)}
label{display:grid;gap:.25rem;font-weight:600;font-size:.9375rem}
input{font:inherit;font-weight:400;padding:.375rem .75rem;border:1px solid var(--input);border-radius:6px;background:var(--bg);color:inherit}
input:focus{outline:2px solid var(--ring);outline-offset:-2px}
button,.button{font:inherit;font-weight:600;padding:.375rem;border:0;border-radius:6px;background:var(--fg);color:var(--bg);cursor:pointer;text-align:center;text-decoration:none}</style></head><body>
${body}</body></html>`;
}
