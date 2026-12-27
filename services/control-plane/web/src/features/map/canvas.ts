import type { View } from 'effect/ui';
/**
 * The map as drawn: lanes with their parts, and the calls between them as wires with an arrowhead
 * at the end that's called. Every part and every labelled wire is a link to itself (`item` in the
 * address), so it opens in a new tab like any other; a plain click opens it beside the map.
 *
 * Calls share a line where they leave a part or arrive at one, so the pointer finds stretches of line,
 * not wires: a stretch shared by a part's calls is the part's.
 *
 * A wire's label shows while the part or wire it belongs to is traced or in focus, and always for
 * calls that fail. One that would lie on a part, on another line or label, or on a line it shares with
 * others that show isn't drawn: the inspector has it.
 */
import type { Html } from 'effect/ui/html';
import { Icon } from '../../ui/Icon.ts';
import { SkeletonText } from '../../ui/parts.ts';
import { plain } from '../../ui/rows.ts';
import {
  type Bit,
  isFiring,
  type Lens,
  type Line,
  linesOf,
  type MapFigures,
  mapUsd,
  routeFigure,
  serverFigures,
  troubleOf,
  wireWidth,
  wireWords,
} from './figures.ts';
import {
  isFailing,
  type Lane,
  type MapGraph,
  type MapNode,
  type MapWire,
  MORE_ROUTES,
  SERVER,
  traceOf,
} from './graph.ts';
import { type MapLayout, NAME_LETTER, type PlacedMap, wirePath } from './layout.ts';
import { labelAt, ownerOf, type Rect, type Stretch } from './lines.ts';
import { ghostNode } from './undeclared.ts';

/** What the canvas and the phone's list both draw from. */
export interface MapView<M> {
  readonly graph: MapGraph;
  readonly figures: MapFigures;
  readonly lens: Lens;
  /** The part or wire open beside the map. */
  readonly selected: string | undefined;
  readonly href: (id: string) => string;
  readonly open: (id: string) => M;
}

export interface CanvasView<M> extends MapView<M> {
  readonly layout: MapLayout;
  readonly placed: PlacedMap;
  /** The lines of `placed`, cut where wires join and leave them. */
  readonly stretches: ReadonlyArray<Stretch>;
  /** The part or wire whose path stands out; the rest recedes. */
  readonly traced: string | undefined;
}

const LANE_LABEL: Readonly<Record<Lane, string>> = {
  visitors: 'Visitors',
  edge: 'Edge',
  server: 'Server',
  jobs: 'Jobs',
  data: 'Data',
};

export const laneLabel = (lane: Lane): string => LANE_LABEL[lane];
/** How many a lane holds: "6 routes" for the server, "3" for the rest. */
export const laneCount = (lane: Lane, graph: MapGraph): string | undefined => {
  if (lane === 'visitors' || lane === 'edge') return undefined;
  if (lane === 'server') {
    const n = graph.routes.length + Math.max(0, graph.foldedRoutes.length - 1);
    return n === 0 ? undefined : `${n} ${n === 1 ? 'route' : 'routes'}`;
  }
  return String(
    graph.nodes.filter((node) => node.lane === lane).length + Math.max(0, graph.foldedHosts.length - 1),
  );
};

/** A part or a wire as the link to itself: a plain click opens it here. */
export const PartLink = <M>(h: Html.H<M>, view: MapView<M>, id: string) =>
  h.a
    .attrs({
      href: view.href(id),
      draggable: 'false',
      'data-part': id,
      'data-item': id,
      'aria-current': view.selected === id ? 'true' : undefined,
    })
    .on('click', (click) => (plain(click) ? view.open(id) : undefined), { preventDefault: true });

const bit = <M>(h: Html.H<M>, value: Bit): View.Input<M> =>
  typeof value === 'string'
    ? value
    : 'strong' in value
      ? h.b.children(value.strong)
      : h.span.class('mono').children(value.code);

const wordsOf = (value: Line['bits'][number]): string =>
  typeof value === 'string' ? value : 'strong' in value ? value.strong : value.code;

const withSpaces = <T>(items: ReadonlyArray<T>): ReadonlyArray<T | string> =>
  items.flatMap((item, i) => (i === 0 ? [item] : [' ', item]));

