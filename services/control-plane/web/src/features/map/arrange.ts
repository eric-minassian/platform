/**
 * The order of the map's parts in their lanes, and the level each line runs on, so that as few lines
 * cross as can be found. Calls to one part arrive on one line, and a part's own calls leave on one: a
 * caller's line joins the upright (a trunk) of each part it calls. Parts called by the same callers
 * share a trunk, since every line on it goes to all of them. So lines meet only where a call does.
 *
 * It starts with each part level with its callers, then moves one part at a time for as long as that
 * takes crossings away or, with as many, shortens the lines. The same calls give the same answer.
 */

/** A part, or the place a line takes through a lane it passes. */
export interface Item {
  readonly key: string;
  readonly h: number;
  /** The room it keeps above and below. */
  readonly margin: number;
  /** How far from its middle a line may meet it. */
  readonly reach: number;
  /** Where it stands, for one that can't move; with `open`, its line may run lower. */
  readonly at?: number;
  readonly open?: true;
}

/**
 * The upright in a channel that joins `left`, places in the column before it, to `right`, in the one after.
 */
export interface Trunk {
  readonly left: ReadonlyArray<number>;
  readonly right: ReadonlyArray<number>;
  /** For calls within a column: the place in it the line comes back to. */
  readonly back?: number;
}

export interface ArrangeInput {
  readonly columns: ReadonlyArray<{ readonly items: ReadonlyArray<Item>; readonly top: number }>;
  /** Per column but the first: who in the column before calls each of its items, by place. */
  readonly callers: ReadonlyArray<ReadonlyArray<ReadonlyArray<number>>>;
  /** Per column: the calls within it, caller first. */
  readonly links: ReadonlyArray<ReadonlyArray<readonly [from: number, to: number]>>;
  /** Items in the order they were drawn before: they keep it. */
  readonly held: ReadonlyArray<string>;
}

/** Everything by column, then by an item's place in it. */
export interface Arrangement {
  /** Each column's places, top to bottom. */
  readonly orders: ReadonlyArray<ReadonlyArray<number>>;
  readonly tops: ReadonlyArray<ReadonlyArray<number>>;
  /** The level lines arrive on at each item, and leave it on; and come back on, within its column. */
  readonly arrive: ReadonlyArray<ReadonlyArray<number>>;
  readonly leave: ReadonlyArray<ReadonlyArray<number>>;
  readonly backs: ReadonlyArray<ReadonlyMap<number, number>>;
  /** After each column: its trunks, and the track each stands on; none for a line that's level all along. */
  readonly channels: ReadonlyArray<ReadonlyArray<Trunk & { readonly track: number | undefined }>>;
}

/** What one crossing is worth in px of line: fewer come first, however long the lines get. */
const CROSSING = 2000;
/** Two lines along each other read as one, which is worse than any crossing. */
const OVERLAP = 12_000;
/** Lines nearer than this read as one. */
const APART = 7;
/** A line that turns to run less than this higher or lower reads as a mistake: what it's worth. */
const JOG = 14;
const JOGGED = 60;
/** Room between a part and the one under it that it calls: the line between them, and its arrowhead. */
const LINKED = 26;
/** How far parts move together to take a line off another it runs along. */
const EASED = 14;
/**
 * How many layouts are compared before the best so far is taken, by how many trunks each has to weigh
 * against each other: about what a large map takes 50 ms for.
 */
const TRIES = 600;
const WEIGHED = 250_000;
/** How often moving a few parts at once may lead to nothing better before that's taken for the best. */
const MISSES = 5;

/** More than a column's places: two of them as one number. */
const PLACES = 4096;

/** A trunk with the levels its lines leave and arrive on, and its ends. Weighed anew for each layout. */
interface Drawn {
  readonly trunk: Trunk;
  readonly left: number[];
  readonly right: number[];
  back: number | undefined;
  low: number;
  high: number;
}

const inside = (trunk: Drawn, level: number): boolean => level > trunk.low + 1 && level < trunk.high - 1;

/** A trunk's one caller, whose line may go on past the part it's level with: that's one line, not two. */
const goesOn = (a: Drawn, from: number): boolean => a.trunk.left.length === 1 && a.trunk.left[0] === from;

