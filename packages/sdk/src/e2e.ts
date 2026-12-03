/**
 * For an app's Playwright config, which CI runs against the stage after
 * each deploy:
 *
 *   import { deploymentState } from '@ericminassian/platform/e2e';
 *   export default defineConfig({ use: { baseURL, storageState: deploymentState() } });
 *
 * and wherever a project sets a state of its own (a signed-in one a setup
 * project writes), that state through it:
 *
 *   { name: 'signed-in', use: { storageState: deploymentState('playwright/.auth/user.json') } }
 *
 * `plat deploy --pin` returns as soon as the new build is in place, before
 * its route reaches the edge, when the browser tests send its pin: a request
 * carrying it is served the new deployment at any edge. It goes as a cookie
 * on the stage's host, which the browser (and the `request` fixture) sends
 * there alone: no other origin a page calls sees it or has to allow it. `plat
 * deploy` sees that a config sends it by the calls above (every
 * `storageState` through `deploymentState()`); otherwise the deploy waits for
 * the public route to switch, as the tests would test whatever it serves.
 *
 * A protected stage (`plat access protect`) admits only requests with its
 * access cookie, or a pin; a deploy whose route changed more than its build
 * (a stage's first, a changed config) has no pin. CI leaves the stage's
 * access token in `PLATFORM_ACCESS_TOKEN` (`plat access token --export`),
 * which goes as that cookie the same way.
 */
import { existsSync, readFileSync } from 'node:fs';
import {
  ACCESS_COOKIE,
  ACCESS_TOKEN_ENV,
  DEPLOYMENT_COOKIE,
  DEPLOYMENT_HEADER_ENV,
} from '@ericminassian/platform-core/constants';

/** Playwright's `storageState` object. */
export interface StorageState {
  cookies: Array<{
    name: string;
    value: string;
    domain: string;
    path: string;
    expires: number;
    httpOnly: boolean;
    secure: boolean;
    sameSite: 'Strict' | 'Lax' | 'None';
  }>;
  origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }> }>;
}

/**
 * `state` (a Playwright storage state, or the path of one) with the cookies
 * CI left for `baseURL` (default `BASE_URL`): one that pins the tests'
 * requests to the deployment CI just made, and a protected stage's access
 * cookie. Without either (locally, or an open stage whose deploy waited for
 * the public route) it is `state` as given.
 *
 * Playwright loads the config again in each worker, and starts a project's
 * workers once the projects it depends on are done, so a state file a setup
 * project writes is read here after it's written. One that isn't there yet
 * is left as a path, for Playwright to read (and complain about) itself.
 */
export function deploymentState(
  state?: string | StorageState,
  options: { readonly baseURL?: string; readonly env?: Record<string, string | undefined> } = {},
): string | StorageState | undefined {
  const env = options.env ?? process.env;
  const pin = env[DEPLOYMENT_HEADER_ENV];
  const access = env[ACCESS_TOKEN_ENV];
  const target = options.baseURL ?? env.BASE_URL;
  if ((!pin && !access) || !target) return state;
  let base: StorageState = { cookies: [], origins: [] };
  if (typeof state === 'string') {
    if (!existsSync(state)) return state;
    base = JSON.parse(readFileSync(state, 'utf8')) as StorageState;
  } else if (state) {
    base = state;
  }
  const url = new URL(target);
  // Both are `<expires>…` in seconds, at the start of the access cookie and second in the pin
  // (`<deployment>.<expires>.…`): the browser drops each when the router stops taking it.
  const cookie = (name: string, value: string, expires: number): StorageState['cookies'][number] => ({
    name,
    value,
    // No leading dot: the stage's host alone, not its subdomains (which `__Host-` requires too).
    domain: url.hostname,
    path: '/',
    expires: Number.isFinite(expires) ? expires : -1,
    httpOnly: true,
    secure: url.protocol === 'https:',
    sameSite: 'Lax',
  });
  const added = [
    ...(pin ? [cookie(DEPLOYMENT_COOKIE, pin, Number(pin.split('.')[1]))] : []),
    ...(access ? [cookie(ACCESS_COOKIE, access, Number(access.split('.')[0]))] : []),
  ];
  const others = base.cookies.filter(
    (c) => !added.some((a) => c.name === a.name && c.domain === a.domain && c.path === a.path),
  );
  return { ...base, cookies: [...others, ...added] };
}
