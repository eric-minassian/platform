/**
 * The Overview's reads that its URL decides (the app, stage and window), here
 * rather than in the page so its route can start them while the page's code
 * loads (`overviewReads`).
 */
import { QUERY_RESOLUTION_MS, type QueryResolution, type SeriesQuery } from '@ericminassian/platform-core';
import { AsyncResult, Atom } from 'effect/reactivity';
import { ApiClient, fresh, timeToLive } from '../client.ts';
import { resolveWindow, type TimeSearch } from '../lib/time.ts';
import { viewResolution } from '../lib/view.ts';
import { family, seriesAtom } from './atoms.ts';

const STATUS_QUERY: SeriesQuery = { metric: 'requests', stat: 'count', groupBy: 'status' };
const HISTOGRAM_QUERY: SeriesQuery = { metric: 'latency', stat: 'histogram' };

export const uptimeAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('observe', 'uptime', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiParams(k.time) },
      timeToLive,
    }),
  ),
);
export const routesAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('observe', 'routes', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiParams(k.time) },
      timeToLive,
    }),
  ),
);
export const customMetricsAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('observe', 'customMetrics', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiParams(k.time) },
      timeToLive,
    }),
  ),
);
export const limitsAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('observe', 'limits', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiParams(k.time) },
      timeToLive,
    }),
  ),
);
export const openErrorsAtom = family((k: { app: string; stage: string }) =>
  fresh(
    ApiClient.query('observe', 'errors', {
      params: { app: k.app },
      query: { stage: k.stage, status: 'open' },
      timeToLive,
    }),
  ),
);
export const alertHistoryAtom = family((k: { app: string; stage: string; time: TimeSearch }) =>
  fresh(
    ApiClient.query('alerts', 'history', {
      params: { app: k.app },
      query: { stage: k.stage, ...apiParams(k.time) },
      timeToLive,
    }),
  ),
);

function apiParams(t: TimeSearch): { range?: string; from?: string; to?: string } {
  return t.from !== undefined && t.to !== undefined
    ? { from: String(t.from), to: String(t.to) }
    : { range: t.range ?? '24h' };
}

/**
 * The window just before this one, of the same length. A moving window's is
 * pinned to the start of the current bucket, so it changes once a bucket
 * rather than on every refresh.
 */
export function previousWindow(time: TimeSearch, now: number, res: QueryResolution): TimeSearch {
  const step = QUERY_RESOLUTION_MS[res];
  const w = resolveWindow(time, Math.floor(now / step) * step);
  const span = w.to - w.from;
  return { from: w.from - span, to: w.from };
}

/**
 * One window's figures: its status counts and latency histogram. The page reads
 * it for the window and, separately, for the period before, so the figures
 * show as soon as theirs arrive and the comparison fills in after. Refreshing
 * it refreshes both reads (a derived atom alone would reread their cache).
 */
export const figuresAtom = family(
  (k: { app: string; stage: string; time: TimeSearch; res: QueryResolution }) => {
    const reads = [
      seriesAtom({ app: k.app, stage: k.stage, time: k.time, res: k.res, query: STATUS_QUERY }),
      seriesAtom({ app: k.app, stage: k.stage, time: k.time, res: k.res, query: HISTOGRAM_QUERY }),
    ] as const;
    return Atom.readable(
      (get) => AsyncResult.all([get(reads[0]), get(reads[1])]),
      (refresh) => {
        for (const r of reads) refresh(r);
      },
    );
  },
);

/** What the Overview reads first for `time`, as its page will key them. */
export function overviewReads(
  app: string,
  stage: string,
  time: TimeSearch,
  now = Date.now(),
): Atom.Atom<unknown>[] {
  const res = viewResolution(time, now);
  return [
    figuresAtom({ app, stage, time, res }),
    figuresAtom({ app, stage, time: previousWindow(time, now, res), res }),
    uptimeAtom({ app, stage, time }),
    routesAtom({ app, stage, time }),
    customMetricsAtom({ app, stage, time }),
    limitsAtom({ app, stage, time }),
    openErrorsAtom({ app, stage }),
    alertHistoryAtom({ app, stage, time }),
  ];
}
