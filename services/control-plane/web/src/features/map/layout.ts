/**
 * Where the map draws everything. Lanes run left to right, and every part's height on the page comes
 * from the parts and the calls alone: never from a figure, the lens or the width of the window, so
 * nothing moves as figures refresh, a lens changes or the inspector opens. Only x follows the width
 * (`placeMap`): lanes narrow a little where there's little of it, and what's left goes to the channels
 * between them, where lines turn.
 *
 * Calls that pass a lane on their way (a route's to a collection, past the jobs) take a place of their
 * own in it, between its nodes: one line for the parts the same callers call. `arrange.ts` says in
 * which order parts stand, and where lines run, so that few of them cross.
 */
import { arrange, type Arrangement, type Item } from './arrange.ts';
import { EDGE, type Lane, type MapGraph, type MapNode, SERVER, VISITORS } from './graph.ts';

const TOP = 40;
const PAD = 16;
/** The server's own rows: its name, its three figures, then a row per route. */
export const SERVER_HEAD = 34;
export const SERVER_FIGURES = 38;
export const ROUTE_ROW = 28;
const SERVER_ROWS = SERVER_HEAD + SERVER_FIGURES + 3;
const SERVER_FOOT = 5;
/** Where visitors reach the edge and the edge the server: one straight line. */
const ENTRY_Y = TOP + 56;

const VISITORS_H = 88;
const EDGE_H = 70;
const NODE_H = 52;
/** A lane with more nodes than this draws each on one line. */
const ROOMY = 14;
const DENSE_H = 34;
/** The room under the server for what the edge serves past it. */
const UNDER = 24;
/** How near a node's corners a line may meet it. */
const CORNER = 12;

/** What each lane needs to say all it has, and the least it's drawn at: its figures whole, its names cut. */
const LANE_WIDTH: Readonly<Record<Lane, { readonly width: number; readonly least: number }>> = {
  visitors: { width: 112, least: 104 },
  edge: { width: 124, least: 106 },
  server: { width: 312, least: 236 },
  jobs: { width: 190, least: 152 },
  data: { width: 216, least: 160 },
};
/** A part's icon and the room around its name; a letter of it, at 13px. */
const NAME_ROOM = 45;
export const NAME_LETTER = 6.9;
/**
 * A route's method, rate and the room around its path; a letter of it, at 12px in the code font: 7.2px, more
 * where a zoomed map rounds it.
 */
const PATH_ROOM = 130;
const PATH_LETTER = 7.5;
/** A lane folded away from the selection: each node its icon and name. */
export const FOLDED = 128;
/** What a view that starts at a lane shows of the channel before it. */
const ASIDE = 16;
/** The room before a channel's first track, and after its last: a turn, and an arrowhead. */
const BEFORE = 14;
const AFTER = 20;
/** The least between two tracks, and the most. */
const TRACK = 8;
const TRACK_MOST = 16;
/** What a wire's label takes of a level stretch: "429 × 48", and "fetch 8.1/min" beside the inspector. */
const LABEL_ROOM = 64;
const WORDS_ROOM = 84;

/** An x that depends on the window's width: a side of a lane, or a track in the channel after one. */
type X =
  | { readonly lane: number; readonly side: 'left' | 'right' | 'middle'; readonly by: number }
  | { readonly channel: number; readonly track: number };
type Point = readonly [x: X, y: number];

export interface MapBox {
  readonly lane: number;
  readonly y: number;
  readonly h: number;
}
interface Channel {
  readonly tracks: number;
  readonly min: number;
  readonly max: number;
  /** Its part of the width left over. */
  readonly share: number;
  /** The side of its tracks where labels have room: by the parts that call, or by those called. */
  readonly labels: 'before' | 'after' | undefined;
}
interface LaneRoom {
  readonly key: Lane;
  readonly width: number;
  readonly least: number;
  /** Between the two: the width that has its names whole. */
  readonly named: number;
  readonly folded: boolean;
}
export interface MapLayout {
  readonly height: number;
  readonly lanes: ReadonlyArray<LaneRoom>;
  /** After each lane but the last; the last lane's own when jobs in it send to each other. */
  readonly channels: ReadonlyArray<Channel>;
  readonly boxes: ReadonlyMap<string, MapBox>;
  /** The middle of each route's row. */
  readonly rows: ReadonlyMap<string, number>;
  readonly wires: ReadonlyMap<string, ReadonlyArray<Point>>;
  /** The lanes whose nodes have one line. */
  readonly dense: ReadonlySet<Lane>;
  /** The parts of the jobs' and data's lanes, and the lines that pass, in the order they stand. */
  readonly order: ReadonlyArray<string>;
  /** Where the view starts, for a layout wider than it (`foldMap`). */
  readonly scrollTo?: number;
}

