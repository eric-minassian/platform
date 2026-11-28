/**
 * Event fields as the ingest takes them, shared by the agent and the SDK's
 * `Analytics.track` (both write `track` lines). Browser-safe and free of Effect.
 */
import { BEACON_LIMITS, type BeaconError, type TrackProps } from '@ericminassian/platform-core/analytics';

const encoder = new TextEncoder();
/** UTF-8 length. */
export const bytes = (s: string): number => encoder.encode(s).length;
export const cut = (s: string, n: number = BEACON_LIMITS.string): string =>
  s.length > n ? s.slice(0, n) : s;

/** `track()` props as the ingest keeps them: flat strings, finite numbers and booleans, at most 20 and 1 KB. */
export function cleanProps(props: unknown): TrackProps | undefined {
  if (!props || typeof props !== 'object') return undefined;
  const out: Record<string, string | number | boolean> = {};
  let n = 0;
  for (const [k, v] of Object.entries(props)) {
    if (n === BEACON_LIMITS.props) break;
    if (typeof v === 'string') out[k] = cut(v);
    else if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) out[k] = v;
    else continue;
    n++;
  }
  const keys = Object.keys(out);
  while (keys.length && bytes(JSON.stringify(out)) > BEACON_LIMITS.propsBytes) delete out[keys.pop()!];
  return keys.length ? out : undefined;
}

/** An error's name, message and stack, from anything thrown. */
export function describeError(error: unknown): Pick<BeaconError, 'name' | 'message' | 'stack'> {
  const e = (typeof error === 'object' && error !== null ? error : {}) as Record<string, unknown>;
  let message: string;
  if (typeof e.message === 'string') message = e.message;
  else {
    try {
      message = typeof error === 'string' ? error : (JSON.stringify(error) ?? String(error));
    } catch {
      message = String(error);
    }
  }
  return {
    name: cut(typeof e.name === 'string' && e.name ? e.name : 'Error'),
    message: cut(message),
    ...(typeof e.stack === 'string' ? { stack: cut(e.stack, BEACON_LIMITS.stack) } : {}),
  };
}
