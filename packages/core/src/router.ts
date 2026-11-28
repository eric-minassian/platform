import { Schema } from 'effect';

export type { RouteDecision } from './router/decide.js';
export { decide } from './router/decide.js';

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
});
export type RouteRecord = typeof RouteRecordSchema.Type;

export function encodeRouteRecord(rec: RouteRecord): string {
  const json = JSON.stringify(rec);
  if (new TextEncoder().encode(json).length > 1024)
    throw new Error(`route record for ${rec.app}/${rec.stage} exceeds 1 KB`);
  return json;
}