/** Whether, with `a` before `b`, the line to `a`'s part at `right` runs along one that comes to `b`. */
const runsAlong = (a: Drawn, b: Drawn, right: number): boolean =>
  b.left.some((level, i) => Math.abs(right - level) < APART && !goesOn(a, b.trunk.left[i]!)) ||
  (b.back !== undefined && Math.abs(right - b.back) < APART);

/**
 * What it takes to stand `a` before `b`: the lines crossed, and those run along. `share` is how many
 * trunks a place's one line goes to: it crosses `a` once for all of those past it.
 */
const beside = (a: Drawn, b: Drawn, share: ReadonlyArray<number>): number => {
  let cost = 0;
  for (const level of a.right) if (inside(b, level)) cost += CROSSING;
  for (let i = 0; i < b.left.length; i++) {
    const level = b.left[i]!;
    const from = b.trunk.left[i]!;
    if (inside(a, level)) cost += CROSSING / (share[from]! - (a.trunk.left.includes(from) ? 1 : 0));
    if (goesOn(a, from)) continue;
    for (const other of a.right) if (Math.abs(other - level) < APART) cost += OVERLAP;
  }
  if (b.back !== undefined) {
    if (inside(a, b.back)) cost += CROSSING;
    for (const other of a.right) if (Math.abs(other - b.back) < APART) cost += OVERLAP;
  }
  return cost;
};

/** The middle one, the lower of two; NaN for none. Sorts `values`, a few at most. */
const median = (values: number[]): number => {
  for (let i = 1; i < values.length; i++) {
    const value = values[i]!;
    let to = i;
    for (; to > 0 && values[to - 1]! > value; to--) values[to] = values[to - 1]!;
    values[to] = value;
  }
  return values[(values.length - 1) >> 1] ?? Number.NaN;
};

/** Items called by the same callers, together. */
const trunksOf = (callers: ReadonlyArray<ReadonlyArray<number>>): ReadonlyArray<Trunk> => {
  const groups = new Map<string, { readonly left: ReadonlyArray<number>; readonly right: number[] }>();
  for (const [to, left] of callers.entries()) {
    if (left.length === 0) continue;
    const group = groups.get(left.join());
    if (group === undefined) groups.set(left.join(), { left, right: [to] });
    else group.right.push(to);
  }
  return [...groups.values()];
};

const moved = (order: ReadonlyArray<number>, item: number, to: number): number[] => {
  const rest = order.filter((each) => each !== item);
  rest.splice(to, 0, item);
  return rest;
};

