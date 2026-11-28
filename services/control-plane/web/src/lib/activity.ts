/**
 * What the console's reads are doing, for the top bar: whether any is in
 * flight (the refresh button turns) and whether the API stopped answering
 * (a notice with Retry, instead of every panel shouting its own error).
 * `client.ts` reports each read here; components subscribe.
 */
import { useSyncExternalStore } from 'react';

interface Activity {
  /** Reads in flight, retries included. */
  readonly loading: number;
  /**
   * Why the last read to settle failed, when the reason isn't the request's own:
   * nothing answered (`offline`: network, timeout) or the API answered with a 5xx.
   */
  readonly failing: 'offline' | 'server' | undefined;
  /**
   * While reads fail: when the failing ones last answered (epoch ms, the oldest), so how old what's
   * on screen is; undefined when one of them never answered (that part shows its own error).
   */
  readonly dataFrom: number | undefined;
}

let state: Activity = { loading: 0, failing: undefined, dataFrom: undefined };
/** What subscribers see: `state` as of the last notification, so it never changes mid-render. */
let published = state;
const listeners = new Set<() => void>();

let notifying = false;

function update(next: Activity) {
  state = next;
  // Reads start while a component renders (an atom read on mount): tell subscribers after it, once.
  if (notifying) return;
  notifying = true;
  queueMicrotask(() => {
    notifying = false;
    published = state;
    for (const listener of listeners) listener();
  });
}

export const readStarted = (): void => update({ ...state, loading: state.loading + 1 });

/** When each read (by URL) last answered. */
const answered = new Map<string, number>();
/** The reads failing now, by URL, and how. */
const failures = new Map<string, 'offline' | 'server'>();

/** The notice's state from the failing reads: nothing answered beats a 5xx, and the oldest data wins. */
function failingState(): Pick<Activity, 'failing' | 'dataFrom'> {
  if (failures.size === 0) return { failing: undefined, dataFrom: undefined };
  const kinds = [...failures.values()];
  const last = [...failures.keys()].map((key) => answered.get(key));
  return {
    failing: kinds.includes('offline') ? 'offline' : 'server',
    dataFrom: last.every((at) => at !== undefined) ? Math.min(...last) : undefined,
  };
}

/**
 * `refused` is a 4xx, the request's own problem (not found, not allowed): the API is answering.
 * `cancelled` (the reader went away) says nothing either way. `key` names the read (its URL): a
 * read's failure lasts until that read answers, so the notice doesn't hang on which read settled
 * last; any answer, though, shows the network is back.
 */
export function readSettled(
  outcome: 'ok' | 'offline' | 'server' | 'refused' | 'cancelled',
  key: string,
): void {
  if (outcome === 'ok' || outcome === 'refused') {
    answered.set(key, Date.now());
    failures.delete(key);
    for (const [k, kind] of failures) if (kind === 'offline') failures.delete(k);
  } else if (outcome !== 'cancelled') {
    failures.set(key, outcome);
  }
  update({ loading: Math.max(0, state.loading - 1), ...failingState() });
}

/**
 * Another page is drawn: the last page's failed reads aren't read again there, so they no longer
 * speak for what's on screen (the new page's reads report their own).
 */
export function forgetFailures(): void {
  if (failures.size === 0) return;
  failures.clear();
  update({ ...state, ...failingState() });
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useActivity = (): Activity => useSyncExternalStore(subscribe, () => published);

const retryListeners = new Set<() => void>();

/** Asks every query on screen to read again: the Retry buttons of errors and of the top bar's notice. */
export function retryAll(): void {
  for (const listener of retryListeners) listener();
}

export function onRetry(listener: () => void): () => void {
  retryListeners.add(listener);
  return () => retryListeners.delete(listener);
}