/** A line of figures under a part's name. */
export const FigureLine = <M>(h: Html.H<M>, line: Line, key: string) =>
  h.span
    .key(key)
    .class('map-fig')
    .attr('data-tone', line.tone)
    .children(
      h.span
        .class('map-figt')
        .children(
          ...(line.reading === true
            ? [SkeletonText(h, line.bits.map(wordsOf).join(' '))]
            : withSpaces(line.bits.map((each) => bit(h, each)))),
        ),
      line.share === undefined
        ? null
        : h.span
            .class('map-share')
            .attr('aria-hidden', 'true')
            .children(h.i.style({ width: `${Math.max(2, line.share * 100)}%` })),
      line.share === undefined
        ? null
        : h.span.class('map-share-pct').children(`${Math.round(line.share * 100)}%`),
    );

/** Failed runs by hour, the last day: a firing job's. */
const Fails = <M>(h: Html.H<M>, trend: ReadonlyArray<number>) => {
  const top = Math.max(1, ...trend);
  return h.span
    .class('map-fails')
    .attrs({ 'aria-hidden': 'true', title: 'Failed runs by hour, last 24 hours' })
    .children(
      trend.map((n, i) =>
        h.i
          .key(String(i))
          .attr('data-hot', n > 0 && n >= top / 4 ? '' : undefined)
          .style({ height: `${n === 0 ? 1 : Math.max(2, (n / top) * 14)}px` }),
      ),
    );
};

/** The failures by hour a firing part draws; undefined where nothing fires or none are kept. */
export const failsOf = (id: string, figures: MapFigures): ReadonlyArray<number> | undefined => {
  const firing = figures.issues.get(id)?.find((issue) => issue.status === 'firing');
  return firing?.trend?.some((n) => n > 0) ? firing.trend : undefined;
};

const LINE_H = 18;
/** The room parts take under their figures for what's wrong with them (`layoutMap`'s `extra`). */
export const extraRoom = (graph: MapGraph, figures: MapFigures): ReadonlyMap<string, number> =>
  new Map(
    graph.nodes.flatMap((node) => {
      if (node.lane !== 'jobs' && node.lane !== 'data') return [];
      const lines =
        (troubleOf(node.id, figures) === undefined ? 0 : 1) +
        (failsOf(node.id, figures) === undefined ? 0 : 1);
      return lines === 0 ? [] : [[node.id, lines * LINE_H] as const];
    }),
  );

/**
 * What a part is goes first where its name needs the room: its icon says it too. About 5.6px a letter at
 * 12px.
 */
const hasRoom = (node: MapNode, firing: boolean, width: number | undefined): boolean =>
  width === undefined ||
  51 +
    node.name.length * NAME_LETTER +
    (node.what === undefined ? 0 : 2 + node.what.length * 5.6) +
    (firing ? 64 : 0) <=
    width;

/** A part's name, what it is and whether it's firing, then its figures. */
export const PartBody = <M>(
  h: Html.H<M>,
  view: MapView<M>,
  node: MapNode,
  options: { readonly dense?: boolean | undefined; readonly width?: number | undefined } = {},
): ReadonlyArray<View.Content<M>> => {
  const { figures, lens } = view;
  const firing = isFiring(node.id, figures);
  const figureLines = linesOf(node, lens, figures);
  const trouble =
    (lens === 'traffic' || lens === 'errors') && node.type !== 'visitors' && node.type !== 'edge'
      ? troubleOf(node.id, figures)
      : undefined;
  const lines = options.dense ? figureLines.slice(0, 1) : [...figureLines, ...(trouble ? [trouble] : [])];
  const fails = options.dense || trouble === undefined ? undefined : failsOf(node.id, figures);
  return [
    h.span
      .key('head')
      .class('map-nh')
      .children(
        Icon(h, node.icon),
        h.span.class('map-nn').children(node.name),
        node.what === undefined || options.dense || !hasRoom(node, firing, options.width)
          ? null
          : h.span.class('map-nk').children(node.what),
        firing
          ? h.span
              .class('map-firing')
              .children(h.span.class('dot').attr('data-tone', 'bad'), options.dense ? null : 'Firing')
          : null,
      ),
    ...lines.map((line, i) => FigureLine(h, line, String(i))),
    ...(fails === undefined ? [] : [Fails(h, fails).key('fails')]),
  ];
};

