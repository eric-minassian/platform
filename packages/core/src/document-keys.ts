/**
 * How a document collection maps to items of the stage's single DynamoDB table (single-table design),
 * for everything that reads or writes one: the SDK in the app, and the control plane for the console,
 * which writes a document exactly as the app would.
 *
 * Item layout:
 *   pk       = "<collection>#<partition values joined by #>"
 *   sk       = "<sort values joined by #>"  (or "#" without a sort key)
 *   gsi{n}pk = "<collection>#<index>#<values>", gsi{n}sk = sort values or "#"
 *   _c       = collection, _ttl = epoch seconds (DynamoDB TTL)
 */
import type { CollectionDefinition } from './collections.ts';

export type KeyValue = string | number;

type Fields<T> = (keyof T & string) | readonly (keyof T & string)[];

/** A collection's key, indexes and expiry, as `db.collection(name, { … })` gives them. */
export interface KeyMapperOptions<T> {
  /** Attribute(s) forming the partition key. */
  partition: Fields<T>;
  /** Attribute(s) forming the sort key (optional). */
  sort?: Fields<T> | undefined;
  /** Up to three secondary indexes, each pinned to a fixed slot so reordering is safe. */
  indexes?:
    | Readonly<Record<string, { slot: 1 | 2 | 3; partition: Fields<T>; sort?: Fields<T> | undefined }>>
    | undefined;
  /** Attribute holding an epoch-seconds expiry (DynamoDB TTL). */
  ttl?: (keyof T & string) | undefined;
}

export interface GetOptions {
  /**
   * See every write that finished before this read began. Costs twice the
   * read capacity of the default, eventually consistent read, which can miss
   * a write made a moment ago.
   */
  consistent?: boolean;
}

/**
 * Where a query reads from. Secondary indexes are only eventually
 * consistent, so `consistent: true` is for the collection's own key.
 */
type QuerySource =
  | (GetOptions & { index?: undefined })
  | {
      index: string;
      /** Index queries can't be consistent: an index can lag its documents by a moment. */
      consistent?: false;
    };

/** A query's sort-key condition, order and source. */
export type QueryAllOptions = QuerySource & {
  beginsWith?: string;
  between?: [KeyValue, KeyValue];
  gt?: KeyValue;
  gte?: KeyValue;
  lt?: KeyValue;
  lte?: KeyValue;
  reverse?: boolean;
};

export type QueryOptions = QueryAllOptions & {
  limit?: number;
  /**
   * A `cursor` from the previous page of this same query (same partition,
   * index and sort condition; `limit`, `reverse` and `consistent` may change).
   * Any other value fails with `InvalidCursor`, which the server answers
   * with a 400.
   */
  cursor?: string;
};

/** A DynamoDB Query's input, as the document client takes it (core has no AWS SDK to name its type with). */
export interface DocumentQueryInput {
  TableName: string;
  IndexName?: string;
  KeyConditionExpression: string;
  ExpressionAttributeNames: Record<string, string>;
  ExpressionAttributeValues: Record<string, unknown>;
  ScanIndexForward: boolean;
  Limit?: number;
  ConsistentRead?: boolean;
  ExclusiveStartKey?: Record<string, unknown>;
}

/** Attributes of an item that aren't its document's fields. */
export const INTERNAL_ATTRIBUTES: readonly string[] = [
  'pk',
  'sk',
  'gsi1pk',
  'gsi1sk',
  'gsi2pk',
  'gsi2sk',
  'gsi3pk',
  'gsi3sk',
  '_c',
  '_ttl',
];
const COLLECTION_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

function list<T>(f: Fields<T> | undefined): string[] {
  if (!f) return [];
  return typeof f === 'string' ? [f] : [...f];
}

/** Values for `fields` from `item`, joined by `#`. Throws when any is missing. */
export function keyPart(item: Record<string, unknown>, fields: string[], what: string): string {
  return fields
    .map((f) => {
      const v = item[f];
      if (v === undefined || v === null || v === '') throw new Error(`${what}: missing key attribute "${f}"`);
      if (typeof v !== 'string' && typeof v !== 'number')
        throw new Error(`${what}: key attribute "${f}" must be a string or number`);
      return String(v);
    })
    .join('#');
}

function hasAll(item: Record<string, unknown>, fields: string[]): boolean {
  return fields.every((f) => item[f] !== undefined && item[f] !== null && item[f] !== '');
}

