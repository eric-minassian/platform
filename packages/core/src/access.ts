/**
 * Access to an app's stages: which ones only some people may open
 * (`AppAccess` in api.ts), and how the edge lets them in.
 *
 * A protected stage's route record carries its access key (`RouteRecord.g`).
 * The router admits a request with a valid `ACCESS_COOKIE` signed with that
 * key (or a valid deployment pin, which only a deploy's caller holds), and
 * answers `HEALTH_PATH` for anyone. A page load without one goes to the
 * console's `CONSOLE_ACCESS_PATH`, which signs the viewer in (GitHub for
 * platform members, the shared user pool for everyone else), checks the
 * app's policy, and sends them back to `ACCESS_PATH` on the app's host with
 * a grant: a short-lived signature the router turns into the cookie. A new
 * key (a changed policy, someone leaving the app's org) ends every cookie
 * signed with the old one.
 *
 * An `auth.required` app's route carries a second key, its edge session key
 * (`RouteRecord.u`), and the router serves the stage's pages and server only
 * to browsers with a `SESSION_COOKIE` signed with it: the app's own server
 * sets that with the session it signs in, so signed-out visitors go to the
 * app's sign-in from the edge, and no request without a session reaches the
 * server. Its other files stay anyone's: anyone may make an account on the
 * shared pool, and browsers fetch some files (a manifest) without cookies.
 */
import { base64url } from './base64url.ts';
import { PROD_STAGE } from './constants.ts';
import { sdkAtLeast, stageSecret } from './web-compute.ts';

/** Which of an app's stages only some people may open: none, every stage but prod, or all of them. */
export const ACCESS_PROTECT = ['none', 'previews', 'all'] as const;
export type AccessProtect = (typeof ACCESS_PROTECT)[number];

/** Whether `protect` closes `stage` to everyone but those allowed. */
export function stageProtected(protect: AccessProtect | undefined, stage: string): boolean {
  return protect === 'all' || (protect === 'previews' && stage !== PROD_STAGE);
}

/**
 * An address or `@domain` in an access list: lowercase, one `@`, a dot in
 * the domain. `@example.com` admits every verified address at that domain
 * (not its subdomains).
 */
export const ACCESS_EMAIL_PATTERN = /^[^\s@A-Z]*@[^\s@A-Z]+\.[^\s@A-Z]+$/;

/** Whether `email` (a verified address) is on `list`, itself or by its domain. */
export function emailAllowed(list: ReadonlyArray<string>, email: string): boolean {
  const address = email.toLowerCase();
  const domain = address.slice(address.lastIndexOf('@'));
  return list.some((entry) => entry === address || (entry.startsWith('@') && entry === domain));
}

/** The router's own path on every protected host: it turns a grant into the cookie. */
export const ACCESS_PATH = '/__platform/access';
/** The router clears the cookie here, then sends the viewer to the console's sign-out. */
export const ACCESS_SIGNOUT_PATH = '/__platform/access/signout';
/** How long a grant is good for: the redirect from the console to the app's host. */
export const ACCESS_GRANT_SECONDS = 120;
/** How long the cookie lasts. A new key ends it sooner. */
export const ACCESS_COOKIE_SECONDS = 7 * 24 * 3600;
/**
 * How long an access token lasts by default and at most (`plat access token`): the cookie, minted
 * for a script that can't sign in at the console. The router honors any unexpired cookie; a new
 * key (`plat access rotate`, a changed policy) ends tokens with every other cookie.
 */
export const ACCESS_TOKEN_SECONDS = 3600;
export const ACCESS_TOKEN_MAX_SECONDS = 30 * 24 * 3600;
/** The console's page that signs a viewer in and grants access: `?to=<the URL they asked for>`. */
export const CONSOLE_ACCESS_PATH = '/access';

/** A new access key for a stage's route (`RouteRecord.g`). */
export function newAccessKey(): string {
  return base64url(globalThis.crypto.getRandomValues(new Uint8Array(24)));
}

/** An unpadded base64url HMAC-SHA256 of `body` under `key`, as the router computes it. */
export async function accessSignature(key: string, body: string): Promise<string> {
  const encoder = new TextEncoder();
  const hmac = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return base64url(new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', hmac, encoder.encode(body))));
}

/**
 * A grant for `host` until `expires` (Unix seconds): `<expires>.<signature>`
 * of `g.<host>.<expires>` under the stage's key. The router checks it at
 * `ACCESS_PATH` and sets `ACCESS_COOKIE`.
 */
export async function signAccessGrant(key: string, host: string, expires: number): Promise<string> {
  const exp = Math.floor(expires);
  return `${exp}.${await accessSignature(key, `g.${host}.${exp}`)}`;
}

/**
 * The cookie the router sets: `<expires>.<signature>` of `c.<expires>` under
 * the stage's key. Signed by the router for browsers, and by the control
 * plane for access tokens.
 */
export async function signAccessCookie(key: string, expires: number): Promise<string> {
  const exp = Math.floor(expires);
  return `${exp}.${await accessSignature(key, `c.${exp}`)}`;
}

/**
 * The first `@ericminassian/platform` whose server sets `SESSION_COOKIE`. The
 * engine gives an `auth.required` stage's route its edge session key only for
 * a build with it: the router would send an older build's users to sign in,
 * and its sign-in back to the gate, again and again.
 */
export const EDGE_SESSION_MIN_SDK = '0.13.0';

/** Whether a build with SDK `sdk` sets the session cookie an `auth.required` stage's edge checks. */
export function supportsEdgeSession(sdk: string | undefined): boolean {
  return sdkAtLeast(sdk, EDGE_SESSION_MIN_SDK);
}

const EDGE_SESSION_INFO = 'platform:edge-session:v1';

/**
 * The key an `auth.required` stage's `SESSION_COOKIE` is signed with
 * (`RouteRecord.u`), derived from its stage key: the engine writes it into the
 * route, and the stage's server signs with it.
 */
export function edgeSessionKey(stageKey: string): Promise<string> {
  return stageSecret(stageKey, EDGE_SESSION_INFO);
}

/**
 * The session cookie's value: `<expires>.<signature>` of `s.<expires>` under
 * the stage's edge session key, as the access cookie is under its access key.
 */
export async function signSessionCookie(key: string, expires: number): Promise<string> {
  const exp = Math.floor(expires);
  return `${exp}.${await accessSignature(key, `s.${exp}`)}`;
}
