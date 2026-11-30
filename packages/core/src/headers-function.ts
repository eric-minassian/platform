import { DEFAULT_RESPONSE_HEADERS, HEADERS_KEY_INFIX } from './headers.ts';

/** `platform-headers-<hash of its code>`, named after its code like the router (foundation stack). */
export const HEADERS_FUNCTION = 'platform-headers';

/**
 * Builds the viewer-response CloudFront Function (JavaScript runtime 2.0)
 * that puts an app's `web.headers` on its responses. CloudFront runs it after
 * the cache, so one cached file serves every host's headers, and after the
 * response headers policy added `DEFAULT_RESPONSE_HEADERS`: a header that is
 * missing, or holds the default, gets the app's value; one the origin sent
 * (a server's own) stays. It reads the host's route record (an alias's own
 * host's), whose `h` counts the pieces of its header set in the store
 * (`headersKvsKey`); a stage without one costs that one read.
 *
 * CloudFront doesn't run viewer-response functions on an origin's 4xx and
 * 5xx: the not-found origin and the SDK's server wrapper apply the same
 * headers to those themselves. Anything unreadable leaves the defaults.
 */
export function buildHeadersFunctionCode(opts: { kvsId: string }): string {
  return `import cf from 'cloudfront';
const kvs = cf.kvs(${JSON.stringify(opts.kvsId)});
var DEFAULTS = ${JSON.stringify(DEFAULT_RESPONSE_HEADERS)};

async function handler(event) {
  var res = event.response;
  // A WebSocket handshake (realtime) is AppSync's answer, not a page.
  if (res.statusCode === 101) return res;
  var host = ((event.request.headers.host && event.request.headers.host.value) || '').toLowerCase();
  // The CloudFront Functions runtime rejects \`await\` inside call arguments.
  var raw;
  try { raw = await kvs.get(host); } catch (e) { return res; }
  var rec;
  try { rec = JSON.parse(raw); } catch (e) { return res; }
  var own = host;
  if (rec.a) {
    own = rec.a;
    try { raw = await kvs.get(own); } catch (e) { return res; }
    try { rec = JSON.parse(raw); } catch (e) { return res; }
  }
  if (!rec.h) return res;
  var json = '';
  for (var i = 0; i < rec.h; i++) {
    var part;
    try { part = await kvs.get(own + ${JSON.stringify(HEADERS_KEY_INFIX)} + i); } catch (e) { return res; }
    json += part;
  }
  var headers;
  try { headers = JSON.parse(json); } catch (e) { return res; }
  for (var name in headers) {
    var current = res.headers[name];
    if (!current || current.value === DEFAULTS[name]) res.headers[name] = { value: headers[name] };
  }
  return res;
}
`;
}
