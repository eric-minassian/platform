import {
  BatchWriteCommand,
  type BatchWriteCommandInput,
  DeleteCommand,
  type DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  conditionExpression,
  createKeyMapper,
  type DocumentQueryInput,
  type GetOptions,
  type KeyMapperOptions,
  type QueryAllOptions,
  type QueryOptions,
  setExpression,
  stripInternal,
} from '@ericminassian/platform-core';
import { Data, Effect, Predicate, Schedule, Schema } from 'effect';
import type { InvalidCursor } from '../api.ts';
import { aws, type AwsError, catchAws, orDieAws } from './clients.ts';
import type { makeCursors } from './cursor.ts';
import { sdkSpan } from './tracer.ts';

/**
 * Document collections on the stage's single DynamoDB table: how a document becomes an item is core's
 * `document-keys.ts`, shared with the console. Adding a collection needs no provisioning, and the
 * attributes that aren't the document's are stripped from everything returned.
 */

/** One write of a `transact` call. */
export interface TransactItem {
  readonly collection: string;
  /** The item's `pk` and `sk`: a transaction may touch each item once. */
  readonly id: string;
  readonly write: NonNullable<TransactWriteCommandInput['TransactItems']>[number];
}

/** DynamoDB's limit on the writes in one TransactWriteItems call. */
export const MAX_TRANSACT_ITEMS = 100;
const BATCH_WRITE_SIZE = 25;
/** Tries per call before a conflict or unprocessed items become an error. */
const MAX_ATTEMPTS = 8;

/**
 * Backoff between tries of a write a transaction conflict or throttling
 * refused: 50 ms, 100 ms, … capped at 1 s, each jittered, at most
 * `MAX_ATTEMPTS` tries in all.
 */
const transientBackoff = Schedule.max([
  Schedule.min([Schedule.exponential('50 millis'), Schedule.spaced('1 second')]).pipe(Schedule.jittered),
  Schedule.recurs(MAX_ATTEMPTS - 1),
]);

/** Cancellation codes a retry can clear: another transaction held an item, or throttling. */
const TRANSIENT_CANCELLATIONS = new Set([
  'TransactionConflict',
  'ThrottlingError',
  'ProvisionedThroughputExceeded',
]);

/** Cancellation codes of a TransactionCanceledException, one per write. */
function cancellationCodes(e: AwsError): string[] {
  const reasons = Predicate.hasProperty(e.cause, 'CancellationReasons')
    ? e.cause.CancellationReasons
    : undefined;
  return Array.isArray(reasons)
    ? reasons.map((r: unknown) => {
        const code = Predicate.hasProperty(r, 'Code') ? r.Code : undefined;
        return Predicate.isString(code) ? code : 'None';
      })
    : [];
}

function isTransient(e: AwsError): boolean {
  // A single-item write that hit an item mid-transaction. The AWS SDK doesn't retry it.
  if (e.code === 'TransactionConflictException') return true;
  if (e.code !== 'TransactionCanceledException') return false;
  const codes = cancellationCodes(e);
  return (
    codes.some((c) => TRANSIENT_CANCELLATIONS.has(c)) &&
    codes.every((c) => c === 'None' || TRANSIENT_CANCELLATIONS.has(c))
  );
}