export function arrange({ columns, callers, links, held }: ArrangeInput): Arrangement {
  const from = (c: number, to: number) => callers[c - 1]?.[to] ?? [];
  const to = columns.map(({ items }, c) =>
    items.map((_, i) => (callers[c] ?? []).flatMap((left, right) => (left.includes(i) ? [right] : []))),
  );
  const linked = links.map((of) => new Set(of.flatMap(([a, b]) => [a * PLACES + b, b * PLACES + a])));
  const fixed = columns.map(({ items }) => items.every((item) => item.at !== undefined));

  // The layout being weighed: one set of arrays, written over for each.
  const unset = () => columns.map(({ items }) => items.map(() => Number.NaN));
  const [tops, arrive, leave, wanted] = [unset(), unset(), unset(), unset()];
  const between = callers.map((into) =>
    trunksOf(into).map((trunk): Drawn => ({
      trunk,
      left: trunk.left.map(() => 0),
      right: trunk.right.map(() => 0),
      back: undefined,
      low: 0,
      high: 0,
    })),
  );
  let channels: ReadonlyArray<ReadonlyArray<Drawn>> = [];
  const middle = (c: number, i: number) => tops[c]![i]! + columns[c]!.items[i]!.h / 2;
  /** The least room between an item and the one it stands under. */
  const gap = (c: number, above: number, i: number): number => {
    const { items } = columns[c]!;
    const least = items[above]!.margin + items[i]!.margin;
    return linked[c]!.size > 0 && linked[c]!.has(above * PLACES + i) ? Math.max(least, LINKED) : least;
  };

  /**
   * Puts a column's items where each is level with what it `wanted`, as near as its order allows.
   * Neighbours that would overlap move as one, to where the most of them stay level.
   */
  const settle = (c: number, order: ReadonlyArray<number>): void => {
    const { items, top } = columns[c]!;
    const offsets: number[] = [];
    // The wishes of each block, lowest first; it stands at the middle one.
    const blocks: { at: number; wishes: number[]; size: number }[] = [];
    let offset = 0;
    for (const [n, i] of order.entries()) {
      const item = items[i]!;
      if (n > 0) {
        const above = order[n - 1]!;
        offset += items[above]!.h + gap(c, above, i);
      }
      offsets.push(offset);
      const wish = wanted[c]![i]! - item.h / 2 - offset;
      let block = Number.isNaN(wish)
        ? { at: top, wishes: [] as number[], size: 1 }
        : { at: wish, wishes: [wish], size: 1 };
      // One with nothing to stand level with goes right after the one before it.
      for (let above = blocks.at(-1); above !== undefined; above = blocks.at(-1)) {
        if (above.at <= block.at && block.wishes.length > 0) break;
        blocks.pop();
        const wishes = merged(above.wishes, block.wishes);
        block = { at: wishes[(wishes.length - 1) >> 1] ?? top, wishes, size: above.size + block.size };
      }
      blocks.push(block);
    }
    let n = 0;
    for (const block of blocks)
      for (let k = 0; k < block.size; k++, n++)
        tops[c]![order[n]!] = Math.round(Math.max(top, block.at) + offsets[n]!);
  };

  /**
   * Stands every item, over `rounds`: the first knows only where its callers are, the rest what it calls too.
   */
  const stand = (orders: ReadonlyArray<ReadonlyArray<number>>, rounds: number): void => {
    for (const [c, { items }] of columns.entries())
      for (const [i, item] of items.entries()) tops[c]![i] = item.at ?? Number.NaN;
    const near: number[] = [];
    for (let round = 0; round < rounds; round++)
      for (let c = 0; c < columns.length; c++) {
        if (fixed[c]) continue;
        for (let i = 0; i < wanted[c]!.length; i++) {
          near.length = 0;
          const left = from(c, i);
          // A line that may run lower follows what it goes to, unless it's all there is.
          for (const l of left)
            if (columns[c - 1]!.items[l]!.open !== true || left.length === 1) near.push(middle(c - 1, l));
          if (round > 0 || left.length === 0)
            for (const right of to[c]![i]!) {
              const level = middle(c + 1, right);
              if (!Number.isNaN(level)) near.push(level);
            }
          wanted[c]![i] = median(near);
        }
        settle(c, orders[c]!);
      }
  };

  /** Of `levels`, the one nearest an item's middle that its line may take. */
  const nearest = (c: number, i: number, places: ReadonlyArray<number>, levels: ReadonlyArray<number>) => {
    const { reach, open } = columns[c]!.items[i]!;
    const at = middle(c, i);
    let best: number | undefined;
    for (const place of places) {
      const by = levels[place]! - at;
      if (by < -reach || (by > reach && open !== true) || Number.isNaN(by)) continue;
      if (best === undefined || Math.abs(by) < Math.abs(best - at)) best = at + by;
    }
    return best;
  };

  /** The levels lines leave column `c` and arrive in the next on: the same one, wherever both can take it. */
  const level = (c: number): void => {
    const [out, into] = [leave[c]!, arrive[c + 1] ?? []];
    const [items, next] = [columns[c]!.items, columns[c + 1]?.items ?? []];
    for (const [i, item] of items.entries())
      out[i] = item.reach === 0 && item.open !== true ? middle(c, i) : Number.NaN;
    for (const [i, item] of next.entries())
      into[i] = item.reach === 0 ? middle(c + 1, i) : (nearest(c + 1, i, from(c + 1, i), out) ?? Number.NaN);
    for (const [i, item] of items.entries()) {
      if (!Number.isNaN(out[i])) continue;
      const at = middle(c, i);
      let own = nearest(c, i, to[c]![i]!, into);
      if (own === undefined) {
        // The part it calls that it can be level with the most easily.
        let room = -1;
        for (const right of to[c]![i]!) {
          if (!Number.isNaN(into[right])) continue;
          const [there, { reach }] = [middle(c + 1, right), next[right]!];
          const low = Math.max(item.open === true ? at : at - item.reach, there - reach);
          const high = Math.min(
            item.open === true ? Number.POSITIVE_INFINITY : at + item.reach,
            there + reach,
          );
          if (high - low <= room) continue;
          room = high - low;
          own = Math.min(Math.max(at, low), high);
        }
      }
      out[i] = own ?? at;
      for (const right of to[c]![i]!)
        if (Number.isNaN(into[right])) into[right] = nearest(c + 1, right, [i], out) ?? Number.NaN;
    }
    for (const [i, { reach }] of next.entries()) {
      if (!Number.isNaN(into[i])) continue;
      const at = middle(c + 1, i);
      const own = from(c + 1, i);
      // Off the level of any line it has nothing to do with, or as far from one as it can be.
      let [best, by] = [-1, 0];
      for (let step = 0; step <= 2 * reach && best < APART; step++) {
        const way = step % 2 === 0 ? step / 2 : -(step + 1) / 2;
        if (Math.abs(way) > reach) continue;
        let clear: number = APART;
        for (let l = 0; l < out.length; l++) {
          const apart = Math.abs(out[l]! - at - way);
          if (apart < clear && !own.includes(l)) clear = apart;
        }
        if (clear > best) [best, by] = [clear, way];
      }
      into[i] = at + by;
    }
  };

  /** The trunks of calls within a column, but for two that stand next to each other: those need none. */
  const loops = (c: number, order: ReadonlyArray<number>): ReadonlyArray<Drawn> => {
    if (links[c]!.length === 0) return [];
    const at = new Map(order.map((i, n) => [i, n]));
    const into = new Map<number, number[]>();
    for (const [a, b] of links[c]!)
      if (Math.abs(at.get(a)! - at.get(b)!) !== 1) into.set(b, [...(into.get(b) ?? []), a]);
    return [...into].map(([b, left]): Drawn => {
      const out = left.map((i) => leave[c]![i]!);
      // It comes back beside the line the part's own calls leave on, on the side it comes from.
      const [mid, reach] = [middle(c, b), columns[c]!.items[b]!.reach];
      const side = out[0]! > mid ? 1 : -1;
      const back =
        [side, -side]
          .map((way) => leave[c]![b]! + way * Math.min(12, reach))
          .find((y) => Math.abs(y - mid) <= reach + 1) ?? mid + side * reach;
      return {
        trunk: { left, right: [], back: b },
        left: out,
        right: [],
        back,
        low: Math.min(...out, back),
        high: Math.max(...out, back),
      };
    });
  };

  const shares = (c: number, drawn: ReadonlyArray<Drawn>): ReadonlyArray<number> => {
    const share = columns[c]!.items.map(() => 0);
    for (const { trunk } of drawn) for (const i of trunk.left) share[i]!++;
    return share;
  };

  /** Weighs the lines between items where they stand: crossings, then how far lines run and lanes reach. */
  const measure = (orders: ReadonlyArray<ReadonlyArray<number>>): number => {
    let total = 0;
    channels = columns.map((_, c) => {
      level(c);
      const drawn = [...(between[c] ?? []), ...loops(c, orders[c]!)];
      const share = shares(c, drawn);
      for (const each of drawn) {
        if (each.back === undefined) {
          const { left, right } = each.trunk;
          for (let i = 0; i < left.length; i++) each.left[i] = leave[c]![left[i]!]!;
          for (let i = 0; i < right.length; i++) each.right[i] = arrive[c + 1]![right[i]!]!;
          each.low = Math.min(...each.left, ...each.right);
          each.high = Math.max(...each.left, ...each.right);
        }
        total += each.high - each.low;
        for (const a of each.left)
          for (const b of each.right) if (a !== b && Math.abs(a - b) < JOG) total += JOGGED;
      }
      for (let i = 0; i < drawn.length; i++)
        for (let j = i + 1; j < drawn.length; j++) {
          const [a, b] = [drawn[i]!, drawn[j]!];
          // Clear of each other, they cross in neither order.
          if (a.high + APART < b.low || b.high + APART < a.low) continue;
          const first = beside(a, b, share);
          if (first > 0) total += Math.min(first, beside(b, a, share));
        }
      const last = orders[c]!.at(-1);
      if (last !== undefined) total += (tops[c]![last]! + columns[c]!.items[last]!.h) * 0.3;
      return drawn;
    });
    return total;
  };

  const weigh = (orders: ReadonlyArray<ReadonlyArray<number>>, rounds: number): number => {
    stand(orders, rounds);
    return measure(orders);
  };
  const track = () => channels.map((drawn, c) => tracked(drawn, shares(c, drawn)));

  /**
   * Parts that stand as close as they may, moved together until a line to one of them no longer runs
   * along another's.
   */
  const ease = (orders: ReadonlyArray<ReadonlyArray<number>>, before: number): void => {
    let least = before;
    const along = track().flatMap((drawn, c) =>
      drawn.flatMap((a, n) =>
        a.trunk.right.flatMap((i, k) =>
          drawn.slice(n + 1).some((b) => runsAlong(a, b, a.right[k]!)) ? [{ c: c + 1, i }] : [],
        ),
      ),
    );
    for (const { c, i } of along) {
      const [order, { items, top }] = [orders[c]!, columns[c]!];
      const [at, foot] = [tops[c]!, (place: number) => tops[c]![place]! + items[place]!.h];
      const spare = (n: number) => at[order[n]!]! - foot(order[n - 1]!) - gap(c, order[n - 1]!, order[n]!);
      let first = order.indexOf(i);
      let last = first;
      while (first > 0 && spare(first) < 1) first--;
      while (last < order.length - 1 && spare(last + 1) < 1) last++;
      const [up, down] = [
        first === 0 ? at[order[0]!]! - top : spare(first),
        last === order.length - 1 ? EASED : spare(last + 1),
      ];
      const shift = (by: number) => {
        for (let n = first; n <= last; n++) at[order[n]!]! += by;
      };
      let best = 0;
      for (let by = -Math.min(EASED, up); by <= Math.min(EASED, down); by++) {
        shift(by);
        const weight = measure(orders);
        shift(-by);
        if (weight < least - 0.01) [least, best] = [weight, by];
      }
      shift(best);
    }
    measure(orders);
  };

  const orders = search();
  const weights = [1, 2, 3, 4].map((rounds) => weigh(orders, rounds));
  ease(orders, weigh(orders, weights.indexOf(Math.min(...weights)) + 1));
  return {
    orders,
    tops,
    arrive,
    leave,
    backs: channels.map(
      (drawn) =>
        new Map(
          drawn.flatMap(({ trunk, back }) =>
            trunk.back === undefined || back === undefined ? [] : [[trunk.back, back] as const],
          ),
        ),
    ),
    channels: track().map((drawn) => drawn.map(({ trunk, track: on }) => ({ ...trunk, track: on }))),
  };

  function search(): ReadonlyArray<ReadonlyArray<number>> {
    const rank = new Map(held.map((key, i) => [key, i]));
    const kept = columns.map(({ items }, c) =>
      fixed[c]
        ? items.map((_, i) => i)
        : items
            .flatMap((item, i) => (rank.has(item.key) ? [i] : []))
            .toSorted((a, b) => rank.get(items[a]!.key)! - rank.get(items[b]!.key)!),
    );
    const free = columns.flatMap(({ items }, c) =>
      fixed[c]
        ? []
        : items
            .flatMap((item, i) => (rank.has(item.key) ? [] : [{ c, i, key: item.key }]))
            .toSorted((a, b) => (a.key < b.key ? -1 : 1)),
    );
    let tried = kept.map((order, c) => [...order, ...free.flatMap((each) => (each.c === c ? [each.i] : []))]);
    if (free.length === 0) return tried;
    let least = weigh(tried, 2);
    if (kept.every((order, c) => fixed[c] || order.length === 0)) {
      // Each lane by what its parts are level with, over again for as long as that helps.
      const next = tried.map((order) => [...order]);
      for (let round = 0; round < 6; round++) {
        for (const c of columns.keys()) {
          if (fixed[c]) continue;
          stand(next, round === 0 ? 1 : 2);
          const wish = wanted[c]!.map((y) => (Number.isNaN(y) ? Number.MAX_VALUE : y));
          next[c]!.sort((a, b) => wish[a]! - wish[b]!);
        }
        const weight = weigh(next, 2);
        if (weight < least) {
          least = weight;
          tried = next.map((order) => [...order]);
        }
      }
    }
    // Then one part at a time to where it's best, until none is better elsewhere. A large map's parts
    // look only a few places either way.
    const pairs = between.reduce((n, drawn) => n + drawn.length ** 2, 0);
    let tries = Math.min(TRIES, Math.ceil(WEIGHED / Math.max(1, pairs)));
    const reach = Math.ceil(tries / free.length / 2);
    const climb = (): void => {
      for (let better = true; better;) {
        better = false;
        for (const { c, i } of free) {
          const before = tried[c]!;
          const at = before.indexOf(i);
          let best = before;
          const last = Math.min(before.length - 1, at + reach);
          for (let place = Math.max(0, at - reach); place <= last && tries > 0; place++) {
            if (place === at) continue;
            tries--;
            tried[c] = moved(before, i, place);
            const weight = weigh(tried, 2);
            if (weight > least - 0.01) continue;
            least = weight;
            best = tried[c]!;
            better = true;
          }
          tried[c] = best;
        }
      }
    };
    climb();
    // A few parts moved at once can lead to a better one yet. The numbers are the same each time.
    let seed = 1;
    const pick = (n: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };
    let [found, fewest] = [tried, least];
    for (let misses = 0; misses < MISSES && tries > 0; misses++) {
      tried = found.map((order) => [...order]);
      for (let kick = 0; kick < 3; kick++) {
        const { c, i } = free[pick(free.length)]!;
        tried[c] = moved(tried[c]!, i, pick(tried[c]!.length));
      }
      tries--;
      least = weigh(tried, 2);
      climb();
      if (least > fewest - 0.01) continue;
      [found, fewest, misses] = [tried, least, 0];
    }
    return found;
  }
}