export interface LayoutOptions {
  /** Parts in the order they were first drawn (`orderOf`): they keep it. */
  readonly order?: ReadonlyArray<string> | undefined;
  /** Room parts take under their figures, for what's wrong with them. */
  readonly extra?: ReadonlyMap<string, number> | undefined;
}

/** A lane as `arrange` sees it: its items, and the calls that reach each from the lane before. */
interface Stand {
  /** The lane the lines after it start from. */
  readonly lane: number;
  readonly items: ReadonlyArray<Item>;
  readonly callers: ReadonlyArray<ReadonlyArray<number>>;
}

const place = (key: string, h: number, margin: number): Item => ({
  key,
  h,
  margin,
  reach: h === 0 ? 0 : h / 2 - Math.min(CORNER, h / 3),
});

export function layoutMap(graph: MapGraph, options: LayoutOptions = {}): MapLayout {
  const { order, extra } = options;
  const laneAt = (lane: Lane) => graph.lanes.indexOf(lane);
  const nodesIn = (lane: Lane) => graph.nodes.filter((node) => node.lane === lane);
  const dense: ReadonlySet<Lane> = new Set(
    (['jobs', 'data'] as const).filter((lane) => nodesIn(lane).length > ROOMY),
  );
  const heightOf = (node: MapNode): number =>
    dense.has(node.lane) ? DENSE_H : NODE_H + (extra?.get(node.id) ?? 0);

  const boxes = new Map<string, MapBox>();
  const rows = new Map<string, number>();
  for (const node of graph.nodes) {
    const lane = laneAt(node.lane);
    if (node.id === VISITORS) boxes.set(node.id, { lane, y: ENTRY_Y - VISITORS_H / 2, h: VISITORS_H });
    if (node.id === EDGE) boxes.set(node.id, { lane, y: ENTRY_Y - EDGE_H / 2, h: EDGE_H });
    if (node.id === SERVER)
      boxes.set(node.id, {
        lane,
        y: TOP,
        h: SERVER_ROWS + Math.max(1, graph.routes.length) * ROUTE_ROW + SERVER_FOOT,
      });
  }
  graph.routes.forEach((route, i) => rows.set(route.id, TOP + SERVER_ROWS + ROUTE_ROW * i + ROUTE_ROW / 2));

  // ── The columns lines run between: the routes with the edge's own line, the jobs, the data ──
  const [edge, server] = [boxes.get(EDGE), boxes.get(SERVER)];
  const jobs = nodesIn('jobs');
  const data = nodesIn('data');
  const into = new Map<string, string[]>();
  for (const wire of graph.wires) {
    const known = into.get(wire.to);
    if (known === undefined) into.set(wire.to, [wire.from]);
    else known.push(wire.from);
  }
  const jobIds = new Set(jobs.map((job) => job.id));
  const isOuter = (id: string) => rows.has(id) || id === EDGE;
  const servesStores = data.some((node) => into.get(node.id)?.includes(EDGE) === true);
  const outer: ReadonlyArray<Item> = [
    ...[...rows].map(([key, at]) => ({ key, h: 0, margin: 0, reach: 0, at })),
    ...(edge === undefined || !servesStores
      ? []
      : server === undefined
        ? [{ ...place(EDGE, edge.h, 0), at: edge.y }]
        : // What the edge serves goes from its foot, under the server.
          [{ key: EDGE, h: 0, margin: 0, reach: 0, at: server.y + server.h + UNDER, open: true as const }]),
  ];
  // Parts the same routes call pass the jobs as one line.
  const passes = new Map<string, { readonly from: ReadonlyArray<string>; readonly to: string[] }>();
  if (jobs.length > 0)
    for (const node of data) {
      const from = (into.get(node.id) ?? []).filter(isOuter);
      if (from.length === 0) continue;
      const pass = passes.get(from.join());
      if (pass === undefined) passes.set(from.join(), { from, to: [node.id] });
      else pass.to.push(node.id);
    }
  const passOf = new Map(
    [...passes.values()].flatMap(({ to }) => to.map((id) => [id, passKey(to)] as const)),
  );

  const stands: Stand[] = [];
  const add = (lane: number, items: ReadonlyArray<Item>, from: (key: string) => ReadonlyArray<string>) => {
    if (items.length === 0) return;
    const before = new Map(stands.at(-1)?.items.map((item, i) => [item.key, i]));
    stands.push({
      lane,
      items,
      callers: items.map((item) =>
        from(item.key)
          .flatMap((key) => before.get(key) ?? [])
          .toSorted((a, b) => a - b),
      ),
    });
  };
  add(server === undefined ? laneAt('edge') : laneAt('server'), outer, () => []);
  const passing = new Map([...passes.values()].map((pass) => [passKey(pass.to), pass.from]));
  const margin = (lane: Lane) => (dense.has(lane) ? 5 : 10);
  add(
    laneAt('jobs'),
    [
      ...jobs.map((job) => place(job.id, heightOf(job), margin('jobs'))),
      ...[...passing.keys()].map((key) => place(key, 0, 7)),
    ],
    (key) => passing.get(key) ?? into.get(key) ?? [],
  );
  add(
    laneAt('data'),
    data.map((node) => place(node.id, heightOf(node), margin('data'))),
    (key) =>
      jobs.length === 0
        ? (into.get(key) ?? [])
        : [...(into.get(key) ?? []).filter((id) => jobIds.has(id)), ...[passOf.get(key) ?? []].flat()],
  );

  const placeIn = stands.map(({ items }) => new Map(items.map((item, i) => [item.key, i])));
  const sends = graph.wires.filter((wire) => jobIds.has(wire.from) && jobIds.has(wire.to));
  const jobsAt = stands.findIndex((stand) => jobs.length > 0 && stand.lane === laneAt('jobs'));
  const arranged = arrange({
    columns: stands.map(({ items }) => ({ items, top: TOP })),
    callers: stands.slice(1).map((stand) => stand.callers),
    links: stands.map((_, c) =>
      c === jobsAt
        ? sends.map((wire) => [placeIn[c]!.get(wire.from)!, placeIn[c]!.get(wire.to)!] as const)
        : [],
    ),
    held: order ?? [],
  });
  for (const [c, stand] of stands.entries())
    for (const [i, item] of stand.items.entries())
      if (item.at === undefined && !item.key.startsWith(PASS))
        boxes.set(item.key, { lane: stand.lane, y: arranged.tops[c]![i]!, h: item.h });

  // ── Each wire's points ──
  const wires = new Map<string, ReadonlyArray<Point>>();
  const straight = (from: Lane, to: Lane): ReadonlyArray<Point> => [
    [{ lane: laneAt(from), side: 'right', by: 0 }, ENTRY_Y],
    [{ lane: laneAt(to), side: 'left', by: 0 }, ENTRY_Y],
  ];
  if (edge !== undefined) wires.set(`${VISITORS}>${EDGE}`, straight('visitors', 'edge'));
  if (edge !== undefined && server !== undefined) wires.set(`${EDGE}>${SERVER}`, straight('edge', 'server'));

  /** Where a line from `from` turns on its way to `to`, in the channel after column `c`. */
  const turn = (c: number, from: number, to: number): ReadonlyArray<Point> => {
    const [start, end] = [arranged.leave[c]![from]!, arranged.arrive[c + 1]![to]!];
    const trunk = arranged.channels[c]!.find((each) => each.right.includes(to));
    if (Math.abs(start - end) < 1 || trunk?.track === undefined) return [];
    const x = { channel: stands[c]!.lane, track: trunk.track };
    return [
      [x, start],
      [x, end],
    ];
  };
  for (const wire of graph.wires) {
    if (wires.has(wire.id)) continue;
    const first = placeIn.findIndex((places) => places.has(wire.from));
    const last = placeIn.findIndex((places) => places.has(wire.to));
    if (first === -1 || last < first) continue;
    const from = placeIn[first]!.get(wire.from)!;
    const to = placeIn[last]!.get(wire.to)!;
    if (first === last) {
      wires.set(wire.id, within(stands[first]!, arranged, first, from, to));
      continue;
    }
    const start = arranged.leave[first]![from]!;
    const points: Point[] = [];
    if (wire.from === EDGE && edge !== undefined && server !== undefined) {
      const foot = { lane: edge.lane, side: 'middle', by: 0 } as const;
      points.push([foot, edge.y + edge.h], [foot, start]);
    } else points.push([{ lane: stands[first]!.lane, side: 'right', by: 0 }, start]);
    if (last - first === 1) points.push(...turn(first, from, to));
    else {
      const by = placeIn[first + 1]!.get(passOf.get(wire.to)!)!;
      points.push(...turn(first, from, by), ...turn(first + 1, by, to));
    }
    points.push([{ lane: stands[last]!.lane, side: 'left', by: 0 }, arranged.arrive[last]![to]!]);
    wires.set(wire.id, points);
  }

  const channels = graph.lanes.map((lane, i): Channel => {
    const c = stands.findIndex((stand) => stand.lane === i);
    const lines = arranged.channels[c] ?? [];
    const tracks = Math.max(0, ...lines.map(({ track }) => (track ?? -1) + 1));
    if (i === graph.lanes.length - 1)
      return { tracks, min: tracks === 0 ? 0 : BEFORE + tracks * TRACK, max: 0, share: 0, labels: undefined };
    if (lines.length === 0) return { tracks, min: 16, max: 96, share: 0.1, labels: undefined };
    const min = BEFORE + Math.max(0, tracks - 1) * TRACK + AFTER;
    return {
      tracks,
      min,
      max: Math.max(320, min + LABEL_ROOM),
      share: lane === 'server' && jobs.length > 0 ? 0.36 : 0.44,
      labels: i === graph.lanes.length - 2 ? 'after' : undefined,
    };
  });
  const bottoms = [
    ...[...boxes.values()].map((box) => box.y + box.h),
    ...[...wires.values()].flatMap((points) => points.map(([, y]) => y)),
  ];
  return {
    height: Math.max(...bottoms, TOP + NODE_H) + 24,
    lanes: graph.lanes.map((key) => {
      const { width, least } = LANE_WIDTH[key];
      const names =
        key === 'server'
          ? graph.routes.map(({ name }) => PATH_ROOM + (name.length - name.indexOf(' ') - 1) * PATH_LETTER)
          : graph.nodes
              .filter((node) => node.lane === key)
              .map(({ name }) => NAME_ROOM + name.length * NAME_LETTER);
      return { key, width, least, named: Math.min(width, Math.max(least, ...names)), folded: false };
    }),
    channels,
    boxes,
    rows,
    wires,
    dense,
    order: stands.flatMap(({ items }, c) =>
      arranged.orders[c]!.flatMap((i) => (items[i]!.at === undefined ? [items[i]!.key] : [])),
    ),
  };
}

