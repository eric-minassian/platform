import { describe, expect, it } from '@effect/vitest';
import { checkManifest, type ResolvedManifest } from '@ericminassian/platform-core';
import { Result } from 'effect';
import { type GraphInput, isOwnCalls, isFailing, type MapGraph, mapGraph, traceOf } from './graph.ts';
import { busy, called, everyCall, hostsOnly, large, none, random, route } from './layout.fixtures.ts';
import {
  foldMap,
  layoutMap,
  leastWidth,
  type MapLayout,
  namedWidth,
  orderOf,
  placeMap,
  wirePath,
} from './layout.ts';
import { labelAt, type Rect, stretchesOf } from './lines.ts';

const manifest = (config: object): ResolvedManifest =>
  Result.getOrThrow(checkManifest({ name: 'atlas', ...config }));

const atlas: GraphInput = {
  manifest: manifest({
    web: { server: 'src/server.ts' },
    queues: { refresh: {} },
    events: ['source.updated'],
    crons: { digest: '0 7 * * *' },
    storage: { feeds: {}, covers: { public: true } },
  }),
  routes: [
    route('GET', '/api/search', 19_800),
    route('GET', '/api/items/:id', 13_100),
    route('GET', '/', 4500),
    route('POST', '/api/sources/:id/refresh', 3400),
    route('GET', '/api/me', 1100),
  ],
  jobs: [{ kind: 'queue', name: 'refresh' }],
  collections: ['items', 'sources', 'users'],
  uses: [
    called('route:GET /api/search', 'collection:items', 25_000),
    called('route:GET /api/items/:id', 'collection:items', 13_000),
    called('route:POST /api/sources/:id/refresh', 'queue:refresh', 3400, { mode: 'send' }),
    called('route:GET /api/me', 'collection:users', 1100),
    called('queue:refresh', 'collection:sources', 1700),
    called('queue:refresh', 'collection:sources', 1700, { mode: 'write' }),
    called('queue:refresh', 'collection:items', 95_000, { mode: 'write' }),
    called('queue:refresh', 'store:feeds', 1700, { mode: 'write' }),
    called('queue:refresh', 'host:news.example.org', 88, { mode: 'call', errors: 49 }),
    called('queue:refresh', 'event:source.updated', 570, { mode: 'send' }),
    called('event:source.updated', 'collection:sources', 570, { mode: 'write' }),
    called('cron:digest', 'collection:users', 1),
  ],
  edge: { requests: 60_000, stores: [{ store: 'covers', requests: 13_000, hits: 12_200 }] },
};

/** Two nodes of a lane that touch, and wires drawn over a node they don't call. */
const clashes = (layout: MapLayout, width = leastWidth(layout)): ReadonlyArray<string> => {
  const boxes = [...layout.boxes];
  const placed = placeMap(layout, width);
  const over = boxes.flatMap(([a, box], i) =>
    boxes
      .slice(i + 1)
      .filter(([, other]) => other.lane === box.lane && box.y < other.y + other.h && other.y < box.y + box.h)
      .map(([b]) => `${a} on ${b}`),
  );
  const through = [...placed.wires].flatMap(([id, points]) =>
    points.slice(1).flatMap(([x, y], i) => {
      const [px, py] = points[i]!;
      const [left, right] = [Math.min(x, px) + 0.5, Math.max(x, px) - 0.5];
      const [top, foot] = [Math.min(y, py), Math.max(y, py)];
      return boxes
        .filter(([, box]) => {
          const lane = placed.lanes[box.lane]!;
          return (
            right > lane.x && left < lane.x + lane.width && foot > box.y + 0.5 && top < box.y + box.h - 0.5
          );
        })
        .map(([node]) => `${id} through ${node}`);
    }),
  );
  return [...over, ...through];
};

const linesOf = (layout: MapLayout, width = leastWidth(layout)) => stretchesOf(placeMap(layout, width).wires);

/** Where a level line runs on through an upright one: what a reader has to follow a line past. */
const crossings = (layout: MapLayout, width?: number): number => {
  const lines = linesOf(layout, width);
  const uprights = lines.filter((line) => !line.level);
  return lines
    .filter((line) => line.level)
    .reduce(
      (n, { at, from, to }) =>
        n +
        uprights.filter((up) => up.at > from + 1 && up.at < to - 1 && at > up.from + 1 && at < up.to - 1)
          .length,
      0,
    );
};

/**
 * Lines that say what isn't so: one that joins parts with no call between them, or two too close to tell
 * apart.
 */
