/**
 * A DynamoDB table through the document client: every command with its
 * `TableName` filled in, queries and scans as streams of items that page on
 * as they're read, and condition failures as typed errors.
 */
import type * as DynamoDB from '@aws-sdk/lib-dynamodb';
import { Array as Arr, Effect, Option, Predicate, Stream } from 'effect';
import type { AwsClient } from './clients.ts';
import { AwsError, ConditionFailed, retryAws, TransactionCancelled } from './error.ts';

/** An item as the document client reads and writes it. */
export type Item = Record<string, unknown>;
export type Key = Record<string, unknown>;

/** Bytes DynamoDB counts for a value, near enough (names and values, in UTF-8). */
function valueBytes(v: unknown): number {
  if (typeof v === 'string') return Buffer.byteLength(v);
  if (typeof v === 'number') return Math.ceil(String(v).length / 2) + 1;
  if (Array.isArray(v)) return v.reduce<number>((n, x) => n + 1 + valueBytes(x), 3);
  if (v instanceof Uint8Array) return v.byteLength;
  if (Predicate.isObject(v))
    return Object.entries(v).reduce((n, [k, x]) => n + 1 + Buffer.byteLength(k) + valueBytes(x), 3);
  return 1;
}
/** The size of an item, which DynamoDB limits to 400 KB. */
export const itemBytes = (item: Item): number =>
  Object.entries(item).reduce((n, [k, v]) => n + Buffer.byteLength(k) + valueBytes(v), 0);

type WithoutTable<T> = Omit<T, 'TableName'>;

/** `ConditionFailed` when the input has a `ConditionExpression`; nothing otherwise. */
export type Conditioned<I> = 'ConditionExpression' extends keyof I
  ? I[Extract<'ConditionExpression', keyof I>] extends undefined
    ? never
    : ConditionFailed
  : never;

/** One write of a transaction, on this table. */
export type TransactItem =
  | { readonly Put: WithoutTable<NonNullable<TransactWrite['Put']>> }
  | { readonly Update: WithoutTable<NonNullable<TransactWrite['Update']>> }
  | { readonly Delete: WithoutTable<NonNullable<TransactWrite['Delete']>> }
  | { readonly ConditionCheck: WithoutTable<NonNullable<TransactWrite['ConditionCheck']>> };
type TransactWrite = NonNullable<DynamoDB.TransactWriteCommandInput['TransactItems']>[number];

/** A batch write: an item to put, or the key of one to delete. */
export type BatchWrite = { readonly put: Item } | { readonly delete: Key };

export type QueryInput = WithoutTable<Omit<DynamoDB.QueryCommandInput, 'ExclusiveStartKey'>>;
export type ScanInput = WithoutTable<Omit<DynamoDB.ScanCommandInput, 'ExclusiveStartKey'>>;

/** One page of a query or scan. */
export interface Page {
  readonly items: ReadonlyArray<Item>;
  readonly next: Option.Option<Key>;
  /** Items read before the filter (`ScannedCount`). */
  readonly scanned: number;
  /** Read units it took, when the input asks (`ReturnConsumedCapacity: 'TOTAL'`); 0 otherwise. */
  readonly units: number;
}