const PASS = '|';
const passKey = (to: ReadonlyArray<string>) => `${PASS}${to.join(PASS)}`;

/** A job's call to another: straight to the one next to it, else out and back beside the lane. */
function within(
  stand: Stand,
  arranged: Arrangement,
  c: number,
  from: number,
  to: number,
): ReadonlyArray<Point> {
  const order = arranged.orders[c]!;
  const down = order.indexOf(to) - order.indexOf(from);
  const top = (i: number) => arranged.tops[c]![i]!;
  const foot = (i: number) => top(i) + stand.items[i]!.h;
  if (Math.abs(down) === 1) {
    // Two that call each other: a line each way.
    const x = { lane: stand.lane, side: 'middle', by: down > 0 ? 0 : 14 } as const;
    return down > 0
      ? [
          [x, foot(from)],
          [x, top(to)],
        ]
      : [
          [x, top(from)],
          [x, foot(to)],
        ];
  }
  const trunk = arranged.channels[c]!.find((each) => each.back === to);
  if (trunk?.track === undefined) return [];
  const [start, back] = [arranged.leave[c]![from]!, arranged.backs[c]!.get(to)!];
  const side = { lane: stand.lane, side: 'right', by: 0 } as const;
  const x = { channel: stand.lane, track: trunk.track };
  return [
    [side, start],
    [x, start],
    [x, back],
    [side, back],
  ];
}

