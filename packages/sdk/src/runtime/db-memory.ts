import {
  createKeyMapper,
  type KeyMapperOptions,
  keyPart,
  type QueryAllOptions,
  stripInternal,
} from '@ericminassian/platform-core';
import { Effect, Equal, Predicate } from 'effect';
import { InvalidCursor } from '../api.ts';
import {
  type Backend,
  ConditionFailed,
  type Doc,
  DocumentExists,
  DocumentNotFound,
  type Store,
  type StoreWrite,
  TransactionCanceled,
} from './db.ts';

/** A transaction write in memory: whether its condition holds, and the row it leaves. */
interface MemoryWrite extends StoreWrite {
  readonly holds: () => boolean;
  /** The item's row afterwards (`null`: deleted, `undefined`: unchanged), built without touching the table. */
  readonly row: () => Doc | null | undefined;
}

/**
 * A table in memory: items are stored exactly as DynamoDB would hold them
 * (`toItem`), so partition, sort and index keys, `begins_with`/range
 * conditions (string comparisons, like DynamoDB's) and cursors behave the same.
 * Cursors are bound to their query like sealed ones, but not encrypted. Every
 * read sees every earlier write, so `consistent` only has its index check.
 * Transactions check every condition before applying any write.
 */
export function memoryBackend(): Backend<MemoryWrite> {
  const table = new Map<string, Doc>();

  const collection = (name: string, options: KeyMapperOptions<Doc>): Store<MemoryWrite> => {
    const m = createKeyMapper(name, options);
    const what = `collection "${name}"`;
    const at = m.itemId;

    /** `existing` with `patch` applied: `undefined`/`null` remove a field; key fields stay. */
    const patched = (existing: Doc, patch: Doc): Doc => {
      const next: Doc = { ...existing };
      for (const [f, v] of Object.entries(patch)) {
        if (m.keyFields.has(f)) continue;
        if (v === undefined || v === null) delete next[f];
        else next[f] = v;
      }
      return next;
    };

    return {
      get: (key) => Effect.sync(() => stripInternal(table.get(at(key)))),

      put: (item) => Effect.sync(() => void table.set(at(item), m.toItem(item))),

      insert: (item) =>
        Effect.suspend((): Effect.Effect<void, DocumentExists> => {
          const k = at(item);
          if (table.has(k)) return Effect.fail(new DocumentExists({ collection: name }));
          table.set(k, m.toItem(item));
          return Effect.void;
        }),

      update: (key, patch, condition) =>
        Effect.suspend((): Effect.Effect<Doc, DocumentNotFound | ConditionFailed> => {
          m.assertKeyUnchanged(key, patch);
          const k = at(key);
          const existing = stripInternal(table.get(k));
          if (!existing) return Effect.fail(new DocumentNotFound({ collection: name }));
          if (condition && !meets(existing, condition))
            return Effect.fail(new ConditionFailed({ collection: name }));
          const next = patched(existing, patch);
          table.set(k, m.toItem(next));
          return Effect.succeed(next);
        }),

      // The same steps as the UpdateItem in db.ts: set the key, fill what's
      // missing from `create`, then ADD. Index and TTL attributes follow from
      // `toItem`, as the DynamoDB store brings them in line after its write.
      increment: (key, amounts, create) =>
        Effect.suspend((): Effect.Effect<Doc, DocumentNotFound> => {
          m.checkIncrement(key, amounts, create);
          const k = at(key);
          const existing = stripInternal(table.get(k));
          if (!existing && !create) return Effect.fail(new DocumentNotFound({ collection: name }));
          const next: Doc = { ...existing };
          for (const f of m.keyFields) next[f] = key[f];
          for (const [f, v] of Object.entries(create ?? {}))
            if (next[f] === undefined && v !== undefined) next[f] = v;
          for (const [f, by] of Object.entries(amounts)) {
            // Only a missing counter starts at 0; DynamoDB can't ADD to a stored null.
            const now = next[f] === undefined ? 0 : next[f];
            if (typeof now !== 'number' || !Number.isFinite(now))
              return Effect.die(
                new Error(`${what}: cannot increment "${f}": it holds ${JSON.stringify(now)}`),
              );
            next[f] = addDecimal(now, by);
          }
          table.set(k, m.toItem(next));
          return Effect.succeed(next);
        }),

      delete: (key) => Effect.sync(() => void table.delete(at(key))),

      // Every key is mapped before anything is written, as DynamoDB's store does.
      putMany: (items) =>
        Effect.sync(() => {
          const rows = items.map((item) => [at(item), m.toItem(item)] as const);
          for (const [k, row] of rows) table.set(k, row);
        }),

      deleteMany: (keys) =>
        Effect.sync(() => {
          for (const k of keys.map(at)) table.delete(k);
        }),

      query: (values, q) =>
        Effect.suspend(() => {
          const { items, scope, order, pkAttr, skAttr } = matching(values, q);
          let rest = items;
          if (q.cursor !== undefined) {
            const start = openMemoryCursor(q.cursor, scope);
            if (!start)
              return Effect.fail(
                new InvalidCursor({
                  message:
                    'Invalid cursor: pass back a cursor this query returned, with the same partition and conditions',
                }),
              );
            rest = items.filter((i) => (q.reverse ? order(start, i) : order(i, start)) > 0);
          }
          const page = q.limit ? rest.slice(0, q.limit) : rest;
          // Like DynamoDB, a page that stopped at `limit` has a cursor even when nothing follows.
          const last = q.limit && page.length === q.limit ? page.at(-1) : undefined;
          const lastKey = last && {
            pk: last.pk,
            sk: last.sk,
            [pkAttr]: last[pkAttr],
            [skAttr]: last[skAttr],
          };
          return Effect.succeed({
            items: page.map((i) => stripInternal(i)!),
            cursor: lastKey && Buffer.from(JSON.stringify({ scope, key: lastKey })).toString('base64url'),
          });
        }),

      queryAll: (values, q) => Effect.sync(() => matching(values, q).items.map((i) => stripInternal(i)!)),

      tx: {
        put: (item, ifNotExists) => {
          const k = at(item);
          const row = m.toItem(item);
          return { id: k, holds: () => !ifNotExists || !table.has(k), row: () => row };
        },
        update: (key, patch) => {
          m.assertKeyUnchanged(key, patch);
          // Refuses the patches DynamoDB's store can't apply without a read; the item is rebuilt whole here.
          m.derivedForPatch(key, patch);
          const k = at(key);
          return {
            id: k,
            holds: () => table.has(k),
            row: () => m.toItem(patched(stripInternal(table.get(k))!, patch)),
          };
        },
        delete: (key) => {
          const k = at(key);
          return { id: k, holds: () => true, row: () => null };
        },
        check: (key, exists) => {
          const k = at(key);
          return { id: k, holds: () => table.has(k) === exists, row: () => undefined };
        },
      },
    };

    /** The query's items in order, and the scope its cursors are bound to (as `cursorScope` in db.ts). */
    function matching(values: Doc, q: QueryAllOptions) {
      let pkAttr = 'pk';
      let skAttr = 'sk';
      let pkValue: string;
      const ix = m.queryIndex(q);
      if (ix) {
        pkAttr = `gsi${ix.slot}pk`;
        skAttr = `gsi${ix.slot}sk`;
        pkValue = `${name}#${ix.name}#${keyPart(values, ix.partition, what)}`;
      } else {
        pkValue = `${name}#${keyPart(values, m.partition, what)}`;
      }
      const matches = sortCondition(q);
      const order = (a: Doc, b: Doc) =>
        compare(a[skAttr], b[skAttr]) || compare(a.pk, b.pk) || compare(a.sk, b.sk);
      const items = [...table.values()]
        .filter((i) => i[pkAttr] === pkValue && matches(String(i[skAttr])))
        .toSorted(q.reverse ? (a, b) => order(b, a) : order);
      const { beginsWith, between, gt, gte, lt, lte } = q;
      const scope = JSON.stringify([q.index ?? null, pkValue, { beginsWith, between, gt, gte, lt, lte }]);
      return { items, scope, order, pkAttr, skAttr };
    }
  };

  return {
    collection,
    transact: (writes) =>
      Effect.suspend(() => {
        const failed = writes.flatMap((w, i) => (w.holds() ? [] : [i]));
        if (failed.length) return Effect.fail(new TransactionCanceled({ failed }));
        // Every row is built before any is stored, so one that throws (a defect) leaves the table as it was.
        const rows = writes.map((w) => [w.id, w.row()] as const);
        for (const [id, row] of rows) {
          if (row === null) table.delete(id);
          else if (row) table.set(id, row);
        }
        return Effect.void;
      }),
  };
}

