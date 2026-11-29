/** Hooks for the URL state every page shares: the time window, the stage, the app. */
import { useAtomRefresh } from '@effect/atom-react';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { AsyncResult, type Atom } from 'effect/reactivity';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { usePrefs } from './prefs.tsx';
import { isAway, onReturn } from './presence.ts';
import {
  apiTime,
  resolveWindow,
  type TimeSearch,
  type TimeWindow,
  validateTimeSearch,
  zoomTo,
} from './time.ts';

/** Re-renders every `ms` while someone is looking (`isAway`), for windows that move with now. */
export function useNow(ms: number | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ms) return undefined;
    const id = setInterval(() => {
      if (!isAway()) setNow(Date.now());
    }, ms);
    const off = onReturn(() => setNow(Date.now()));
    return () => {
      clearInterval(id);
      off();
    };
  }, [ms]);
  return now;
}

export interface PageTime {
  readonly search: TimeSearch;
  readonly window: TimeWindow;
  /** The API's time params: `range` for a relative window (the server applies its clock), else `from`/`to`. */
  readonly api: ReturnType<typeof apiTime>;
  readonly set: (next: TimeSearch) => void;
  readonly zoom: (from: number, to: number) => void;
}

export function useTime(): PageTime {
  const raw: Record<string, unknown> = useSearch({ strict: false });
  const search = useMemo(() => validateTimeSearch(raw), [raw]);
  const { refreshMs } = usePrefs();
  const now = useNow(search.from === undefined ? refreshMs || 60_000 : undefined);
  const navigate = useNavigate();
  const set = useCallback(
    (next: TimeSearch) => {
      void navigate({
        to: '.',
        search: (prev: Record<string, unknown>) => ({
          ...prev,
          range: next.range,
          from: next.from,
          to: next.to,
        }),
      } as never);
    },
    [navigate],
  );
  const zoom = useCallback((from: number, to: number) => set(zoomTo(from, to)), [set]);
  return useMemo(
    () => ({ search, window: resolveWindow(search, now), api: apiTime(search), set, zoom }),
    [search, now, set, zoom],
  );
}

/** The stage the app pages show (`?stage=`, prod by default). */
export function useStage(): string {
  const search: { stage?: unknown } = useSearch({ strict: false });
  return typeof search.stage === 'string' && search.stage ? search.stage : 'prod';
}

/** The app in the URL, when the page is one of an app's. */
export function useAppName(): string | undefined {
  const params: { app?: string } = useParams({ strict: false });
  return params.app;
}

/**
 * Refreshes a query on the viewer's auto-refresh interval while the window
 * is relative (an absolute window never changes) and someone is looking: not
 * while the tab is hidden, nor after 10 minutes without input (`isAway`). A
 * refresh skipped meanwhile happens as soon as they're back.
 */
export function useAutoRefresh(atom: Atom.Atom<unknown>, relative: boolean): void {
  const refresh = useAtomRefresh(atom);
  const { refreshMs, refreshNonce } = usePrefs();
  // The refresh button bumps the nonce; the nonce the query mounted with needs no refetch.
  const seen = useRef(refreshNonce);
  useEffect(() => {
    if (refreshNonce === seen.current) return;
    seen.current = refreshNonce;
    refresh();
  }, [refreshNonce, refresh]);
  useEffect(() => {
    if (!relative || !refreshMs) return undefined;
    let missed = false;
    const id = setInterval(() => {
      if (isAway()) missed = true;
      else refresh();
    }, refreshMs);
    const off = onReturn(() => {
      if (!missed) return;
      missed = false;
      refresh();
    });
    return () => {
      clearInterval(id);
      off();
    };
  }, [refresh, refreshMs, relative]);
}

/**
 * A query's result that keeps showing the last value while a new key loads
 * (a window that moved, other filters), instead of flashing back to loading.
 * Only within one app and stage: another app's figures must never stand in
 * for this one's.
 */
export function useSticky<A, E>(result: AsyncResult.AsyncResult<A, E>): AsyncResult.AsyncResult<A, E> {
  const scope = `${useAppName() ?? ''}/${useStage()}`;
  const [last, setLast] = useState({ scope, result });
  // Remembering the latest success is derived state, updated while rendering.
  if (AsyncResult.isSuccess(result) && (result !== last.result || scope !== last.scope)) {
    setLast({ scope, result });
  }
  if (AsyncResult.isInitial(result) && last.scope === scope && AsyncResult.isSuccess(last.result)) {
    const held = AsyncResult.waiting(last.result);
    standIns.add(held);
    return held;
  }
  return result;
}

const standIns = new WeakSet<object>();

/**
 * Whether `useSticky` returned the previous key's value standing in for this
 * one's: show it dimmed. A refresh of the same key isn't one.
 */
export const isStandIn = (result: AsyncResult.AsyncResult<unknown, unknown>): boolean => standIns.has(result);

/** Whether a media query matches, following it as the window changes. */
export function useMediaQuery(query: string): boolean {
  const list = useMemo(() => window.matchMedia(query), [query]);
  const subscribe = useCallback(
    (onChange: () => void) => {
      list.addEventListener('change', onChange);
      return () => list.removeEventListener('change', onChange);
    },
    [list],
  );
  return useSyncExternalStore(subscribe, () => list.matches);
}

/**
 * `value`, frozen at what it was while `hold` is true: two reads shown
 * together (a count and its rows) change together, not one ahead.
 */
export function useHeld<T>(value: T, hold: boolean): T {
  const [kept, setKept] = useState(value);
  // Remembering the latest value is derived state, updated while rendering.
  if (!hold && kept !== value) setKept(value);
  return hold ? kept : value;
}
