/**
 * Response headers (`web.headers` in `plat.config.ts`): what every response on
 * an app's hosts carries, as the edge, the not-found origin, the SDK's server
 * wrapper and `plat dev`'s router apply them.
 *
 * Every app gets `DEFAULT_RESPONSE_HEADERS`; a header the app sets replaces
 * its default. A `Content-Security-Policy` keeps the platform's own parts
 * working: `mergeCsp` adds the exact URLs they need (the analytics agent's
 * scripts, its beacons, realtime, the session, public stores, presigned
 * storage URLs, the sign-in redirects) to the directive that governs each,
 * only where the policy restricts it and doesn't already allow them; never
 * `'self'`, which would let any same-origin file run or load.
 *
 * Isomorphic: core's schema, the engine, the SDK and the CLI share it.
 */
import type { Bindings } from './bindings.ts';

/**
 * What every response gets unless the app or its server says otherwise. The
 * router distribution's response headers policy adds these (`override:
 * false`, so a server's own copy wins) to every response, errors and the
 * router's own answers included; the edge's viewer-response function then
 * puts the app's headers in place of these where they differ.
 *
 * `frame-ancestors 'self'`: nothing frames app pages today but the apps
 * themselves (the console's session replays rebuild a page in a frame of its
 * own, from the recording), so other sites can't put one in a frame to trick
 * a click.
 */
export const DEFAULT_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'strict-transport-security': 'max-age=63072000',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'content-security-policy': "frame-ancestors 'self'",
};

/** The response headers an app sets, by lowercase name, in the order it gave them. */
export type ResponseHeaders = Readonly<Record<string, string>>;

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * Headers no app sets for every response: they describe the connection
 * (hop-by-hop), one response (its body, caching, location, cookies), or are
 * ones CloudFront keeps from functions (disallowed or read-only, which fail
 * the response with a 502).
 */
const REFUSED = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'expect',
  'host',
  'via',
  'warning',
  'client-cert',
  'client-cert-chain',
  'x-cache',
  'x-forwarded-proto',
  'x-real-ip',
  'set-cookie',
  'content-length',
  'content-type',
  'content-encoding',
  'content-range',
  'content-location',
  'cache-control',
  'expires',
  'etag',
  'last-modified',
  'age',
  'date',
  'location',
  'retry-after',
  'vary',
  'accept-ranges',
  'server',
]);
/** Prefixes of CloudFront's, S3's and the platform's own headers. */
const REFUSED_PREFIXES = ['x-amz-', 'x-amzn-', 'x-edge-', 'x-accel-', 'cloudfront-', 'x-platform-'];

/** A header value's longest; `MAX_RESPONSE_HEADER_BYTES` bounds them together. */
export const MAX_RESPONSE_HEADER_VALUE = 4_096;
/**
 * Names and values together, before the platform's CSP sources: the edge
 * reads them from the route store in 1 KB pieces on every response, and
 * CloudFront bounds a response's headers.
 */
export const MAX_RESPONSE_HEADER_BYTES = 6_000;

/** Why `name` can't be in `web.headers`, or undefined when it can. */
export function responseHeaderNameError(name: string): string | undefined {
  if (!TOKEN.test(name)) return 'is not a header name';
  const lower = name.toLowerCase();
  if (REFUSED.has(lower) || REFUSED_PREFIXES.some((p) => lower.startsWith(p)))
    return "can't be set for every response: it describes the connection or one response, or the platform or CloudFront sets it";
  return undefined;
}

/** Why `value` can't be a header value, or undefined when it can. */
export function responseHeaderValueError(value: string): string | undefined {
  if (!value.trim()) return 'must not be empty';
  if (value !== value.trim()) return 'must not start or end with whitespace';
  if (!/^[\x20-\x7e\t]*$/.test(value)) return 'must be printable ASCII on one line';
  if (value.length > MAX_RESPONSE_HEADER_VALUE)
    return `must be at most ${MAX_RESPONSE_HEADER_VALUE} characters`;
  return undefined;
}