const misread = (graph: MapGraph, layout: MapLayout, width?: number): ReadonlyArray<string> => {
  const ends = new Map(graph.wires.map((wire) => [wire.id, wire]));
  const lines = linesOf(layout, width);
  const joined = lines.flatMap((line) => {
    const calls = [...line.wires].map((id) => ends.get(id)!);
    return calls.flatMap(({ from }) =>
      calls.flatMap(({ to }) => (ends.has(`${from}>${to}`) ? [] : [`${from} joined to ${to}`])),
    );
  });
  const close = lines.flatMap((line, i) =>
    lines
      .slice(i + 1)
      .filter(
        (other) =>
          other.level === line.level &&
          other.at !== line.at &&
          Math.abs(other.at - line.at) < 5 &&
          Math.min(other.to, line.to) - Math.max(other.from, line.from) > 3,
      )
      .map((other) => `${[...line.wires][0]} along ${[...other.wires][0]}`),
  );
  return [...joined, ...close];
};

describe('the map’s graph', () => {
  it('draws what the config declares, called or not, and what only calls name', () => {
    const graph = mapGraph(atlas);
    expect(graph.lanes).toEqual(['visitors', 'edge', 'server', 'jobs', 'data']);
    expect(graph.nodes.map((node) => node.id)).toEqual([
      'visitors',
      'edge',
      'server',
      'collection:items',
      'collection:sources',
      'collection:users',
      'cron:digest',
      'event:source.updated',
      'host:news.example.org',
      'queue:refresh',
      'store:covers',
      'store:feeds',
    ]);
    expect(graph.nodes.find((node) => node.id === 'store:covers')?.what).toBe('public store');
    // Reads and writes between two parts are one wire.
    expect(graph.wires.find((wire) => wire.id === 'queue:refresh>collection:sources')).toMatchObject({
      calls: 3400,
      uses: [{ mode: 'read' }, { mode: 'write' }],
    });
    expect(graph.wires.filter(isFailing).map((wire) => wire.to)).toEqual(['host:news.example.org']);
  });

  it('names a channel by its declared pattern, and one part once', () => {
    const graph = mapGraph({
      ...none,
      manifest: manifest({ realtime: { channels: { 'board/*': {} } }, web: { server: 'a.ts' } }),
      uses: [
        called('route:PUT /boards/:id', 'channel:board/12', 3, { mode: 'send' }),
        called('route:PUT /boards/:id', 'channel:board/9', 4, { mode: 'send' }),
      ],
    });
    expect(graph.wires.filter((wire) => wire.from.startsWith('route:'))).toMatchObject([
      { to: 'channel:board/*', calls: 7 },
    ]);
  });

  it('folds the quiet routes and hosts, and adds up their calls', () => {
    const graph = mapGraph(large);
    expect(graph.routes).toHaveLength(13);
    expect(graph.routes.at(-1)?.name).toBe('22 more routes');
    expect(graph.nodes.filter((node) => node.type === 'host')).toHaveLength(7);
    expect(graph.foldedHosts).toHaveLength(10);
    const other = graph.wires.find((wire) => wire.id === 'queue:reindex-everything-0>host:*');
    expect(other?.calls).toBe(730);
  });

  it('charts the calls between two parts, not those it adds up', () => {
    const channels = mapGraph({
      ...none,
      manifest: manifest({ realtime: { channels: { 'board/*': {}, news: {} } } }),
      uses: [
        called('queue:refresh', 'channel:board/12', 3, { mode: 'send' }),
        called('queue:refresh', 'channel:news', 4, { mode: 'send' }),
      ],
    });
    const having = (graph: MapGraph) => graph.wires.filter(isOwnCalls).map((wire) => wire.id);
    expect(having(channels)).toEqual(['queue:refresh>channel:news']);
    const all = having(mapGraph(large));
    expect(all).toContain('queue:reindex-everything-11>host:api-11.example.com');
    expect(all.filter((id) => id.startsWith('routes>') || id.endsWith('>host:*'))).toEqual([]);
    // Visitors' and the edge's requests aren't tallied.
    expect(having(mapGraph(atlas)).filter((id) => /^(visitors|edge)>/.test(id))).toEqual([]);
  });

  it('traces a part to the calls it makes and gets, and no further', () => {
    const graph = mapGraph(busy);
    const ends = (id: string) => [...traceOf(graph, id).nodes].toSorted();
    expect([...traceOf(graph, 'event:source.updated').wires].toSorted()).toEqual([
      'event:source.updated>collection:items',
      'event:source.updated>collection:sources',
      'queue:refresh>event:source.updated',
    ]);
    expect(ends('event:source.updated')).toEqual([
      'collection:items',
      'collection:sources',
      'event:source.updated',
      'queue:refresh',
    ]);
    // A route's row is in the server's box.
    expect(ends('host:api.example.net')).toEqual(['host:api.example.net', 'route:GET /api/search', 'server']);
    expect(ends('cron:digest>collection:users')).toEqual(['collection:users', 'cron:digest']);
    // The server's calls are its routes'.
    const server = traceOf(graph, 'server');
    expect(server.wires.has('route:GET /api/me>collection:users')).toBe(true);
    expect(server.wires.has('edge>server') && !server.wires.has('visitors>edge')).toBe(true);
    expect(server.nodes.has('route:GET /') && !server.nodes.has('store:feeds')).toBe(true);
  });
});