/** `GET /api/search` as the server lists it: the method, the path, its figure. */
export const RouteBody = <M>(
  h: Html.H<M>,
  view: MapView<M>,
  route: MapNode,
): ReadonlyArray<View.Content<M> | string> => {
  const { text, tone, dot } = routeFigure(route, view.graph.foldedRoutes, view.lens, view.figures);
  return [
    ...RouteName(h, route),
    h.span
      .key('figure')
      .class('map-rt')
      .attr('data-tone', tone)
      .children(
        dot ? h.span.class('dot').attrs({ 'data-tone': 'bad', title: 'Fails 1% of requests or more' }) : null,
        text,
      ),
  ];
};
const RouteName = <M>(h: Html.H<M>, route: MapNode): ReadonlyArray<View.Content<M> | string> => {
  if (route.id === MORE_ROUTES) return [h.span.key('more').class('map-more').children(route.name)];
  const [method, ...path] = route.name.split(' ');
  return [
    h.span.key('method').class('map-m').children(method),
    ' ',
    h.span.key('path').class('map-p').children(path.join(' ')),
  ];
};

export const ServerFigures = <M>(h: Html.H<M>, view: MapView<M>) =>
  h.span
    .class('map-srv-figs')
    .children(
      serverFigures(view.lens, view.figures).map((figure) =>
        h.span
          .key(figure.label)
          .children(
            h.span
              .class('map-srv-label')
              .children(
                figure.tone === undefined ? null : h.span.class('dot').attr('data-tone', figure.tone),
                figure.label,
              ),
            ' ',
            h.b.children(figure.value),
          ),
      ),
    );

/** Calls fewer than this part of the busiest part's are drawn faint: they're many, and carry little. */
const MINOR = 0.1;