/** A DynamoDB call, tried again with backoff while it fails only because of a transaction conflict or throttling. */
const retryTransient = <A>(call: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, AwsError> =>
  aws(call).pipe(Effect.retry({ schedule: transientBackoff, while: isTransient }));

/** A batch DynamoDB left partly unprocessed, to send again. */
class Unprocessed extends Data.TaggedError('Unprocessed')<{
  readonly pending: ReadonlyArray<WriteRequest>;
}> {}

type WriteRequest = NonNullable<BatchWriteCommandInput['RequestItems']>[string][number];

// ---------------------------------------------------------------- errors

/** `insert` found a document with the same key. */
export class DocumentExists extends Schema.TaggedError<DocumentExists, { readonly brand: unique symbol }>()(
  'DocumentExists',
  { collection: Schema.String },
) {}

/** `update` or `increment` found no document with that key. */
export class DocumentNotFound extends Schema.TaggedError<
  DocumentNotFound,
  { readonly brand: unique symbol }
>()('DocumentNotFound', { collection: Schema.String }) {}

/** A write's condition failed, so `transact` wrote nothing. */
export class TransactionCanceled extends Schema.TaggedError<
  TransactionCanceled,
  { readonly brand: unique symbol }
>()('TransactionCanceled', {
  /** Positions, in the writes given to `transact`, of those whose condition failed. */
  failed: Schema.Array(Schema.Int),
}) {}

/** The document didn't hold the values `update`'s `if` asked for, so nothing was written. */
export class ConditionFailed extends Schema.TaggedError<ConditionFailed, { readonly brand: unique symbol }>()(
  'ConditionFailed',
  { collection: Schema.String },
) {}

// ---------------------------------------------------------------- stores

export type Doc = Record<string, unknown>;

/** A backend's form of one transaction write; `id` names the item it touches. */
export interface StoreWrite {
  readonly id: string;
}

/**
 * Raw, schema-less storage of one collection's encoded documents. Each
 * operation fails only with what its caller can act on; anything else is a
 * defect.
 */
export interface Store<W extends StoreWrite> {
  get(key: Doc, options: GetOptions): Effect.Effect<Doc | undefined>;
  put(item: Doc): Effect.Effect<void>;
  insert(item: Doc): Effect.Effect<void, DocumentExists>;
  /** Fails when the document is missing or lacks `condition`'s values (`null`: absent or null). */
  update(key: Doc, patch: Doc, condition?: Doc): Effect.Effect<Doc, DocumentNotFound | ConditionFailed>;
  /** Creates a missing document from `key` and `create`; without `create`, fails instead. */
  increment(key: Doc, amounts: Record<string, number>, create?: Doc): Effect.Effect<Doc, DocumentNotFound>;
  delete(key: Doc): Effect.Effect<void>;
  putMany(items: ReadonlyArray<Doc>): Effect.Effect<void>;
  deleteMany(keys: ReadonlyArray<Doc>): Effect.Effect<void>;
  query(
    values: Doc,
    options: QueryOptions,
  ): Effect.Effect<{ items: Doc[]; cursor?: string | undefined }, InvalidCursor>;
  queryAll(values: Doc, options: QueryAllOptions): Effect.Effect<Doc[]>;
  /** This collection's transaction writes. They throw on a bad key or patch. */
  readonly tx: {
    put(item: Doc, ifNotExists: boolean): W;
    update(key: Doc, patch: Doc): W;
    delete(key: Doc): W;
    check(key: Doc, exists: boolean): W;
  };
}

/** Where collections are stored. `transact` applies writes from its collections all or none. */
export interface Backend<W extends StoreWrite> {
  /** `onUse` runs as each of its operations does (DynamoDB's only). */
  collection(name: string, options: KeyMapperOptions<Doc>, onUse?: () => void): Store<W>;
  transact(writes: ReadonlyArray<W>): Effect.Effect<void, TransactionCanceled>;
}

/**
 * What a cursor is bound to: the table, index and whole key condition, so it
 * only opens for the query that issued it. The sort condition is included
 * because DynamoDB rejects a start key outside it with a ValidationException.
 * Limit and order may change between pages.
 */
function cursorScope(input: DocumentQueryInput): string {
  return JSON.stringify([
    input.TableName,
    input.IndexName ?? null,
    input.KeyConditionExpression,
    input.ExpressionAttributeNames,
    input.ExpressionAttributeValues,
  ]);
}

/** The stage's table, through the DynamoDB document client. */
export function dynamoBackend(
  ddb: DynamoDBDocumentClient,
  table: string,
  cursors: ReturnType<typeof makeCursors>,
): Backend<TransactItem> {
  const collection = (
    name: string,
    opts: KeyMapperOptions<Doc>,
    onUse: () => void = () => {},
  ): Store<TransactItem> => {
    const m = createKeyMapper(name, opts);
    /** An operation on the collection, as the span its trace shows. */
    const operation =
      (op: string) =>
      <A, E, R>(self: Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
          onUse();
          return self;
        }).pipe(sdkSpan(op, name));

    /**
     * Rewrites the derived attributes `attrs` from `item`, in a write of their
     * own that applies only while their `sources` still hold `item`'s values. A
     * failed condition means a later write changed them, and every write that
     * changes a source writes these attributes too, so there is nothing left to
     * fix. One write per index keeps a later write to one index from cancelling
     * another's rebuild.
     */
    const rebuild = (Key: Doc, item: Doc, attrs: string[], sources: string[]) =>
      Effect.suspend(() => {
        const all = m.derived(item);
        const d = setExpression(Object.fromEntries(attrs.map((a) => [a, all[a]])), new Set());
        const rebuildNames: Record<string, string> = { ...d.names, '#pk': 'pk' };
        const rebuildValues: Doc = { ...d.values };
        const unchanged = sources
          .filter((f) => !m.keyFields.has(f))
          .map((f, i) => {
            rebuildNames[`#c${i}`] = f;
            if (item[f] === undefined) return `attribute_not_exists(#c${i})`;
            rebuildValues[`:c${i}`] = item[f];
            return `#c${i} = :c${i}`;
          });
        return retryTransient((signal) =>
          ddb.send(
            new UpdateCommand({
              TableName: table,
              Key,
              UpdateExpression: d.expr,
              ExpressionAttributeNames: rebuildNames,
              ...(Object.keys(rebuildValues).length ? { ExpressionAttributeValues: rebuildValues } : {}),
              ConditionExpression: ['attribute_exists(#pk)', ...unchanged].join(' AND '),
            }),
            { abortSignal: signal },
          ),
        ).pipe(
          catchAws(['ConditionalCheckFailedException'], () => Effect.void),
          orDieAws,
        );
      });

    const putInput = (item: Doc, ifNotExists: boolean) => ({
      TableName: table,
      Item: m.toItem(item),
      ...(ifNotExists ? { ConditionExpression: 'attribute_not_exists(pk)' } : {}),
    });

    /**
     * Sends `requests` 25 at a time, one span per call. BatchWriteItem rejects a
     * call naming an item twice, so a later request for the same item replaces
     * an earlier one, as if they had been sent one by one.
     */
    const batchWrite = (op: string, requests: ReadonlyArray<{ id: string; request: WriteRequest }>) =>
      Effect.gen(function* () {
        const latest = [...new Map(requests.map((r) => [r.id, r.request])).values()];
        for (let i = 0; i < latest.length; i += BATCH_WRITE_SIZE) {
          const first = latest.slice(i, i + BATCH_WRITE_SIZE);
          // Puts and deletes are idempotent, so what's left unprocessed can go again as it is.
          const send = (pending: ReadonlyArray<WriteRequest>) =>
            retryTransient((signal) =>
              ddb.send(new BatchWriteCommand({ RequestItems: { [table]: [...pending] } }), {
                abortSignal: signal,
              }),
            ).pipe(
              orDieAws,
              Effect.flatMap((out) => {
                const left = out.UnprocessedItems?.[table] ?? [];
                return left.length ? Effect.fail(new Unprocessed({ pending: left })) : Effect.void;
              }),
            );
          let pending: ReadonlyArray<WriteRequest> = first;
          yield* Effect.suspend(() => send(pending)).pipe(
            Effect.tapError((e) => Effect.sync(() => (pending = e.pending))),
            Effect.retry({ schedule: transientBackoff }),
            Effect.catchTag('Unprocessed', (e) =>
              Effect.die(
                new Error(
                  `collection "${name}": DynamoDB left ${e.pending.length} write(s) unprocessed after ${MAX_ATTEMPTS} tries`,
                ),
              ),
            ),
            operation(op),
          );
        }
      });

    const update = (key: Doc, patch: Doc, condition?: Doc) =>
      Effect.gen(function* () {
        m.assertKeyUnchanged(key, patch);
        const Key = m.primaryKey(key);
        // Indexes the key and patch determine are written with the patch, atomically.
        const plan = m.planDerived(key, patch);
        const { expr, names, values } = setExpression({ ...patch, ...plan.set }, m.keyFields);
        const cond = conditionExpression(condition ?? {});
        const allValues = { ...values, ...cond.values };
        const out = yield* retryTransient((signal) =>
          ddb.send(
            new UpdateCommand({
              TableName: table,
              Key,
              UpdateExpression: expr,
              ExpressionAttributeNames: { ...names, ...cond.names },
              ...(Object.keys(allValues).length ? { ExpressionAttributeValues: allValues } : {}),
              ConditionExpression: cond.expr,
              // Tells a document that fails `if` apart from a missing one, in the same write.
              ...(condition ? { ReturnValuesOnConditionCheckFailure: 'ALL_OLD' as const } : {}),
              ReturnValues: 'ALL_NEW',
            }),
            { abortSignal: signal },
          ),
        ).pipe(
          catchAws(['ConditionalCheckFailedException'], (e) =>
            Effect.fail(
              // `Item` is only there when the write asked for it and the document exists.
              Predicate.hasProperty(e.cause, 'Item') && e.cause.Item !== undefined
                ? new ConditionFailed({ collection: name })
                : new DocumentNotFound({ collection: name }),
            ),
          ),
          orDieAws,
        );
        const item = out.Attributes ?? {};
        // The rest need the item's other fields: each is rebuilt from the item the first call returned.
        for (const { index } of plan.unresolved)
          yield* rebuild(
            Key,
            item,
            [`gsi${index.slot}pk`, `gsi${index.slot}sk`],
            [...index.partition, ...index.sort],
          );
        // The document as this update left it; the rebuilds only touch index attributes.
        return stripInternal(item)!;
      }).pipe(operation('db.update'));

    const increment = (key: Doc, amounts: Record<string, number>, create?: Doc) =>
      Effect.gen(function* () {
        m.checkIncrement(key, amounts, create);
        const Key = m.primaryKey(key);
        const keyAttrs = Object.fromEntries([...m.keyFields].map((f) => [f, key[f]]));
        const fill: Doc = {};
        if (create) {
          for (const [f, v] of Object.entries(create))
            if (!m.keyFields.has(f) && v !== undefined) fill[f] = v;
          // Index and TTL attributes the key and `create` already determine, so
          // creating a document usually takes this one write.
          for (const [a, v] of Object.entries(m.derived({ ...keyAttrs, ...fill })))
            if (v !== null) fill[a] = v;
        }
        const { expr, names, values } = incrementExpression({ ...keyAttrs, _c: name }, fill, amounts);
        // A conflict with a transaction rejects the write unapplied, so the ADD can go again.
        const out = yield* retryTransient((signal) =>
          ddb.send(
            new UpdateCommand({
              TableName: table,
              Key,
              UpdateExpression: expr,
              ExpressionAttributeNames: create ? names : { ...names, '#pk': 'pk' },
              ExpressionAttributeValues: values,
              ...(create ? {} : { ConditionExpression: 'attribute_exists(#pk)' }),
              ReturnValues: 'ALL_NEW',
            }),
            { abortSignal: signal },
          ),
        ).pipe(
          catchAws(['ConditionalCheckFailedException'], () =>
            Effect.fail(new DocumentNotFound({ collection: name })),
          ),
          orDieAws,
        );
        const item = out.Attributes ?? {};
        // `create` fills a field only where the item lacks it, so an existing item
        // may keep values other than those its index and TTL attributes were
        // guessed from (or may predate an index): rebuild any that don't match.
        const all = m.derived(item);
        const stale = (attrs: string[]) => attrs.some((a) => (item[a] ?? null) !== all[a]);
        for (const ix of m.indexes) {
          const attrs = [`gsi${ix.slot}pk`, `gsi${ix.slot}sk`];
          if (stale(attrs)) yield* rebuild(Key, item, attrs, [...ix.partition, ...ix.sort]);
        }
        if (opts.ttl && stale(['_ttl'])) yield* rebuild(Key, item, ['_ttl'], [opts.ttl]);
        // The totals this increment's own ADD produced, not a later one's.
        return stripInternal(item)!;
      }).pipe(operation('db.increment'));

    return {
      get: (key, getOpts) =>
        Effect.suspend(() =>
          aws((signal) =>
            ddb.send(
              new GetCommand({
                TableName: table,
                Key: m.primaryKey(key),
                ...(getOpts.consistent ? { ConsistentRead: true } : {}),
              }),
              { abortSignal: signal },
            ),
          ),
        ).pipe(
          Effect.map((out) => stripInternal(out.Item)),
          orDieAws,
          operation('db.get'),
        ),

      put: (item) =>
        Effect.suspend(() => {
          const input = putInput(item, false);
          return retryTransient((signal) => ddb.send(new PutCommand(input), { abortSignal: signal }));
        }).pipe(Effect.asVoid, orDieAws, operation('db.put')),

      insert: (item) =>
        Effect.suspend(() => {
          const input = putInput(item, true);
          return retryTransient((signal) => ddb.send(new PutCommand(input), { abortSignal: signal }));
        }).pipe(
          Effect.asVoid,
          catchAws(['ConditionalCheckFailedException'], () =>
            Effect.fail(new DocumentExists({ collection: name })),
          ),
          orDieAws,
          operation('db.put'),
        ),

      update,
      increment,

      delete: (key) =>
        Effect.suspend(() => {
          const input = { TableName: table, Key: m.primaryKey(key) };
          return retryTransient((signal) => ddb.send(new DeleteCommand(input), { abortSignal: signal }));
        }).pipe(Effect.asVoid, orDieAws, operation('db.delete')),

      putMany: (items) =>
        Effect.suspend(() =>
          batchWrite(
            'db.putMany',
            items.map((item) => ({ id: m.itemId(item), request: { PutRequest: { Item: m.toItem(item) } } })),
          ),
        ),

      deleteMany: (keys) =>
        Effect.suspend(() =>
          batchWrite(
            'db.deleteMany',
            keys.map((key) => ({
              id: m.itemId(key),
              request: { DeleteRequest: { Key: m.primaryKey(key) } },
            })),
          ),
        ),

      query: (values, q) =>
        Effect.gen(function* () {
          const input = m.queryInput(values, q, table);
          const scope = cursorScope(input);
          if (q.cursor) input.ExclusiveStartKey = yield* cursors.open(q.cursor, scope);
          const out = yield* aws((signal) => ddb.send(new QueryCommand(input), { abortSignal: signal })).pipe(
            orDieAws,
          );
          const items = (out.Items ?? []).map((i) => stripInternal(i)!);
          return out.LastEvaluatedKey
            ? { items, cursor: yield* cursors.seal(out.LastEvaluatedKey, scope) }
            : { items };
        }).pipe(operation('db.query')),

      queryAll: (values, q) =>
        Effect.gen(function* () {
          const input = m.queryInput(values, q, table);
          const items: Doc[] = [];
          let start: Doc | undefined;
          do {
            const page = start ? { ...input, ExclusiveStartKey: start } : input;
            const out = yield* aws((signal) =>
              ddb.send(new QueryCommand(page), { abortSignal: signal }),
            ).pipe(orDieAws, operation('db.query'));
            for (const i of out.Items ?? []) items.push(stripInternal(i)!);
            start = out.LastEvaluatedKey;
          } while (start);
          return items;
        }),

      tx: {
        put: (item, ifNotExists) => {
          onUse();
          return { collection: name, id: m.itemId(item), write: { Put: putInput(item, ifNotExists) } };
        },
        update: (key, patch) => {
          onUse();
          m.assertKeyUnchanged(key, patch);
          const derived = m.derivedForPatch(key, patch);
          const { expr, names, values } = setExpression({ ...patch, ...derived }, m.keyFields);
          return {
            collection: name,
            id: m.itemId(key),
            write: {
              Update: {
                TableName: table,
                Key: m.primaryKey(key),
                UpdateExpression: expr,
                ExpressionAttributeNames: { ...names, '#pk': 'pk' },
                ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
                ConditionExpression: 'attribute_exists(#pk)',
              },
            },
          };
        },
        delete: (key) => {
          onUse();
          return {
            collection: name,
            id: m.itemId(key),
            write: { Delete: { TableName: table, Key: m.primaryKey(key) } },
          };
        },
        check: (key, exists) => {
          onUse();
          return {
            collection: name,
            id: m.itemId(key),
            write: {
              ConditionCheck: {
                TableName: table,
                Key: m.primaryKey(key),
                ConditionExpression: exists ? 'attribute_exists(pk)' : 'attribute_not_exists(pk)',
              },
            },
          };
        },
      },
    };
  };

  const transact = (items: ReadonlyArray<TransactItem>): Effect.Effect<void, TransactionCanceled> =>
    items.length === 0
      ? Effect.void
      : retryTransient((signal) =>
          ddb.send(new TransactWriteCommand({ TransactItems: items.map((i) => i.write) }), {
            abortSignal: signal,
          }),
        ).pipe(
          Effect.asVoid,
          catchAws(['TransactionCanceledException'], (e) => {
            const failed = cancellationCodes(e).flatMap((c, i) =>
              c === 'ConditionalCheckFailed' ? [i] : [],
            );
            return failed.length ? Effect.fail(new TransactionCanceled({ failed })) : Effect.die(e.cause);
          }),
          orDieAws,
          sdkSpan('db.transact', [...new Set(items.map((i) => i.collection))].join(',')),
        );

  return { collection, transact };
}

