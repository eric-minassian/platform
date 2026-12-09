import { readFileSync } from 'node:fs';
import {
  ACCESS_COOKIE_SECONDS,
  ACCESS_GRANT_SECONDS,
  ACCESS_PATH,
  ACCESS_SIGNOUT_PATH,
  CONSOLE_ACCESS_PATH,
} from './access.ts';
import {
  AGENT_CACHE_HOST,
  ANALYTICS_APP_HEADER,
  ANALYTICS_KVS_KEY,
  ANALYTICS_ORIGIN_HEADER,
  ANALYTICS_REPLAY_HEADER,
  ANALYTICS_STAGE_HEADER,
} from './analytics.ts';
import { AUTH_ROUTES, UNAUTHORIZED_BODY } from './auth.ts';
import {
  ACCESS_COOKIE,
  DEPLOYMENT_COOKIE,
  DEPLOYMENT_HEADER,
  HEALTH_PATH,
  HOST_HEADER,
  NOT_FOUND_ORIGIN_ID,
  ORIGIN_HEADER,
  SESSION_COOKIE,
  SITES_ORIGIN_ID,
  VIEWER_AUTHORIZATION_HEADER,
} from './constants.ts';
import { APPSYNC_REALTIME_PATH, REALTIME_KVS_KEY } from './realtime.ts';
import { PUBLIC_STORAGE_ROOT, STORAGE_CACHE_HOST, STORAGE_PATH } from './storage.ts';

/** How long CloudFront keeps an idle connection to a server or the analytics ingest open. */
export const ORIGIN_KEEPALIVE_SECONDS = 60;

/**
 * Builds the CloudFront Function (JavaScript runtime 2.0) that routes every
 * request on `*.<domain>`: look up the host in the KeyValueStore, then either
 * rewrite the URI into the sites bucket (the distribution's default S3 origin)
 * or switch the origin to the stage's server: a Lambda Web Function with OAC
 * signing, or a request-mode function URL with the stage's origin secret.
 * `REALTIME_PATH` is answered here (the browser's config) or passed to the
 * AppSync realtime endpoint (a WebSocket). The `STORAGE_PATH` behavior runs
 * it too: a public store's file is rewritten into that behavior's origin.
 * Browser analytics' agent is a file in the sites bucket shared by every
 * host, and its beacons go to the ingest's function URL with its secret.
 *
 * A host from platform.config.ts `hosts` has a `HostRecord` instead: a
 * redirect is answered here, and an alias reads the app's own host's record
 * and goes on with it.
 *
 * A request with a valid pin (`DEPLOYMENT_HEADER`, or from a browser
 * `DEPLOYMENT_COOKIE`) is routed by the record with that deployment's files
 * and server in place of its own (`pin` in decide.js).
 *
 * A protected stage (its record has an access key `g`, access.ts) is served
 * only to requests with an `ACCESS_COOKIE` signed with that key, or a valid
 * pin; `HEALTH_PATH` stays open. Without one, a page load goes to the
 * console's `CONSOLE_ACCESS_PATH` on `consoleHost`, and anything else gets a
 * 401. `ACCESS_PATH` turns the grant the console sends back into the cookie;
 * `ACCESS_SIGNOUT_PATH` clears it. No origin ever sees the cookie.
 *
 * An `auth.required` stage (its record has an edge session key `u`) serves
 * its pages and its server, but for `/__platform/*`, only to requests with a
 * `SESSION_COOKIE` signed with that key, which the app's server sets with the
 * session; a server request with an `Authorization` header (a native app's
 * token) is the server's to check. Without one, a page load goes to the
 * app's own sign-in, and anything else gets the platform's 401
 * (`UNAUTHORIZED_BODY`). A pin doesn't open it: a pin says which build to
 * serve, not who's signed in. No origin sees this cookie either.
 *
 * A server request carries the viewer's `Authorization` again in
 * `VIEWER_AUTHORIZATION_HEADER` (a viewer's own copy of that is dropped): OAC
 * overwrites `Authorization` with its signature. It is a copy, not a move, so
 * servers on an SDK from before it keep reading `Authorization` in request
 * mode, and the cache key keeps naming the viewer's.
 *
 * The code is emitted without indentation or comments: CloudFront Functions
 * are capped at 10 KB, and the comments stay here.
 */
