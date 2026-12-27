/**
 * The map on a phone: its lanes one under the other, read top to bottom. A part says what it calls
 * under its figures, where the wide map draws wires; those with calls that fail say so in red.
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { fmtPct } from '#domain/format';
import type { Room } from '../../ui/held.ts';
import { Icon } from '../../ui/Icon.ts';
import {
  laneCount,
  laneLabel,
  type MapView,
  PartBody,
  PartLink,
  RouteBody,
  ServerFigures,
} from './canvas.ts';
import { callRate, mapUsd, wireWords } from './figures.ts';
import { EDGE, isFailing, type Lane, type MapWire, SERVER, VISITORS } from './graph.ts';

/** Calls listed under a part before the rest are left to its sheet. */
const CALLS = 4;
/** About what a part gets of the narrowest phone where two share a row. */
const HALF = 160;

export const MapList = <M>(
  h: Html.H<M>,
  view: MapView<M>,
  /** What each lane keeps while some of its figures are read. */
  rooms: ReadonlyArray<Room> = [],
) => {
  const { graph, figures, lens } = view;
  const names = new Map([...graph.nodes, ...graph.routes].map((node) => [node.id, node.name]));
  const calls = (id: string) => {
    const wires = graph.wires
      .filter((wire) => wire.from === id && wire.to !== EDGE && wire.to !== SERVER)
      .toSorted((a, b) => Number(isFailing(b)) - Number(isFailing(a)) || b.calls - a.calls);
    if (wires.length === 0) return null;
    const past = wires.length - CALLS;
    return h.span.class('map-to').children(
      wires.slice(0, past > 1 ? CALLS : wires.length).map((wire) =>
        h.span
          .key(wire.id)
          .attr('data-tone', isFailing(wire) && lens !== 'cost' ? 'bad' : undefined)
          .children(
            Icon(h, 'arrow-right', 's'),
            h.span
              .class('map-to-name')
              .children(
                names.get(wire.to) ?? wire.to,
                said(wire) === undefined ? null : h.span.class('t-secondary').children(` · ${said(wire)}`),
              ),
          ),
      ),
      past > 1 ? h.span.key('more').class('t-secondary').children(`and ${past} more`) : null,
    );
  };
  const said = (wire: MapWire) => wireWords(wire, lens, figures);
  const entry = (from: string, to: string) => {
    const wire = graph.wires.find((each) => each.from === from && each.to === to);
    if (wire === undefined || lens === 'cost') return null;
    return lens === 'errors'
      ? wire.errors === 0
        ? null
        : `${fmtPct(wire.errors / wire.calls)} failed`
      : callRate(wire, figures);
  };
  const between = (lane: Lane): string | null =>
    lane === 'edge' ? entry(VISITORS, EDGE) : lane === 'server' ? entry(EDGE, SERVER) : null;
  const cost = lens === 'cost' ? figures.cost : undefined;
  return h.div.class('map-list').children(
    graph.lanes.map((lane, i) => {
      const nodes = graph.nodes.filter((node) => node.lane === lane);
      const flow = between(lane);
      return h.section
        .key(lane)
        .class('map-list-lane')
        .style(rooms[i] ?? {})
        .attrs({ 'data-lane': lane, 'aria-label': laneLabel(lane) })
        .children(
          flow === null ? null : h.span.class('map-list-flow').children(flow),
          h.h2
            .class('map-list-label')
            .children(
              laneLabel(lane),
              h.span.class('t-secondary').children(laneCount(lane, graph)),
              cost === undefined || lane === 'server' || lane === 'visitors'
                ? null
                : h.b.children(mapUsd(nodes.reduce((n, node) => n + (cost.nodes.get(node.id) ?? 0), 0))),
            ),
          h.div.class('map-list-nodes').children(
            nodes.map((node): View.Content<M> =>
              node.id === SERVER
                ? h.div
                    .key(node.id)
                    .class('map-node map-srv')
                    .attr('data-current', view.selected === SERVER ? '' : undefined)
                    .children(
                      PartLink(h, view, SERVER)
                        .class('map-srv-top')
                        .children(
                          h.span
                            .class('map-nh')
                            .children(Icon(h, node.icon), h.span.class('map-nn').children(node.name)),
                          ServerFigures(h, view),
                        ),
                      h.div.class('map-routes').children(
                        graph.routes.map((route) =>
                          PartLink(h, view, route.id)
                            .key(route.id)
                            .class('map-route')
                            .children(...RouteBody(h, view, route), calls(route.id)),
                        ),
                      ),
                    )
                : PartLink(h, view, node.id)
                    .key(node.id)
                    .class('map-node')
                    .attr('data-type', node.type)
                    .children(
                      ...PartBody(h, view, node, { width: lane === 'data' ? HALF : undefined }),
                      calls(node.id),
                    ),
            ),
          ),
        );
    }),
  );
};
