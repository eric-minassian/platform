import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { connect, type Socket } from 'node:net';
import { join, normalize, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import {
  ANALYTICS_APP_HEADER,
  ANALYTICS_ORIGIN_HEADER,
  ANALYTICS_REPLAY_HEADER,
  ANALYTICS_STAGE_HEADER,
  APPSYNC_REALTIME_PATH,
  AUTH_ROUTES,
  BEACON_LIMITS,
  contentTypeFor,
  decide,
  type HealthResponse,
  type HeaderNeeds,
  HOST_HEADER,
  injectAgentTag,
  NOT_FOUND_FILE,
  PUBLIC_STORAGE_ROOT,
  type RealtimeClientConfig,
  type RealtimeEdgeEntry,
  type RealtimeSubscribe,
  type RouteRecord,
  resolveResponseHeaders,
  SESSION_COOKIE_LOCAL,
  STORAGE_DEFAULT_CACHE_CONTROL,
  STORAGE_RESPONSE_HEADERS,
  signSessionCookie,
  UNAUTHORIZED_BODY,
  VIEWER_ADDRESS_HEADER,
  VIEWER_AUTHORIZATION_HEADER,
} from '@ericminassian/platform-core';
import type { Ingest } from '@ericminassian/platform-engine/analytics';
import { isInboxPath, type LocalInbox } from './mail.ts';

/**
 * `plat dev`'s stand-in for the CloudFront router: the same `decide()` the
 * edge function runs, against a local route record. Server routes go to the
 * local web server; static routes go to the frontend dev server (original URL,
 * so it can do HMR and its own SPA fallback) or to files in `web.static`.
 */
export interface Target {
  host: string;
  port: number;
}

/**
 * The stage's realtime, as the edge serves it: the config browsers read at
 * `REALTIME_PATH`, and the emulator's realtime endpoint WebSockets go to.
 */
export interface LocalRealtime {
  config: RealtimeClientConfig;
  target: Target;
}

/** A public store's file as S3 answers the edge (`status` 304 has no body). */
export interface StoredFile {
  status: 200 | 206 | 304;
  body?: Readable;
  headers: {
    contentType?: string;
    cacheControl?: string;
    contentLength?: number;
    contentRange?: string;
    etag?: string;
    lastModified?: Date;
  };
}

/**
 * Reads a public store's file (its full key in the storage bucket) the way
 * the edge's request to S3 would, passing on `Range` and `If-None-Match`.
 * Undefined when there's no such file.
 */
export type PublicFiles = (
  key: string,
  conditions: { range?: string; ifNoneMatch?: string },
) => Promise<StoredFile | undefined>;

/**
 * Browser analytics as the edge serves it: the agent's files, the tag every
 * page gets, and the ingest beacons go to with its secret (what the edge
 * reads from the route store's `ANALYTICS_KVS_KEY` entry).
 */
export interface LocalAnalytics {
  /** The agent's and its recorder's code, by their key in the sites bucket (`agentSitesKey`). */
  files: Readonly<Record<string, string>>;
  /** The tag (`agentScriptTag`) HTML from the frontend dev server and `web.static` gets. */
  tag: string;
  ingest: Ingest;
  secret: string;
}

/**
 * The stage's response headers as the edge sends them (`resolveResponseHeaders`:
 * the defaults and `web.headers`), for every response the router answers but
 * public stores' (which keep theirs) and its own pages'. `webDev` leaves the
 * CSP out for the frontend dev server's pages, whose inline HMR scripts and
 * styles a deployed build doesn't have.
 */
export interface LocalHeaders {
  all: Readonly<Record<string, string>>;
  webDev: Readonly<Record<string, string>>;
}

const CSP_HEADERS = ['content-security-policy', 'content-security-policy-report-only'];

/** Directives that would move a page on `plat dev`'s plain-http origin to https, which nothing serves. */
const HTTPS_ONLY = /^\s*(upgrade-insecure-requests|block-all-mixed-content)\s*$/i;

export function localResponseHeaders(
  appHeaders: Readonly<Record<string, string>> | undefined,
  needs: HeaderNeeds,
): LocalHeaders {
  const all = resolveResponseHeaders(appHeaders, needs);
  for (const name of CSP_HEADERS)
    if (all[name])
      all[name] = all[name]
        .split(',')
        .map((p) =>
          p
            .split(';')
            .filter((d) => !HTTPS_ONLY.test(d))
            .join(';'),
        )
        .join(',');
  return { all, webDev: Object.fromEntries(Object.entries(all).filter(([n]) => !CSP_HEADERS.includes(n))) };
}

export interface LocalRouterState {
  record: RouteRecord;
  /** Present when the stage has `web`. */
  headers?: LocalHeaders;
  server?: Target;
  webDev?: Target;
  /** A frontend dev server is configured but not accepting connections yet. */
  webDevStarting?: boolean;
  staticDir?: string;
  realtime?: LocalRealtime;
  /** Present when the stage has public stores. */
  publicFiles?: PublicFiles;
  /** Present when the stage has analytics. */
  analytics?: LocalAnalytics;
}

export type LocalDecision =
  | { kind: 'server'; target: Target }
  /** `tag`: the analytics agent's, for HTML. */
  | { kind: 'webdev'; target: Target; tag?: string }
  /** `notFound`: the build's 404 page, served with status 404 when `path` isn't a file, as the edge does. */
  | { kind: 'file'; path: string; notFound?: string; tag?: string }
  | { kind: 'health'; body: HealthResponse }
  | { kind: 'realtime'; realtime: LocalRealtime }
  | { kind: 'storage'; key: string; files: PublicFiles }
  | { kind: 'agent'; code: string }
  | { kind: 'beacon'; analytics: LocalAnalytics }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'notfound' };

