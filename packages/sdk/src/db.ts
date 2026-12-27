import {
  APP_CONFIG_FILE,
  type GetOptions,
  type QueryAllOptions,
  type QueryOptions,
} from '@ericminassian/platform-core';
import { Context, Effect, Layer, type Option, Schema, SchemaAST } from 'effect';
import type { InvalidCursor } from './api.ts';
import { Bindings } from './runtime/bindings.ts';
import { AwsClients } from './runtime/clients.ts';
import type { AnyCollectionOptions } from './runtime/collection-definition.ts';
import { makeCursors } from './runtime/cursor.ts';
import { memoryBackend } from './runtime/db-memory.ts';
import {
  type Backend,
  ConditionFailed,
  type Doc,
  DocumentExists,
  DocumentNotFound,
  dynamoBackend,
  MAX_TRANSACT_ITEMS,
  type StoreWrite,
  TransactionCanceled,
} from './runtime/db.ts';
import { currentSink, emit, type Sink, TelemetrySink } from './runtime/telemetry.ts';
import { isSealedSchema } from './sealed.ts';

export type { GetOptions, KeyValue, QueryAllOptions, QueryOptions } from '@ericminassian/platform-core';
export { ConditionFailed, DocumentExists, DocumentNotFound, TransactionCanceled } from './runtime/db.ts';

/**
 * A struct schema for a collection's documents. Writes are encoded with it and
 * reads decoded, so a document written by an older revision that no longer
 * matches fails loudly instead of reaching app code half-formed.
 */
export type DocumentSchema = Schema.Codec<object, Record<string, unknown>> & {
  readonly fields: Schema.Struct.Fields;
};

type FieldOf<S extends DocumentSchema> = keyof S['Type'] & string;
type Fields<S extends DocumentSchema> = FieldOf<S> | readonly FieldOf<S>[];

export interface CollectionOptions<S extends DocumentSchema, P extends FieldOf<S>, K extends FieldOf<S>> {
  readonly schema: S;
  /** Field(s) forming the partition key. */
  readonly partition: P | readonly P[];
  /** Field(s) forming the sort key. */
  readonly sort?: K | readonly K[];
  /** Up to three secondary indexes, each pinned to a slot so reordering is safe. Never reuse a slot. */
  readonly indexes?: Readonly<
    Record<string, { readonly slot: 1 | 2 | 3; readonly partition: Fields<S>; readonly sort?: Fields<S> }>
  >;
  /** Field holding an epoch-seconds expiry (DynamoDB TTL). */
  readonly ttl?: FieldOf<S>;
}

export interface Page<T> {
  readonly items: ReadonlyArray<T>;
  /**
   * Set when more items may follow, whatever `items.length` is: a page also
   * ends at 1 MB of data, so it can be shorter than `limit`, and the next page
   * can be empty. Opaque; safe to hand to browsers.
   */
  readonly cursor?: string | undefined;
}

/** Fields of `T`, outside the key, that hold numbers. */
type NumberField<T, Key extends keyof T> = {
  [F in Exclude<keyof T, Key>]-?: NonNullable<T[F]> extends number ? F : never;
}[Exclude<keyof T, Key>];

/** What `increment` adds to each counter. */
export type Increments<T, Key extends keyof T> = { readonly [F in NumberField<T, Key>]?: number };

type RequiredField<T> = { [F in keyof T]-?: Pick<T, F> extends Required<Pick<T, F>> ? F : never }[keyof T];

/** Required fields that neither the key nor the amounts give a document `increment` creates. */
type Uncovered<T, Key extends keyof T, A> = Exclude<RequiredField<T>, Key | keyof A>;

type CreateFields<T, Key extends keyof T, A> = Pick<T, Uncovered<T, Key, A>> &
  Partial<Omit<T, Key | keyof A>>;

/** `create` is required exactly when the key and the amounts leave a required field unset. */
type IncrementCreate<T, Key extends keyof T, A> = [Uncovered<T, Key, A>] extends [never]
  ? [options?: { readonly create?: CreateFields<T, Key, A> }]
  : [options: { readonly create: CreateFields<T, Key, A> }];

