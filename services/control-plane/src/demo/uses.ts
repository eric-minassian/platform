/**
 * What the demo's requests and runs call, for its map, and the flags they evaluate: each caller's for
 * every request or run of its time, so the figures agree with the traffic and jobs other pages count.
 */
import {
  flagUseAttribute,
  nodeId,
  type UseMode,
  useAttribute,
  useStatusAttribute,
} from '@ericminassian/platform-core';
import type { Item } from '../aws/dynamodb.ts';
import { countsUses } from '../telemetry/query.ts';
import {
  bucketTraffic,
  type DemoApp,
  INCIDENT,
  inIncident,
  inThrottled,
  jobBucket,
  liveAt,
  noise,
  T0,
} from './data.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Calls one request or run makes, on average. */
interface DemoCall {
  readonly to: string;
  readonly mode: UseMode;
  readonly per: number;
  /** Ms a call takes. */
  readonly ms: number;
  /** Made by the runs that worked, or by those that failed, and failing then; by all without. */
  readonly when?: 'ok' | 'failed';
}

const collection = (name: string) => nodeId('collection', name);
const store = (name: string) => nodeId('store', name);
const host = (name: string) => nodeId('host', name);
const read = (to: string, per: number, ms: number): DemoCall => ({ to, mode: 'read', per, ms });
const write = (to: string, per: number, ms: number): DemoCall => ({ to, mode: 'write', per, ms });
const send = (to: string, per: number, ms: number): DemoCall => ({ to, mode: 'send', per, ms });
const call = (to: string, per: number, ms: number): DemoCall => ({ to, mode: 'call', per, ms });

/** Each app's calls, by the node that makes them. */
const CALLS: Readonly<Record<string, Readonly<Record<string, ReadonlyArray<DemoCall>>>>> = {
  atlas: {
    'route:GET /api/search': [read(collection('items'), 1.3, 38), call(host('api.example.net'), 0.62, 24)],
    'route:GET /api/items/:id': [read(collection('items'), 1, 9)],
    'route:GET /': [read(collection('users'), 0.4, 6)],
    'route:POST /api/sources/:id/refresh': [
      read(collection('sources'), 1, 7),
      send(nodeId('queue', 'refresh'), 1, 14),
    ],
    'route:GET /api/sources': [read(collection('sources'), 1, 12)],
    'route:GET /api/me': [read(collection('users'), 1, 6)],
    'queue:refresh': [
      read(collection('sources'), 1, 7),
      { ...call(host('feeds.example.com'), 1, 480), when: 'ok' },
      { ...call(host('news.example.org'), 1, 210), when: 'failed' },
      { ...write(store('feeds'), 1, 64), when: 'ok' },
      { ...write(store('covers'), 0.6, 58), when: 'ok' },
      { ...write(collection('items'), 1.8, 11), when: 'ok' },
      { ...send(nodeId('event', 'source.updated'), 0.31, 12), when: 'ok' },
    ],
    'event:source.updated': [read(collection('items'), 1, 14), write(collection('sources'), 1, 9)],
    'cron:digest': [read(collection('users'), 1, 8), read(collection('items'), 2, 31)],
  },
  notes: {
    'route:GET /api/notes/:id': [read(collection('notes'), 1, 8)],
    'route:PUT /api/notes/:id': [
      write(collection('notes'), 1, 11),
      send(nodeId('channel', 'notes/*'), 1, 16),
    ],
    'route:GET /': [read(collection('notes'), 1, 13)],
    'cron:compact': [read(collection('notes'), 6, 22), write(collection('notes'), 14, 10)],
  },
  inbox: {
    'route:GET /api/threads': [read(collection('threads'), 1.4, 12)],
    'route:POST /api/send': [
      read(collection('threads'), 1, 8),
      write(collection('threads'), 1, 10),
      send(nodeId('queue', 'send'), 1, 14),
    ],
    'queue:send': [read(collection('threads'), 1, 8), send(nodeId('email'), 1, 92)],
    'cron:weekly-digest': [read(collection('subscribers'), 1, 19), send(nodeId('email'), 35, 88)],
  },
};

/**
 * The flags each app evaluates on its server, by the node that does, while its code did: since the
 * deployment that added it, or until the one that took it out. `search-layout` is only the page's.
 */
const FLAGS: Readonly<
  Record<
    string,
    Readonly<Record<string, { readonly flag: string; readonly since?: number; readonly until?: number }>>
  >
> = {
  atlas: {
    'route:GET /api/search': { flag: 'new-ranking', since: T0 - 2.3 * DAY },
    'route:GET /api/sources': { flag: 'source-health', since: T0 - 2.2 * DAY },
    'queue:refresh': { flag: 'source-health', since: T0 - 2.2 * DAY },
    'cron:digest': { flag: 'digest-preview', until: INCIDENT.from },
  },
};

/**
 * The calls and flags of a stage's `step` ms starting at `t`, as its `xm#` or `x#` row keeps them; none for a
 * quiet one, or while the SDK it ran was from before calls were counted (shortlinks' still is).
 */
export function useRow(app: DemoApp, stage: string, t: number, step: number): Item | undefined {
  const calls = CALLS[app.record.name];
  if (!calls || !countsUses(liveAt(app.record.name, stage, t)?.sdk)) return undefined;
  const row: Record<string, number> = {};
  const add = (from: string, c: DemoCall, runs: number, failing: boolean) => {
    // A part of a call is one in some of the minutes, so theirs add up to about the hour's.
    const n = Math.floor(runs * c.per + noise(t, 97));
    if (n === 0) return;
    const use = { from, to: c.to, mode: c.mode };
    row[useAttribute('n', use)] = n;
    row[useAttribute('m', use)] = Math.round(n * c.ms);
    if (!failing) return;
    row[useAttribute('e', use)] = n;
    // Outside the throttling, what fails is a timeout: no answer, so no status.
    if (inThrottled(t + step - 1) && !inIncident(t)) row[useStatusAttribute(use, '429')] = n;
  };
  const evaluate = (from: string, runs: number) => {
    const its = FLAGS[app.record.name]?.[from];
    if (!its || runs === 0 || t < (its.since ?? 0) || t >= (its.until ?? Number.POSITIVE_INFINITY)) return;
    row[flagUseAttribute({ from, flag: its.flag })] = runs;
  };
  for (const route of app.routes) {
    const from = nodeId('route', `${route.method} ${route.route}`);
    const { req } = bucketTraffic(app, [route], t, step, stage);
    evaluate(from, req);
    for (const c of calls[from] ?? []) add(from, c, req, false);
  }
  for (const job of app.jobs) {
    const from = nodeId(job.kind, job.name);
    const { ok, error } = jobBucket(job, t, step, stage);
    evaluate(from, ok + error);
    for (const c of calls[from] ?? [])
      add(from, c, c.when === 'ok' ? ok : c.when === 'failed' ? error : ok + error, c.when === 'failed');
  }
  return Object.keys(row).length ? row : undefined;
}