/** Pure routing decision, shared by the router and tests. */
export function localDecision(state: LocalRouterState, uri: string, method = 'GET'): LocalDecision {
  const pathname = uri.split('?')[0] ?? '/';
  const d = decide(state.record, pathname, method);
  if (d.t === 'notfound') return { kind: 'notfound' };
  if (d.t === 'agent') {
    const code = state.analytics?.files[d.key.slice(1)];
    return code === undefined ? { kind: 'notfound' } : { kind: 'agent', code };
  }
  if (d.t === 'beacon') {
    return state.analytics
      ? { kind: 'beacon', analytics: state.analytics }
      : { kind: 'unavailable', reason: 'analytics is not set up in the emulator' };
  }
  if (d.t === 'health') {
    const { app, stage, d: revision } = state.record;
    return { kind: 'health', body: { ok: true, app, stage, revision } };
  }
  if (d.t === 'realtime') {
    return state.realtime
      ? { kind: 'realtime', realtime: state.realtime }
      : { kind: 'unavailable', reason: 'realtime is not set up in the emulator' };
  }
  if (d.t === 'storage') {
    if (!state.publicFiles)
      return { kind: 'unavailable', reason: 'public stores are not set up in the emulator' };
    // The edge's origin path adds the public root; S3 decodes the key (and has no such key when it can't).
    const key = decodedOrUndefined(d.key.slice(1));
    return key === undefined
      ? { kind: 'notfound' }
      : { kind: 'storage', key: `${PUBLIC_STORAGE_ROOT}${key}`, files: state.publicFiles };
  }
  if (d.t === 'server') {
    return state.server
      ? { kind: 'server', target: state.server }
      : { kind: 'unavailable', reason: 'the web server is starting' };
  }
  const tag = state.analytics ? { tag: state.analytics.tag } : {};
  if (state.webDev) return { kind: 'webdev', target: state.webDev, ...tag };
  if (state.webDevStarting) return { kind: 'unavailable', reason: 'the frontend dev server is starting' };
  if (!state.staticDir)
    return { kind: 'unavailable', reason: 'no frontend: set web.static or web.dev in plat.config.ts' };
  const prefix = `/${state.record.s ?? ''}`;
  const rel = d.key.startsWith(prefix) ? d.key.slice(prefix.length) : d.key;
  const file = safeJoin(state.staticDir, decodeURIComponent(rel));
  return file
    ? { kind: 'file', path: file, notFound: join(state.staticDir, NOT_FOUND_FILE), ...tag }
    : { kind: 'notfound' };
}