/** Lowercase names, first spelling of a name winning (validation refuses repeats). */
export function normalizeResponseHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): ResponseHeaders {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (!(lower in out)) out[lower] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Content-Security-Policy

/** A policy as directives: name (lowercase) and its sources, in order. */
type Policy = Array<{ name: string; sources: string[] }>;

function parsePolicy(text: string): Policy {
  return text
    .split(';')
    .map((d) => d.trim().split(/\s+/).filter(Boolean))
    .filter((tokens) => tokens.length > 0)
    .map(([name, ...sources]) => ({ name: name!.toLowerCase(), sources }));
}

const printPolicy = (p: Policy) => p.map((d) => [d.name, ...d.sources].join(' ')).join('; ');

/** A header value's policies: a comma separates them (each is enforced). */
const policiesOf = (value: string) =>
  value
    .split(',')
    .map(parsePolicy)
    .filter((p) => p.length > 0);

/** The kinds of request the platform's parts make from an app's pages. */
type Fetch = 'script' | 'connect' | 'img' | 'media' | 'form';

/**
 * The directive each kind falls back through (CSP Level 3), and the one to
 * create when only `default-src` governs it, so that adding a source never
 * opens the others `default-src` covers.
 */
const FALLBACK: Record<Fetch, { chain: readonly string[]; own: string }> = {
  script: { chain: ['script-src-elem', 'script-src', 'default-src'], own: 'script-src' },
  connect: { chain: ['connect-src', 'default-src'], own: 'connect-src' },
  img: { chain: ['img-src', 'default-src'], own: 'img-src' },
  media: { chain: ['media-src', 'default-src'], own: 'media-src' },
  // `form-action` doesn't fall back to `default-src`.
  form: { chain: ['form-action'], own: 'form-action' },
};

/**
 * In a CSP in `web.headers`, the origin presigned storage URLs point at,
 * which an app can't name (the bucket's name holds the account id). The
 * platform puts it in `connect-src`, `img-src` and `media-src` itself; this
 * asks for it anywhere else, e.g. `frame-src 'self' platform-storage:` to show
 * stored PDFs in a frame. A browser reading it unreplaced matches nothing.
 */
export const STORAGE_CSP_SOURCE = 'platform-storage:';

/** Under each origin, the platform's own paths a page asks: beacons, realtime, the session, public stores. */
export const PLATFORM_PATH = '/__platform/';
const PUBLIC_FILES_PATH = '/__platform/storage/';
const REALTIME_SOCKET_PATH = '/__platform/realtime';

/**
 * What the platform's parts on a stage's pages need of its CSP
 * (`headerNeeds`). Every source it adds names an exact path on the page's
 * origins, never `'self'`: an app whose policy keeps same-origin scripts out
 * (a hash-only `script-src`) keeps them out, a public store's uploaded file
 * included.
 */
export interface HeaderNeeds {
  /** The origins the stage's pages are served at: its own host's, and for prod its `hosts` aliases'. */
  readonly origins: readonly string[];
  /** The scripts the platform adds to pages, by path: the analytics agent, and its replay recorder. */
  readonly scripts: readonly string[];
  /** Requests to `PLATFORM_PATH`: beacons and replay frames, realtime's config and token, the session, public stores' files. */
  readonly connect: boolean;
  /** Realtime's WebSocket, at `REALTIME_SOCKET_PATH` on each origin. */
  readonly socket: boolean;
  /** Public stores' files as images and media. */
  readonly media: boolean;
  /** The origin presigned upload and download URLs point at. */
  readonly storage?: string | undefined;
  /** The hosted sign-in's origin: sign-in and sign-out leave through it, from a form too. */
  readonly login?: string | undefined;
}

/**
 * What a stage's pages need of a CSP, from its bindings: the engine works a
 * deployment's set out from the bindings it gives the stage, for every
 * origin the stage serves (`origins`), and the SDK's server wrapper from the
 * same bindings, for the origin a request came to. The default origin is
 * the bindings' URL's. `storageOrigin` replaces the S3 origin (`plat dev`,
 * whose presigned URLs name the emulator).
 */
export function headerNeeds(
  b: Pick<Bindings, 'analytics' | 'realtime' | 'auth' | 'storage' | 'region' | 'url'>,
  opts: { readonly origins?: readonly string[]; readonly storageOrigin?: string } = {},
): HeaderNeeds {
  const publicStores = (b.storage?.public?.length ?? 0) > 0;
  return {
    origins: opts.origins ?? [new URL(b.url).origin],
    scripts: b.analytics ? [b.analytics.agent, ...(b.analytics.recorder ? [b.analytics.recorder] : [])] : [],
    connect: b.analytics !== undefined || b.realtime !== undefined || b.auth !== undefined || publicStores,
    socket: b.realtime !== undefined,
    media: publicStores,
    ...(b.storage
      ? { storage: opts.storageOrigin ?? `https://${b.storage.bucket}.s3.${b.region}.amazonaws.com` }
      : {}),
    ...(b.auth?.mode === 'cognito' ? { login: new URL(b.auth.loginUrl).origin } : {}),
  };
}

/** `wss:` for an `https:` origin, `ws:` for `http:` (`plat dev`). */
const socketOrigin = (origin: string) => origin.replace(/^http/, 'ws');

const needed = (needs: HeaderNeeds): Array<[Fetch, string]> => {
  const out: Array<[Fetch, string]> = [];
  for (const o of needs.origins) {
    for (const path of needs.scripts) out.push(['script', `${o}${path}`]);
    // The socket first: CSP Level 3 lets an https: source match wss:, which not every browser has
    // done for long, so the platform names it itself.
    if (needs.socket) out.push(['connect', `${socketOrigin(o)}${REALTIME_SOCKET_PATH}`]);
    if (needs.connect) out.push(['connect', `${o}${PLATFORM_PATH}`]);
    if (needs.media) out.push(['img', `${o}${PUBLIC_FILES_PATH}`], ['media', `${o}${PUBLIC_FILES_PATH}`]);
  }
  if (needs.storage) for (const f of ['connect', 'img', 'media'] as const) out.push([f, needs.storage]);
  if (needs.login) out.push(['form', needs.login]);
  return out;
};

/** `https://a.example.com/x` as a source expression's parts; undefined for a keyword or scheme. */
function hostSource(source: string): { scheme: string; host: string; path: string } | undefined {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/]+)(\/.*)?$/i.exec(source);
  return m ? { scheme: m[1]!.toLowerCase(), host: m[2]!.toLowerCase(), path: m[3] ?? '' } : undefined;
}

