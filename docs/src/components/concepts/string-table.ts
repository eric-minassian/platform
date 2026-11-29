/**
 * Answers computed at build time travel to an island as its props, which are
 * part of the page. They repeat the same few strings (keys, ids, lines) across
 * every combination a figure offers, so each string goes once into a table
 * and the tree holds its index. Every leaf of a packed tree must be a string.
 */

export type Leaves = string | readonly Leaves[] | { readonly [key: string]: Leaves };

/** A packed tree: JSON, so the island gets one string prop rather than Astro's encoding of every array. */
export type Packed<T extends Leaves> = string & { readonly __tree?: T };

export function pack<T extends Leaves>(tree: T): Packed<T> {
  const strings: string[] = [];
  const at = new Map<string, number>();
  const walk = (v: Leaves): unknown => {
    if (typeof v === 'string') {
      let i = at.get(v);
      if (i === undefined) {
        i = strings.push(v) - 1;
        at.set(v, i);
      }
      return i;
    }
    if (Array.isArray(v)) return v.map(walk);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
  };
  return JSON.stringify({ strings, tree: walk(tree) });
}

export function unpack<T extends Leaves>(json: Packed<T>): T {
  const { strings, tree } = JSON.parse(json) as { strings: string[]; tree: unknown };
  const walk = (v: unknown): unknown => {
    if (typeof v === 'number') return strings[v];
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object')
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(tree) as T;
}