/** Two sorted lists as one. */
const merged = (a: ReadonlyArray<number>, b: ReadonlyArray<number>): number[] => {
  const all: number[] = [];
  let i = 0;
  for (const value of a) {
    while (i < b.length && b[i]! < value) all.push(b[i++]!);
    all.push(value);
  }
  while (i < b.length) all.push(b[i++]!);
  return all;
};

/**
 * The trunks of a channel left to right, in the order that crosses least, each on the first track it's clear
 * on.
 */
function tracked(
  drawn: ReadonlyArray<Drawn>,
  share: ReadonlyArray<number>,
): ReadonlyArray<Drawn & { readonly track: number | undefined }> {
  const cost = drawn.map((a) => drawn.map((b) => (a === b ? 0 : beside(a, b, share))));
  let order = drawn
    .map((_, i) => i)
    .toSorted((a, b) => drawn[a]!.low - drawn[b]!.low || drawn[a]!.high - drawn[b]!.high || a - b);
  for (let better = true; better;) {
    better = false;
    for (const i of order) {
      const at = order.indexOf(i);
      // What it saves to stand before each of the others in turn, from its place out both ways.
      let [least, to] = [0, at];
      for (const way of [-1, 1]) {
        let change = 0;
        for (let n = at + way; n >= 0 && n < order.length; n += way) {
          const other = order[n]!;
          change += way * (cost[other]![i]! - cost[i]![other]!);
          if (change < least - 0.01) [least, to] = [change, n];
        }
      }
      if (to === at) continue;
      order = moved(order, i, to);
      better = true;
    }
  }
  const tracks = new Map<number, number>();
  return order.map((i, n) => {
    const each = drawn[i]!;
    const { low, high } = each;
    if (high - low < 1) return { ...each, track: undefined };
    let track = 0;
    for (const before of order.slice(0, n)) {
      const on = tracks.get(before);
      if (on !== undefined && drawn[before]!.low < high + 8 && drawn[before]!.high > low - 8)
        track = Math.max(track, on + 1);
    }
    tracks.set(i, track);
    return { ...each, track };
  });
}