/** Whether the source expression `source` matches the URL `url` (CSP Level 3, short of ports' defaults). */
function matches(source: string, url: string, origins: readonly string[]): boolean {
  const s = source.toLowerCase();
  const u = hostSource(url)!;
  if (s === '*') return true;
  // 'self' is the page's origin: one of the stage's, where each of its URLs is (or its ws: twin).
  if (s === "'self'") return origins.some((o) => hostSource(o)!.host === u.host);
  if (/^[a-z][a-z0-9+.-]*:$/.test(s))
    return (
      s === `${u.scheme}:` || (s === 'https:' && u.scheme === 'wss') || (s === 'http:' && u.scheme === 'ws')
    );
  const src = hostSource(s);
  if (!src) return false;
  const schemeOk =
    src.scheme === u.scheme ||
    (src.scheme === 'https' && u.scheme === 'wss') ||
    (src.scheme === 'http' && u.scheme === 'ws');
  const hostOk = src.host.startsWith('*.') ? u.host.endsWith(src.host.slice(1)) : src.host === u.host;
  const pathOk =
    !src.path ||
    src.path === '/' ||
    (src.path.endsWith('/') ? u.path.startsWith(src.path) : u.path === src.path);
  return schemeOk && hostOk && pathOk;
}

/** Whether `sources` already let `url` in. */
const allows = (sources: readonly string[], url: string, origins: readonly string[]) =>
  sources.some((s) => matches(s, url, origins));

