import {
  ACCOUNT_ROUTES_OFF_BODY,
  APP_CONFIG_FILE,
  AUTH_COOKIES,
  AUTH_ROUTES,
  type AuthBindings,
  authScopes,
  type Bindings,
  loginPath,
  type NativeAuthConfig,
  type PlatformUser,
  safeRedirect,
  UNAUTHORIZED_BODY,
} from '@ericminassian/platform-core';
import { getBindings } from '../bindings.ts';
import { currentContext } from '../context.ts';
import { log } from '../telemetry.ts';
import { accountRoute, cognitoAccountRoutes, handleAccountRoute, type SessionCookies } from './account.ts';
import { clearCookie, parseCookies, serializeCookie } from './cookies.ts';
import { challengeFor, createVerifier, decodeFlow, encodeFlow, type FlowState, randomState } from './pkce.ts';
import {
  errorName,
  exchangeCode,
  isExpiredError,
  isRefreshRefused,
  localAnswerCode,
  localSignIn,
  refreshTokens,
  type Tokens,
  verifyToken,
} from './tokens.ts';

const SESSION_MAX_AGE = 30 * 24 * 3600;
const FLOW_MAX_AGE = 600;

function authBindings(): AuthBindings {
  const a = getBindings().auth;
  if (!a) throw new Error(`Auth is not enabled for this app. Add \`auth: true\` to ${APP_CONFIG_FILE}.`);
  return a;
}

function secure(b: Bindings): boolean {
  return b.url.startsWith('https:');
}

export function sessionCookies(b: Bindings, tokens: Tokens): string[] {
  const opts = { maxAge: SESSION_MAX_AGE, secure: secure(b) };
  const out = [serializeCookie(AUTH_COOKIES.id, tokens.idToken, opts)];
  if (tokens.refreshToken) out.push(serializeCookie(AUTH_COOKIES.refresh, tokens.refreshToken, opts));
  return out;
}

export function clearSessionCookies(b: Bindings): string[] {
  return [
    clearCookie(AUTH_COOKIES.id, { secure: secure(b) }),
    clearCookie(AUTH_COOKIES.refresh, { secure: secure(b) }),
  ];
}

function bearer(request: Request): string | undefined {
  const h = request.headers.get('authorization');
  const m = h ? /^Bearer\s+(.+)$/i.exec(h) : null;
  return m?.[1];
}

async function resolveUser(request: Request): Promise<PlatformUser | null> {
  const ctx = currentContext();
  if (ctx && ctx.user !== undefined) return ctx.user;
  const b = getBindings();
  const a = authBindings();
  const cookies = parseCookies(request.headers.get('cookie'));
  const idToken = cookies[AUTH_COOKIES.id] ?? bearer(request);
  const refresh = cookies[AUTH_COOKIES.refresh];
  let user: PlatformUser | null = null;
  let expired = !idToken;
  if (idToken) {
    try {
      user = await verifyToken(a, idToken);
    } catch (e) {
      expired = isExpiredError(e);
      if (!expired) log.debug('auth: rejected session token', { reason: (e as Error).message });
    }
  }
  if (!user && expired && refresh) {
    try {
      const tokens = await refreshTokens(a, refresh);
      user = await verifyToken(a, tokens.idToken);
      ctx?.cookies.push(...sessionCookies(b, tokens));
    } catch (e) {
      // Signed out for this request either way; the session is over only if its token is no good.
      if (isRefreshRefused(e)) {
        log.debug('auth: refresh refused', { reason: (e as Error).message });
        ctx?.cookies.push(...clearSessionCookies(b));
      } else log.warn('auth: refresh failed, keeping the session', { reason: (e as Error).message });
    }
  }
  if (ctx) ctx.user = user;
  return user;
}

export function unauthorized(): Response {
  return Response.json(UNAUTHORIZED_BODY, { status: 401, headers: { 'cache-control': 'no-store' } });
}

/** The signed-in user for this request (session cookie or bearer ID token), or null. */
export const getUser = (request: Request): Promise<PlatformUser | null> => resolveUser(request);

/**
 * `auth.required`: redirect signed-out browsers to sign-in and 401 everything
 * else. Returns a Response to short-circuit, or null to continue.
 */
export async function authGate(request: Request): Promise<Response | null> {
  const a = getBindings().auth;
  if (!a?.required) return null;
  if (await resolveUser(request)) return null;
  const url = new URL(request.url);
  const wantsHtml = request.method === 'GET' && (request.headers.get('accept') ?? '').includes('text/html');
  if (wantsHtml) return redirect(loginPath(url.pathname + url.search));
  return unauthorized();
}

function redirect(location: string, cookies: string[] = [], status = 302): Response {
  const headers = new Headers({ location, 'cache-control': 'no-store' });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(null, { status, headers });
}

// ---------------------------------------------------------------- /__platform/auth/*

/** Every auth route's path starts with it. */
const AUTH_PREFIX = '/__platform/auth/';

/**
 * Answers the auth routes in place of the stage's (`Platform.layerMemory`
 * sets it, for unit tests). Returns null for paths it doesn't answer.
 */
export type AuthRoutesOverride = (request: Request) => Promise<Response | null>;

let override: AuthRoutesOverride | undefined;

/**
 * Answer the auth routes with `routes` instead of the stage's; `undefined`
 * restores them, if `owner` (when given) is what answers them still.
 */
