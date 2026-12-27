/**
 * File stores (`storage` in `plat.config.ts`). Every stage's stores share the
 * platform's storage bucket:
 *
 * - a private store is `<app>/<stage>/<store>/` (`names.storagePrefix`);
 *   browsers reach its files only through presigned URLs;
 * - a public store is `_public/<app>/<stage>/<store>/`, which the edge serves
 *   at `/__platform/storage/<store>/<key>` on the app's own host. The router
 *   distribution may read `_public/*` and nothing else, so a routing mistake
 *   can't expose a private store. `_` can't start an app name, so no app's
 *   prefix collides with it.
 *
 * Isomorphic: the SDK, its browser client, the CLI and the engine share it.
 */

/** Where the edge serves public stores on every app host: `/__platform/storage/<store>/<key>`. */
export const STORAGE_PATH = '/__platform/storage/';

/** Top-level prefix of public stores in the storage bucket. */
export const PUBLIC_STORAGE_ROOT = '_public/';

/** Top-level prefix of the kept bodies of sent messages (`names.emailBodyKey`) in the storage bucket. */
export const EMAIL_BODY_ROOT = '_email/';

/**
 * Headers the edge adds to every public-store response (the router
 * distribution's response headers policy; `plat dev` sends the same), in
 * place of an app's (`web.headers`). `script-src 'none'` keeps an uploaded
 * HTML or SVG file from running script on the app's origin, where its
 * session cookie lives (`sandbox` would also stop PDFs from opening in
 * Chrome). HSTS is every response's (`DEFAULT_RESPONSE_HEADERS`).
 */
export const STORAGE_RESPONSE_HEADERS = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "script-src 'none'",
  'strict-transport-security': 'max-age=63072000',
} as const;

/**
 * The router's `x-platform-host` for a public store's file, in place of the
 * host. CloudFront's cache key is the rewritten URI plus that header, not the
 * behavior or origin, and an app's server could be asked for the same path
 * (`/<app>/<stage>/<store>/<key>`) on the app's host: with the host in both,
 * its response would be served for the file, and the file for that path. No
 * routed host has this value.
 */
export const STORAGE_CACHE_HOST = '__storage';

/** `Cache-Control` the edge adds to a public file that carries none: browsers revalidate it. */
export const STORAGE_DEFAULT_CACHE_CONTROL = 'no-cache';

/**
 * `plat dev` only: where its router relays browser requests for presigned
 * storage URLs to the AWS Emulator, with the presigned URL in `?to=`. The
 * emulator refuses a presigned request that carries an `Origin` header
 * (`InvalidAccessKeyId`), which every browser upload and every script's
 * download (`fetch`, as `Vault.openFile` does) sends and S3 accepts, and
 * browsers don't trust its certificate; the router forwards the request without
 * the header. The SDK returns relay URLs from `uploadUrl` and `downloadUrl` when
 * `DEV_STORAGE_RELAY_ENV` is set, which only `plat dev` does (`plat test` and
 * deployed stages get the presigned URL itself).
 */
export const DEV_STORAGE_PATH = '/__plat_dev/storage';
export const DEV_STORAGE_RELAY_ENV = 'PLATFORM_DEV_STORAGE_RELAY';

/** The most one upload URL takes: S3's limit for a single PUT (5 GiB). */
export const MAX_UPLOAD_BYTES = 5 * 1024 ** 3;

/**
 * Why `contentLength` can't bound an upload URL, or undefined when it can: a
 * whole number of bytes from 0 to `MAX_UPLOAD_BYTES`.
 */
export function uploadLengthError(contentLength: number): string | undefined {
  return Number.isSafeInteger(contentLength) && contentLength >= 0 && contentLength <= MAX_UPLOAD_BYTES
    ? undefined
    : `contentLength must be a whole number of bytes from 0 to ${MAX_UPLOAD_BYTES}, not ${contentLength}`;
}

/**
 * Whether the edge serves `key` (as it appears in a URL path, so still
 * percent-encoded): not empty, and without `.` or `..` segments. S3 decodes
 * the key once, so `%2e` counts as a dot and `%2f` as a slash. The router
 * inlines the same check (`router/decide.js`).
 */
export function isServableKey(key: string): boolean {
  if (!key) return false;
  return key
    .replace(/%2e/gi, '.')
    .replace(/%2f/gi, '/')
    .split('/')
    .every((part) => part !== '.' && part !== '..');
}

/**
 * The path the edge serves a public store's file at, with each key segment
 * percent-encoded: `storagePath('snapshots', 'fires/today 1.json')` →
 * `/__platform/storage/snapshots/fires/today%201.json`.
 */
export function storagePath(store: string, key: string): string {
  const k = key.replace(/^\/+/, '');
  const path = k.split('/').map(encodeURIComponent).join('/');
  if (!isServableKey(path)) throw new Error(`Storage key "${key}" can't be served from the edge`);
  return `${STORAGE_PATH}${store}/${path}`;
}

/** Content types by file extension: static files, and store files put without one. */
const CONTENT_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8',
  map: 'application/json; charset=utf-8',
  json: 'application/json; charset=utf-8',
  geojson: 'application/geo+json',
  ndjson: 'application/x-ndjson',
  webmanifest: 'application/manifest+json',
  txt: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  pdf: 'application/pdf',
  zip: 'application/zip',
  gz: 'application/gzip',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
};

/** The content type for a file name (or key), `application/octet-stream` when the extension is unknown. */
export function contentTypeFor(path: string): string {
  const file = path.slice(path.lastIndexOf('/') + 1);
  const dot = file.lastIndexOf('.');
  return (
    (dot === -1 ? undefined : CONTENT_TYPES[file.slice(dot + 1).toLowerCase()]) ?? 'application/octet-stream'
  );
}

/**
 * What the SDK and the console write on each file as S3 user metadata: what wrote it (`objectWriter`
 * of a map node's id, `uses.ts`, or of `CONSOLE_WRITER`), and its deployment. A file a browser put
 * through a signed URL has neither. S3 answers every read of a file with its metadata: the edge
 * takes these off a public store's answers (`OBJECT_META_HEADERS`), and neither says who a person is.
 */
export const OBJECT_WRITER_META = 'plat-by';
export const OBJECT_REV_META = 'plat-rev';
/** The headers S3 answers with for them. */
export const OBJECT_META_HEADERS = [OBJECT_WRITER_META, OBJECT_REV_META].map((name) => `x-amz-meta-${name}`);

/** What wrote a file someone uploaded in the console, whose activity says who. */
export const CONSOLE_WRITER = 'console';

/** Characters `objectWriter` keeps: S3 refuses a file whose metadata is over 2 KB in all. */
const OBJECT_WRITER_MAX = 512;

/** What wrote a file as its metadata holds it, which takes ASCII: the start of a very long name. */
export function objectWriter(writer: string): string {
  let encoded = '';
  // By character, so none is cut in the middle of its bytes. Half of one, which has no bytes to
  // encode, becomes the replacement character. Not `toWellFormed`: apps check this file with ES2023.
  for (const character of writer.replace(/\p{Surrogate}/gu, '\ufffd')) {
    const next = encodeURIComponent(character);
    if (encoded.length + next.length > OBJECT_WRITER_MAX) break;
    encoded += next;
  }
  return encoded;
}