/**
 * One policy with the platform's sources added: for each kind of request the
 * platform makes, the directive that governs it (its own, else the one it
 * falls back to, copied into its own) gets the exact URL unless it already
 * allows it. A kind no directive governs is unrestricted and left alone.
 * `STORAGE_CSP_SOURCE` becomes the storage origin wherever the app wrote it.
 */
function mergePolicy(policy: Policy, needs: HeaderNeeds): Policy {
  const out = policy.map((d) => ({
    name: d.name,
    sources: d.sources.flatMap((s) =>
      s.toLowerCase() === STORAGE_CSP_SOURCE ? (needs.storage ? [needs.storage] : []) : [s],
    ),
  }));
  // Only a directive's first occurrence counts.
  const find = (name: string) => out.find((d) => d.name === name);
  for (const [fetch, source] of needed(needs)) {
    const { chain, own } = FALLBACK[fetch];
    const governing = chain.map(find).find((d) => d !== undefined);
    if (!governing || allows(governing.sources, source, needs.origins)) continue;
    const target =
      governing.name === 'default-src' ? { name: own, sources: [...governing.sources] } : governing;
    if (target !== governing) out.push(target);
    target.sources = [...target.sources.filter((s) => s.toLowerCase() !== "'none'"), source];
  }
  return out;
}

/**
 * The app's `Content-Security-Policy` (or `-Report-Only`) with the platform's
 * sources merged in (`mergePolicy`), and, for an enforced one without
 * `frame-ancestors`, the default `frame-ancestors 'self'`. Each of a header's
 * comma-separated policies is merged on its own: they are all enforced.
 */
export function mergeCsp(
  value: string,
  needs: HeaderNeeds,
  opts: { readonly enforced?: boolean } = {},
): string {
  const policies = policiesOf(value).map((p) => mergePolicy(p, needs));
  if ((opts.enforced ?? true) && !policies.some((p) => p.some((d) => d.name === 'frame-ancestors')))
    policies[0]?.push({ name: 'frame-ancestors', sources: ["'self'"] });
  return policies.map(printPolicy).join(', ');
}

/**
 * What's wrong with a CSP in `web.headers`: a nonce (a fixed header sends
 * the same one on every response, which protects nothing); with analytics,
 * `'strict-dynamic'` where it governs scripts (it ignores the agent's URL the
 * platform adds, and static pages carry no nonce); `STORAGE_CSP_SOURCE`
 * without storage.
 */
