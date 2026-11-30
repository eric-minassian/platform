// Routing decision shared by the CloudFront Function (edge) and the `plat dev`
// local router. It is inlined verbatim into the CloudFront Function, so it must
// stay within the CloudFront Functions JavaScript runtime 2.0 subset: no imports,
// no external calls, plain functions, small. The `export` keyword is stripped
// when inlined.
//
// rec: route record from the KeyValueStore (see RouteRecord in router.ts)
//   o   - the server's domain, optional: a Web Function endpoint, or a function URL when c is 'r'
//         (request mode). Which one only changes how the CloudFront Function calls it (OAC, or
//         the origin secret k in a header); `plat dev` runs the server itself.
//   s   - static key prefix in the sites bucket, e.g. "foo/prod/d01j..." , optional
//   r   - server route prefixes when both o and s exist, e.g. ["/api/"]
//   spa - 1 to serve index.html for unknown non-file paths
//   rt  - realtime: { n: channel namespace, m: 'p' | 's' }, optional
//   p   - public store names, optional
//   an  - browser analytics: { r: replay share }, optional
//   pk  - the key the router checks a deployment's pin with (the edge only), optional
// method: the request's (GET when absent)
// returns { t: 'server' } | { t: 'static', key: '/<prefix>/<path>' } | { t: 'health' } | { t: 'realtime' }
//         | { t: 'storage', key: '/<app>/<stage>/<store>/<key>' } | { t: 'agent', key: '/_platform/page.<hash>.js' }
//         | { t: 'beacon' } | { t: 'notfound' }
//   health   - the router answers /__platform/health itself (HealthResponse with rec.d as the
//              revision): a stage without a server has nothing else to report what it serves.
//   realtime - /__platform/realtime is the router's own: it answers the browser's config, or passes
//              a WebSocket to AppSync. Other /__platform/realtime/* paths (the token) are the server's.
//   storage  - /__platform/storage/<store>/<key> of a public store, served from the storage bucket
//              (whose origin path adds `_public`); every other path below /__platform/storage/ is
//              not found, so it never reaches the server. The key stays percent-encoded, as S3
//              decodes it, and keys with `.` or `..` segments (also encoded) are refused.
//   agent    - GET or HEAD /__platform/page.<hash>.js (AGENT_PATH_PREFIX in analytics.ts): the analytics
//              agent's file in the sites bucket under `_platform/`, which no app's prefix can be.
//   beacon   - POST /__platform/page or /__platform/page/frames (BEACON_PATH, REPLAY_PATH): for the
//              analytics ingest. These paths belong to the router: without `an`, and for any other
//              method, they are not found, so they never reach the server.

export function decide(rec, uri, method) {
  if (!rec || (!rec.o && !rec.s && !rec.p)) return { t: 'notfound' };
  if (uri.indexOf('/__platform/') === 0) {
    if (uri.indexOf('/__platform/storage/') === 0) return storage(rec, uri.substring(20));
    if (
      uri === '/__platform/page' ||
      uri === '/__platform/page/frames' ||
      uri.indexOf('/__platform/page.') === 0
    )
      return analytics(rec, uri, method || 'GET');
    if (uri === '/__platform/realtime' && rec.rt) return { t: 'realtime' };
    if (rec.o) return { t: 'server' };
    return uri === '/__platform/health' ? { t: 'health' } : { t: 'notfound' };
  }
  if (!rec.s) return rec.o ? { t: 'server' } : { t: 'notfound' };
  if (rec.o) {
    var routes = rec.r || [];
    for (var i = 0; i < routes.length; i++) {
      var p = routes[i];
      var bare = p.charAt(p.length - 1) === '/' ? p.substring(0, p.length - 1) : p;
      if (uri.indexOf(p) === 0 || uri === bare) return { t: 'server' };
    }
  }
  var last = uri.substring(uri.lastIndexOf('/') + 1);
  if (last.indexOf('.') !== -1) return { t: 'static', key: '/' + rec.s + uri };
  if (rec.spa) return { t: 'static', key: '/' + rec.s + '/index.html' };
  if (rec.o) return { t: 'server' };
  var dir = uri.charAt(uri.length - 1) === '/' ? uri : uri + '/';
  return { t: 'static', key: '/' + rec.s + dir + 'index.html' };
}

// The record a request pinned to deployment d (DEPLOYMENT_HEADER), with its server at o, is served
// by: the edge's own, with d's files and server in place of its deployment's. The deployer pins only
// when that is exactly the record d wrote (`pinnable` in router.ts).
export function pin(rec, d, o) {
  var r = Object.assign({}, rec);
  r.d = d;
  if (r.s) r.s = r.app + '/' + r.stage + '/' + d;
  if (r.o && o) r.o = o;
  return r;
}

function analytics(rec, uri, method) {
  if (!rec.an) return { t: 'notfound' };
  if (uri.charAt(16) !== '.') return method === 'POST' ? { t: 'beacon' } : { t: 'notfound' };
  var file = uri.substring(17);
  if ((method === 'GET' || method === 'HEAD') && /^[A-Za-z0-9_-]{1,64}\.js$/.test(file))
    return { t: 'agent', key: '/_platform/page.' + file };
  return { t: 'notfound' };
}

function storage(rec, rest) {
  var slash = rest.indexOf('/');
  if (slash <= 0) return { t: 'notfound' };
  var store = rest.substring(0, slash);
  var key = rest.substring(slash + 1);
  if (!rec.p || rec.p.indexOf(store) === -1 || !servableKey(key)) return { t: 'notfound' };
  return { t: 'storage', key: '/' + rec.app + '/' + rec.stage + '/' + store + '/' + key };
}

// isServableKey in storage.ts. S3 decodes the key once, so an encoded dot or slash counts as one.
function servableKey(key) {
  if (!key) return false;
  var parts = key.replace(/%2e/gi, '.').replace(/%2f/gi, '/').split('/');
  for (var i = 0; i < parts.length; i++) {
    if (parts[i] === '.' || parts[i] === '..') return false;
  }
  return true;
}