export function stripInternal(
  item: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!item) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) if (!INTERNAL_ATTRIBUTES.includes(k)) out[k] = v;
  return out;
}

/** A collection's documents as items: their keys, and the attributes its indexes and expiry need. */
export function createKeyMapper<T extends Record<string, unknown>>(name: string, opts: KeyMapperOptions<T>) {
  if (!COLLECTION_NAME.test(name)) throw new Error(`Invalid collection name "${name}"`);
  const partition = list(opts.partition);
  const sort = list(opts.sort);
  if (partition.length === 0) throw new Error(`Collection "${name}" needs a partition key`);
  const indexes = Object.entries(opts.indexes ?? {}).map(([indexName, ix]) => ({
    name: indexName,
    slot: ix.slot,
    partition: list(ix.partition),
    sort: list(ix.sort),
  }));
  const slots = new Set<number>();
  for (const ix of indexes) {
    if (slots.has(ix.slot)) throw new Error(`Collection "${name}": two indexes use slot ${ix.slot}`);
    slots.add(ix.slot);
  }
  const what = `collection "${name}"`;

  const primaryKey = (item: Record<string, unknown>) => ({
    pk: `${name}#${keyPart(item, partition, what)}`,
    sk: sort.length ? keyPart(item, sort, what) : '#',
  });

  /** gsi/ttl attributes for `item`; `null` values mean "remove". */
  const derived = (item: Record<string, unknown>): Record<string, string | number | null> => {
    const out: Record<string, string | number | null> = {};
    for (const ix of indexes) {
      if (hasAll(item, ix.partition) && (ix.sort.length === 0 || hasAll(item, ix.sort))) {
        out[`gsi${ix.slot}pk`] = `${name}#${ix.name}#${keyPart(item, ix.partition, what)}`;
        out[`gsi${ix.slot}sk`] = ix.sort.length ? keyPart(item, ix.sort, what) : '#';
      } else {
        out[`gsi${ix.slot}pk`] = null;
        out[`gsi${ix.slot}sk`] = null;
      }
    }
    if (opts.ttl) {
      const v = item[opts.ttl];
      out._ttl = typeof v === 'number' ? Math.floor(v) : null;
    }
    return out;
  };

  const toItem = (item: T): Record<string, unknown> => {
    const extra: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(derived(item))) if (v !== null) extra[k] = v;
    return { ...item, ...primaryKey(item), _c: name, ...extra };
  };

  /**
   * The index a query reads, or undefined for the collection's own key. The
   * type already rules out `consistent` on an index; this catches untyped callers.
   */
  const queryIndex = (q: QueryAllOptions) => {
    if (!q.index) return undefined;
    const ix = indexes.find((i) => i.name === q.index);
    if (!ix) throw new Error(`${what} has no index "${q.index}"`);
    if (q.consistent)
      throw new Error(`${what}: index "${ix.name}" is eventually consistent; drop \`consistent: true\``);
    return ix;
  };

  /**
   * The gsi/ttl attributes an update can set (or remove, `null`) without
   * reading the item: an index whose fields the patch changes is rebuilt from
   * the key fields and the patch when they give all of its fields, and dropped
   * when the patch removes one. Otherwise the index is `unresolved`: it needs
   * the stored item's other fields. Only key fields are taken from `key`, so a
   * stale document passed as the key can't stand in for them.
   */
  const planDerived = (key: Record<string, unknown>, patch: Record<string, unknown>) => {
    const set: Record<string, string | number | null> = {};
    const unresolved: { index: (typeof indexes)[number]; changed: string[]; missing: string[] }[] = [];
    const known: Record<string, unknown> = { ...patch };
    for (const f of keyFields) known[f] = key[f];
    for (const ix of indexes) {
      const fields = [...ix.partition, ...ix.sort];
      const changed = fields.filter((f) => Object.hasOwn(patch, f));
      if (!changed.length) continue;
      if (!hasAll(patch, changed)) {
        set[`gsi${ix.slot}pk`] = null;
        set[`gsi${ix.slot}sk`] = null;
        continue;
      }
      const missing = fields.filter((f) => !hasAll(known, [f]));
      if (missing.length) {
        unresolved.push({ index: ix, changed, missing });
        continue;
      }
      set[`gsi${ix.slot}pk`] = `${name}#${ix.name}#${keyPart(known, ix.partition, what)}`;
      set[`gsi${ix.slot}sk`] = ix.sort.length ? keyPart(known, ix.sort, what) : '#';
    }
    if (opts.ttl && Object.hasOwn(patch, opts.ttl)) {
      const v = patch[opts.ttl];
      set._ttl = typeof v === 'number' ? Math.floor(v) : null;
    }
    return { set, unresolved };
  };

  /**
   * `planDerived`'s attributes for an update that can't read the item at all,
   * as in a transaction. Throws when an index is unresolved: the patch must
   * give all of the fields of an index it changes.
   */
  const derivedForPatch = (
    key: Record<string, unknown>,
    patch: Record<string, unknown>,
  ): Record<string, string | number | null> => {
    const { set, unresolved } = planDerived(key, patch);
    const first = unresolved[0];
    if (first)
      throw new Error(
        `${what}: a transaction's update that changes ${quoted(first.changed)} must also set ${quoted(first.missing)}, ` +
          `so index "${first.index.name}" can be rebuilt without reading the document`,
      );
    return set;
  };

  /** Identifies the item `key` addresses: its `pk` and `sk`, unambiguously. */
  const itemId = (key: Record<string, unknown>): string => {
    const { pk, sk } = primaryKey(key);
    return JSON.stringify([pk, sk]);
  };

  /** Throws when `patch` changes a key field. */
  const assertKeyUnchanged = (key: Record<string, unknown>, patch: Record<string, unknown>) => {
    for (const k of Object.keys(patch)) {
      if (keyFields.has(k) && patch[k] !== key[k])
        throw new Error(`${what}: cannot change key attribute "${k}"`);
    }
  };

  const queryInput = (values: Partial<T>, q: QueryOptions, tableName: string): DocumentQueryInput => {
    let pkAttr = 'pk';
    let skAttr = 'sk';
    let pkValue: string;
    let indexName: string | undefined;
    const ix = queryIndex(q);
    if (ix) {
      pkAttr = `gsi${ix.slot}pk`;
      skAttr = `gsi${ix.slot}sk`;
      indexName = `gsi${ix.slot}`;
      pkValue = `${name}#${ix.name}#${keyPart(values, ix.partition, what)}`;
    } else {
      pkValue = `${name}#${keyPart(values, partition, what)}`;
    }
    const names: Record<string, string> = { '#pk': pkAttr };
    const vals: Record<string, unknown> = { ':pk': pkValue };
    let cond = '#pk = :pk';
    const sortCond = (expr: string) => {
      names['#sk'] = skAttr;
      cond += ` AND ${expr}`;
    };
    if (q.beginsWith !== undefined) {
      vals[':b'] = q.beginsWith;
      sortCond('begins_with(#sk, :b)');
    } else if (q.between) {
      vals[':lo'] = String(q.between[0]);
      vals[':hi'] = String(q.between[1]);
      sortCond('#sk BETWEEN :lo AND :hi');
    } else {
      const ops: Array<[keyof QueryOptions, string]> = [
        ['gt', '>'],
        ['gte', '>='],
        ['lt', '<'],
        ['lte', '<='],
      ];
      const set = ops.filter(([k]) => q[k] !== undefined);
      if (set.length > 1) throw new Error('Use `between` for a range; only one of gt/gte/lt/lte is allowed');
      const op = set[0];
      if (op) {
        vals[':v'] = String(q[op[0]]);
        sortCond(`#sk ${op[1]} :v`);
      }
    }
    return {
      TableName: tableName,
      ...(indexName ? { IndexName: indexName } : {}),
      KeyConditionExpression: cond,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: vals,
      ScanIndexForward: !q.reverse,
      ...(q.limit ? { Limit: q.limit } : {}),
      ...(q.consistent ? { ConsistentRead: true } : {}),
    };
  };

  const keyFields = new Set([...partition, ...sort]);

  /**
   * Throws unless `increment` may add `amounts` and create the item with
   * `create`. Counters stay out of keys, indexes and the TTL: those attributes
   * are copies of fields, which an atomic ADD can't keep in step.
   */
  const checkIncrement = (
    key: Record<string, unknown>,
    amounts: Record<string, unknown>,
    create: Record<string, unknown> | undefined,
  ) => {
    for (const [f, by] of Object.entries(amounts)) {
      const ix = indexes.find((i) => i.partition.includes(f) || i.sort.includes(f));
      const role = keyFields.has(f)
        ? 'it is part of the key'
        : ix
          ? `index "${ix.name}" is built from it`
          : f === opts.ttl
            ? 'it is the ttl field'
            : undefined;
      if (role) throw new Error(`${what}: cannot increment "${f}": ${role}`);
      if (typeof by !== 'number' || !Number.isFinite(by))
        throw new Error(`${what}: increment "${f}" by a finite number, not ${String(by)}`);
      if (create && create[f] !== undefined)
        throw new Error(`${what}: "${f}" is incremented, so leave it out of \`create\``);
    }
    for (const [f, v] of Object.entries(create ?? {}))
      if (keyFields.has(f) && v !== key[f]) throw new Error(`${what}: cannot change key attribute "${f}"`);
  };

  return {
    name,
    partition,
    sort,
    indexes,
    primaryKey,
    itemId,
    derived,
    planDerived,
    derivedForPatch,
    assertKeyUnchanged,
    toItem,
    queryIndex,
    queryInput,
    keyFields,
    checkIncrement,
  };
}

