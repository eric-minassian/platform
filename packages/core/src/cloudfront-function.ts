import { readFileSync } from 'node:fs';
import {
  AGENT_CACHE_HOST,
  ANALYTICS_APP_HEADER,
  ANALYTICS_KVS_KEY,
  ANALYTICS_ORIGIN_HEADER,
  ANALYTICS_REPLAY_HEADER,
  ANALYTICS_STAGE_HEADER,
} from './analytics.ts';
import {
  DEPLOYMENT_COOKIE,
  DEPLOYMENT_HEADER,
  HOST_HEADER,
  NOT_FOUND_ORIGIN_ID,
  ORIGIN_HEADER,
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
 * A server request carries the viewer's `Authorization` again in
 * `VIEWER_AUTHORIZATION_HEADER` (a viewer's own copy of that is dropped): OAC
 * overwrites `Authorization` with its signature. It is a copy, not a move, so
 * servers on an SDK from before it keep reading `Authorization` in request
 * mode, and the cache key keeps naming the viewer's.
 *
 * The code is emitted without indentation or comments: CloudFront Functions
 * are capped at 10 KB, and the comments stay here.
 */
export function buildRouterFunctionCode(opts: { kvsId: string; originReadTimeoutSeconds?: number }): string {
  const decideSrc = readFileSync(new URL('./router/decide.js', import.meta.url), 'utf8')
    .replace(/^export function /gm, 'function ')
    .trim();
  const readTimeout = opts.originReadTimeoutSeconds ?? 60;
  // CloudFront keeps an idle origin connection 5 s unless told otherwise, so a server or beacon
  // request after a pause paid a new TCP and TLS handshake (70–140 ms). 60 s covers the gaps of
  // someone reading a page; function URLs keep connections open longer than that.
  const timeouts = `{ readTimeout: ${readTimeout}, keepAliveTimeout: ${ORIGIN_KEEPALIVE_SECONDS} }`;
  return tidy(`import cf from 'cloudfront';
import crypto from 'crypto';
const kvs = cf.kvs(${JSON.stringify(opts.kvsId)});

${decideSrc}

// A pin is \`<deployment>.<expires>.<server>.<signature>\` (signDeploymentPin in router.ts), signed
// with the route's key. An expired, malformed or forged one leaves the request to the record as is.
function pinned(rec, v) {
  var a = v.indexOf('.'), b = v.indexOf('.', a + 1), z = v.lastIndexOf('.');
  if (!rec.pk || a < 1 || b < a || z <= b || !(v.substring(a + 1, b) * 1000 > Date.now())) return rec;
  var want = crypto.createHmac('sha256', rec.pk).update(v.substring(0, z)).digest('base64url');
  var got = v.substring(z + 1);
  // In constant time: the comparison never stops at the first wrong character.
  var x = want.length ^ got.length;
  for (var i = 0; i < want.length; i++) x |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return x ? rec : pin(rec, v.substring(0, a), v.substring(b + 1, z));
}

function health(rec) {
  var body = JSON.stringify({ ok: true, app: rec.app, stage: rec.stage, revision: rec.d });
  return { statusCode: 200, statusDescription: 'OK', headers: { 'content-type': { value: 'application/json' }, 'cache-control': { value: 'no-store' } }, body: body };
}

function json(body) {
  return { statusCode: 200, statusDescription: 'OK', headers: { 'content-type': { value: 'application/json' }, 'cache-control': { value: 'no-store' } }, body: JSON.stringify(body) };
}

async function realtime(req, rec) {
  var raw;
  try { raw = await kvs.get(${JSON.stringify(REALTIME_KVS_KEY)}); } catch (e) { return notFound(); }
  var rt;
  try { rt = JSON.parse(raw); } catch (e) { return notFound(); }
  // CloudFront drops Upgrade and Connection before functions run; a WebSocket
  // handshake still carries Sec-WebSocket-Key.
  if (req.headers['sec-websocket-key']) {
    req.uri = ${JSON.stringify(APPSYNC_REALTIME_PATH)};
    req.querystring = {};
    req.cookies = {};
    delete req.headers['authorization'];
    // AppSync authenticates the subprotocol header, not a signature: no OAC.
    cf.updateRequestOrigin({
      domainName: rt.o,
      originAccessControlConfig: { enabled: false },
      customOriginConfig: { port: 443, protocol: 'https', sslProtocols: ['TLSv1.2'] },
      timeouts: { readTimeout: ${readTimeout} }
    });
    return req;
  }
  var cfg = { v: 1, host: rt.h, namespace: rec.rt.n, subscribe: rec.rt.m === 's' ? 'signed-in' : 'public' };
  if (rec.rt.m !== 's') cfg.apiKey = rt.k;
  return json(cfg);
}

// The ingest's function URL takes requests from anyone, so it answers only those carrying its
// secret, and takes the app and stage from the route, never from the viewer.
async function beacon(req, rec) {
  var raw;
  try { raw = await kvs.get(${JSON.stringify(ANALYTICS_KVS_KEY)}); } catch (e) { return notFound(); }
  var an;
  try { an = JSON.parse(raw); } catch (e) { return notFound(); }
  var headers = { ${JSON.stringify(ANALYTICS_ORIGIN_HEADER)}: an.k, ${JSON.stringify(ANALYTICS_APP_HEADER)}: rec.app, ${JSON.stringify(ANALYTICS_STAGE_HEADER)}: rec.stage };
  if (rec.an.r) headers[${JSON.stringify(ANALYTICS_REPLAY_HEADER)}] = String(rec.an.r);
  delete req.headers[${JSON.stringify(ANALYTICS_ORIGIN_HEADER)}];
  delete req.headers[${JSON.stringify(ANALYTICS_APP_HEADER)}];
  delete req.headers[${JSON.stringify(ANALYTICS_STAGE_HEADER)}];
  delete req.headers[${JSON.stringify(ANALYTICS_REPLAY_HEADER)}];
  delete req.headers['authorization'];
  cf.updateRequestOrigin({
    domainName: an.o,
    originAccessControlConfig: { enabled: false },
    customOriginConfig: { port: 443, protocol: 'https', sslProtocols: ['TLSv1.2'] },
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
  return { statusCode: 301, statusDescription: 'Moved Permanently', headers: { location: { value: 'https://' + host + req.uri + query(req.querystring) }, 'cache-control': { value: 'public, max-age=86400' } } };
}

function notFound() {
  return { statusCode: 404, statusDescription: 'Not Found', headers: { 'content-type': { value: 'text/plain' }, 'cache-control': { value: 'no-store' } }, body: 'Nothing is deployed here.' };
}

async function handler(event) {
  var req = event.request;
  // No origin ever sees a pin, valid or not.
  var pv = req.headers[${JSON.stringify(DEPLOYMENT_HEADER)}] || req.cookies[${JSON.stringify(DEPLOYMENT_COOKIE)}];
  delete req.headers[${JSON.stringify(DEPLOYMENT_HEADER)}];
  delete req.cookies[${JSON.stringify(DEPLOYMENT_COOKIE)}];
  var host = ((req.headers.host && req.headers.host.value) || '').toLowerCase();
  // The CloudFront Functions runtime rejects \`await\` inside call arguments.
  var raw;
  try { raw = await kvs.get(host); } catch (e) { return notFound(); }
  var rec;
  try { rec = JSON.parse(raw); } catch (e) { return notFound(); }
  if (rec.x) return redirect(req, rec.x);
  var own = host;
  // An alias names the app's own host.
  if (rec.a) {
    own = rec.a;
    try { raw = await kvs.get(own); } catch (e) { return notFound(); }
    try { rec = JSON.parse(raw); } catch (e) { return notFound(); }
  }
  var live = rec;
  if (pv) rec = pinned(rec, pv.value);
  var d = decide(rec, req.uri, req.method);
  if (d.t === 'notfound') return notFound();
  if (d.t === 'health') return health(rec);
  if (d.t === 'realtime') return await realtime(req, rec);
  if (d.t === 'beacon') return await beacon(req, rec);
  // Every deployment of every app loads the same few files: one cache entry each (as storage's).
  if (d.t === 'agent') {
    req.headers[${JSON.stringify(HOST_HEADER)}] = { value: ${JSON.stringify(AGENT_CACHE_HOST)} };
    req.uri = d.key;
    req.querystring = {};
    req.cookies = {};
    delete req.headers['authorization'];
    return req;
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
    req.uri = d.key;
    req.querystring = {};
    req.cookies = {};
    delete req.headers['authorization'];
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
    req.uri = d.key;
    req.querystring = {};
    req.cookies = {};
    delete req.headers['authorization'];
    return req;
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
      originAccessControlConfig: { enabled: false },
      customOriginConfig: { port: 443, protocol: 'https', sslProtocols: ['TLSv1.2'] },
      customHeaders: { ${JSON.stringify(ORIGIN_HEADER)}: rec.k },
      timeouts: ${timeouts}
    });
    return req;
  }
  cf.updateRequestOrigin({
    domainName: rec.o,
    originAccessControlConfig: { enabled: true, signingBehavior: 'always-amz-auth', signingProtocol: 'sigv4', originType: 'lambda' },
    customOriginConfig: { port: 443, protocol: 'https', sslProtocols: ['TLSv1.2'] },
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