/**
 * One write of a `Db.transact`, from a collection's `tx`. Nothing is written
 * until the transaction runs. `conditional` writes (`insert`, `update`,
 * `check`) can cancel it.
 */
export interface TransactWrite<Conditional extends boolean = boolean> {
  readonly collection: string;
  readonly op: 'put' | 'insert' | 'update' | 'delete' | 'check';
  readonly conditional: Conditional;
}

/** A collection's writes for `Db.transact`, with the same meaning as its methods of the same name. */
export interface TransactWrites<T, Key extends keyof T> {
  /** Create or replace. */
  put(document: T): TransactWrite<false>;
  /** Create; cancels the transaction if a document with the same key exists. */
  insert(document: T): TransactWrite<true>;
  /**
   * Change some fields; cancels the transaction if the document doesn't
   * exist. The document isn't read first, so a patch that changes a field of
   * a secondary index must give every field of that index (removing one drops
   * the document out of the index); otherwise it is a defect.
   */
  update(key: Pick<T, Key>, patch: Partial<Omit<T, Key>>): TransactWrite<true>;
  delete(key: Pick<T, Key>): TransactWrite<false>;
  /** Writes nothing, but cancels the transaction unless the document exists (with `exists: false`, unless it doesn't). */
  check(key: Pick<T, Key>, options?: { readonly exists?: boolean }): TransactWrite<true>;
}

/**
 * Documents of one type. Infrastructure failures (throttling, a missing table,
 * a document that no longer decodes) are defects: the request answers 500 and
 * the platform records the error, and a job retries.
 */
export interface Collection<T, Key extends keyof T> {
  readonly name: string;
  get(key: Pick<T, Key>, options?: GetOptions): Effect.Effect<Option.Option<T>>;
  /** Create or replace. */
  put(document: T): Effect.Effect<T>;
  /** Create, failing if a document with the same key exists. */
  insert(document: T): Effect.Effect<T, DocumentExists>;
  /**
   * Change some fields; `undefined` removes an optional field. Key fields can't
   * change. With `if`, only while the document holds those values (`undefined`:
   * the field is absent or null), checked in the same atomic write; otherwise it
   * fails with `ConditionFailed` and changes nothing.
   */
  update(key: Pick<T, Key>, patch: Partial<Omit<T, Key>>): Effect.Effect<T, DocumentNotFound>;
  update(
    key: Pick<T, Key>,
    patch: Partial<Omit<T, Key>>,
    options: { readonly if: Partial<Omit<T, Key>> },
  ): Effect.Effect<T, DocumentNotFound | ConditionFailed>;
  /**
   * Adds to number fields in one atomic write (a negative amount subtracts) and
   * returns the document after it. Concurrent increments all count, unlike a
   * `get` followed by a `put`.
   *
   * A missing document is created from the key, the amounts (a counter starts
   * at 0) and `create`, which must give every other required field; on an
   * existing document, `create` only fills the fields it lacks. With
   * `{ ifExists: true }`, a missing document fails with `DocumentNotFound`
   * instead. Key, index and `ttl` fields can't be counters.
   */
  increment(
    key: Pick<T, Key>,
    amounts: Increments<T, Key>,
    options: { readonly ifExists: true },
  ): Effect.Effect<T, DocumentNotFound>;
  increment<A extends Increments<T, Key>>(
    key: Pick<T, Key>,
    amounts: A & { readonly [F in Exclude<keyof A, NumberField<T, Key>>]: never },
    ...options: IncrementCreate<T, Key, A>
  ): Effect.Effect<T>;
  delete(key: Pick<T, Key>): Effect.Effect<void>;
  /**
   * Create or replace many documents, in batches of 25. Not atomic: a defect
   * partway leaves earlier batches written; use `Db.transact` for all or none.
   * A key given twice is written once, with its last document.
   */
  putMany(documents: Iterable<T>): Effect.Effect<void>;
  /** Delete many documents, in batches of 25. Not atomic, like `putMany`. */
  deleteMany(keys: Iterable<Pick<T, Key>>): Effect.Effect<void>;
  /** Writes for `Db.transact`. */
  readonly tx: TransactWrites<T, Key>;
  /**
   * One page of the documents sharing the given partition-key values (or an
   * index's, with `index`), in sort-key order. Continue while `cursor` is set.
   * A `cursor` must come from a previous page of this same query (same
   * partition, index and sort condition); any other fails with `InvalidCursor`.
   */
  query(
    partition: Partial<T>,
    options?: QueryOptions & { readonly cursor?: undefined },
  ): Effect.Effect<Page<T>>;
  query(partition: Partial<T>, options: QueryOptions): Effect.Effect<Page<T>, InvalidCursor>;
  /** Every matching document, following pages until the last one. */
  queryAll(partition: Partial<T>, options?: QueryAllOptions): Effect.Effect<ReadonlyArray<T>>;
}