/** Every part in the order it's drawn, lane by lane: what a later layout is given to keep it. */
export const orderOf = (graph: MapGraph, layout: MapLayout): ReadonlyArray<string> => [
  ...graph.routes.map((route) => route.id),
  ...layout.order,
];

const widthWith = (layout: MapLayout, lane: 'least' | 'named'): number =>
  layout.lanes.reduce((n, each) => n + each[lane], 0) +
  layout.channels.reduce((n, channel) => n + channel.min, 0) +
  2 * PAD;
/** The narrowest the map is drawn. */
export const leastWidth = (layout: MapLayout): number => widthWith(layout, 'least');
/** The narrowest that has every name whole. */
export const namedWidth = (layout: MapLayout): number => widthWith(layout, 'named');

export interface PlacedMap {
  readonly width: number;
  readonly height: number;
  readonly lanes: ReadonlyArray<{ readonly x: number; readonly width: number }>;
  readonly wires: ReadonlyMap<string, ReadonlyArray<readonly [x: number, y: number]>>;
}

/** The layout in a window `width` wide: where each lane starts, and every wire's points. */
export function placeMap(layout: MapLayout, width: number): PlacedMap {
  const widths = layout.lanes.map((lane) => lane.least);
  const channels = layout.channels.map((channel) => channel.min);
  /** Gives `sizes` up to what each wants of `room`, or the same part of it, and says what's left. */
  const give = (room: number, sizes: number[], wants: ReadonlyArray<number>): number => {
    const all = wants.reduce((a, b) => a + b, 0);
    const part = all === 0 ? 0 : Math.min(1, room / all);
    wants.forEach((want, i) => (sizes[i]! += want * part));
    return room - all * part;
  };
  // Names come first, then what's said beside them, then the labels' room; the rest goes to the
  // channels by their share.
  let room = give(
    Math.max(0, width - leastWidth(layout)),
    widths,
    layout.lanes.map((lane) => lane.named - lane.least),
  );
  room = give(
    room,
    widths,
    layout.lanes.map((lane) => lane.width - lane.named),
  );
  room = give(
    room,
    channels,
    layout.channels.map((channel) => (channel.labels === undefined ? 0 : LABEL_ROOM)),
  );
  // What a full channel can't take goes to the others.
  for (let pass = 0; pass < channels.length && room > 0.5; pass++) {
    const open = layout.channels.map((channel, i) => (channels[i]! < channel.max - 0.5 ? channel.share : 0));
    const shares = open.reduce((a, b) => a + b, 0);
    if (shares === 0) break;
    const each = room / shares;
    room = give(
      room,
      channels,
      open.map((share, i) =>
        share === 0 ? 0 : Math.min(each * share, layout.channels[i]!.max - channels[i]!),
      ),
    );
  }
  const lanes: { x: number; width: number }[] = [];
  let x = PAD;
  for (const [i, lane] of widths.entries()) {
    lanes.push({ x, width: lane });
    x += lane + channels[i]!;
  }
  const xOf = (at: X): number => {
    if ('channel' in at) {
      const { tracks, labels } = layout.channels[at.channel]!;
      const lane = lanes[at.channel]!;
      const free = Math.max(0, channels[at.channel]! - BEFORE - AFTER);
      const gaps = Math.max(1, tracks - 1);
      const step = Math.min(
        TRACK_MOST,
        Math.max((free - (labels === undefined ? 0 : LABEL_ROOM)) / gaps, Math.min(free / gaps, TRACK)),
      );
      // The tracks draw together and to one side, to leave the labels room on the other.
      const spare = free - (tracks - 1) * step;
      const aside = labels === undefined ? spare / 2 : Math.max(0, spare - LABEL_ROOM) / 2;
      return lane.x + lane.width + BEFORE + (labels === 'before' ? spare - aside : aside) + at.track * step;
    }
    const lane = lanes[at.lane]!;
    return lane.x + (at.side === 'left' ? 0 : at.side === 'right' ? lane.width : lane.width / 2) + at.by;
  };
  return {
    width: x + PAD,
    height: layout.height,
    lanes,
    wires: new Map(
      [...layout.wires].map(([id, points]) => [id, points.map(([at, y]) => [xOf(at), y] as const)] as const),
    ),
  };
}

