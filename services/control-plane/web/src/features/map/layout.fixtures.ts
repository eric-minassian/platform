/** Stages for the map's tests, by shape: a small app's, a busy one's, and those that are hard to draw. */
import type { Use } from '@ericminassian/platform-core';
import type { GraphInput } from './graph.ts';

export const called = (from: string, to: string, calls: number, more: Partial<Use> = {}): Use => ({
  from,
  to,
  mode: 'read',
  calls,
  errors: 0,
  ms: calls * 8,
  ...more,
});
export const route = (method: string, path: string, req: number) => ({ method, route: path, req, s5xx: 0 });
export const none: GraphInput = {
  manifest: undefined,
  routes: [],
  jobs: [],
  collections: [],
  uses: [],
  edge: { requests: 0, stores: [] },
};
const times = <A>(n: number, of: (i: number) => A): ReadonlyArray<A> =>
  Array.from({ length: n }, (_, i) => of(i));

/** The demo's busiest stage: six routes and three jobs over eight parts, most of them shared. */
export const busy: GraphInput = {
  ...none,
  routes: [
    route('GET', '/api/search', 19_340),
    route('GET', '/api/items/:id', 12_694),
    route('GET', '/', 4370),
    route('POST', '/api/sources/:id/refresh', 3323),
    route('GET', '/api/sources', 2637),
    route('GET', '/api/me', 1134),
  ],
  jobs: [
    { kind: 'queue', name: 'refresh' },
    { kind: 'event', name: 'source.updated' },
    { kind: 'cron', name: 'digest' },
  ],
  collections: ['items', 'sources', 'users'],
  uses: [
    called('route:GET /api/search', 'collection:items', 25_145),
    called('route:GET /api/items/:id', 'collection:items', 12_694),
    called('route:GET /api/search', 'host:api.example.net', 11_990),
    called('route:POST /api/sources/:id/refresh', 'collection:sources', 3323),
    called('route:POST /api/sources/:id/refresh', 'queue:refresh', 3323),
    called('queue:refresh', 'collection:items', 2863),
    called('route:GET /api/sources', 'collection:sources', 2637),
    called('route:GET /', 'collection:users', 1750),
    called('queue:refresh', 'collection:sources', 1676),
    called('queue:refresh', 'host:feeds.example.com', 1590),
    called('queue:refresh', 'store:feeds', 1590),
    called('route:GET /api/me', 'collection:users', 1134),
    called('queue:refresh', 'store:covers', 953),
    called('event:source.updated', 'collection:items', 532),
    called('event:source.updated', 'collection:sources', 532),
    called('queue:refresh', 'event:source.updated', 493),
    called('queue:refresh', 'host:news.example.org', 86, { errors: 86 }),
    called('cron:digest', 'collection:items', 2),
    called('cron:digest', 'collection:users', 1),
  ],
  edge: { requests: 173_992, stores: [{ store: 'covers', requests: 67_407, hits: 63_456 }] },
};

const longRoute = (i: number) =>
  `/api/organizations/:organization/projects/:project/section-${i}/entries/:entry`;

/** A stage with 80 parts and long names, each route and job calling several. */
export const large: GraphInput = {
  ...none,
  routes: times(34, (i) => route('GET', longRoute(i), 4000 - i * 90)),
  jobs: times(16, (i) => ({ kind: 'queue', name: `reindex-everything-${i}` })),
  collections: times(24, (i) => `organization-project-entries-${i}`),
  uses: [
    ...times(34, (i) => i).flatMap((i) =>
      [0, 1, 2].map((k) =>
        called(
          `route:GET ${longRoute(i)}`,
          `collection:organization-project-entries-${(i * 7 + k * 5) % 24}`,
          500 + i,
        ),
      ),
    ),
    ...times(16, (i) => i).flatMap((i) => [
      called(`queue:reindex-everything-${i}`, `collection:organization-project-entries-${(i * 3) % 24}`, 90),
      called(`queue:reindex-everything-${i}`, `host:api-${i}.example.com`, 30 + i, { mode: 'call' }),
      called(`queue:reindex-everything-${i}`, `queue:reindex-everything-${(i + 1) % 16}`, 12, {
        mode: 'send',
      }),
    ]),
    called('queue:reindex-everything-0', 'host:*', 700, { mode: 'call' }),
  ],
  edge: { requests: 90_000, stores: [] },
};

/** Every route calls every collection, past two jobs that each call one. */
export const everyCall: GraphInput = {
  ...none,
  routes: times(10, (i) => route('GET', `/api/r${i}`, 1000 - i)),
  jobs: [
    { kind: 'queue', name: 'a' },
    { kind: 'cron', name: 'b' },
  ],
  collections: times(8, (i) => `c${i}`),
  uses: [
    ...times(10, (i) => i).flatMap((i) =>
      times(8, (k) => called(`route:GET /api/r${i}`, `collection:c${k}`, 10)),
    ),
    called('queue:a', 'collection:c3', 3),
    called('cron:b', 'collection:c5', 3),
  ],
};

/** A job that only fetches. */
export const hostsOnly: GraphInput = {
  ...none,
  jobs: [{ kind: 'cron', name: 'sync' }],
  uses: ['a', 'b', 'c'].map((host) => called('cron:sync', `host:${host}.example.com`, 5, { mode: 'call' })),
};

/**
 * Stages of up to 14 routes, 8 jobs and 20 other parts, with calls between them at random: the same ones each
 * time.
 */
export const random = (n: number): ReadonlyArray<GraphInput> => {
  let seed = 11;
  const pick = (below: number) => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed % below;
  };
  return times(n, (): GraphInput => {
    const [routes, jobs, collections, hosts, stores] = [pick(14), pick(8), 1 + pick(12), pick(5), pick(4)];
    const to = [
      ...times(collections, (i) => `collection:c${i}`),
      ...times(hosts, (i) => `host:h${i}.example.com`),
      ...times(stores, (i) => `store:s${i}`),
    ];
    const from = [...times(routes, (i) => `route:GET /r${i}`), ...times(jobs, (i) => `queue:q${i}`)];
    return {
      ...none,
      routes: times(routes, (i) => route('GET', `/r${i}`, 100 - i)),
      jobs: times(jobs, (i) => ({ kind: 'queue', name: `q${i}` })),
      collections: times(collections, (i) => `c${i}`),
      uses: from.flatMap((id) => [
        ...times(pick(4), () => called(id, to[pick(to.length)]!, 10)),
        ...(jobs > 0 && pick(3) === 0 ? [called(id, `queue:q${pick(jobs)}`, 5, { mode: 'send' })] : []),
      ]),
      edge: { requests: 10, stores: times(stores, (i) => ({ store: `s${i}`, requests: 4, hits: 1 })) },
    };
  });
};