/** `TransactionCanceled` unless every write is unconditional. */
type TransactError<W extends TransactWrite> = W extends TransactWrite<false> ? never : TransactionCanceled;

/** The stage's document database (`db: true`). Collections need no provisioning. */
export class Db extends Context.Service<
  Db,
  {
    collection<S extends DocumentSchema, const P extends FieldOf<S>, const K extends FieldOf<S> = never>(
      name: string,
      options: CollectionOptions<S, P, K>,
    ): Collection<S['Type'], P | K>;
    /**
     * Up to 100 writes from collections' `tx`, all or none. When a write's
     * condition fails nothing is written, and it fails with
     * `TransactionCanceled` naming the failed writes. Each document may be
     * written once per transaction. Conflicts with concurrent writes are
     * retried.
     */
    transact<W extends TransactWrite>(writes: Iterable<W>): Effect.Effect<void, TransactError<W>>;
  }
>()('@ericminassian/platform/Db') {
  /** DynamoDB: the stage's table, through its bindings. */
  static readonly layer: Layer.Layer<Db, never, Bindings | AwsClients> = Layer.effect(
    Db,
    Effect.gen(function* () {
      const b = yield* Bindings;
      // A stage without `db: true` has no table; using one is a defect that says so.
      const table = b.table;
      if (table === undefined) return noTable;
      const ddb = yield* (yield* AwsClients).ddb;
      return makeDb(
        dynamoBackend(ddb, table, makeCursors(b.stageKey)),
        collectionReporter(yield* TelemetrySink),
      );
    }),
  );

  /** In memory, with DynamoDB's key, index, ordering, cursor and transaction rules. Each layer starts empty. */
  static readonly layerMemory = (): Layer.Layer<Db> => Layer.sync(Db, () => makeDb(memoryBackend()));
}

/**
 * Writes a `coll` line for each collection the first time one of its operations runs, for the console
 * (core's `collections.ts`): a process that uses none, or only some, says nothing of the rest. It's
 * made once the operation's own call to DynamoDB is on its way, but on the same thread: the first of a
 * process takes about 20 ms of a full core, with the JSON Schema compiler to load, and later ones 2 to 4.
 */
function collectionReporter(fallback: Sink): (name: string, options: AnyCollectionOptions) => void {
  const reported = new Set<string>();
  return (name, options) => {
    if (reported.has(name)) return;
    reported.add(name);
    const sink = currentSink(fallback);
    setImmediate(() => {
      import('./runtime/collection-definition.ts')
        .then(({ collectionDefinition }) =>
          emit(sink, undefined, 'coll', { def: collectionDefinition(name, options) }),
        )
        // What the console knows of a collection is never worth an app's request.
        .catch(() => {});
    });
  };
}

/** The `Db` of a stage with no table: every use is a defect naming the fix. */
const noTable: Db['Service'] = Db.of({
  collection: () => {
    throw new Error(`This app has no database. Add \`db: true\` to ${APP_CONFIG_FILE}.`);
  },
  transact: () => Effect.die(new Error(`This app has no database. Add \`db: true\` to ${APP_CONFIG_FILE}.`)),
});

/**
 * Why adding `by` to a field with this schema could store a value the schema
 * rejects, or `undefined` when every total stays valid. DynamoDB computes the
 * total, so it can't be checked before the write: a counter's checks must hold
 * for any total, starting from a valid one or from 0 when the field is missing.
 */