/** A label's room: characters at 11px, and its padding. */
const labelWidth = (text: string) => text.length * 5.9 + 10;
export const MapCanvas = <M>(h: Html.H<M>, view: CanvasView<M>) => {
  const { graph, layout, placed, stretches, lens, selected, figures } = view;
  const traced = view.traced === undefined ? undefined : traceOf(graph, view.traced);
  const on = (id: string) => (traced?.nodes.has(id) ? '' : undefined);
  const wireOn = (id: string) => (traced?.wires.has(id) ? '' : undefined);
  const nodes = graph.nodes.flatMap((node): ReadonlyArray<View.Content<M>> => {
    const box = layout.boxes.get(node.id);
    if (box === undefined) return [];
    const lane = placed.lanes[box.lane]!;
    const at = {
      left: `${lane.x}px`,
      top: `${box.y}px`,
      width: `${lane.width}px`,
      height: `${box.h}px`,
    };
    const folded = layout.lanes[box.lane]!.folded;
    if (node.id === SERVER)
      return [
        h.div
          .key(node.id)
          .class('map-node map-srv')
          .attrs({
            'data-folded': folded ? '' : undefined,
            'data-current': selected === SERVER ? '' : undefined,
            'data-on': on(SERVER),
          })
          .style(at)
          .children(
            PartLink(h, view, SERVER)
              .class('map-srv-top')
              .children(
                h.span
                  .class('map-nh')
                  .children(Icon(h, node.icon), h.span.class('map-nn').children(node.name)),
                folded ? null : ServerFigures(h, view),
              ),
            h.div.class('map-routes').children(
              graph.routes.map((route) =>
                PartLink(h, view, route.id)
                  .key(route.id)
                  .class('map-route')
                  .attrs({ 'data-on': on(route.id), title: route.mono ? route.name : undefined })
                  .children(...(folded ? RouteName(h, route) : RouteBody(h, view, route))),
              ),
            ),
          ),
      ];
    const dense = layout.dense.has(node.lane);
    return [
      PartLink(h, view, node.id)
        .key(node.id)
        .class('map-node')
        .attrs({
          'data-type': node.type,
          'data-folded': folded ? '' : undefined,
          'data-dense': dense ? '' : undefined,
          'data-on': on(node.id),
          title: node.what === undefined ? node.name : `${node.name} · ${node.what}`,
        })
        .style(at)
        .children(
          ...(folded
            ? [
                h.span
                  .class('map-nh')
                  .children(
                    Icon(h, node.icon),
                    h.span.class('map-nn').children(node.name),
                    isFiring(node.id, figures)
                      ? h.span.class('dot').attrs({ 'data-tone': 'bad', title: 'Firing' })
                      : null,
                  ),
                dense || node.what === undefined ? null : h.span.class('map-nk').children(node.what),
              ]
            : PartBody(h, view, node, { dense, width: lane.width })),
        ),
    ];
  });

  const most = Math.max(0, ...graph.wires.map((wire) => wire.calls));
  const few =
    MINOR * Math.max(0, ...graph.wires.flatMap((wire) => (wire.uses.length > 0 ? [wire.calls] : [])));
  const isQuiet = (wire: MapWire) => lens === 'cost' || (lens === 'errors' && wire.errors === 0);
  const drawn = graph.wires.flatMap((wire) => {
    const points = placed.wires.get(wire.id);
    if (points === undefined || points.length < 2) return [];
    return [{ wire, points, failing: isFailing(wire), on: traced?.wires.has(wire.id) === true }];
  });
  // Where calls share a line, what stands out is drawn over the rest, and the busier over the others.
  const stacked = drawn.toSorted(
    (a, b) =>
      Number(a.on) - Number(b.on) ||
      Number(a.failing) - Number(b.failing) ||
      Number(isQuiet(b.wire)) - Number(isQuiet(a.wire)) ||
      a.wire.calls - b.wire.calls,
  );
  const wires = stacked.map(({ wire, points, failing }): View.Content<M> => {
    const width = wireWidth(wire, lens, most);
    const [tip, before] = [points.at(-1)!, points.at(-2)!];
    const level = tip[1] === before[1];
    const way = Math.sign(level ? tip[0] - before[0] : tip[1] - before[1]) || 1;
    /** `by` px back from the tip along the wire, and `aside` px off it. */
    const from = (by: number, aside = 0) =>
      level ? ([tip[0] - way * by, tip[1] + aside] as const) : ([tip[0] + aside, tip[1] - way * by] as const);
    // The arrowhead grows with its wire, so a 6px line doesn't end in a 7px tip.
    const half = 3.5 + Math.max(0, width - 1.5) * 0.6;
    const long = 6 + Math.max(0, width - 1.5) * 0.8;
    const path = wirePath([...points.slice(0, -1), from(long - 1)]);
    const state = {
      'data-failing': failing && lens !== 'cost' ? '' : undefined,
      'data-quiet': isQuiet(wire) ? '' : undefined,
      'data-minor': lens === 'traffic' && wire.calls < few ? '' : undefined,
      'data-current': selected === wire.id ? '' : undefined,
      'data-on': wireOn(wire.id),
    };
    return h.g
      .key(wire.id)
      .class('map-wire')
      .attrs(state)
      .children(
        h.path.class('map-line').attrs({ d: path, 'stroke-width': width.toFixed(2) }),
        h.polygon.class('map-arrow').attrs({
          points: [tip, from(long, -half), from(long, half)].map((at) => at.join()).join(' '),
        }),
        h.circle.class('map-port').attrs({ cx: String(points[0]![0]), cy: String(points[0]![1]), r: '2.6' }),
        failing && lens !== 'cost' ? h.path.class('map-flow').attr('d', path) : null,
      );
  });
  const known = new Map(graph.wires.map((wire) => [wire.id, wire]));
  const hits = stretches.flatMap((stretch) => {
    const owner = ownerOf(stretch, known);
    if (owner === undefined) return [];
    const { level, at, from, to } = stretch;
    return [
      h.path
        .key(`${level ? 'y' : 'x'}${at}:${from}`)
        .class('map-hit')
        .attrs({ 'data-part': owner, d: level ? `M${from},${at}H${to}` : `M${at},${from}V${to}` })
        .on('click', view.open(owner)),
    ];
  });

  // Failing calls' labels first, since they always show, then the traced ones, then the rest: those
  // show one path at a time, so only what shows with them is in their way.
  const boxes = [...layout.boxes.values()].map((box): Rect => {
    const lane = placed.lanes[box.lane]!;
    return { x0: lane.x - 2, y0: box.y - 1, x1: lane.x + lane.width + 2, y1: box.y + box.h + 1 };
  });
  const ghost = selected === undefined ? undefined : ghostNode(selected, layout, placed);
  if (ghost !== undefined)
    boxes.push({ x0: ghost.x, y0: ghost.y, x1: ghost.x + ghost.w, y1: ghost.y + ghost.h });
  const shown: Rect[] = [...boxes];
  const lit: ReadonlySet<string> = traced?.wires ?? new Set();
  const litStretches = stretches.filter((stretch) => [...stretch.wires].some((id) => lit.has(id)));
  const labels = drawn
    .flatMap((each) => {
      const text = wireWords(each.wire, lens, figures);
      return text === undefined ? [] : [{ ...each, text }];
    })
    .toSorted((a, b) => Number(b.failing) - Number(a.failing) || Number(b.on) - Number(a.on))
    .flatMap(({ wire, points, text, failing, on: tracedToo }) => {
      // One that always shows needs a stretch of its own, and keeps its place whatever else shows.
      const place = (lines: ReadonlyArray<Stretch>) =>
        labelAt(
          { id: wire.id, points },
          labelWidth(text),
          lines,
          shown,
          (id) => failing || (tracedToo && lit.has(id)),
        );
      // With no room clear of every line, a traced one's may lie on those that recede.
      const at = place(stretches) ?? (tracedToo ? place(litStretches) : undefined);
      if (at === undefined) return [];
      if (failing || tracedToo) shown.push(at);
      return [
        PartLink(h, view, wire.id)
          .key(wire.id)
          .class('map-label')
          .attrs({
            'data-failing': failing ? '' : undefined,
            'data-on': wireOn(wire.id),
            'aria-label': wireName(graph, wire, text),
          })
          .style({ left: `${at.x0}px`, top: `${at.y0}px`, width: `${at.x1 - at.x0}px` })
          .children(text),
      ];
    });

  const cost = lens === 'cost' ? figures.cost : undefined;
  return h.div
    .class('map-canvas')
    .style({ width: `${placed.width}px`, height: `${placed.height}px` })
    .children(
      h.svg
        .key('wires')
        .class('map-svg')
        .attrs({
          width: String(placed.width),
          height: String(placed.height),
          viewBox: `0 0 ${placed.width} ${placed.height}`,
          'aria-hidden': 'true',
        })
        .children(...wires, h.g.key('hits').children(hits)),
      ...layout.lanes.map((lane, i) =>
        h.div
          .key(`lane:${lane.key}`)
          .class('map-lane')
          .style({ left: `${placed.lanes[i]!.x}px`, width: `${lane.width}px` })
          .children(
            laneLabel(lane.key),
            lane.folded ? null : h.span.class('map-lane-n').children(laneCount(lane.key, graph)),
            cost === undefined || lane.folded
              ? null
              : h.span.class('map-lane-cost').children(mapUsd(laneCost(lane.key, graph, cost.nodes))),
          ),
      ),
      ...nodes,
      ghost === undefined
        ? null
        : h.div
            .key('ghost')
            .class('map-node')
            .attrs({ 'data-type': 'ghost', 'data-current': '', 'data-on': '' })
            .style({
              left: `${ghost.x}px`,
              top: `${ghost.y}px`,
              width: `${ghost.w}px`,
              height: `${ghost.h}px`,
            })
            .children(
              h.span
                .class('map-nh')
                .children(
                  Icon(h, ghost.part.icon),
                  h.span.class('map-nn').children(ghost.part.name),
                  h.span.class('map-nk').children('not declared'),
                ),
              h.span.class('map-fig').children(h.span.class('mono').children(ghost.part.key)),
            ),
      ...labels,
    );
};

/** What a lane's parts cost: the server's is its routes'. */
const laneCost = (lane: Lane, graph: MapGraph, costs: ReadonlyMap<string, number>): number =>
  lane === 'server'
    ? [...costs].reduce((n, [id, usd]) => (id.startsWith('route:') ? n + usd : n), 0)
    : graph.nodes.filter((node) => node.lane === lane).reduce((n, node) => n + (costs.get(node.id) ?? 0), 0);

const nameIn = (graph: MapGraph, id: string): string =>
  [...graph.nodes, ...graph.routes].find((node) => node.id === id)?.name ?? id;

/** "Calls from refresh to items: 66/min". */
const wireName = (graph: MapGraph, wire: MapWire, text: string) =>
  `Calls from ${nameIn(graph, wire.from)} to ${nameIn(graph, wire.to)}: ${text}`;