/**
 * The edge's sign-in check on an `auth.required` stage (`RouteRecord.u`;
 * cloudfront-function.ts): `page` for a page load that goes to sign in,
 * `refuse` for anything else it answers with the platform's 401, undefined
 * for a request it lets through: one with the session cookie, a file other
 * than a page, a `/__platform/` path, or a server request with its own
 * `Authorization`.
 */
export async function signInNeeded(
  record: RouteRecord,
  req: { method: string; url: string; headers: Record<string, string | string[] | undefined> },
): Promise<'page' | 'refuse' | undefined> {
  if (!record.u) return undefined;
  const path = req.url.split('?')[0] ?? '/';
  const d = decide(record, path, req.method);
  const checked =
    d.t === 'server'
      ? !path.startsWith('/__platform/') && !req.headers.authorization
      : d.t === 'static' && d.key.endsWith('.html');
  if (!checked) return undefined;
  const value = cookieValue(req.headers.cookie, SESSION_COOKIE_LOCAL);
  const expires = Number(value?.split('.')[0]);
  if (value && expires > Date.now() / 1000 && value === (await signSessionCookie(record.u, expires)))
    return undefined;
  const accept = String(req.headers.accept ?? '');
  const navigate = req.headers['sec-fetch-mode'] === 'navigate' || accept.includes('text/html');
  return req.method === 'GET' && navigate ? 'page' : 'refuse';
}

