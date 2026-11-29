/**
 * The choices CollectionKeys offers for one sample collection, shared by the
 * build step that runs the SDK's key mapper over every combination
 * (CollectionKeys.astro) and the island that shows them.
 */

export const COLLECTION = 'todos';
export const APP = 'todo';
export const STAGE = 'prod';

/** The document every combination writes. */
export const DOC = {
  listId: 'l_42',
  id: 't_7',
  owner: 'u_9',
  status: 'open',
  createdAt: '2026-11-29T10:24:07Z',
  title: 'Renew passport',
  expiresAt: 1_798_012_800,
} as const;
export type Field = keyof typeof DOC;

export const PARTITIONS = [['listId'], ['owner']] as const satisfies readonly (readonly Field[])[];
export const SORTS = [
  [],
  ['createdAt'],
  ['createdAt', 'id'],
] as const satisfies readonly (readonly Field[])[];

/** The two secondary indexes on offer; each is off (0) or pinned to slot 1, 2 or 3. */
export const INDEXES = {
  byOwner: { partition: ['owner'], sort: ['createdAt'] },
  byStatus: { partition: ['status'], sort: [] },
} as const satisfies Record<string, { partition: readonly Field[]; sort: readonly Field[] }>;
export type IndexName = keyof typeof INDEXES;
export const INDEX_NAMES = Object.keys(INDEXES) as IndexName[];
export type Slot = 0 | 1 | 2 | 3;
export const SLOTS: readonly Slot[] = [0, 1, 2, 3];

export interface Choice {
  readonly partition: number;
  readonly sort: number;
  readonly slots: Readonly<Record<IndexName, Slot>>;
  readonly ttl: boolean;
}

export const choiceKey = (c: Choice) =>
  [c.partition, c.sort, ...INDEX_NAMES.map((n) => c.slots[n]), c.ttl ? 1 : 0].join('');

/** Every combination, for the build step. */
export function* choices(): Generator<Choice> {
  for (let partition = 0; partition < PARTITIONS.length; partition++)
    for (let sort = 0; sort < SORTS.length; sort++)
      for (const byOwner of SLOTS)
        for (const byStatus of SLOTS)
          for (const ttl of [false, true]) yield { partition, sort, slots: { byOwner, byStatus }, ttl };
}

const one = (fields: readonly Field[]): Field | readonly Field[] =>
  fields.length === 1 ? fields[0]! : fields;

/** The options `Db.collection` gets for a choice. */
export function collectionOptions(c: Choice) {
  const sort = SORTS[c.sort]!;
  const indexes = Object.fromEntries(
    INDEX_NAMES.filter((n) => c.slots[n] !== 0).map((n) => {
      const ix = INDEXES[n];
      return [
        n,
        {
          slot: c.slots[n] as 1 | 2 | 3,
          partition: one(ix.partition),
          ...(ix.sort.length ? { sort: one(ix.sort) } : {}),
        },
      ];
    }),
  );
  return {
    partition: one(PARTITIONS[c.partition]!),
    ...(sort.length ? { sort: one(sort) } : {}),
    ...(Object.keys(indexes).length ? { indexes } : {}),
    ...(c.ttl ? { ttl: 'expiresAt' as const } : {}),
  };
}

/** One DynamoDB `Query` a collection's `query` sends. */
export type QueryShape = {
  /** The SDK call, as app code writes it. */
  readonly call: string;
  /** The key condition with its values filled in. */
  readonly condition: string;
  /** The secondary index it reads, if any. */
  readonly index?: string;
};

/** What the SDK makes of one choice: the item `put` writes and the queries, or why it refuses. */
export type Outcome =
  | {
      /** Attributes the SDK adds to the document, in the order it writes them, each value as JSON. */
      readonly added: ReadonlyArray<readonly [string, string]>;
      readonly queries: readonly QueryShape[];
    }
  | { readonly error: string };