describe('the map’s layout', () => {
  // The most crossings each may have: what its calls came to when this was written, and some for the large
  // ones.
  it.each([
    ['one part', { ...none, collections: ['items'] }, 0],
    ['a small app', atlas, 1],
    ['a busy app', busy, 4],
    ['every route calling every collection', everyCall, 0],
    ['only other hosts called', hostsOnly, 0],
    ['80 parts with long names', large, 320],
  ])('draws %s with no part over another, no wire over a part, and few crossings', (_, input, most) => {
    const graph = mapGraph(input);
    const layout = layoutMap(graph);
    expect([...layout.wires.keys()].toSorted()).toEqual(graph.wires.map((wire) => wire.id).toSorted());
    for (const width of [leastWidth(layout), leastWidth(layout) + 700]) {
      expect(clashes(layout, width)).toEqual([]);
      expect(misread(graph, layout, width)).toEqual([]);
      expect(crossings(layout, width)).toBeLessThanOrEqual(most);
    }
    for (const node of graph.nodes.slice(0, 20))
      expect(clashes(foldMap(graph, layout, node.id, 760), 760)).toEqual([]);
  });

  it('draws any calls clear of the parts and of each other, and the same again', () => {
    for (const input of random(40)) {
      const graph = mapGraph(input);
      const layout = layoutMap(graph);
      expect([...clashes(layout), ...misread(graph, layout)]).toEqual([]);
      expect(layoutMap(graph)).toEqual(layout);
      expect(layoutMap(graph, { order: orderOf(graph, layout) }).boxes).toEqual(layout.boxes);
    }
  });

  it('draws one part, and a stage with nothing in it', () => {
    const layout = layoutMap(mapGraph({ ...none, collections: ['items'] }));
    expect(layout.lanes.map((lane) => lane.key)).toEqual(['data']);
    expect(placeMap(layout, 400).lanes).toEqual([{ x: 16, width: 216 }]);
    expect(layoutMap(mapGraph(none)).boxes.size).toBe(0);
  });

  it('gives names the room they need before anything else', () => {
    const layout = layoutMap(mapGraph(atlas));
    const lanes = placeMap(layout, namedWidth(layout)).lanes.map(({ width }) => width);
    // The server for `/api/sources/:id/refresh`; the data for `news.example.org`, which is short.
    expect(lanes).toEqual([104, 106, 310, 152, 160]);
    // Any narrower, only the names that need more than the least give way.
    const less = placeMap(layout, namedWidth(layout) - 40).lanes.map(({ width }) => width);
    expect(less).toEqual([104, 106, 270, 152, 160]);
    // A path nobody could fit is cut: the lane has a most.
    const path = `/api/${'long'.repeat(20)}`;
    const long = layoutMap(mapGraph({ ...none, routes: [route('GET', path, 1)] }));
    expect(long.lanes.find(({ key }) => key === 'server')?.named).toBe(312);
  });

  it('is the same for the same parts, whatever their figures or the order they came in', () => {
    const first = layoutMap(mapGraph(atlas));
    const shuffled = mapGraph({
      ...atlas,
      uses: atlas.uses.toReversed(),
      collections: atlas.collections.toReversed(),
    });
    expect(layoutMap(shuffled)).toEqual(first);
  });

  it('keeps every part in place as traffic moves, and adds a new one after them', () => {
    const graph = mapGraph(atlas);
    const layout = layoutMap(graph);
    const order = orderOf(graph, layout);
    // The quietest route is now the busiest.
    const later = mapGraph({
      ...atlas,
      order,
      routes: atlas.routes.map((r) => ({ ...r, req: r.route === '/api/me' ? 90_000 : r.req })),
    });
    expect(layoutMap(later, { order })).toEqual(layoutMap(graph, { order }));
    expect(layoutMap(graph, { order }).boxes).toEqual(layout.boxes);
    const more = mapGraph({ ...atlas, order, collections: [...atlas.collections, 'audits'] });
    const grown = layoutMap(more, { order });
    expect(clashes(grown)).toEqual([]);
    expect(orderOf(more, grown).filter((id) => id !== 'collection:audits')).toEqual(order);
  });

  it('gives an issue a line, and a crowded lane one line a node', () => {
    const graph = mapGraph(atlas);
    const layout = layoutMap(graph, { extra: new Map([['queue:refresh', 18]]) });
    expect(layout.boxes.get('queue:refresh')!.h).toBeGreaterThan(layout.boxes.get('cron:digest')!.h);
    expect(clashes(layout)).toEqual([]);
    expect(layoutMap(mapGraph(large)).dense).toEqual(new Set(['jobs', 'data']));
  });

  it('lays out 80 parts in a few frames', () => {
    const graph = mapGraph(large);
    // This thread's own time, so waiting for a busy machine doesn't count, and the quickest of a few:
    // the first is the compiler's too.
    const took = Array.from({ length: 4 }, () => {
      const before = process.threadCpuUsage();
      layoutMap(graph);
      const { user, system } = process.threadCpuUsage(before);
      return (user + system) / 1000;
    });
    expect(Math.min(...took)).toBeLessThan(250);
  });

  it('folds the lanes a selection has nothing to do with, and leaves heights alone', () => {
    const graph = mapGraph(atlas);
    const layout = layoutMap(graph);
    const beside = foldMap(graph, layout, 'queue:refresh', 1010);
    // What it calls, and is called by, folds only once the rest has.
    expect(beside.lanes.map((lane) => lane.folded)).toEqual([false, false, true, false, false]);
    expect(beside.boxes).toEqual(layout.boxes);
    expect(foldMap(graph, layout, 'queue:refresh', 2000).lanes.some((lane) => lane.folded)).toBe(false);
    // No room even folded: the view starts at the selection.
    expect(foldMap(graph, layout, 'collection:items', 420).scrollTo).toBeGreaterThan(200);
  });

  it('rounds a wire’s corners no more than its legs allow', () => {
    expect(
      wirePath([
        [0, 0],
        [20, 0],
        [20, 6],
        [40, 6],
      ]),
    ).toBe('M0,0L17,0Q20,0 20,3L20,3Q20,6 23,6L40,6');
  });
});