function counterProblem(field: { readonly ast: SchemaAST.AST }, by: number): string | undefined {
  const checks: SchemaAST.Check<unknown>[] = [];
  // The stored (encoded) value must be a number for ADD, and the decoded one
  // must pass its checks; `null`/`undefined` alternatives can't be added to.
  const number = (ast: SchemaAST.AST): boolean => {
    checks.push(...(ast.checks ?? []));
    if (SchemaAST.isNumber(ast)) return true;
    if (!SchemaAST.isUnion(ast)) return false;
    const rest = ast.types.filter((t) => t._tag !== 'Null' && t._tag !== 'Undefined');
    return rest.length === 1 && number(rest[0]!);
  };
  if (!number(field.ast) || !number(SchemaAST.toEncoded(field.ast))) return "it isn't a number field";
  for (const check of checks) {
    const { id, payload } = (check.annotations?.representation ?? {}) as {
      id?: string;
      payload?: Record<string, number>;
    };
    const p = payload ?? {};
    const safe =
      check._tag === 'Filter' &&
      (id === 'effect/schema/isFinite' ||
        (id === 'effect/schema/isInt' && Number.isSafeInteger(by)) ||
        (id === 'effect/schema/isGreaterThanOrEqualTo' && by >= 0 && by >= p.minimum!) ||
        (id === 'effect/schema/isGreaterThan' && by >= 0 && by > p.exclusiveMinimum!) ||
        (id === 'effect/schema/isLessThanOrEqualTo' && by <= 0 && by <= p.maximum!) ||
        (id === 'effect/schema/isLessThan' && by <= 0 && by < p.exclusiveMaximum!));
    if (!safe)
      return `the total might not be ${check.annotations?.expected ?? 'valid'}. A counter's checks must hold for every total (finite, integer, a minimum with amounts >= 0, a maximum with amounts <= 0); check other limits on the total increment returns`;
  }
  return undefined;
}

// ---------------------------------------------------------------- schema layer

/** Makes a `TransactWrite` whose backend form `prepare` builds when the transaction runs. */
type WriteOf<W> = <C extends boolean>(
  collection: string,
  op: TransactWrite['op'],
  conditional: C,
  prepare: Effect.Effect<W>,
) => TransactWrite<C>;

function makeDb<W extends StoreWrite>(
  backend: Backend<W>,
  onUse: ReturnType<typeof collectionReporter> = () => {},
): Db['Service'] {
  // Writes are plain values; this map holds how each becomes a backend write, and so
  // also tells apart writes made by another database (another layer).
  const prepared = new WeakMap<TransactWrite, Effect.Effect<W>>();
  const writeOf: WriteOf<W> = (collection, op, conditional, prepare) => {
    const write = { collection, op, conditional };
    prepared.set(write, prepare);
    return write;
  };

  const transact = (writes: Iterable<TransactWrite>): Effect.Effect<void, TransactionCanceled> =>
    Effect.gen(function* () {
      const all = [...writes];
      if (!all.length) return yield* Effect.void;
      if (all.length > MAX_TRANSACT_ITEMS)
        return yield* Effect.die(
          new Error(
            `db.transact takes at most ${MAX_TRANSACT_ITEMS} writes, not ${all.length}. ` +
              "Where all or none isn't needed, use putMany/deleteMany.",
          ),
        );
      const items = yield* Effect.forEach(
        all,
        (write) =>
          prepared.get(write) ??
          Effect.die(new Error("db.transact takes writes from this database's collections' `tx`")),
      );
      const first = new Map<string, number>();
      for (const [i, item] of items.entries()) {
        const j = first.get(item.id);
        if (j !== undefined)
          return yield* Effect.die(
            new Error(
              `db.transact: writes ${j} and ${i} are to the same document of collection "${all[i]!.collection}"; ` +
                'a transaction writes each document once',
            ),
          );
        first.set(item.id, i);
      }
      return yield* backend.transact(items);
    });

  return Db.of({
    collection: (name, options) =>
      makeCollection(backend, writeOf, name, options, () => onUse(name, options)),
    // Only conditional writes can cancel a transaction; the signature says so.
    transact: transact as Db['Service']['transact'],
  });
}