function cookieValue(header: string | string[] | undefined, name: string): string | undefined {
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** A cookie header without `name`, as the edge takes its own cookies off before an origin sees them. */
function withoutCookie(header: string | string[] | undefined, name: string): string | undefined {
  const kept = String(header ?? '')
    .split(';')
    .filter((part) => part.trim() && part.slice(0, part.indexOf('=')).trim() !== name);
  return kept.length ? kept.map((p) => p.trim()).join('; ') : undefined;
}

function decodedOrUndefined(path: string): string | undefined {
  try {
    return decodeURIComponent(path);
  } catch {
    return undefined;
  }
}

/** Local route record for an app (mirrors what the engine writes to the KVS). */
export function localRouteRecord(opts: {
  app: string;
  stage: string;
  deploymentId: string;
  hasServer: boolean;
  hasStatic: boolean;
  serverRoutes: readonly string[];
  spa: boolean;
  realtime?: { namespace: string; subscribe: RealtimeSubscribe };
  publicStores?: readonly string[];
  /** The stage's analytics: the share of sessions it records. */
  analytics?: { replay: number };
  /** `auth.required`: the stage's edge session key (core access.ts `edgeSessionKey`). */
  sessionKey?: string;
}): RouteRecord {
  return {
    v: 1,
    app: opts.app,
    stage: opts.stage,
    d: opts.deploymentId,
    ...(opts.hasServer ? { o: 'local-server' } : {}),
    ...(opts.hasStatic ? { s: 'local' } : {}),
    ...(opts.hasServer && opts.hasStatic ? { r: opts.serverRoutes } : {}),
    spa: opts.spa ? 1 : 0,
    ...(opts.realtime
      ? { rt: { n: opts.realtime.namespace, m: opts.realtime.subscribe === 'signed-in' ? 's' : 'p' } }
      : {}),
    ...(opts.publicStores?.length ? { p: opts.publicStores } : {}),
    ...(opts.analytics ? { an: opts.analytics.replay > 0 ? { r: opts.analytics.replay } : {} } : {}),
    ...(opts.hasServer && opts.sessionKey ? { u: opts.sessionKey } : {}),
  };
}

/**
 * The stage's local realtime from the platform's realtime entry (what the
 * edge reads from its route store): the config it answers, and where the
 * emulator's realtime endpoint (`host:port`) listens.
 */
export function localRealtime(
  entry: RealtimeEdgeEntry,
  stage: { namespace: string; subscribe: RealtimeSubscribe },
): LocalRealtime {
  const config: RealtimeClientConfig = {
    v: 1,
    host: entry.h,
    namespace: stage.namespace,
    subscribe: stage.subscribe,
    // Like the edge: signed-in stages never hand out the key.
    ...(stage.subscribe === 'public' ? { apiKey: entry.k } : {}),
  };
  return { config, target: parseHostPort(entry.o) };
}

function parseHostPort(domain: string): Target {
  const url = new URL(`http://${domain}`);
  return { host: url.hostname, port: url.port ? Number(url.port) : 80 };
}

export type Interceptor = (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean> | boolean;

export interface LocalRouterOptions {
  port: number;
  host?: string;
  state: () => LocalRouterState;
  /**
   * The local inbox, served at `EMAIL_INBOX_PATH` on every host ahead of
   * routing: the path exists only locally, where mail is captured, not sent.
   */
  inbox?: Pick<LocalInbox, 'handle'>;
  /** Handled before routing (local sign-in, dev endpoints). Return true when handled. */
  intercept?: Interceptor[];
  onRequest?: (line: { method: string; url: string; status: number; ms: number; kind: string }) => void;
}

export function startLocalRouter(opts: LocalRouterOptions): Promise<Server> {
  const route = async (req: IncomingMessage, res: ServerResponse) => {
    const started = Date.now();
    let kind = 'intercept';
    res.once('finish', () =>
      opts.onRequest?.({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        status: res.statusCode,
        ms: Date.now() - started,
        kind,
      }),
    );
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (opts.inbox && isInboxPath(url.pathname)) {
      kind = 'mail';
      await opts.inbox.handle(req, res, url);
      return;
    }
    for (const fn of opts.intercept ?? []) if (await fn(req, res, url)) return;
    const state = opts.state();
    const signIn = await signInNeeded(state.record, {
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
    });
    if (signIn) {
      kind = 'sign-in';
      if (signIn === 'page') {
        res.writeHead(302, {
          location: `${AUTH_ROUTES.login}?redirect=${encodeURIComponent(req.url ?? '/')}`,
          'cache-control': 'no-store',
        });
        return res.end();
      }
      res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(UNAUTHORIZED_BODY));
    }
    const d = localDecision(state, req.url ?? '/', req.method ?? 'GET');
    kind = d.kind;
    // Under what each answer sets itself (`writeHead`'s headers win), as at the edge a server's own do.
    if (state.headers && d.kind !== 'storage')
      for (const [name, value] of Object.entries(
        d.kind === 'webdev' ? state.headers.webDev : state.headers.all,
      ))
        res.setHeader(name, value);
    switch (d.kind) {
      case 'server':
        return proxy(req, res, d.target, true);
      case 'webdev':
        return proxy(req, res, d.target, false, d.tag);
      case 'file':
        return serveFile(res, d.path, d.notFound, d.tag);
      case 'agent':
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
        return res.end(d.code);
      case 'beacon':
        return relayBeacon(req, res, url, d.analytics, state.record);
      case 'health':
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(d.body));
      case 'realtime':
        // A WebSocket arrives as an `upgrade` (below); anything else reads the config.
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        return res.end(JSON.stringify(d.realtime.config));
      case 'storage':
        return serveStored(req, res, d.key, d.files);
      case 'unavailable':
        return text(res, 503, `${d.reason}\n`);
      case 'notfound':
        return text(res, 404, 'Not found\n');
    }
  };
  const server = createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      if (!res.headersSent) text(res, 502, `plat dev router error: ${(err as Error).message}\n`);
      else res.destroy();
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const d = localDecision(opts.state(), req.url ?? '/');
    // Web Functions don't do WebSockets: upgrades go to the frontend dev server (HMR), or to
    // AppSync for realtime, rewritten like the edge does (AppSync's path and host, no cookies).
    if (d.kind === 'webdev') return tunnel(req, socket as Socket, head, d.target);
    if (d.kind === 'realtime') {
      const { target } = d.realtime;
      return tunnel(req, socket as Socket, head, target, {
        path: APPSYNC_REALTIME_PATH,
        host: `${target.host}:${target.port}`,
        drop: ['cookie', 'authorization'],
      });
    }
    socket.end('HTTP/1.1 501 Not Implemented\r\n\r\n');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host ?? '127.0.0.1', () => resolve(server));
  });
}

