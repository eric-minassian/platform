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
 */
import { existsSync, readFileSync } from 'node:fs';
import { DEPLOYMENT_COOKIE, DEPLOYMENT_HEADER_ENV } from '@ericminassian/platform-core/constants';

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
 * `state` (a Playwright storage state, or the path of one) with a cookie that
 * pins the tests' requests to `baseURL` (default `BASE_URL`) to the deployment
 * CI just made. Without a pin (locally, or when the deploy waited for the
 * public route) it is `state` as given.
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
  const target = options.baseURL ?? env.BASE_URL;
  if (!pin || !target) return state;
  let base: StorageState = { cookies: [], origins: [] };
  if (typeof state === 'string') {
    if (!existsSync(state)) return state;
    base = JSON.parse(readFileSync(state, 'utf8')) as StorageState;
  } else if (state) {
    base = state;
  }
  const url = new URL(target);
  // `<deployment>.<expires>.…`: the browser drops the cookie when the router stops taking it.
  const expires = Number(pin.split('.')[1]);
  const cookie: StorageState['cookies'][number] = {
    name: DEPLOYMENT_COOKIE,
    value: pin,
    // No leading dot: the stage's host alone, not its subdomains.
    domain: url.hostname,
    path: '/',
    expires: Number.isFinite(expires) ? expires : -1,
    httpOnly: true,
    secure: url.protocol === 'https:',
    sameSite: 'Lax',
  };
  const others = base.cookies.filter(
    (c) => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path),
  );
  return { ...base, cookies: [...others, cookie] };
}