export interface Table {
  readonly name: Effect.Effect<string>;
  /** With `consistent`, a strongly consistent read. */
  get(
    key: Key,
    options?: {
      readonly consistent?: boolean;
      readonly projection?: Pick<
        DynamoDB.GetCommandInput,
        'ProjectionExpression' | 'ExpressionAttributeNames'
      >;
    },
  ): Effect.Effect<Option.Option<Item>, AwsError>;
  put<I extends WithoutTable<DynamoDB.PutCommandInput>>(
    input: I,
  ): Effect.Effect<DynamoDB.PutCommandOutput, AwsError | Conditioned<I>>;
  update<I extends WithoutTable<DynamoDB.UpdateCommandInput>>(
    input: I,
  ): Effect.Effect<DynamoDB.UpdateCommandOutput, AwsError | Conditioned<I>>;
  delete<I extends WithoutTable<DynamoDB.DeleteCommandInput>>(
    input: I,
  ): Effect.Effect<DynamoDB.DeleteCommandOutput, AwsError | Conditioned<I>>;
  /**
   * The query's items, a page read whenever the reader needs more (`Limit` is
   * the page size): `Stream.take(n)` reads no further than it takes.
   */
  query(input: QueryInput): Stream.Stream<Item, AwsError>;
  /** One page from `start` (a previous page's `next`), for callers that hand the cursor out. */
  queryPage(input: QueryInput, start?: Key): Effect.Effect<Page, AwsError>;
  scan(input: ScanInput): Stream.Stream<Item, AwsError>;
  /** One page of a scan from `start`, as `queryPage`. */
  scanPage(input: ScanInput, start?: Key): Effect.Effect<Page, AwsError>;
  /** The scan's pages; one without a `next` is the table's last. */
  scanPages(input: ScanInput): Stream.Stream<Page, AwsError>;
  /** The items of `keys` that exist, in no particular order (100 keys a request, unprocessed ones retried). */
  batchGet(
    keys: ReadonlyArray<Key>,
    options?: { readonly consistent?: boolean },
  ): Effect.Effect<ReadonlyArray<Item>, AwsError>;
  /** 25 writes a request, unprocessed ones retried. */
  batchWrite(writes: ReadonlyArray<BatchWrite>): Effect.Effect<void, AwsError>;
  /** All of `items` or none; `TransactionCancelled` names each item's reason. */
  transactWrite(items: ReadonlyArray<TransactItem>): Effect.Effect<void, AwsError | TransactionCancelled>;
}

const conditionFailed = <A, I>(
  effect: Effect.Effect<A, AwsError>,
): Effect.Effect<A, AwsError | Conditioned<I>> =>
  Effect.mapError(effect, (e): AwsError | Conditioned<I> =>
    e.code === 'ConditionalCheckFailedException' ? (new ConditionFailed() as Conditioned<I>) : e,
  );

/** A query's or scan's answer as a page. */
const pageOf = (res: DynamoDB.QueryCommandOutput | DynamoDB.ScanCommandOutput): Page => ({
  items: res.Items ?? [],
  next: Option.fromNullishOr(res.LastEvaluatedKey),
  scanned: res.ScannedCount ?? 0,
  units: res.ConsumedCapacity?.CapacityUnits ?? 0,
});

const reasonsOf = (cause: unknown): ReadonlyArray<string> => {
  const reasons = (cause as { CancellationReasons?: ReadonlyArray<{ Code?: string }> } | undefined)
    ?.CancellationReasons;
  return (reasons ?? []).map((r) => r.Code ?? 'None');
};

/**
 * What a batch left unprocessed (DynamoDB answers part of a batch when it
 * throttles): retried with the same schedule as a throttled call. Only this
 * is retried around a batch; `send` already retried the call itself.
 */
const unprocessed = (left: number) =>
  new AwsError({
    code: 'Unprocessed',
    message: `DynamoDB left ${left} of a batch unprocessed`,
    retryable: true,
    cause: undefined,
  });
const isUnprocessed = (e: AwsError) => e.code === 'Unprocessed';