/** `SET <set>, <fill> where missing ADD <amounts>`: the write behind `increment`. */
export function incrementExpression(
  set: Record<string, unknown>,
  fill: Record<string, unknown>,
  amounts: Record<string, number>,
): { expr: string; names: Record<string, string>; values: Record<string, unknown> } {
  const sets: string[] = [];
  const adds: string[] = [];
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  let i = 0;
  const bind = (attr: string, value: unknown) => {
    const n = `#f${i}`;
    const v = `:v${i}`;
    i++;
    names[n] = attr;
    values[v] = value;
    return [n, v] as const;
  };
  for (const [a, value] of Object.entries(set)) {
    const [n, v] = bind(a, value);
    sets.push(`${n} = ${v}`);
  }
  for (const [a, value] of Object.entries(fill)) {
    const [n, v] = bind(a, value);
    sets.push(`${n} = if_not_exists(${n}, ${v})`);
  }
  for (const [a, by] of Object.entries(amounts)) {
    const [n, v] = bind(a, by);
    adds.push(`${n} ${v}`);
  }
  const parts: string[] = [];
  if (sets.length) parts.push(`SET ${sets.join(', ')}`);
  if (adds.length) parts.push(`ADD ${adds.join(', ')}`);
  return { expr: parts.join(' '), names, values };
}