describe('the map’s lines', () => {
  it('cuts lines where a wire joins or leaves, and says who runs along each piece', () => {
    const pieces = stretchesOf(
      new Map([
        [
          'a',
          [
            [0, 10],
            [20, 10],
            [20, 40],
            [50, 40],
          ],
        ],
        [
          'b',
          [
            [0, 40],
            [50, 40],
          ],
        ],
      ]),
    ).map(({ at, from, to, wires }) => [at, from, to, [...wires].join()]);
    expect(pieces).toEqual([
      [10, 0, 20, 'a'],
      [20, 10, 40, 'a'],
      [40, 0, 20, 'b'],
      [40, 20, 50, 'a,b'],
    ]);
  });

  it('labels a call on a line of its own, clear of the parts, the other lines and their labels', () => {
    for (const input of [atlas, busy, large]) {
      const layout = layoutMap(mapGraph(input));
      const placed = placeMap(layout, leastWidth(layout) + 200);
      const lines = stretchesOf(placed.wires);
      const parts = [...layout.boxes.values()].map((box): Rect => {
        const { x, width } = placed.lanes[box.lane]!;
        return { x0: x, y0: box.y, x1: x + width, y1: box.y + box.h };
      });
      const taken = [...parts];
      for (const [id, points] of placed.wires) {
        const label = labelAt({ id, points }, 60, lines, taken, () => true);
        if (label === undefined) continue;
        const { x0, x1, y0, y1 } = label;
        expect(taken.filter((part) => part.x0 < x1 && part.x1 > x0 && part.y0 < y1 && part.y1 > y0)).toEqual(
          [],
        );
        const under = lines.filter(({ level, at, from, to }) =>
          level ? at > y0 && at < y1 && from < x1 && to > x0 : at > x0 && at < x1 && from < y1 && to > y0,
        );
        expect(under.map(({ wires }) => [...wires])).toEqual([[id]]);
        taken.push(label);
      }
      expect(taken.length).toBeGreaterThan(parts.length);
    }
  });
});
