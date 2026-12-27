/**
 * The map's lines as the eye has them. Calls share a line where they leave a part or arrive at one,
 * so what a stretch of line stands for depends on who runs along it: one call, or a part's.
 */
import type { MapWire } from './graph.ts';

type Point = readonly [x: number, y: number];

/** A level or an upright piece of line, with the wires that run along all of it. */
export interface Stretch {
  readonly level: boolean;
  /** Its y when it's level, its x when it's upright. */
  readonly at: number;
  readonly from: number;
  readonly to: number;
  readonly wires: ReadonlySet<string>;
}

/** Every stretch of every wire, cut where a wire joins or leaves it. */
export function stretchesOf(wires: ReadonlyMap<string, ReadonlyArray<Point>>): ReadonlyArray<Stretch> {
  const lines = new Map<string, { id: string; at: number; from: number; to: number }[]>();
  for (const [id, points] of wires)
    for (let i = 1; i < points.length; i++) {
      const [[x, y], [px, py]] = [points[i]!, points[i - 1]!];
      const level = y === py;
      if (level && x === px) continue;
      const [at, a, b] = level ? [y, px, x] : [x, py, y];
      const key = `${level ? 'y' : 'x'}${at.toFixed(1)}`;
      const piece = { id, at, from: Math.min(a, b), to: Math.max(a, b) };
      const known = lines.get(key);
      if (known === undefined) lines.set(key, [piece]);
      else known.push(piece);
    }
  return [...lines].flatMap(([key, pieces]) => {
    const cuts = [...new Set(pieces.flatMap(({ from, to }) => [from, to]))].toSorted((a, b) => a - b);
    return cuts.slice(1).flatMap((to, i): ReadonlyArray<Stretch> => {
      const from = cuts[i]!;
      const along = pieces.filter((piece) => piece.from <= from && piece.to >= to);
      return along.length === 0 || to - from < 0.5
        ? []
        : [
            {
              level: key.startsWith('y'),
              at: along[0]!.at,
              from,
              to,
              wires: new Set(along.map(({ id }) => id)),
            },
          ];
    });
  });
}

/** What a stretch stands for: its one call, or the part that all its calls leave or arrive at. */
export function ownerOf(stretch: Stretch, wires: ReadonlyMap<string, MapWire>): string | undefined {
  const along = [...stretch.wires].flatMap((id) => wires.get(id) ?? []);
  const [first] = along;
  if (first === undefined) return undefined;
  if (along.length === 1) return first.id;
  if (along.every((wire) => wire.to === first.to)) return first.to;
  return along.every((wire) => wire.from === first.from) ? first.from : undefined;
}

export interface Rect {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** A label's height, and the least it keeps from a line it isn't about. */
const LABEL_H = 16;
const CLEAR = 3;
/** Clear of a turn, or of a wire's port. */
const TURN = 8;
/** Clear of the arrowhead at a wire's end. */
const TIP = 14;

/**
 * Where a wire's label goes: on the longest level stretch of it that has room, clear of the parts and
 * labels in `taken` and of every other line. It says whose calls it counts, so nothing in `others`
 * may share the stretch with it; undefined where there's no such place.
 */
export function labelAt(
  wire: { readonly id: string; readonly points: ReadonlyArray<Point> },
  width: number,
  stretches: ReadonlyArray<Stretch>,
  taken: ReadonlyArray<Rect>,
  others: (id: string) => boolean,
): Rect | undefined {
  const tip = wire.points.at(-1);
  let best: { readonly from: number; readonly to: number; readonly y: number } | undefined;
  // Neighbouring stretches of its own line are one place to stand, whoever has joined it by then.
  const own = stretches
    .filter(
      (each) =>
        each.level && each.wires.has(wire.id) && ![...each.wires].some((id) => id !== wire.id && others(id)),
    )
    .toSorted((a, b) => a.at - b.at || a.from - b.from);
  const runs: { y: number; from: number; to: number }[] = [];
  for (const { at, from, to } of own) {
    const last = runs.at(-1);
    if (last !== undefined && last.y === at && Math.abs(last.to - from) < 0.5) last.to = to;
    else runs.push({ y: at, from, to });
  }
  for (const { y, from, to } of runs) {
    const [top, foot] = [y - LABEL_H / 2, y + LABEL_H / 2];
    const blocks = [
      ...taken
        .filter((rect) => rect.y0 < foot && rect.y1 > top)
        .map(({ x0, x1 }) => [x0 - 2, x1 + 2] as const),
      ...stretches.flatMap((each) =>
        each.level
          ? each.at !== y && Math.abs(each.at - y) < LABEL_H / 2 + 1
            ? [[each.from, each.to] as const]
            : []
          : each.from < foot && each.to > top
            ? [[each.at - CLEAR, each.at + CLEAR] as const]
            : [],
      ),
    ].toSorted((a, b) => a[0] - b[0]);
    const end = tip !== undefined && tip[1] === y && Math.abs(tip[0] - to) < 1 ? to - TIP : to - TURN;
    const start = tip !== undefined && tip[1] === y && Math.abs(tip[0] - from) < 1 ? from + TIP : from + TURN;
    let at = start;
    for (const [x0, x1] of [...blocks, [end, end] as const]) {
      const room = Math.min(x0, end) - at;
      if (room >= width && (best === undefined || room > best.to - best.from))
        best = { from: at, to: at + room, y };
      at = Math.max(at, x1);
    }
  }
  if (best === undefined) return undefined;
  const middle = (best.from + best.to) / 2;
  const x0 = Math.min(best.to - width, Math.max(best.from, middle - width / 2));
  return { x0, y0: best.y - LABEL_H / 2, x1: x0 + width, y1: best.y + LABEL_H / 2 };
}