/** Whether `doc` holds `condition`'s values, compared as DynamoDB's `=` compares; `null`: absent or null. */
function meets(doc: Doc, condition: Doc): boolean {
  return Object.entries(condition).every(([f, v]) =>
    v === null ? doc[f] === undefined || doc[f] === null : Equal.equals(doc[f], v),
  );
}

/**
 * `a + b` the way DynamoDB adds numbers, in decimal: 0.1 + 0.2 is 0.3. Each
 * operand is the decimal its shortest form spells, which is what DynamoDB
 * receives for a JavaScript number.
 */
function addDecimal(a: number, b: number): number {
  const parse = (n: number) => {
    const [, sign, int, frac = '', exp = '0'] = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(n))!;
    return { units: BigInt(`${sign}${int}${frac}`), scale: frac.length - Number(exp) };
  };
  const x = parse(a);
  const y = parse(b);
  const scale = Math.max(x.scale, y.scale);
  const units = x.units * 10n ** BigInt(scale - x.scale) + y.units * 10n ** BigInt(scale - y.scale);
  return Number(`${units}e${-scale}`);
}

/** The start key in a cursor `query` issued for `scope`, or undefined. */
function openMemoryCursor(cursor: string, scope: string): Doc | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Predicate.isObject(parsed) && 'scope' in parsed && parsed.scope === scope && 'key' in parsed)
      return Predicate.isObject(parsed.key) ? parsed.key : undefined;
  } catch {}
  return undefined;
}

function compare(a: unknown, b: unknown): number {
  const x = String(a);
  const y = String(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** The key condition `queryInput` builds for DynamoDB, as a predicate on the sort key. */
function sortCondition(q: QueryAllOptions): (sk: string) => boolean {
  if (q.beginsWith !== undefined) {
    const prefix = q.beginsWith;
    return (sk) => sk.startsWith(prefix);
  }
  if (q.between) {
    const [lo, hi] = q.between.map(String) as [string, string];
    return (sk) => sk >= lo && sk <= hi;
  }
  const ops = (['gt', 'gte', 'lt', 'lte'] as const).filter((k) => q[k] !== undefined);
  if (ops.length > 1) throw new Error('Use `between` for a range; only one of gt/gte/lt/lte is allowed');
  const op = ops[0];
  if (!op) return () => true;
  const v = String(q[op]);
  return {
    gt: (sk: string) => sk > v,
    gte: (sk: string) => sk >= v,
    lt: (sk: string) => sk < v,
    lte: (sk: string) => sk <= v,
  }[op];
}
