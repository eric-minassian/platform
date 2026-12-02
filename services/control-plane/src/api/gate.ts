import { Auth, Platform } from '@ericminassian/platform';
/**
 * The console's side of access to protected stages (core access.ts). The
 * router sends a viewer without access to `CONSOLE_ACCESS_PATH?to=<url>`,
 * which signs them in (GitHub for platform members, the shared user pool for
 * anyone else), checks the app's access, and sends them back to the stage's
 * `ACCESS_PATH` with a grant the router turns into its cookie.
 *
 * Plain pages served by the control plane, not the console's SPA: a viewer
 * here may have no console account. Who is let in is `canOpenStage`.
 */
import {
  ACCESS_GRANT_SECONDS,
  ACCESS_PATH,
  AUTH_COOKIES,
  CONSOLE_ACCESS_PATH,
  hostsOf,
  loginPath,
  parseStageHost,
  PROD_STAGE,
  reauthPath,
  signAccessGrant,
  stageProtected,
} from '@ericminassian/platform-core';
import { Clock, type Config, Context, Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { CONSOLE_COOKIE, Tokens } from '../auth.ts';
import { canOpenStage, memberFor } from '../authz.ts';
import { Settings } from '../config.ts';
import { Store } from '../store.ts';

/** Someone signed in to the shared user pool on the console's host, by their verified address. */
export class EndUsers extends Context.Service<
  EndUsers,
  { readonly email: Effect.Effect<Option.Option<string>, never, HttpServerRequest.HttpServerRequest> }
>()('@ericminassian/platform-control-plane/EndUsers') {
  /** The SDK's session (the control plane's `auth`): only a verified address counts. */
  static readonly layer: Layer.Layer<EndUsers, Config.ConfigError> = Layer.effect(
    EndUsers,
    Effect.gen(function* () {
      const auth = yield* Auth;
      return EndUsers.of({
        email: Effect.map(auth.currentUser, (user) =>
          Option.flatMap(user, (u) =>
            u.email && u.emailVerified ? Option.some(u.email.toLowerCase()) : Option.none(),
          ),
        ),
      });
    }),
  ).pipe(Layer.provide(Auth.layer.pipe(Layer.provide(Platform.infrastructure))));
}

/** The app and stage a URL the router sent belongs to; none for one this platform doesn't serve. */
export function stageOfUrl(
  raw: string | undefined,
  platform: { readonly domain: string; readonly hosts?: Parameters<typeof hostsOf>[0] },
): Option.Option<{ readonly url: URL; readonly app: string; readonly stage: string }> {
  let url: URL;
  try {
    url = new URL(raw ?? '');
  } catch {
    return Option.none();
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return Option.none();
  const own = parseStageHost(url.hostname, platform.domain);
  if (own) return Option.some({ url, ...own });
  const alias = platform.hosts?.[url.hostname];
  return alias && 'app' in alias ? Option.some({ url, app: alias.app, stage: PROD_STAGE }) : Option.none();
}

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A page in the look of the platform's sign-in pages (managed login's, the SDK's local one). */
export function gatePage(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="robots" content="noindex"><title>${escape(title)}</title>
<style>:root{color-scheme:light dark;--bg:light-dark(#fff,#0a0a0a);--fg:light-dark(#171717,#ededed);--muted:light-dark(#5f5f5f,#a1a1a1);--line:light-dark(#00000029,#ffffff2e);--ring:light-dark(#0068d6,#52a8ff)}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif}
main{display:grid;gap:1rem;width:min(24rem,100vw - 2rem)}
.host{margin:0 0 .5rem;font-size:.9375rem;color:var(--muted);overflow-wrap:anywhere}
h1{margin:0;font-size:1.5rem;line-height:1.2;letter-spacing:-.01em}p{margin:-.5rem 0 0;color:var(--muted)}
nav{display:grid;gap:.5rem;margin-top:.5rem}
a{color:inherit}
.button{display:block;font-weight:600;padding:.5rem;border-radius:6px;text-align:center;text-decoration:none;background:var(--fg);color:var(--bg)}
.button.quiet{background:transparent;color:var(--fg);border:1px solid var(--line)}
.button:focus-visible{outline:2px solid var(--ring);outline-offset:2px}
small{color:var(--muted);font-size:.8125rem}</style></head><body><main>
${body}</main></body></html>`;
}

const html = (body: string, status = 200) =>
  HttpServerResponse.text(body, {
    status,
    contentType: 'text/html; charset=utf-8',
    headers: { 'cache-control': 'no-store' },
  });

/** The query parameter `name` (the first, if repeated). */
const queryParam = (name: string) =>
  Effect.map(HttpServerRequest.ParsedSearchParams, (params) => {
    const value = params[name];
    return Array.isArray(value) ? value[0] : value;
  });

export const GateLive = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const settings = yield* Settings;
    const store = yield* Store;
    const tokens = yield* Tokens;
    const endUsers = yield* EndUsers;
    const { platform } = settings;

    /** The platform member signed in to the console, if any (still a member). */
    const member = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const cookie = request.cookies[CONSOLE_COOKIE];
      if (!cookie) return undefined;
      const login = yield* tokens.verify(cookie, 'console').pipe(Effect.option);
      return Option.isSome(login) ? (memberFor(platform, login.value) ?? undefined) : undefined;
    });

    const notServed = html(
      gatePage('Not found', `<h1>Nothing to open</h1><p>That address isn't one this platform serves.</p>`),
      400,
    );

    yield* router.add(
      'GET',
      CONSOLE_ACCESS_PATH,
      Effect.gen(function* () {
        const to = yield* queryParam('to');
        const target = stageOfUrl(to, platform);
        if (Option.isNone(target)) return notServed;
        const { url, app: name, stage } = target.value;
        const host = url.hostname;
        const [app, live] = yield* Effect.all([store.getApp(name), store.getStage(name, stage)], {
          concurrency: 'unbounded',
        });
        if (Option.isNone(app)) return notServed;
        const key = Option.getOrUndefined(live)?.route?.g;
        // Nothing to let them through: the stage is open (or on its way to being so).
        if (!key || !stageProtected(app.value.access?.protect, stage))
          return HttpServerResponse.redirect(url.toString(), { headers: { 'cache-control': 'no-store' } });

        const [who, email, org] = yield* Effect.all([member, endUsers.email, store.getOrg(app.value.org)], {
          concurrency: 'unbounded',
        });
        const identity = { member: who, email: Option.getOrUndefined(email) };
        if (canOpenStage(identity, app.value, Option.getOrUndefined(org))) {
          const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
          const grant = yield* Effect.promise(() => signAccessGrant(key, host, now + ACCESS_GRANT_SECONDS));
          const back = new URL(ACCESS_PATH, url.origin);
          back.searchParams.set('g', grant);
          back.searchParams.set('to', `${url.pathname}${url.search}`);
          return HttpServerResponse.redirect(back.toString(), { headers: { 'cache-control': 'no-store' } });
        }

        const here = `${CONSOLE_ACCESS_PATH}?to=${encodeURIComponent(url.toString())}`;
        const github = `/auth/github/login?redirect=${encodeURIComponent(here)}`;
        const what = stage === PROD_STAGE ? 'site' : `${stage} preview`;
        const head = `<div class="host">${escape(host)}</div>`;
        if (!identity.member && !identity.email) {
          return html(
            gatePage(
              `Sign in · ${host}`,
              `${head}<h1>Sign in to continue</h1><p>Only some people can open this ${escape(what)} of ${escape(name)}.</p>
<nav><a class="button" href="${escape(github)}">Continue with GitHub</a>
<a class="button quiet" href="${escape(loginPath(here))}">Continue with email</a></nav>
<small>GitHub is for platform members; everyone else signs in with their email address.</small>`,
            ),
          );
        }
        const as = [
          ...(identity.member ? [`${escape(identity.member.github)} on GitHub`] : []),
          ...(identity.email ? [escape(identity.email)] : []),
        ].join(' and ');
        const other = [
          ...(identity.member
            ? []
            : [`<a class="button quiet" href="${escape(github)}">Continue with GitHub</a>`]),
          `<a class="button quiet" href="${escape(reauthPath(here))}">${identity.email ? 'Use another email address' : 'Continue with email'}</a>`,
        ].join('\n');
        return html(
          gatePage(
            `No access · ${host}`,
            `${head}<h1>You don't have access</h1><p>Signed in as ${as}. Ask someone who works on ${escape(name)} to let you in.</p>
<nav>${other}
<a class="button quiet" href="${escape(`${CONSOLE_ACCESS_PATH}/signout?to=${encodeURIComponent(url.toString())}`)}">Sign out</a></nav>`,
          ),
          403,
        );
      }),
    );

    // The router's sign-out lands here: signed out of the console's GitHub and email sessions too.
    yield* router.add(
      'GET',
      `${CONSOLE_ACCESS_PATH}/signout`,
      Effect.gen(function* () {
        const target = stageOfUrl(yield* queryParam('to'), platform);
        const again = Option.match(target, {
          onNone: () => '',
          onSome: ({ url }) =>
            `<nav><a class="button quiet" href="${escape(`${CONSOLE_ACCESS_PATH}?to=${encodeURIComponent(url.toString())}`)}">Sign in again</a></nav>`,
        });
        const host = Option.match(target, { onNone: () => '', onSome: ({ url }) => url.hostname });
        return html(
          gatePage(
            'Signed out',
            `${host ? `<div class="host">${escape(host)}</div>` : ''}<h1>Signed out</h1><p>You're signed out of ${host ? escape(host) : 'the platform'}.</p>${again}`,
          ),
        ).pipe(
          HttpServerResponse.expireCookieUnsafe(CONSOLE_COOKIE, { path: '/' }),
          HttpServerResponse.expireCookieUnsafe(AUTH_COOKIES.id, { path: '/' }),
          HttpServerResponse.expireCookieUnsafe(AUTH_COOKIES.refresh, { path: '/' }),
        );
      }),
    );
  }),
);