/**
 * The layout beside the inspector, in a view `width` wide. The selection's own lanes stay whole. Of the
 * rest, those it has no call with fold first, then its callers', then those it calls; the farther ones
 * and the wider ones before the others. A folded lane still names every node, so the map reads
 * around the selection. Still too wide, the view starts where the selection and the most of its
 * neighbours show whole (`scrollTo`).
 */
export function foldMap(
  graph: MapGraph,
  layout: MapLayout,
  selected: string,
  width: number,
  /** The lane it goes in, for a part the map doesn't have. */
  into?: number,
): MapLayout {
  const laneOf = (id: string): number =>
    layout.rows.has(id) ? graph.lanes.indexOf('server') : (layout.boxes.get(id)?.lane ?? into ?? 0);
  const [up, down] = [new Set<number>(), new Set<number>()];
  const wire = graph.wires.find((each) => each.id === selected);
  const own = laneOf(wire === undefined ? selected : wire.to);
  if (wire !== undefined) {
    if (laneOf(wire.from) !== own) up.add(laneOf(wire.from));
  } else
    for (const each of graph.wires) {
      if (each.from === selected || (selected === SERVER && layout.rows.has(each.from)))
        down.add(laneOf(each.to));
      if (each.to === selected) up.add(laneOf(each.from));
    }
  const distance = (lane: number) => Math.abs(own - lane);
  const rank = (lane: number) => (down.has(lane) ? 2 : up.has(lane) ? 1 : 0);
  const foldable = layout.lanes
    .map((_, i) => i)
    .filter((i) => i !== own && layout.lanes[i]!.width > FOLDED)
    .toSorted(
      (a, b) =>
        rank(a) - rank(b) || distance(b) - distance(a) || layout.lanes[b]!.width - layout.lanes[a]!.width,
    );
  const folded = new Set<number>();
  const build = (): MapLayout => ({
    ...layout,
    lanes: layout.lanes.map((lane, i) =>
      folded.has(i) ? { ...lane, width: FOLDED, least: FOLDED, named: FOLDED, folded: true } : lane,
    ),
    channels: layout.channels.map((channel, i) => {
      // Its calls are labelled where each still runs alone: by the parts that call it, and by those it calls.
      const labels =
        channel.tracks === 0
          ? undefined
          : i < own && up.has(i)
            ? 'before'
            : i >= own && down.has(i + 1)
              ? 'after'
              : undefined;
      if (labels !== undefined) return { ...channel, labels, min: channel.min + WORDS_ROOM };
      return { ...channel, labels, share: folded.has(i) || folded.has(i + 1) ? 0 : channel.share };
    }),
  });
  let next = build();
  for (const lane of foldable) {
    if (leastWidth(next) <= width) return next;
    folded.add(lane);
    next = build();
  }
  if (leastWidth(next) <= width) return next;
  const { lanes, width: whole } = placeMap(next, 0);
  const end = (lane: number) => lanes[lane]!.x + lanes[lane]!.width;
  let shown = { from: own, to: own, score: -1 };
  for (let from = 0; from <= own; from++)
    for (let to = own; to < lanes.length; to++) {
      if (end(to) - lanes[from]!.x + 2 * ASIDE > width) continue;
      const inView = (kin: ReadonlySet<number>) =>
        [...kin].filter((lane) => lane >= from && lane <= to).length;
      const score = inView(down) * 101 + inView(up) * 100 + (to - from) * 0.1;
      if (score > shown.score) shown = { from, to, score };
    }
  const middle = (lanes[shown.from]!.x + end(shown.to)) / 2;
  return { ...next, scrollTo: Math.max(0, Math.min(whole - width, middle - width / 2)) };
}

/** px. How round a wire's corners are. */
const BEND = 7;

/** A path of right angles with their corners rounded. */
export function wirePath(points: ReadonlyArray<readonly [x: number, y: number]>): string {
  const n = (v: number) => String(Math.round(v * 10) / 10);
  const [first] = points;
  if (first === undefined) return '';
  let path = `M${n(first[0])},${n(first[1])}`;
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i]!;
    const next = points[i + 1];
    if (next === undefined) {
      path += `L${n(x)},${n(y)}`;
      continue;
    }
    const [px, py] = points[i - 1]!;
    const before = Math.hypot(x - px, y - py);
    const after = Math.hypot(next[0] - x, next[1] - y);
    if (before === 0 || after === 0) continue;
    const r = Math.min(BEND, before / 2, after / 2);
    path += `L${n(x - ((x - px) / before) * r)},${n(y - ((y - py) / before) * r)}Q${n(x)},${n(y)} ${n(
      x + ((next[0] - x) / after) * r,
    )},${n(y + ((next[1] - y) / after) * r)}`;
  }
  return path;
}