/** Headers the edge would add, so apps see their public host and the client's address. */
export function forwardedHeaders(
  req: IncomingMessage,
  toServer: boolean,
): Record<string, string | string[] | undefined> {
  const headers: Record<string, string | string[] | undefined> = { ...req.headers };
  headers.cookie = withoutCookie(req.headers.cookie, SESSION_COOKIE_LOCAL);
  if (headers.cookie === undefined) delete headers.cookie;
  const host = req.headers.host ?? 'localhost';
  if (toServer) {
    // CloudFront replaces the `CloudFront-*` headers a client sends; never pass one through.
    for (const name of Object.keys(headers)) if (name.startsWith('cloudfront-')) delete headers[name];
    headers[HOST_HEADER] = host;
    headers['x-forwarded-host'] = host;
    headers['x-forwarded-proto'] = 'http';
    const address = viewerAddress(req.socket.remoteAddress, req.socket.remotePort);
    if (address) headers[VIEWER_ADDRESS_HEADER] = address;
    // The edge copies the viewer's Authorization for the server (OAC overwrites it on a Web
    // Function), and replaces any copy the viewer sent.
    if (req.headers.authorization) headers[VIEWER_AUTHORIZATION_HEADER] = req.headers.authorization;
    else delete headers[VIEWER_AUTHORIZATION_HEADER];
  }
  return headers;
}

/** `ip:port` the way CloudFront writes it: IPv6 unbracketed, an IPv4 client as plain IPv4. */
export function viewerAddress(ip: string | undefined, port: number | undefined): string | undefined {
  if (!ip || port === undefined) return undefined;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  return `${mapped ?? ip}:${port}`;
}

/**
 * Passes the request on. With `tag`, HTML that comes back gets the analytics
 * agent's tag, as the deploy gives static pages (asked for uncompressed, and
 * decoded if it comes compressed anyway).
 */
function proxy(
  req: IncomingMessage,
  res: ServerResponse,
  target: Target,
  toServer: boolean,
  tag?: string,
): Promise<void> {
  return new Promise((resolve) => {
    const headers = forwardedHeaders(req, toServer);
    if (tag) delete headers['accept-encoding'];
    const upstream = httpRequest(
      { host: target.host, port: target.port, method: req.method, path: req.url, headers },
      (up) => {
        const type = up.headers['content-type'] ?? '';
        if (!tag || !type.startsWith('text/html') || req.method === 'HEAD') {
          res.writeHead(up.statusCode ?? 502, up.statusMessage, up.headers);
          up.pipe(res);
          up.once('end', resolve);
          return;
        }
        const chunks: Buffer[] = [];
        up.on('data', (c: Buffer) => chunks.push(c));
        up.once('end', () => {
          const html = injectAgentTag(decoded(Buffer.concat(chunks), up.headers['content-encoding']), tag);
          // The page is sent whole now, decoded.
          const {
            'content-length': _length,
            'content-encoding': _encoding,
            'transfer-encoding': _chunked,
            ...rest
          } = up.headers;
          res.writeHead(up.statusCode ?? 502, up.statusMessage, {
            ...rest,
            'content-length': String(Buffer.byteLength(html)),
          });
          res.end(html);
          resolve();
        });
      },
    );
    upstream.once('error', (err) => {
      if (!res.headersSent)
        text(res, 502, `upstream ${target.host}:${target.port} unavailable: ${err.message}\n`);
      resolve();
    });
    req.pipe(upstream);
  });
}

/** Request rewrites for a tunneled upgrade: another path and Host, minus some headers. */
interface TunnelRewrite {
  path?: string;
  host?: string;
  /** Lowercase header names. */
  drop?: readonly string[];
}