export function buildRouterFunctionCode(opts: {
  kvsId: string;
  /** Where protected stages send viewers to sign in. */
  consoleHost: string;
  originReadTimeoutSeconds?: number;
}): string {
  const decideSrc = readFileSync(new URL('./router/decide.js', import.meta.url), 'utf8')
    .replace(/^export function /gm, 'function ')
    .trim();
  const readTimeout = opts.originReadTimeoutSeconds ?? 60;
  // CloudFront keeps an idle origin connection 5 s unless told otherwise, so a server or beacon
  // request after a pause paid a new TCP and TLS handshake (70–140 ms). 60 s covers the gaps of
  // someone reading a page; function URLs keep connections open longer than that.
  const timeouts = `{ readTimeout: ${readTimeout}, keepAliveTimeout: ${ORIGIN_KEEPALIVE_SECONDS} }`;
  const accessUrl = `https://${opts.consoleHost}${CONSOLE_ACCESS_PATH}`;
  const cookie = (maxAge: number) =>
    JSON.stringify(`Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`);
  return tidy(`import cf from 'cloudfront';
import crypto from 'crypto';
const kvs = cf.kvs(${JSON.stringify(opts.kvsId)});
// Settings every call to an origin outside the distribution shares.
const TLS = { port: 443, protocol: 'https', sslProtocols: ['TLSv1.2'] };
const NO_OAC = { enabled: false };

${decideSrc}

// A response the router answers itself: \`h\` its headers (\`no-store\` unless they name a cache-control).
// CloudFront fails a response whose \`body\` is there but undefined (a 503), so a redirect has none.
function res(code, desc, h, body) {
  h['cache-control'] = h['cache-control'] || { value: 'no-store' };
  var r = { statusCode: code, statusDescription: desc, headers: h };
  if (body !== undefined) r.body = body;
  return r;
}

// An entry of the store, parsed; null when it's missing or isn't JSON. (The CloudFront Functions
// runtime rejects \`await\` inside call arguments.)
async function entry(key) {
  try {
    var raw = await kvs.get(key);
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function typed(type) {
  return { 'content-type': { value: type } };
}

// Sends a request to an origin's \`uri\` without the viewer's query, cookies or credentials.
function bare(req, uri) {
  req.uri = uri;
  req.querystring = {};
  req.cookies = {};
  delete req.headers.authorization;
  return req;
}

function hmac(k, s) {
  return crypto.createHmac('sha256', k).update(s).digest('base64url');
}

// In constant time: the comparison never stops at the first wrong character.
function same(a, b) {
  var x = a.length ^ b.length;
  for (var i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return !x;
}

// A pin is \`<deployment>.<expires>.<server>.<signature>\` (signDeploymentPin in router.ts), signed
// with the route's key. An expired, malformed or forged one leaves the request to the record as is.
function pinned(rec, v) {
  var a = v.indexOf('.'), b = v.indexOf('.', a + 1), z = v.lastIndexOf('.');
  if (!rec.pk || a < 1 || b < a || z <= b || !(v.substring(a + 1, b) * 1000 > Date.now())) return rec;
  return same(hmac(rec.pk, v.substring(0, z)), v.substring(z + 1)) ? pin(rec, v.substring(0, a), v.substring(b + 1, z)) : rec;
}

// An access grant or cookie is \`<expires>.<signature>\` of \`<p><expires>\` under the stage's key
// (signAccessGrant in access.ts), good until it expires; with \`m\`, only if that's within m seconds.
function signed(k, p, v, m) {
  var i = v ? v.indexOf('.') : -1, e = v ? v.substring(0, i) * 1 : 0, n = Date.now() / 1000;
  return i > 0 && e > n && !(m && e > n + m) && same(hmac(k, p + e), v.substring(i + 1));
}

function found(to) {
  return res(302, 'Found', { location: { value: to } });
}

// A page load without access goes to sign in at \`to\`, with where it was going (after \`p\`) to come
// back to; anything else is refused with \`body\` of type \`t\`.
function gate(req, to, p, t, body) {
  var h = req.headers, m = h['sec-fetch-mode'], a = h.accept;
  if ((req.method || 'GET') === 'GET' && ((m && m.value === 'navigate') || (a && a.value.indexOf('text/html') !== -1)))
    return found(to + encodeURIComponent(p + req.uri + query(req.querystring)));
  return res(401, 'Unauthorized', typed(t), body);
}

// The console's grant for this host becomes the cookie, and the viewer goes on to \`to\`, a path here.
function admit(req, rec, host) {
  var q = req.querystring, to = '/';
  // Encoded again, so no line break reaches the header; a path here only, never \`//elsewhere\`.
  try { to = encodeURI(decodeURIComponent(q.to.value)); } catch (e) {}
  var r = found(to.charAt(0) === '/' && to.charAt(1) !== '/' ? to : '/');
  if (!rec.g) return r;
  if (!q.g || !signed(rec.g, 'g.' + host + '.', q.g.value, ${ACCESS_GRANT_SECONDS})) return res(403, 'Forbidden', typed('text/plain'), 'Sign-in expired. Open the page again.');
  var e = Math.floor(Date.now() / 1000) + ${ACCESS_COOKIE_SECONDS};
  r.cookies = { ${JSON.stringify(ACCESS_COOKIE)}: { value: e + '.' + hmac(rec.g, 'c.' + e), attributes: ${cookie(ACCESS_COOKIE_SECONDS)} } };
  return r;
}

function json(body) {
  return res(200, 'OK', typed('application/json'), JSON.stringify(body));
}

async function realtime(req, rec) {
  var rt = await entry(${JSON.stringify(REALTIME_KVS_KEY)});
  if (!rt) return notFound();
  // CloudFront drops Upgrade and Connection before functions run; a WebSocket
  // handshake still carries Sec-WebSocket-Key.
  if (req.headers['sec-websocket-key']) {
    // AppSync authenticates the subprotocol header, not a signature: no OAC.
    cf.updateRequestOrigin({ domainName: rt.o, originAccessControlConfig: NO_OAC, customOriginConfig: TLS, timeouts: { readTimeout: ${readTimeout} } });
    return bare(req, ${JSON.stringify(APPSYNC_REALTIME_PATH)});
  }
  var cfg = { v: 1, host: rt.h, namespace: rec.rt.n, subscribe: rec.rt.m === 's' ? 'signed-in' : 'public' };
  if (rec.rt.m !== 's') cfg.apiKey = rt.k;
  return json(cfg);
}

// The ingest's function URL takes requests from anyone, so it answers only those carrying its
// secret, and takes the app and stage from the route, never from the viewer.
async function beacon(req, rec) {
  var an = await entry(${JSON.stringify(ANALYTICS_KVS_KEY)});
  if (!an) return notFound();
  var headers = { ${JSON.stringify(ANALYTICS_ORIGIN_HEADER)}: an.k, ${JSON.stringify(ANALYTICS_APP_HEADER)}: rec.app, ${JSON.stringify(ANALYTICS_STAGE_HEADER)}: rec.stage };
  if (rec.an.r) headers[${JSON.stringify(ANALYTICS_REPLAY_HEADER)}] = String(rec.an.r);
  delete req.headers[${JSON.stringify(ANALYTICS_ORIGIN_HEADER)}];
  delete req.headers[${JSON.stringify(ANALYTICS_APP_HEADER)}];
  delete req.headers[${JSON.stringify(ANALYTICS_STAGE_HEADER)}];
  delete req.headers[${JSON.stringify(ANALYTICS_REPLAY_HEADER)}];
  delete req.headers.authorization;
  cf.updateRequestOrigin({
    domainName: an.o,
    originAccessControlConfig: NO_OAC,
    customOriginConfig: TLS,
    customHeaders: headers,
    timeouts: { readTimeout: 10, keepAliveTimeout: ${ORIGIN_KEEPALIVE_SECONDS} }
  });
  return req;
}

// Query values arrive as the viewer sent them (still encoded), so they're joined as they are.
function query(qs) {
  var parts = [];
  for (var key in qs) {
    var values = qs[key].multiValue || [qs[key]];
    for (var i = 0; i < values.length; i++) parts.push(values[i].value === '' ? key : key + '=' + values[i].value);
  }
  return parts.length ? '?' + parts.join('&') : '';
}

function redirect(req, host) {
  return res(301, 'Moved Permanently', { location: { value: 'https://' + host + req.uri + query(req.querystring) }, 'cache-control': { value: 'public, max-age=86400' } });
}

function notFound() {
  return res(404, 'Not Found', typed('text/plain'), 'Nothing is deployed here.');
}

async function handler(event) {
  var req = event.request;
  // No origin ever sees a pin, valid or not.
  var pv = req.headers[${JSON.stringify(DEPLOYMENT_HEADER)}] || req.cookies[${JSON.stringify(DEPLOYMENT_COOKIE)}];
  delete req.headers[${JSON.stringify(DEPLOYMENT_HEADER)}];
  delete req.cookies[${JSON.stringify(DEPLOYMENT_COOKIE)}];
  var host = ((req.headers.host && req.headers.host.value) || '').toLowerCase();
  var rec = await entry(host);
  if (!rec) return notFound();
  if (rec.x) return redirect(req, rec.x);
  var own = host;
  // An alias names the app's own host.
  if (rec.a) {
    own = rec.a;
    rec = await entry(own);
    if (!rec) return notFound();
  }
  var live = rec;
  if (pv) rec = pinned(rec, pv.value);
  var ac = req.cookies[${JSON.stringify(ACCESS_COOKIE)}], sc = req.cookies[${JSON.stringify(SESSION_COOKIE)}];
  delete req.cookies[${JSON.stringify(ACCESS_COOKIE)}];
  delete req.cookies[${JSON.stringify(SESSION_COOKIE)}];
  if (req.uri === ${JSON.stringify(ACCESS_PATH)}) return admit(req, rec, host);
  if (req.uri === ${JSON.stringify(ACCESS_SIGNOUT_PATH)}) {
    var out = found(${JSON.stringify(`${accessUrl}/signout?to=`)} + encodeURIComponent('https://' + host + '/'));
    out.cookies = { ${JSON.stringify(ACCESS_COOKIE)}: { value: '', attributes: ${cookie(0)} } };
    return out;
  }
  // A valid pin is the deploy's own caller, who may see what it deployed.
  if (rec.g && rec === live && req.uri !== ${JSON.stringify(HEALTH_PATH)} && !signed(rec.g, 'c.', ac && ac.value))
    return gate(req, ${JSON.stringify(`${accessUrl}?to=`)}, 'https://' + host, 'text/plain', 'Sign in to open ' + host + '.');
  var d = decide(rec, req.uri, req.method);
  // auth.required: a page or the server, but for the platform's own paths and a request with
  // credentials of its own, needs the app's sign-in. Other files are anyone's.
  if (rec.u && (d.t === 'server' ? req.uri.indexOf('/__platform/') && !req.headers.authorization : d.t === 'static' && d.key.slice(-5) === '.html') && !signed(rec.u, 's.', sc && sc.value))
    return gate(req, ${JSON.stringify(`${AUTH_ROUTES.login}?redirect=`)}, '', 'application/json', ${JSON.stringify(JSON.stringify(UNAUTHORIZED_BODY))});
  if (d.t === 'notfound') return notFound();
  if (d.t === 'health') return json({ ok: true, app: rec.app, stage: rec.stage, revision: rec.d });
  if (d.t === 'realtime') return await realtime(req, rec);
  if (d.t === 'beacon') return await beacon(req, rec);
  // Every deployment of every app loads the same few files: one cache entry each (as storage's).
  if (d.t === 'agent') {
    req.headers[${JSON.stringify(HOST_HEADER)}] = { value: ${JSON.stringify(AGENT_CACHE_HOST)} };
    return bare(req, d.key);
  }
  // A server sees the host the viewer asked for; an alias's files share the own host's cache entries.
  // A pinned build's server responses get cache entries of their own (its files' keys name its
  // deployment already), so it and the public route never answer for each other: the host with the
  // pin's expiry as a port, which the SDK drops from the host it reads.
  var key = rec === live ? host : host + ':' + pv.value.split('.')[1];
  req.headers[${JSON.stringify(HOST_HEADER)}] = { value: d.t === 'static' ? own : key };
  // The cache policy keys on the query, which a file doesn't depend on: one entry per file (the
  // console's links carry ?range=), and no S3 response-* overrides on the signed request.
  if (d.t === 'static') {
    bare(req, d.key);
    // A file the build doesn't have (S3 answers 403 without ListBucket) goes to the not-found
    // origin, which serves the build's 404 page. CloudFront fails over only GET and HEAD.
    if (req.method === 'GET' || req.method === 'HEAD') {
      cf.createRequestOriginGroup({ originIds: [${JSON.stringify(SITES_ORIGIN_ID)}, ${JSON.stringify(NOT_FOUND_ORIGIN_ID)}], failoverCriteria: { statusCodes: [403, 404] } });
    }
    return req;
  }
  // Only on the ${STORAGE_PATH}* behavior, whose origin is the storage bucket under ${PUBLIC_STORAGE_ROOT}.
  // Its own cache key (STORAGE_CACHE_HOST in core). No query string: the OAC-signed request would
  // pass S3's response-* overrides through.
  if (d.t === 'storage') {
    req.headers[${JSON.stringify(HOST_HEADER)}] = { value: ${JSON.stringify(STORAGE_CACHE_HOST)} };
    return bare(req, d.key);
  }
  // A viewer's copy of the origin header never reaches a server.
  delete req.headers[${JSON.stringify(ORIGIN_HEADER)}];
  var au = req.headers.authorization;
  if (au) req.headers[${JSON.stringify(VIEWER_AUTHORIZATION_HEADER)}] = au;
  else delete req.headers[${JSON.stringify(VIEWER_AUTHORIZATION_HEADER)}];
  if (rec.c === 'r') {
    // Request mode: a function URL, which anyone may call, so the server only answers requests
    // carrying the stage's secret. OAC would make clients hash POST bodies (x-amz-content-sha256).
    cf.updateRequestOrigin({
      domainName: rec.o,
      originAccessControlConfig: NO_OAC,
      customOriginConfig: TLS,
      customHeaders: { ${JSON.stringify(ORIGIN_HEADER)}: rec.k },
      timeouts: ${timeouts}
    });
    return req;
  }
  cf.updateRequestOrigin({
    domainName: rec.o,
    originAccessControlConfig: { enabled: true, signingBehavior: 'always-amz-auth', signingProtocol: 'sigv4', originType: 'lambda' },
    customOriginConfig: TLS,
    timeouts: ${timeouts}
  });
  return req;
}
`);
}

/** Drops indentation, comment lines and blank lines; no line is joined to another. */
function tidy(code: string): string {
  return code
    .replace(/^[ \t]+/gm, '')
    .replace(/^\/\/.*\n/gm, '')
    .replace(/\n{2,}/g, '\n');
}