export function cspIssues(
  value: string,
  opts: { readonly analytics: boolean; readonly storage?: boolean },
): string[] {
  const issues: string[] = [];
  const policies = policiesOf(value);
  const names = (source: RegExp) =>
    policies.some((p) => p.some((d) => d.sources.some((s) => source.test(s))));
  if (!opts.storage && names(/^platform-storage:$/i))
    issues.push(`${STORAGE_CSP_SOURCE} names the storage bucket's origin, and the app declares no storage`);
  if (names(/^'nonce-/i))
    issues.push(
      "a nonce in web.headers is the same on every response, so it protects nothing: set a CSP with a fresh nonce from the server instead (the platform's agent tag carries it)",
    );
  if (opts.analytics) {
    const governs = (p: Policy) =>
      FALLBACK.script.chain.map((n) => p.find((d) => d.name === n)).find((d) => d !== undefined);
    if (policies.some((p) => governs(p)?.sources.some((s) => s.toLowerCase() === "'strict-dynamic'")))
      issues.push(
        "'strict-dynamic' ignores the analytics agent's URL, which the platform adds for its tag, and a static page's tag carries no nonce",
      );
  }
  return issues;
}

// ---------------------------------------------------------------------------
// The resolved set

/**
 * Every header a stage's responses get: the defaults, then the app's (a
 * CSP merged with what the platform needs). Lowercase names.
 */
export function resolveResponseHeaders(
  appHeaders: Readonly<Record<string, string>> | undefined,
  needs: HeaderNeeds,
): Record<string, string> {
  const app = normalizeResponseHeaders(appHeaders);
  const out: Record<string, string> = { ...DEFAULT_RESPONSE_HEADERS };
  for (const [name, value] of Object.entries(app)) {
    out[name] =
      name === 'content-security-policy'
        ? mergeCsp(value, needs)
        : name === 'content-security-policy-report-only'
          ? mergeCsp(value, needs, { enforced: false })
          : value;
  }
  return out;
}

/**
 * The headers that differ from `DEFAULT_RESPONSE_HEADERS`: what the edge's
 * viewer-response function, the not-found origin and the SDK apply on top of
 * the response headers policy's defaults. Empty for an app without
 * `web.headers`.
 */
export function edgeResponseHeaders(
  appHeaders: Readonly<Record<string, string>> | undefined,
  needs: HeaderNeeds,
): Record<string, string> {
  if (!appHeaders || Object.keys(appHeaders).length === 0) return {};
  const all = resolveResponseHeaders(appHeaders, needs);
  return Object.fromEntries(Object.entries(all).filter(([n, v]) => DEFAULT_RESPONSE_HEADERS[n] !== v));
}

// ---------------------------------------------------------------------------
// In the route store

/** A route-store value is at most 1 KB; a piece of a header set stays under it. */
export const HEADER_CHUNK_BYTES = 1_000;
/** More than `MAX_RESPONSE_HEADER_BYTES` and the platform's sources need. */
export const MAX_HEADER_CHUNKS = 8;

/** Between a host and a piece's number in `headersKvsKey`: no host has it. */
export const HEADERS_KEY_INFIX = '#h';

/** The route-store key of a stage's header set's `i`th piece: next to its route record, by its host. */
export function headersKvsKey(host: string, i: number): string {
  return `${host}${HEADERS_KEY_INFIX}${i}`;
}

/**
 * A header set as route-store values: its JSON in pieces of at most
 * `HEADER_CHUNK_BYTES` (names and values are ASCII, so characters are
 * bytes), which the edge joins and parses. None for an empty set.
 */
export function encodeHeaderChunks(headers: Readonly<Record<string, string>>): string[] {
  if (Object.keys(headers).length === 0) return [];
  const json = JSON.stringify(headers);
  const chunks: string[] = [];
  for (let i = 0; i < json.length; i += HEADER_CHUNK_BYTES)
    chunks.push(json.slice(i, i + HEADER_CHUNK_BYTES));
  if (chunks.length > MAX_HEADER_CHUNKS)
    throw new Error(`response headers take ${json.length} bytes, more than the edge reads`);
  return chunks;
}

/**
 * A route record's `hs`: a fingerprint of the header set its `h` pieces hold
 * (FNV-1a, base 36). It only has to tell one deployment's set from another's,
 * so `pinnable` sees a deploy that changes the set but not its piece count.
 */
export function headerSetFingerprint(chunks: readonly string[]): string {
  let hash = 0x811c9dc5;
  for (const chunk of chunks)
    for (let i = 0; i < chunk.length; i++) hash = Math.imul(hash ^ chunk.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}

/**
 * Where the not-found origin reads a deployment's headers for its 404 page,
 * under the deployment's prefix in the sites bucket: a path under
 * `/__platform/`, which the router never serves as a file.
 */
export const HEADERS_FILE = '__platform/headers.json';

/**
 * `headers` applied to a response's, keeping any the response already has
 * unless it's the response headers policy's default (which the edge sees
 * already added).
 */
export function applyResponseHeaders(
  response: Headers,
  headers: Readonly<Record<string, string>>,
  opts: { readonly replaceDefaults?: boolean } = {},
): void {
  for (const [name, value] of Object.entries(headers)) {
    const current = response.get(name);
    if (current === null || (opts.replaceDefaults && current === DEFAULT_RESPONSE_HEADERS[name]))
      response.set(name, value);
  }
}