function tunnel(
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
  target: Target,
  rewrite: TunnelRewrite = {},
): void {
  const up = connect(target.port, target.host, () => {
    const lines = [`${req.method} ${rewrite.path ?? req.url} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i]!;
      const lower = name.toLowerCase();
      if (rewrite.drop?.includes(lower)) continue;
      lines.push(`${name}: ${rewrite.host && lower === 'host' ? rewrite.host : req.rawHeaders[i + 1]}`);
    }
    up.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length) up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  const close = () => {
    up.destroy();
    socket.destroy();
  };
  up.once('error', close);
  socket.once('error', close);
}

function decoded(body: Buffer, encoding: string | string[] | undefined): string {
  const e = String(encoding ?? '').toLowerCase();
  const raw =
    e === 'gzip'
      ? gunzipSync(body)
      : e === 'br'
        ? brotliDecompressSync(body)
        : e === 'deflate'
          ? inflateSync(body)
          : body;
  return raw.toString('utf8');
}

const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

function serveFile(res: ServerResponse, path: string, notFound?: string, tag?: string): void {
  const send = (status: number, file: string) => {
    res.writeHead(status, { 'content-type': contentTypeFor(file), 'cache-control': 'no-cache' });
    if (tag && /\.html?$/i.test(file)) res.end(injectAgentTag(readFileSync(file, 'utf8'), tag));
    else createReadStream(file).pipe(res);
  };
  if (isFile(path)) send(200, path);
  else if (notFound && isFile(notFound)) send(404, notFound);
  else text(res, 404, 'Not found\n');
}

/**
 * A beacon or replay chunk to the local ingest, with the headers the edge
 * would send it: the client's address, the stage from the route, and the
 * ingest's secret, none of which a client can set.
 */
async function relayBeacon(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  analytics: LocalAnalytics,
  record: RouteRecord,
): Promise<void> {
  const body = await readBody(req, BEACON_LIMITS.replayChunkBytes);
  if (!body) return text(res, 413, 'Too large\n');
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (name.startsWith('cloudfront-')) continue;
    headers[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  for (const name of [
    ANALYTICS_ORIGIN_HEADER,
    ANALYTICS_APP_HEADER,
    ANALYTICS_STAGE_HEADER,
    ANALYTICS_REPLAY_HEADER,
  ])
    delete headers[name];
  const address = viewerAddress(req.socket.remoteAddress, req.socket.remotePort);
  if (address) headers[VIEWER_ADDRESS_HEADER] = address;
  headers[ANALYTICS_ORIGIN_HEADER] = analytics.secret;
  headers[ANALYTICS_APP_HEADER] = record.app;
  headers[ANALYTICS_STAGE_HEADER] = record.stage;
  if (record.an?.r) headers[ANALYTICS_REPLAY_HEADER] = String(record.an.r);
  const out = await analytics.ingest({
    method: req.method ?? 'GET',
    path: url.pathname,
    query: url.search.slice(1),
    headers,
    body,
  });
  res.writeHead(out.status, out.headers);
  res.end(out.body);
}

/** The request's body, or undefined past `max` bytes. */
function readBody(req: IncomingMessage, max: number): Promise<Uint8Array | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        resolve(undefined);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.once('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.once('error', reject);
  });
}

/** A public store's file with the headers the edge sends (see core `storage.ts`). */
async function serveStored(
  req: IncomingMessage,
  res: ServerResponse,
  key: string,
  files: PublicFiles,
): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' });
    return void res.end('Only GET and HEAD are allowed here\n');
  }
  const header = (name: string) => {
    const v = req.headers[name];
    return typeof v === 'string' ? v : undefined;
  };
  const range = header('range');
  const ifNoneMatch = header('if-none-match');
  const file = await files(key, { ...(range ? { range } : {}), ...(ifNoneMatch ? { ifNoneMatch } : {}) });
  if (!file) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...STORAGE_RESPONSE_HEADERS });
    return void res.end('Not found\n');
  }
  const h = file.headers;
  res.writeHead(file.status, {
    ...STORAGE_RESPONSE_HEADERS,
    'cache-control': h.cacheControl ?? STORAGE_DEFAULT_CACHE_CONTROL,
    'accept-ranges': 'bytes',
    ...(h.contentType ? { 'content-type': h.contentType } : {}),
    ...(h.contentLength !== undefined ? { 'content-length': String(h.contentLength) } : {}),
    ...(h.contentRange ? { 'content-range': h.contentRange } : {}),
    ...(h.etag ? { etag: h.etag } : {}),
    ...(h.lastModified ? { 'last-modified': h.lastModified.toUTCString() } : {}),
  });
  if (!file.body || req.method === 'HEAD') {
    file.body?.destroy();
    return void res.end();
  }
  // Destroys both on an error or a client that goes away.
  await pipeline(file.body, res).catch(() => undefined);
}

function text(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(body);
}

/** Join without escaping `root` (path traversal). */
export function safeJoin(root: string, rel: string): string | null {
  const full = normalize(join(root, rel));
  const base = normalize(root.endsWith(sep) ? root : root + sep);
  return full === normalize(root) || full.startsWith(base) ? full : null;
}