export type KeyMapper<T extends Record<string, unknown> = Record<string, unknown>> = ReturnType<
  typeof createKeyMapper<T>
>;

/**
 * The mapper of a collection known only by the definition the app reported (`coll` lines):
 * `toItem(document)` is the item the app would store, `primaryKey(values)` the key of the document
 * holding those key values, `queryInput(values, options, table)` a query of its key or an index. As
 * `createKeyMapper`, it throws for a definition that isn't one.
 */
export const documentMapper = (definition: CollectionDefinition): KeyMapper =>
  createKeyMapper(definition.name, {
    partition: definition.partition,
    sort: definition.sort,
    indexes: Object.fromEntries(
      definition.indexes.map(({ name, slot, partition, sort }) => [name, { slot, partition, sort }]),
    ),
    ttl: definition.ttl,
  });

const quoted = (fields: string[]) => fields.map((f) => `"${f}"`).join(', ');

/**
 * `SET #a = :a, ... REMOVE #b` from a patch; `undefined` values are removed, and `null` ones too
 * unless `nulls` keeps them: a schema with `NullOr` reads a null back, and fails on a field that's gone.
 */
export function setExpression(
  patch: Record<string, unknown>,
  skip: Set<string>,
  nulls: 'keep' | 'remove' = 'remove',
): { expr: string; names: Record<string, string>; values: Record<string, unknown> } {
  const sets: string[] = [];
  const removes: string[] = [];
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  let i = 0;
  for (const [k, v] of Object.entries(patch)) {
    if (skip.has(k)) continue;
    const n = `#f${i}`;
    names[n] = k;
    if (v === undefined || (v === null && nulls === 'remove')) removes.push(n);
    else {
      values[`:v${i}`] = v;
      sets.push(`${n} = :v${i}`);
    }
    i++;
  }
  const parts: string[] = [];
  if (sets.length) parts.push(`SET ${sets.join(', ')}`);
  if (removes.length) parts.push(`REMOVE ${removes.join(', ')}`);
  if (!parts.length) {
    // No-op update still verifies existence.
    names['#c'] = '_c';
    parts.push('SET #c = #c');
  }
  return { expr: parts.join(' '), names, values };
}

/**
 * `attribute_exists(#pk) AND #i0 = :i0 AND ...`. `undefined`/`null` asks for an
 * absent or null attribute: `update` removes fields set to null, but `put`
 * stores a null it's given.
 */
export function conditionExpression(conditions: Record<string, unknown>): {
  expr: string;
  names: Record<string, string>;
  values: Record<string, unknown>;
} {
  const parts = ['attribute_exists(#pk)'];
  const names: Record<string, string> = { '#pk': 'pk' };
  const values: Record<string, unknown> = {};
  let i = 0;
  for (const [k, v] of Object.entries(conditions)) {
    const n = `#i${i}`;
    names[n] = k;
    if (v === undefined || v === null) {
      values[`:i${i}`] = 'NULL';
      parts.push(`(attribute_not_exists(${n}) OR attribute_type(${n}, :i${i}))`);
    } else {
      values[`:i${i}`] = v;
      parts.push(`${n} = :i${i}`);
    }
    i++;
  }
  return { expr: parts.join(' AND '), names, values };
}
