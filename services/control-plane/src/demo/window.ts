/** The demo API's reading of an endpoint's app, time window and resolution. */
import { autoQueryResolution, type QueryResolution, RESOLUTION_TTL_DAYS } from '@ericminassian/platform-core';
import { NotFound } from '@ericminassian/platform-core/platform-api';
import { Effect } from 'effect';
import { parseRange } from '../telemetry/query.ts';
import { findApp, T0 } from './data.ts';
import type { Window } from './observe.ts';

const HOUR = 3_600_000;
const DAY = 86_400_000;

export const demoApp = (name: string) => {
  const app = findApp(name);
  return app ? Effect.succeed(app) : Effect.fail(NotFound.of(`app ${name}`));
};

export const windowOf = (
  q: { from?: string | undefined; to?: string | undefined; range?: string | undefined },
  fallback = '24h',
): Window => {
  const r = parseRange({ from: q.from, to: q.to, range: q.range ?? fallback }, T0);
  return { from: r.from, to: r.to };
};

const QUERY_RES = new Set(['1m', '5m', '10m', '15m', '30m', '1h', '1d']);
export const resOf = (w: Window, res: string | undefined): QueryResolution =>
  res && QUERY_RES.has(res)
    ? (res as QueryResolution)
    : autoQueryResolution(w.from, w.to, T0, RESOLUTION_TTL_DAYS['1m'] * DAY);

/** Rollup-shaped answers keep the old endpoints' `1m | 1h | 1d`. */
export const storedRes = (w: Window): '1m' | '1h' | '1d' =>
  w.to - w.from <= 6 * HOUR ? '1m' : w.to - w.from <= 14 * DAY ? '1h' : '1d';