export function setAuthRoutes(routes: AuthRoutesOverride | undefined, owner?: AuthRoutesOverride): void {
  if (routes === undefined && owner !== undefined && override !== owner) return;
  override = routes;
}

const notFound = (message: string) =>
  Response.json(
    { error: { code: 'not_found', message } },
    { status: 404, headers: { 'cache-control': 'no-store' } },
  );

/** The cookies a route sets, into the response (`finalize` appends the context's). */
function sessionCookieWriter(b: Bindings): SessionCookies {
  return {
    set: (tokens) => void currentContext()?.cookies.push(...sessionCookies(b, tokens)),
    clear: () => void currentContext()?.cookies.push(...clearSessionCookies(b)),
  };
}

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

/** Handles the auth routes; returns null for other paths. */
export async function handleAuthRoute(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(AUTH_PREFIX)) return null;
  if (override) return override(request);
  const account = accountRoute(url.pathname);
  const route = account ? undefined : PAGE_ROUTES.find((p) => p === url.pathname);
  if (!route && !account) return null;
  const b = getBindings();
  const a = b.auth;
  const accountRoutesOff = () =>
    Response.json(ACCOUNT_ROUTES_OFF_BODY, { status: 404, headers: { 'cache-control': 'no-store' } });
  if (!a)
    return account || route === AUTH_ROUTES.addPasskey ? accountRoutesOff() : notFound('Auth is not enabled');

  if (route === AUTH_ROUTES.me) {
    const user = await resolveUser(request);
    return user ? Response.json(user, { headers: { 'cache-control': 'no-store' } }) : unauthorized();
  }
  if (route === AUTH_ROUTES.logout) {
    const back = safeRedirect(url.searchParams.get('redirect'));
    if (a.mode === 'local') return redirect(back, clearSessionCookies(b));
    const target = new URL(`${a.loginUrl.replace(/\/$/, '')}/logout`);
    target.searchParams.set('client_id', a.clientId);
    target.searchParams.set('logout_uri', `${b.url}/`);
    return redirect(target.toString(), clearSessionCookies(b));
  }
  if (route === AUTH_ROUTES.config) return nativeConfig(a);
  if (account || route === AUTH_ROUTES.addPasskey) {
    if (!a.account) return accountRoutesOff();
    if (account) return handleAccountRoute(request, account, cognitoAccountRoutes(a, sessionCookieWriter(b)));
  }
  if (!route) return null;
  if (a.mode === 'local') return localRoute(request, b, a, route);

  const back = safeRedirect(url.searchParams.get('redirect'));
  if (route === AUTH_ROUTES.login) return authorize(b, a, '/oauth2/authorize', back);
  // Managed login asks for the password (or passkey) even with a session of its own.
  if (route === AUTH_ROUTES.reauth) return authorize(b, a, '/oauth2/authorize', back, { prompt: 'login' });
  // Managed login's page takes /oauth2/authorize's parameters and comes back through the callback,
  // which signs in again first when the page refuses the session (`callback`).
  if (route === AUTH_ROUTES.addPasskey) return authorize(b, a, '/passkeys/add', back, {}, 'passkey');
  return callback(request, b, a);
}

/**
 * A round trip through managed login: PKCE and state in the flow cookie,
 * back at the callback, which sets the session and goes to `back`.
 */
function authorize(
  b: Bindings,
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

async function callback(request: Request, b: Bindings, a: AuthBindings): Promise<Response> {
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
  const tokens = await exchangeCode(a, code, flow.v, callbackUrl);
  const session = sessionCookies(b, tokens);
  if (flow.k === 'passkey-sign-in')
    return authorize(b, a, '/passkeys/add', flow.r, {}, 'passkey-again', session);
  return redirect(flow.r, [...session, clearFlow]);
}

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

async function localRoute(request: Request, b: Bindings, a: AuthBindings, route: string): Promise<Response> {
  const url = new URL(request.url);
  if (route === AUTH_ROUTES.login && request.method === 'POST') {
    // The login page's form posts application/x-www-form-urlencoded.
    const form = new URLSearchParams(await request.text());
    const email = (form.get('email') ?? '').trim().toLowerCase();
    const name = (form.get('name') ?? '').trim();
    const back = safeRedirect(form.get('redirect') ?? '/');
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) return html(loginPage(b, { back }, 'Enter an email address.'), 400);
    const session = form.get('session');
    if (session) {
      const code = (form.get('code') ?? '').trim();
      try {
        const tokens = await localAnswerCode(a, email, session, code);
        return redirect(back, sessionCookies(b, tokens), 303);
      } catch (e) {
        // A wrong (or already used) code can be tried again in the same sign-in; an expired one starts over.
        if (errorName(e) === 'NotAuthorizedException')
          return html(loginPage(b, { back }, 'That sign-in expired. Sign in again.'), 400);
        return html(
          loginPage(b, { back, email, session }, "That code didn't match. Enter the current code."),
          400,
        );
      }
    }
    const signedIn = await localSignIn(a, email, name || undefined);
    if ('challenge' in signedIn) return html(loginPage(b, { back, email, session: signedIn.session }));
    return redirect(back, sessionCookies(b, signedIn.tokens), 303);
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
}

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
function loginPage(b: Bindings, step: LoginStep, error?: string): string {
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
function passkeysUnavailablePage(b: Bindings, back: string): string {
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