export const tableOf = (ddb: AwsClient<typeof DynamoDB, unknown>, name: Effect.Effect<string>): Table => {
  const get: Table['get'] = (Key, options) =>
    Effect.flatMap(name, (TableName) =>
      ddb.send(
        (m) =>
          new m.GetCommand({
            TableName,
            Key,
            ...(options?.consistent ? { ConsistentRead: true } : {}),
            ...options?.projection,
          }),
      ),
    ).pipe(Effect.map((res) => Option.fromNullishOr(res.Item)));

  const put = <I extends WithoutTable<DynamoDB.PutCommandInput>>(input: I) =>
    conditionFailed<DynamoDB.PutCommandOutput, I>(
      Effect.flatMap(name, (TableName) => ddb.send((m) => new m.PutCommand({ ...input, TableName }))),
    );

  const update = <I extends WithoutTable<DynamoDB.UpdateCommandInput>>(input: I) =>
    conditionFailed<DynamoDB.UpdateCommandOutput, I>(
      Effect.flatMap(name, (TableName) => ddb.send((m) => new m.UpdateCommand({ ...input, TableName }))),
    );

  const del = <I extends WithoutTable<DynamoDB.DeleteCommandInput>>(input: I) =>
    conditionFailed<DynamoDB.DeleteCommandOutput, I>(
      Effect.flatMap(name, (TableName) => ddb.send((m) => new m.DeleteCommand({ ...input, TableName }))),
    );

  const queryPage: Table['queryPage'] = (input, start) =>
    Effect.flatMap(name, (TableName) =>
      ddb.send(
        (m) => new m.QueryCommand({ ...input, TableName, ...(start ? { ExclusiveStartKey: start } : {}) }),
      ),
    ).pipe(Effect.map(pageOf));

  const query: Table['query'] = (input) =>
    Stream.paginate(undefined as Key | undefined, (start) =>
      Effect.map(queryPage(input, start), ({ items, next }) => [items, next] as const),
    );

  const scanPage: Table['scanPage'] = (input, start) =>
    Effect.flatMap(name, (TableName) =>
      ddb.send(
        (m) => new m.ScanCommand({ ...input, TableName, ...(start ? { ExclusiveStartKey: start } : {}) }),
      ),
    ).pipe(Effect.map(pageOf));

  const scanPages: Table['scanPages'] = (input) =>
    Stream.paginate(undefined as Key | undefined, (start) =>
      Effect.map(scanPage(input, start), (page) => [[page], page.next] as const),
    );

  const scan: Table['scan'] = (input) =>
    Stream.flatMap(scanPages(input), (page) => Stream.fromIterable(page.items));

  const batchGet: Table['batchGet'] = (keys, options) =>
    Effect.gen(function* () {
      const TableName = yield* name;
      const found: Item[] = [];
      yield* Effect.forEach(
        Arr.chunksOf(keys, 100),
        (chunk) => {
          let left: ReadonlyArray<Key> = chunk;
          return Effect.suspend(() =>
            ddb.send(
              (m) =>
                new m.BatchGetCommand({
                  RequestItems: {
                    [TableName]: {
                      Keys: [...left],
                      ...(options?.consistent ? { ConsistentRead: true } : {}),
                    },
                  },
                }),
            ),
          ).pipe(
            Effect.flatMap((res) => {
              found.push(...(res.Responses?.[TableName] ?? []));
              left = res.UnprocessedKeys?.[TableName]?.Keys ?? [];
              return left.length ? Effect.fail(unprocessed(left.length)) : Effect.void;
            }),
            Effect.retry({ schedule: retryAws(7), while: isUnprocessed }),
          );
        },
        { discard: true },
      );
      return found;
    });

  const batchWrite: Table['batchWrite'] = (writes) =>
    Effect.gen(function* () {
      const TableName = yield* name;
      yield* Effect.forEach(
        Arr.chunksOf(writes, 25),
        (chunk) => {
          let left: ReadonlyArray<
            NonNullable<DynamoDB.BatchWriteCommandInput['RequestItems']>[string][number]
          > = chunk.map((w) =>
            'put' in w ? { PutRequest: { Item: w.put } } : { DeleteRequest: { Key: w.delete } },
          );
          return Effect.suspend(() =>
            ddb.send((m) => new m.BatchWriteCommand({ RequestItems: { [TableName]: [...left] } })),
          ).pipe(
            Effect.flatMap((res) => {
              left = res.UnprocessedItems?.[TableName] ?? [];
              return left.length ? Effect.fail(unprocessed(left.length)) : Effect.void;
            }),
            Effect.retry({ schedule: retryAws(7), while: isUnprocessed }),
          );
        },
        { discard: true },
      );
    });

  const transactWrite: Table['transactWrite'] = (items) =>
    Effect.flatMap(name, (TableName) =>
      ddb.send(
        (m) =>
          new m.TransactWriteCommand({
            TransactItems: items.map((item) =>
              'Put' in item
                ? { Put: { ...item.Put, TableName } }
                : 'Update' in item
                  ? { Update: { ...item.Update, TableName } }
                  : 'Delete' in item
                    ? { Delete: { ...item.Delete, TableName } }
                    : { ConditionCheck: { ...item.ConditionCheck, TableName } },
            ),
          }),
      ),
    ).pipe(
      Effect.asVoid,
      Effect.catchIf(AwsError.is('TransactionCanceledException'), (e) =>
        Effect.fail(new TransactionCancelled({ reasons: reasonsOf(e.cause) })),
      ),
    );

  return {
    name,
    get,
    put,
    update,
    delete: del,
    query,
    queryPage,
    scan,
    scanPage,
    scanPages,
    batchGet,
    batchWrite,
    transactWrite,
  };
};