function makeCollection<
  W extends StoreWrite,
  S extends DocumentSchema,
  P extends FieldOf<S>,
  K extends FieldOf<S>,
>(
  backend: Backend<W>,
  writeOf: WriteOf<W>,
  name: string,
  options: CollectionOptions<S, P, K>,
  onUse: () => void,
): Collection<S['Type'], P | K> {
  type T = S['Type'];
  const { schema } = options;
  // A sealed value changes with every write and only the browser can read it: no use as a key.
  const keyed: ReadonlyArray<unknown> = [
    options.partition,
    options.sort,
    ...Object.values(options.indexes ?? {}).flatMap((i) => [i.partition, i.sort]),
  ].flat();
  for (const field of new Set(keyed))
    if (typeof field === 'string' && isSealedSchema(schema.fields[field]))
      throw new Error(
        `collection "${name}": "${field}" is Sealed, so it can't be part of a key or an index (the server can't read it, and it seals differently each time)`,
      );
  const raw = backend.collection(name, options, onUse);
  const encode = (document: object) => Effect.orDie(Schema.encodeEffect(schema)(document));
  // Stored items are untrusted: an older revision may have written another shape.
  const decode = (item: unknown) => Effect.orDie(Schema.decodeUnknownEffect(schema)(item));
  const decodeAll = (items: ReadonlyArray<Doc>) => Effect.forEach(items, decode);

  const fieldSchema = (field: string) => {
    const s = schema.fields[field];
    // A field the schema doesn't know is a defect, raised where this is called inside an effect.
    if (!s) throw new Error(`collection "${name}" has no field "${field}"`);
    return s;
  };
  const isAbsent = (value: unknown) => value === undefined || value === null;

  /** Encodes each value with its field's own schema. */
  const encodeValues = (values: Doc) =>
    Effect.suspend(() => {
      const fields = Object.fromEntries(Object.keys(values).map((field) => [field, fieldSchema(field)]));
      // Each field schema comes from `schema`, which encodes without services.
      const struct = Schema.Struct(fields) as unknown as Schema.Codec<Doc, Doc>;
      return Effect.orDie(Schema.encodeUnknownEffect(struct)(values));
    });

  /** Like `encodeValues`, but absent (`undefined`/`null`) values become `null`. */
  const encodeFields = (values: Doc) =>
    Effect.suspend(() => {
      const absent: Doc = {};
      const present: Doc = {};
      for (const [field, value] of Object.entries(values)) {
        fieldSchema(field);
        if (isAbsent(value)) absent[field] = null;
        else present[field] = value;
      }
      return Effect.map(encodeValues(present), (encoded) => ({ ...absent, ...encoded }));
    });

  /** Encodes changed fields; `undefined` removes a field, if it's optional. */
  const encodePatch = (patch: Doc) =>
    Effect.suspend(() => {
      const required = Object.entries(patch).find(
        ([field, value]) => isAbsent(value) && !SchemaAST.isOptional(fieldSchema(field).ast),
      );
      return required
        ? Effect.die(new Error(`collection "${name}": "${required[0]}" is required`))
        : encodeFields(patch);
    });

  const update = (key: Doc, patch: Doc, conditional?: { readonly if: Doc }) =>
    Effect.all([encodePatch(patch), conditional ? encodeFields(conditional.if) : Effect.undefined]).pipe(
      Effect.flatMap(([encoded, condition]) => raw.update(key, encoded, condition)),
      Effect.flatMap(decode),
    );

  const increment = (
    key: Doc,
    amounts: Record<string, number>,
    mode: { readonly ifExists?: boolean; readonly create?: Doc } = {},
  ) =>
    Effect.gen(function* () {
      for (const [field, by] of Object.entries(amounts)) {
        // A non-finite amount is refused with the store's own checks.
        const problem = Number.isFinite(by) ? counterProblem(fieldSchema(field), by) : undefined;
        if (problem)
          return yield* Effect.die(
            new Error(`collection "${name}": cannot increment "${field}" by ${by}: ${problem}`),
          );
      }
      const encodedKey = yield* encodeFields(key);
      let create: Doc | undefined;
      if (!mode.ifExists) {
        // Only `undefined` leaves a field out: `null` is a value, for a field whose schema takes it.
        create = yield* encodeValues(
          Object.fromEntries(Object.entries(mode.create ?? {}).filter(([, v]) => v !== undefined)),
        );
        // Checked whether or not the document exists, so the call that would
        // create a document that doesn't decode never makes it this far.
        const covered = new Set([
          ...Object.keys(encodedKey),
          ...Object.keys(amounts),
          ...Object.keys(create),
        ]);
        const uncovered = Object.entries(schema.fields)
          .filter(([field, s]) => !SchemaAST.isOptional(s.ast) && !covered.has(field))
          .map(([field]) => `"${field}"`);
        if (uncovered.length)
          return yield* Effect.die(
            new Error(
              `collection "${name}": increment creates the document when it's missing, so \`create\` needs ${uncovered.join(', ')} (or pass \`ifExists: true\`)`,
            ),
          );
      }
      return yield* decode(yield* raw.increment(encodedKey, amounts, create));
    });

  const query = (partition: Partial<T>, q: QueryOptions = {}): Effect.Effect<Page<T>, InvalidCursor> =>
    raw
      .query(partition as Doc, q)
      .pipe(
        Effect.flatMap((page) =>
          Effect.map(decodeAll(page.items), (items) => ({ items, cursor: page.cursor })),
        ),
      );

  return {
    name,
    get: (key, o = {}) =>
      raw
        .get(key as Doc, o)
        .pipe(Effect.flatMap((item) => (item ? Effect.asSome(decode(item)) : Effect.succeedNone))),
    put: (document) =>
      encode(document).pipe(
        Effect.flatMap((item) => raw.put(item)),
        Effect.as(document),
      ),
    insert: (document) =>
      encode(document).pipe(
        Effect.flatMap((item) => raw.insert(item)),
        Effect.as(document),
      ),
    // Without `if`, `update` can't fail with ConditionFailed, nor `increment`
    // with DocumentNotFound without `ifExists`; the overloads say so.
    update: update as unknown as Collection<T, P | K>['update'],
    increment: increment as unknown as Collection<T, P | K>['increment'],
    delete: (key) => raw.delete(key),
    putMany: (documents) =>
      Effect.forEach(documents, encode).pipe(Effect.flatMap((items) => raw.putMany(items))),
    deleteMany: (keys) => raw.deleteMany(Array.from(keys, (key) => key as Doc)),
    // Without a cursor, `query` can't fail with InvalidCursor; the overloads say so.
    query: query as Collection<T, P | K>['query'],
    queryAll: (partition, q = {}) => raw.queryAll(partition as Doc, q).pipe(Effect.flatMap(decodeAll)),
    // Encoding and key mapping wait for `transact`; a bad document or key is a defect there.
    tx: {
      put: (document) =>
        writeOf(
          name,
          'put',
          false,
          Effect.flatMap(encode(document), (item) => Effect.sync(() => raw.tx.put(item, false))),
        ),
      insert: (document) =>
        writeOf(
          name,
          'insert',
          true,
          Effect.flatMap(encode(document), (item) => Effect.sync(() => raw.tx.put(item, true))),
        ),
      update: (key, patch) =>
        writeOf(
          name,
          'update',
          true,
          Effect.flatMap(encodePatch(patch as Doc), (encoded) =>
            Effect.sync(() => raw.tx.update(key as Doc, encoded)),
          ),
        ),
      delete: (key) =>
        writeOf(
          name,
          'delete',
          false,
          Effect.sync(() => raw.tx.delete(key as Doc)),
        ),
      check: (key, checkOptions) =>
        writeOf(
          name,
          'check',
          true,
          Effect.sync(() => raw.tx.check(key as Doc, checkOptions?.exists ?? true)),
        ),
    },
  };
}
