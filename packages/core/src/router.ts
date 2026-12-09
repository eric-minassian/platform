import { Schema } from 'effect';
import { base64url } from './base64url.ts';
import { pin } from './router/decide.js';

export type { RouteDecision } from './router/decide.js';
/** The route a request pinned to a deployment is served by at an edge holding another (decide.js). */
export { decide, pin as pinnedRoute } from './router/decide.js';

/**
 * Value stored in the CloudFront KeyValueStore under the public hostname, and
 * kept with each deployment for rollbacks. Keys are short because KVS values
 * are capped at 1 KB.
 */
export const RouteRecordSchema = Schema.Struct({
  v: Schema.Literal(1),
  app: Schema.String,
  stage: Schema.String,
  /** Deployment id currently live. */
  d: Schema.String,
  /** The server's domain: a Web Function endpoint's, or with `c` a function URL's. */
  o: Schema.optional(Schema.String),
  /**
   * `r`: `o` is a request-mode server (a function URL, `WebCompute`
   * `request`), which the router calls without OAC, sending `k` in
   * `ORIGIN_HEADER`. Absent: a Web Function endpoint, called with OAC.
   */
  c: Schema.optional(Schema.Literal('r')),
  /** The request-mode server's `originSecret`. */
  k: Schema.optional(Schema.String),
  /** Static prefix in the sites bucket (no leading slash). */
  s: Schema.optional(Schema.String),
  /** Server route prefixes (only meaningful when both `o` and `s` exist). */
  r: Schema.optional(Schema.Array(Schema.String)),
  spa: Schema.optional(Schema.Literals([0, 1])),
  /**
   * Realtime (`plat.config.ts` `realtime`): the stage's channel namespace and
   * who subscribes (`p` public with the API key, `s` signed-in with a token).
   * The router answers `REALTIME_PATH` only for records that have it.
   */
  rt: Schema.optional(Schema.Struct({ n: Schema.String, m: Schema.Literals(['p', 's']) })),
  /** Public stores, which the router serves from the storage bucket at `STORAGE_PATH`. */
  p: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Browser analytics (`plat.config.ts` `analytics`): the router serves the
   * agent (`AGENT_PATH_PREFIX`) and passes beacons (`BEACON_PATH`,
   * `REPLAY_PATH`) to the ingest only for records that have it. `r` is the
   * share of sessions recorded for replay, when any.
   */
  an: Schema.optional(Schema.Struct({ r: Schema.optional(Schema.Finite) })),
  /**
   * The stage's pin key (`newPinKey`), which the router checks a
   * `DEPLOYMENT_HEADER` against. Random, carried from each route to the next
   * and replaced by a rollback (which so revokes the pins issued before it),
   * and kept only here: the route store and the control plane's records.
   */
  pk: Schema.optional(Schema.String),
  /**
   * The stage's access key (access.ts), present only while the app's access
   * protects it: the router then admits only requests with an access cookie
   * signed with it, or a valid pin. Set by the control plane, which replaces
   * it to end everyone's cookies.
   */
  g: Schema.optional(Schema.String),
  /**
   * The stage's edge session key (access.ts `edgeSessionKey`), present while
   * the app has `auth.required` and its build an SDK that sets the session
   * cookie (`supportsEdgeSession`): the router then serves the stage's pages
   * (files ending `.html`) and its server, but for `/__platform/*`, only to
   * requests with a `SESSION_COOKIE` signed with it. A server request with an
   * `Authorization` header of its own (a native app's) is the server's to check.
   */
  u: Schema.optional(Schema.String),
  /**
   * Response headers (`web.headers`): how many pieces of the stage's header
   * set the store holds next to this record (`headersKvsKey`), which the
   * edge's viewer-response function puts on its responses. Absent: the
   * defaults alone.
   */
  h: Schema.optional(Schema.Int),
  /**
   * With `h`, the set's fingerprint (`headerSetFingerprint`). The edge reads
   * the set by host, so a pinned request gets the set of the route its edge
   * holds: in the record, a changed set makes a deploy not `pinnable`.
   */
  hs: Schema.optional(Schema.String),
});
export type RouteRecord = typeof RouteRecordSchema.Type;

export function encodeRouteRecord(rec: RouteRecord): string {
  const json = JSON.stringify(rec);
  if (new TextEncoder().encode(json).length > 1024)
    throw new Error(`route record for ${rec.app}/${rec.stage} exceeds 1 KB`);
  return json;
}

/** How long a pin the deployer signs is honored: longer than any CI run that tests the deployment. */
export const DEPLOYMENT_PIN_SECONDS = 3600;

/** A stage's first pin key. */
export function newPinKey(): string {
  return base64url(globalThis.crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * The `DEPLOYMENT_HEADER` value that has the router serve `deployment`, with
 * its server at `server` (absent for a stage without one), until `expires`
 * (Unix seconds): `<deployment>.<expires>.<server>.<signature>`, the
 * signature an unpadded base64url HMAC-SHA256 of the rest under the route's
 * `pk`. The router (cloudfront-function.ts) checks it.
 */
export async function signDeploymentPin(
  key: string,
  pinned: { readonly deployment: string; readonly server?: string | undefined; readonly expires: number },
): Promise<string> {
  const body = `${pinned.deployment}.${Math.floor(pinned.expires)}.${pinned.server ?? ''}`;
  const encoder = new TextEncoder();
  const hmac = await globalThis.crypto.subtle.importKey(
    'raw',
    encoder.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await globalThis.crypto.subtle.sign('HMAC', hmac, encoder.encode(body));
  return `${body}.${base64url(new Uint8Array(signature))}`;
}

/** Plain data compared by value, whatever order its keys were written in (DynamoDB keeps none). */
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

/**
 * Whether a pin of `next`'s deployment is served exactly as `next` itself
 * would be, by an edge holding any of `served` (the routes an edge may still
 * have): each must differ from it only in its deployment, files and server.
 * Anything else (no route yet, a routing change, a compute-mode switch, a new
 * pin key) would serve the pinned build with another route's routing, so the
 * deploy waits for its route to reach the edge instead.
 */
export function pinnable(served: ReadonlyArray<RouteRecord>, next: RouteRecord): boolean {
  if (!next.pk || served.length === 0) return false;
  const want = canonical(next);
  return served.every((rec) => canonical(pin(rec, next.d, next.o ?? '')) === want);
}
