/**
 * An app stage's documents, read and written as the app would (core document-keys.ts): every item
 * of its table has `_c` (its collection) and keys, index attributes and an expiry computed from its
 * document's fields. What a collection's key and indexes are comes from the definition the running
 * app reported (`telemetryKeys.collections`); without one, documents can be scanned but not queried
 * by key or written.
 *
 * Reads are bounded: a page looks at `READ_ITEMS_MAX` items or `READ_UNITS_MAX` units at most,
 * whether or not they pass the filters, and answers with a cursor when it stops there.
 */
import { DescribeTableCommand } from '@aws-sdk/client-dynamodb';
import {
  type CollectionDefinition,
  type DataCollections,
  type DataDocument,
  type DataFilter,
  type DataPage,
  type DataQueryRequest,
  type DataQueryResponse,
  type DataWrite,
  documentMapper,
  documentName,
  documentShape,
  INTERNAL_ATTRIBUTES,
  type KeyMapper,
  names,
  RATE_LIMIT_PK_PREFIX,
  setExpression,
  type SortCondition,
  stripInternal,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { BadRequest, Conflict, NotFound } from '@ericminassian/platform-core/platform-api';
import { Clock, Context, Effect, Equal, Layer, Option, Schema, Stream } from 'effect';
import { Aws } from './aws/clients.ts';
import {
  type Item,
  itemBytes,
  type Key,
  type Page,
  type QueryInput,
  type ScanInput,
  type Table,
  type TransactItem,
} from './aws/dynamodb.ts';
import { AwsError, type ConditionFailed, TransactionCancelled } from './aws/error.ts';
import { payloadCheck } from './payloads.ts';
import { Stages } from './repos/stages.ts';
import { TelemetryTable } from './repos/telemetry.ts';
import { DefinitionRow, definitionNow } from './telemetry/definitions.ts';

/** Items a page looks at at most, and the read units it takes at most (5 MB, eventually consistent). */
export const READ_ITEMS_MAX = 5_000;
const READ_UNITS_MAX = 640;
/** Documents a page answers with by default. */
const DEFAULT_LIMIT = 50;
const LIMIT_MAX = 200;
/** Items read at a time once the first page has found that most don't match. */
const PAGE_ITEMS_MAX = 1_000;

const toDocument = (item: Item): DataDocument => ({
  key: { pk: String(item.pk), sk: String(item.sk) },
  document: stripInternal(item) ?? {},
});

/** Documents alike in the fields they have. */
interface Shape {
  documents: number;
  readonly first: Item;
}
/** What the scan found of a collection. Its documents by shape: how it's defined is read meanwhile. */
interface Found {
  documents: number;
  bytes: number;
  readonly shapes: Map<string, Shape>;
}

/** The documents without a field their schema requires (`DataCollections`' `incomplete`), or undefined. */
export function incompleteOf(def: CollectionDefinition, shapes: Iterable<Shape>) {
  const required = documentShape(def)?.required ?? [];
  let documents = 0;
  let example: { readonly name: string; readonly fields: ReadonlyArray<string> } | undefined;
  for (const { documents: n, first } of shapes) {
    const fields = required.filter((f) => !Object.hasOwn(first, f));
    if (fields.length === 0) continue;
    documents += n;
    example ??= { name: documentName(first, def), fields };
  }
  return example && { documents, ...example };
}

/** The slot attributes of an index's key, or none for a collection's own. */
const indexKeys = (slot: number | undefined) => (slot === undefined ? [] : [`gsi${slot}pk`, `gsi${slot}sk`]);

/**
 * A page's cursor: the key it stopped at, as base64url JSON. It goes back to DynamoDB as
 * `ExclusiveStartKey`, so anything but the attributes of the key it reads by is refused.
 */
const Cursor = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String))),
);
const decodeCursor = Schema.decodeUnknownOption(Cursor);
const encodeCursor = (key: Key) => Buffer.from(JSON.stringify(key)).toString('base64url');
const startOf = (cursor: string, slot: number | undefined): Effect.Effect<Key, BadRequest> => {
  const attributes = ['pk', 'sk', ...indexKeys(slot)];
  return Option.match(decodeCursor(cursor), {
    onSome: (key) =>
      Object.keys(key).length === attributes.length && attributes.every((a) => Object.hasOwn(key, a))
        ? Effect.succeed(key)
        : Effect.fail(BadRequest.of('the cursor is not from this query')),
    onNone: () => Effect.fail(BadRequest.of('the cursor is not one this API gave out')),
  });
};

/**
 * A stage has no table when its app has `db` off or it was never deployed: DynamoDB answers
 * ResourceNotFoundException.
 */
const noTable = AwsError.is('ResourceNotFoundException');
const databaseMissing = (app: string, stage: string) =>
  new NotFound({
    code: 'not_found',
    message: `${app}/${stage} has no database; set db: true in plat.config.ts and deploy`,
  });

/** An expression's part, and the names and values it uses. */
interface Expression {
  readonly expr: string;
  readonly names: Record<string, string>;
  readonly values: Record<string, unknown>;
}

const COMPARISONS = { eq: '=', ne: '<>', lt: '<', lte: '<=', gt: '>', gte: '>=' } as const;
/** The operators that put values in order, which DynamoDB does for text and numbers. */
const ORDERING: ReadonlySet<string> = new Set(['lt', 'lte', 'gt', 'gte']);

/** One of a query's filters as an expression, or why it can't be one (pure). */
export function filterExpression(filter: DataFilter, index: number): Expression | string {
  const path = filter.field.split('.');
  if (path.some((p) => p === '')) return `${filter.field} is not a field's path`;
  if (INTERNAL_ATTRIBUTES.includes(path[0]!)) return `${path[0]} is not a field of the document`;
  const fields = Object.fromEntries(path.map((p, i) => [`#w${index}p${i}`, p]));
  const at = Object.keys(fields).join('.');
  if (filter.op === 'exists') return { expr: `attribute_exists(${at})`, names: fields, values: {} };
  if (filter.op === 'missing') return { expr: `attribute_not_exists(${at})`, names: fields, values: {} };
  if (filter.value === undefined) return `the condition on ${filter.field} needs a value`;
  if (filter.op === 'begins_with' && typeof filter.value !== 'string')
    return `${filter.field} begins_with takes text`;
  if (ORDERING.has(filter.op) && typeof filter.value !== 'string' && typeof filter.value !== 'number')
    return `${filter.field} ${filter.op} takes text or a number`;
  const v = `:w${index}`;
  const expr =
    filter.op === 'contains' || filter.op === 'begins_with'
      ? `${filter.op}(${at}, ${v})`
      : `${at} ${COMPARISONS[filter.op]} ${v}`;
  return { expr, names: fields, values: { [v]: filter.value } };
}

const joined = (parts: ReadonlyArray<Expression>) =>
  parts.length
    ? {
        FilterExpression: parts.map((p) => p.expr).join(' AND '),
        ExpressionAttributeNames: Object.assign({}, ...parts.map((p) => p.names)) as Record<string, string>,
        ExpressionAttributeValues: Object.assign({}, ...parts.map((p) => p.values)) as Record<
          string,
          unknown
        >,
      }
    : undefined;

/** Why a sort condition can't be asked of a key, or undefined: DynamoDB refuses the query whole (pure). */
export function sortProblem({ op, values }: SortCondition): string | undefined {
  if (op === 'between' ? values.length !== 2 : values.length !== 1)
    return op === 'between' ? 'between takes two values' : `${op} takes one value`;
  if (values.some((v) => v === '')) return `${op} takes a value that isn't empty`;
  const [from, to] = values.map(String);
  if (op === 'between' && Buffer.compare(Buffer.from(from!), Buffer.from(to!)) > 0)
    return `between takes the lower value first, and a sort key's values are in the order of text: ${to} comes before ${from}`;
  return undefined;
}

/** A sort condition as the mapper takes it. */
const sortOptions = ({ op, values: [a, b] }: SortCondition) => {
  if (op === 'eq' || op === 'between')
    return { between: [a!, op === 'eq' ? a! : b!] as [string | number, string | number] };
  return op === 'begins_with' ? { beginsWith: String(a) } : { [op]: a };
};

/** What reading one collection takes: a query of its key or an index, or a scan. */
type Read =
  | { readonly mode: 'query'; readonly input: Omit<QueryInput, 'Limit'>; readonly slot: number | undefined }
  | { readonly mode: 'scan'; readonly input: Omit<ScanInput, 'Limit'>; readonly slot: undefined };

/**
 * Two JSON values alike: a field that is null and one that isn't there are the same, as they are to
 * the app's own `update`, which removes the nulls it's given.
 */
const same = (a: unknown, b: unknown) =>
  (a ?? undefined) === undefined ? (b ?? undefined) === undefined : Equal.equals(a, b);

/** A document's change, for its activity event and to put it back. */
export interface DocumentChange {
  readonly name: string;
  readonly key: DataDocument['key'];
  readonly before?: Record<string, unknown>;
  readonly after?: Record<string, unknown>;
}

/** A write ready to go: what DynamoDB is asked, and what it does to the document. */
interface Planned {
  readonly items: ReadonlyArray<TransactItem>;
  readonly change: DocumentChange;
}

/** Fields of a condition that holds a whole document in place: DynamoDB takes 300 operators and 4 KB. */
const CONDITION_FIELDS_MAX = 100;
/** The condition that a document's `fields` are as they were read, there or not, null or not. */
const holds = (document: Record<string, unknown>, fields: Iterable<string>) => {
  const attributes: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const parts = [...new Set(fields)].slice(0, CONDITION_FIELDS_MAX).map((f, i) => {
    attributes[`#h${i}`] = f;
    const value = document[f];
    if (value === undefined) return `attribute_not_exists(#h${i})`;
    if (value === null) {
      values[':null'] = 'NULL';
      return `attribute_type(#h${i}, :null)`;
    }
    values[`:h${i}`] = value;
    return `#h${i} = :h${i}`;
  });
  return {
    ConditionExpression: ['attribute_exists(pk)', ...parts].join(' AND '),
    ...(parts.length ? { ExpressionAttributeNames: attributes } : {}),
    ...(Object.keys(values).length ? { ExpressionAttributeValues: values } : {}),
  };
};

const quoted = (fields: Iterable<string>) => [...fields].join(', ');

export class DataBrowser extends Context.Service<
  DataBrowser,
  {
    /**
     * The stage's collections: those with documents in a bounded scan of the table, and those the
     * app reported, with how it defines them.
     */
    collections(app: string, stage: string): Effect.Effect<DataCollections>;
    /** `query`'s page of a collection or a partition of it, as items: each one's key is its `_key`. */
    items(options: {
      readonly app: string;
      readonly stage: string;
      readonly collection: string;
      readonly partition?: DataQueryRequest['partition'];
      readonly cursor?: string | undefined;
      readonly limit?: number | undefined;
    }): Effect.Effect<DataPage, BadRequest | NotFound>;
    query(
      app: string,
      stage: string,
      request: DataQueryRequest,
    ): Effect.Effect<DataQueryResponse, BadRequest | NotFound>;
    /**
     * Writes documents of one collection, all or none: one alone with a conditional write, several
     * (or a changed key, which moves the document) in a transaction. Each is refused when the
     * document no longer holds what `expect` says, when its key is another's, and when it doesn't
     * fit the collection's schema: unless it's put back as it was (`restore`), which may be from
     * before the schema was what it is.
     */
    write(
      app: string,
      stage: string,
      collection: string,
      writes: ReadonlyArray<DataWrite>,
      options?: { readonly restore?: boolean },
    ): Effect.Effect<
      { readonly documents: ReadonlyArray<DataDocument>; readonly changes: ReadonlyArray<DocumentChange> },
      BadRequest | Conflict | NotFound
    >;
  }
>()('@ericminassian/platform-control-plane/DataBrowser') {
  static readonly layer: Layer.Layer<DataBrowser, never, Aws | Stages | TelemetryTable> = Layer.effect(
    DataBrowser,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const stages = yield* Stages;
      const telemetry = yield* TelemetryTable;

      const tableOf = (app: string, stage: string) => aws.ddb.table(Effect.succeed(names.table(app, stage)));

      const liveDeployment = (app: string, stage: string) =>
        Effect.map(stages.get(app, stage), (s) => Option.getOrUndefined(s)?.currentDeployment);

      /** What `read` finds in the stage's table; 404 when it has none. */
      const inTable = <A, E extends { readonly _tag: string }>(
        app: string,
        stage: string,
        read: Effect.Effect<A, E>,
      ) => Effect.catchIf(read, isNoTable, () => Effect.fail(databaseMissing(app, stage)));

      /** How each collection is defined, by name. */
      const definitions = Effect.fnUntraced(function* (app: string, stage: string) {
        const [rows, live] = yield* Effect.all(
          [
            telemetry.partition(DefinitionRow, telemetryKeys.collections(app, stage)),
            liveDeployment(app, stage),
          ],
          { concurrency: 2 },
        );
        return new Map(rows.map((r) => [r.sk, definitionNow(r.said, live)]));
      });

      /** How the app defines a collection; undefined until a deployment that says so has used it. */
      const definition = Effect.fnUntraced(function* (app: string, stage: string, collection: string) {
        const [row, live] = yield* Effect.all(
          [
            telemetry.get(DefinitionRow, telemetryKeys.collections(app, stage), collection),
            liveDeployment(app, stage),
          ],
          { concurrency: 2 },
        );
        return Option.isSome(row) ? definitionNow(row.value.said, live) : undefined;
      });

      /** The table's own count of its items, which DynamoDB brings up to date every six hours. */
      const itemCount = (app: string, stage: string) =>
        aws.ddb
          .send(() => new DescribeTableCommand({ TableName: names.table(app, stage) }))
          .pipe(Effect.map((r) => r.Table?.ItemCount ?? 0));

      const collections = Effect.fn('DataBrowser.collections')(
        function* (app: string, stage: string) {
          const found = new Map<string, Found>();
          let scanned = 0;
          let units = 0;
          let whole = false;
          const [definitionOf] = yield* Effect.all(
            [
              definitions(app, stage),
              tableOf(app, stage)
                .scanPages({
                  // Rate-limit counters aren't documents: one per client, they'd crowd the sample.
                  FilterExpression: 'NOT begins_with(#pk, :rl)',
                  ExpressionAttributeNames: { '#pk': 'pk' },
                  ExpressionAttributeValues: { ':rl': RATE_LIMIT_PK_PREFIX },
                  Limit: PAGE_ITEMS_MAX,
                  ReturnConsumedCapacity: 'TOTAL',
                })
                .pipe(
                  Stream.takeUntil((page) => {
                    scanned += page.scanned;
                    units += page.units;
                    whole = Option.isNone(page.next);
                    return scanned >= READ_ITEMS_MAX || units >= READ_UNITS_MAX;
                  }),
                  Stream.runForEach((page) =>
                    Effect.sync(() => {
                      for (const item of page.items) {
                        const name = typeof item._c === 'string' ? item._c : '(untyped)';
                        let at = found.get(name);
                        if (!at) found.set(name, (at = { documents: 0, bytes: 0, shapes: new Map() }));
                        at.documents++;
                        at.bytes += itemBytes(item);
                        const shape = Object.keys(item).toSorted().join();
                        const alike = at.shapes.get(shape);
                        if (alike) alike.documents++;
                        else at.shapes.set(shape, { documents: 1, first: item });
                      }
                    }),
                  ),
                ),
            ],
            { concurrency: 2 },
          );
          // A table larger than the scan: each collection's share of what was read, of the whole.
          const scale = whole ? 1 : Math.max(1, (yield* itemCount(app, stage)) / Math.max(1, scanned));
          return {
            database: true,
            collections: [...new Set([...found.keys(), ...definitionOf.keys()])]
              .toSorted((a, b) => a.localeCompare(b))
              .map((name) => {
                const { documents = 0, bytes = 0, shapes } = found.get(name) ?? {};
                const known = definitionOf.get(name);
                const incomplete = known && shapes && incompleteOf(known.def, shapes.values());
                return {
                  name,
                  sampled: documents,
                  size: {
                    documents: Math.round(documents * scale),
                    bytes: Math.round(bytes * scale),
                    exact: whole,
                  },
                  ...(known ? { definition: known.def, rev: known.rev } : {}),
                  ...(known && !known.live ? { outdated: true } : {}),
                  ...(incomplete ? { incomplete } : {}),
                };
              }),
          } satisfies DataCollections;
        },
        Effect.catchIf(noTable, () => Effect.succeed<DataCollections>({ database: false, collections: [] })),
        Effect.orDie,
      );

      /**
       * Pages of `read` until `limit` items matched, or the page's bounds: small ones first, since
       * most reads match everything, then larger.
       */
      const readPage = Effect.fnUntraced(function* (
        table: Table,
        read: Read,
        cursor: string | undefined,
        limit: number,
      ) {
        const started = yield* Clock.currentTimeMillis;
        const attributes = ['pk', 'sk', ...indexKeys(read.slot)];
        const items: Item[] = [];
        let start = cursor === undefined ? undefined : yield* startOf(cursor, read.slot);
        let scanned = 0;
        let units = 0;
        let size = limit;
        for (;;) {
          const more = { Limit: size, ReturnConsumedCapacity: 'TOTAL' as const };
          const page: Page = yield* read.mode === 'query'
            ? table.queryPage({ ...read.input, ...more }, start)
            : table.scanPage({ ...read.input, ...more }, start);
          items.push(...page.items);
          scanned += page.scanned;
          units += page.units;
          start = Option.getOrUndefined(page.next);
          if (
            start === undefined ||
            items.length >= limit ||
            scanned >= READ_ITEMS_MAX ||
            units >= READ_UNITS_MAX
          )
            break;
          size = Math.min(size * 4, PAGE_ITEMS_MAX);
        }
        const shown = items.slice(0, limit);
        const last = shown.at(-1);
        // Cut short of what was read: the next page starts after the last one shown.
        const next =
          items.length > limit && last
            ? Object.fromEntries(attributes.map((a) => [a, last[a]]))
            : start && Object.fromEntries(attributes.map((a) => [a, start[a]]));
        return {
          items: shown,
          ...(next ? { cursor: encodeCursor(next) } : {}),
          read: {
            mode: read.mode,
            units,
            scanned,
            bytes: shown.reduce((n, i) => n + itemBytes(i), 0),
            ms: (yield* Clock.currentTimeMillis) - started,
          },
        };
      });

      const scanOf = (collection: string, filters: ReadonlyArray<Expression>): Read => ({
        mode: 'scan',
        slot: undefined,
        input: joined([
          { expr: '#c = :c', names: { '#c': '_c' }, values: { ':c': collection } },
          ...filters,
        ])!,
      });

      /** One partition, by the value its fields join to: what's left when they aren't known. */
      const partitionOf = (
        collection: string,
        value: string | number,
        filters: ReadonlyArray<Expression>,
        reverse = false,
      ): Read => {
        const filter = joined(filters);
        return {
          mode: 'query',
          slot: undefined,
          input: {
            ...filter,
            KeyConditionExpression: 'pk = :pk',
            ScanIndexForward: !reverse,
            ExpressionAttributeValues: {
              ':pk': `${collection}#${value}`,
              ...filter?.ExpressionAttributeValues,
            },
          },
        };
      };

      /** The collection's key as a query's input: the values it's given fit the key or index named. */
      const queryOf = Effect.fnUntraced(function* (
        request: DataQueryRequest,
        partition: Readonly<Record<string, string | number>>,
        def: CollectionDefinition,
        filters: ReadonlyArray<Expression>,
      ) {
        const index = def.indexes.find((i) => i.name === request.index);
        if (request.index !== undefined && !index)
          return yield* BadRequest.of(
            `${def.name} has no index ${request.index}${def.indexes.length ? ` (it has ${quoted(def.indexes.map((i) => i.name))})` : ''}`,
          );
        const key = index ?? def;
        const missing = key.partition.filter((f) => partition[f] === undefined || partition[f] === '');
        const extra = Object.keys(partition).filter((f) => !key.partition.includes(f));
        if (missing.length || extra.length)
          return yield* BadRequest.of(
            `a query of ${index ? `${def.name}'s index ${index.name}` : def.name} takes a value for ${quoted(key.partition)}${extra.length ? `, and none for ${quoted(extra)}` : ''}`,
          );
        if (request.sort && key.sort.length === 0)
          return yield* BadRequest.of(`${index ? `index ${index.name}` : def.name} has no sort key`);
        const unsorted = request.sort && sortProblem(request.sort);
        if (unsorted) return yield* BadRequest.of(unsorted);
        const { KeyConditionExpression, ExpressionAttributeNames, ExpressionAttributeValues, ...input } =
          documentMapper(def).queryInput(
            partition,
            {
              ...(index ? { index: index.name } : {}),
              ...(request.sort ? sortOptions(request.sort) : {}),
              ...(request.reverse ? { reverse: true } : {}),
            },
            '',
          );
        const filter = joined(filters);
        return {
          mode: 'query',
          slot: index?.slot,
          input: {
            KeyConditionExpression,
            ScanIndexForward: input.ScanIndexForward,
            ...(input.IndexName ? { IndexName: input.IndexName } : {}),
            ...(filter ? { FilterExpression: filter.FilterExpression } : {}),
            ExpressionAttributeNames: { ...ExpressionAttributeNames, ...filter?.ExpressionAttributeNames },
            ExpressionAttributeValues: { ...ExpressionAttributeValues, ...filter?.ExpressionAttributeValues },
          },
        } satisfies Read;
      });

      const query = Effect.fn('DataBrowser.query')(
        function* (app: string, stage: string, request: DataQueryRequest) {
          const filters: Expression[] = [];
          for (const [i, f] of (request.filters ?? []).entries()) {
            const filter = filterExpression(f, i);
            if (typeof filter === 'string') return yield* BadRequest.of(filter);
            filters.push(filter);
          }
          let read: Read;
          if (request.partition) {
            const known = yield* definition(app, stage, request.collection);
            if (known) read = yield* queryOf(request, request.partition, known.def, filters);
            else {
              const { pk = '', ...rest } = request.partition;
              if (pk === '' || Object.keys(rest).length || request.index !== undefined || request.sort) {
                // Without a table there's no key to know, and that's the answer.
                yield* inTable(app, stage, tableOf(app, stage).scanPage({ Limit: 1 }));
                return yield* BadRequest.of(
                  `${unknownKey(request.collection)}; until then a partition is read by its key's values joined by #, given as pk`,
                );
              }
              read = partitionOf(request.collection, pk, filters, request.reverse);
            }
          } else {
            if (request.index !== undefined || request.sort || request.reverse)
              return yield* BadRequest.of('an index, a sort condition and an order need a partition');
            read = scanOf(request.collection, filters);
          }
          const page = yield* inTable(
            app,
            stage,
            readPage(tableOf(app, stage), read, request.cursor, request.limit ?? DEFAULT_LIMIT),
          );
          return {
            documents: page.items.map(toDocument),
            ...(page.cursor ? { cursor: page.cursor } : {}),
            read: page.read,
          } satisfies DataQueryResponse;
        },
        Effect.catchTag('AwsError', readFailed),
      );

      const items = Effect.fn('DataBrowser.items')(function* ({
        app,
        stage,
        limit = DEFAULT_LIMIT,
        ...request
      }: Parameters<DataBrowser['Service']['items']>[0]) {
        const page = yield* query(app, stage, {
          ...request,
          limit: Math.max(1, Math.min(limit, LIMIT_MAX)),
        });
        return {
          items: page.documents.map(({ key, document }) => ({ ...document, _key: key })),
          ...(page.cursor ? { cursor: page.cursor } : {}),
        } satisfies DataPage;
      });

      /** A document as its item, or why it can't be one: a key field is missing. */
      const itemOf = (mapper: KeyMapper, document: Record<string, unknown>) =>
        Effect.try({
          try: () => mapper.toItem(document),
          catch: (e) => BadRequest.of(e instanceof Error ? e.message : String(e)),
        });

      /** The keys an update's document moves to when it changes a field of its key. */
      const targetOf = (
        mapper: KeyMapper,
        w: DataWrite,
        current: ReadonlyMap<string, Item>,
      ): DataDocument['key'][] => {
        const item = w.op === 'update' ? current.get(keyId(w.key)) : undefined;
        if (w.op !== 'update' || !item) return [];
        try {
          const to = mapper.primaryKey(edited(stripInternal(item) ?? {}, w));
          return keyId(to) === keyId(w.key) ? [] : [to];
        } catch {
          // It has no key without the field it loses: `plan` says so.
          return [];
        }
      };

      /**
       * Every write as items, over the documents as they are now; refused when one isn't as expected,
       * or when its key is taken.
       */
      const plan = Effect.fnUntraced(function* (
        def: CollectionDefinition,
        writes: ReadonlyArray<DataWrite>,
        current: ReadonlyMap<string, Item>,
        restore: boolean,
      ) {
        const mapper = documentMapper(def);
        const check = restore || def.schema === undefined ? Option.none() : yield* payloadCheck(def.schema);
        const fits = (document: Record<string, unknown>, name: string) => {
          const problem = Option.isSome(check) ? check.value(document) : undefined;
          return problem
            ? Effect.fail(
                BadRequest.of(`${def.name}/${name} doesn't fit the collection's schema: ${problem}`),
              )
            : Effect.void;
        };
        const planned: Planned[] = [];
        const changed: string[] = [];
        const inTheWay: DataDocument[] = [];
        const gone: DataDocument['key'][] = [];
        const taken: string[] = [];
        /** Whether something has the key a document would be put at. */
        const isTaken = (key: Key, name: string) => {
          const there = current.get(keyId(key));
          if (!there) return false;
          taken.push(name);
          inTheWay.push(toDocument(there));
          return true;
        };
        for (const w of writes) {
          if (w.op === 'insert') {
            const internal = Object.keys(w.document).find((f) => INTERNAL_ATTRIBUTES.includes(f));
            if (internal) return yield* BadRequest.of(`${internal} is not a field of the document`);
            const Item = yield* itemOf(mapper, w.document);
            const { key, document } = toDocument(Item);
            const name = documentName(document, def);
            yield* fits(document, name);
            if (isTaken(key, name)) continue;
            planned.push({
              items: [{ Put: { Item, ConditionExpression: 'attribute_not_exists(pk)' } }],
              change: { name, key, after: document },
            });
            continue;
          }
          const item = current.get(keyId(w.key));
          const before = item && item._c === def.name ? (stripInternal(item) ?? {}) : undefined;
          if (!item || !before) {
            // What's expected of an update needn't have the key's fields: the key itself does.
            const [, ...values] = w.key.pk.split('#');
            const name = documentName(w.expect, def) || values.join('/') || w.key.pk;
            changed.push(`${name} is gone`);
            gone.push(w.key);
            continue;
          }
          const name = documentName(before, def);
          if (w.op === 'delete') {
            const fields = new Set([...Object.keys(before), ...Object.keys(w.expect)]);
            const moved = [...fields].filter((f) => !same(before[f], w.expect[f]));
            if (moved.length) {
              changed.push(`${name} has a new ${quoted(moved)}`);
              inTheWay.push(toDocument(item));
              continue;
            }
            planned.push({
              items: [{ Delete: { Key: w.key, ...holds(before, fields) } }],
              change: { name, key: w.key, before },
            });
            continue;
          }
          const touched = [...new Set([...Object.keys(w.set ?? {}), ...(w.remove ?? [])])];
          const internal = touched.find((f) => INTERNAL_ATTRIBUTES.includes(f));
          if (internal) return yield* BadRequest.of(`${internal} is not a field of the document`);
          if (touched.length === 0) return yield* BadRequest.of(`the update of ${name} changes nothing`);
          // A field the caller didn't say it saw is one it thinks isn't there.
          const moved = touched.filter((f) => !same(before[f], w.expect[f]));
          if (moved.length) {
            changed.push(`${name} has a new ${quoted(moved)}`);
            inTheWay.push(toDocument(item));
            continue;
          }
          const after = edited(before, w);
          yield* fits(after, name);
          const next = yield* itemOf(mapper, after);
          const change = { name, before, after };
          if (next.pk !== item.pk || next.sk !== item.sk) {
            if (isTaken(next, documentName(after, def))) continue;
            // A new key is a new item: the document moves whole, so it must still be all that was read.
            planned.push({
              items: [
                { Delete: { Key: w.key, ...holds(before, Object.keys(before)) } },
                { Put: { Item: next, ConditionExpression: 'attribute_not_exists(pk)' } },
              ],
              change: { ...change, key: { pk: String(next.pk), sk: String(next.sk) } },
            });
            continue;
          }
          // The fields it changes, and the index attributes and expiry made of them: the others stay as
          // the app wrote them, which it may do by a definition that isn't this one.
          const rebuilt = def.indexes.filter((ix) =>
            [...ix.partition, ...ix.sort].some((f) => touched.includes(f)),
          );
          const patch: Record<string, unknown> = Object.fromEntries(touched.map((f) => [f, after[f]]));
          for (const a of [
            ...rebuilt.flatMap((ix) => indexKeys(ix.slot)),
            ...(def.ttl !== undefined && touched.includes(def.ttl) ? ['_ttl'] : []),
          ])
            if (next[a] !== item[a]) patch[a] = next[a];
          // A null is stored as one: a schema that says a field is a string or null reads it back.
          const { expr, names: setNames, values } = setExpression(patch, new Set(), 'keep');
          // An index is rebuilt from all of its fields, so those must be as read too.
          const beside = rebuilt.flatMap((ix) => [...ix.partition, ...ix.sort]);
          const condition = holds(before, [...touched, ...beside]);
          planned.push({
            items: [
              {
                Update: {
                  Key: w.key,
                  UpdateExpression: expr,
                  ConditionExpression: condition.ConditionExpression,
                  ExpressionAttributeNames: { ...setNames, ...condition.ExpressionAttributeNames },
                  ...(Object.keys(values).length || condition.ExpressionAttributeValues
                    ? { ExpressionAttributeValues: { ...values, ...condition.ExpressionAttributeValues } }
                    : {}),
                },
              },
            ],
            change: { ...change, key: w.key },
          });
        }
        if (changed.length)
          return yield* new Conflict({
            code: 'changed',
            message: `${changed.join('; ')} since you read ${writes.length === 1 ? 'it' : 'them'}: nothing was written`,
            current: inTheWay,
            gone,
          });
        if (taken.length)
          return yield* new Conflict({
            code: 'exists',
            message: `${def.name} already has ${quoted(taken)}: nothing was written`,
            current: inTheWay,
          });
        return planned;
      });

      /** One write with a condition, several in a transaction (100 items at most: `DATA_WRITE_MAX` moves). */
      const commit = (
        table: Table,
        planned: ReadonlyArray<Planned>,
      ): Effect.Effect<void, AwsError | ConditionFailed | TransactionCancelled> => {
        const all = planned.flatMap((p) => p.items);
        const [only] = all;
        if (all.length !== 1 || !only) return table.transactWrite(all);
        if ('Put' in only)
          return Effect.asVoid(
            table.put({
              ...only.Put,
              Item: only.Put.Item!,
              ConditionExpression: only.Put.ConditionExpression!,
            }),
          );
        if ('Update' in only)
          return Effect.asVoid(
            table.update({
              ...only.Update,
              Key: only.Update.Key!,
              ConditionExpression: only.Update.ConditionExpression!,
            }),
          );
        if ('Delete' in only)
          return Effect.asVoid(
            table.delete({
              ...only.Delete,
              Key: only.Delete.Key!,
              ConditionExpression: only.Delete.ConditionExpression!,
            }),
          );
        return Effect.void;
      };

      const write = Effect.fn('DataBrowser.write')(
        function* (
          app: string,
          stage: string,
          collection: string,
          writes: ReadonlyArray<DataWrite>,
          options: { readonly restore?: boolean } = {},
        ) {
          const known = yield* definition(app, stage, collection);
          if (!known) return yield* new Conflict({ code: 'undeclared', message: unknownKey(collection) });
          if (!known.live) return yield* new Conflict({ code: 'undeclared', message: notLive(collection) });
          const { def } = known;
          if (def.sealed?.length)
            return yield* BadRequest.of(
              `${collection} is sealed: only the browsers of the people whose documents they are can read or write ${quoted(def.sealed)}, so the console changes none of it`,
            );
          const table = tableOf(app, stage);
          const mapper = documentMapper(def);
          const keys = yield* Effect.forEach(writes, (w) =>
            w.op === 'insert'
              ? Effect.map(itemOf(mapper, w.document), (i) => ({ pk: String(i.pk), sk: String(i.sk) }))
              : Effect.succeed({ pk: w.key.pk, sk: w.key.sk }),
          );
          const read = (of: ReadonlyArray<Key>) => table.batchGet(of, { consistent: true });
          // Read once more when another write got in between the read and this one's condition.
          for (let attempt = 0; ; attempt++) {
            const sources = [...new Map(keys.map((k) => [keyId(k), k])).values()];
            const current = new Map((yield* read(sources)).map((i) => [keyId(i), i]));
            const targets = writes.flatMap((w) => targetOf(mapper, w, current));
            // DynamoDB takes one operation on an item in a transaction, so a document can't move to
            // a key that another one leaves in the same request.
            const written = [...keys, ...targets];
            const twice = written.find((k, i) => written.findIndex((x) => keyId(x) === keyId(k)) !== i);
            if (twice)
              return yield* BadRequest.of(`${twice.pk} (${twice.sk}) is written twice in one request`);
            if (targets.length) for (const i of yield* read(targets)) current.set(keyId(i), i);
            const planned = yield* plan(def, writes, current, options.restore ?? false);
            const done = yield* commit(table, planned).pipe(
              Effect.as(true),
              Effect.catchTags({
                ConditionFailed: () => Effect.succeed(false),
                TransactionCancelled: (e) =>
                  e.byCondition() || e.reasons.includes('TransactionConflict')
                    ? Effect.succeed(false)
                    : e.reasons.includes('ValidationError')
                      ? Effect.fail(tooLarge)
                      : Effect.die(e),
              }),
            );
            if (done)
              return {
                documents: planned.flatMap(({ change: { key, after } }) =>
                  after ? [{ key, document: after }] : [],
                ),
                changes: planned.map((p) => p.change),
              };
            if (attempt === 1)
              return yield* new Conflict({
                code: 'changed',
                message: `${collection} is being written by something else right now: nothing was written; read it again and retry`,
              });
          }
        },
        Effect.catchIf(isNoTable, () => Effect.fail(NotFound.of('the stage’s database'))),
        Effect.catchTag('AwsError', (e) => (isRefused(e) ? Effect.fail(tooLarge) : Effect.die(e))),
      );

      return DataBrowser.of({ collections, items, query, write });
    }),
  );
}

const keyId = (key: Key) => JSON.stringify([key.pk, key.sk]);
/** A document with an update made to it. */
const edited = (
  before: Record<string, unknown>,
  { set, remove = [] }: Extract<DataWrite, { op: 'update' }>,
): Record<string, unknown> =>
  Object.fromEntries(Object.entries({ ...before, ...set }).filter(([f]) => !remove.includes(f)));
/**
 * What DynamoDB can't do whatever the table holds. Numbers past what JavaScript counts exactly don't
 * get that far: the document client refuses them, with an error of no kind.
 */
const isRefused = ({ code, message }: AwsError): boolean =>
  code === 'ValidationException' || (code === 'Error' && message.includes('_SAFE_INTEGER'));
const readFailed = (e: AwsError): Effect.Effect<never, BadRequest> =>
  isRefused(e)
    ? Effect.fail(
        BadRequest.of(
          // Its answer to a key outside what's being read.
          /start(ing)? ?key/i.test(e.message)
            ? 'the cursor is not from this query'
            : `DynamoDB refused the query: ${e.message}`,
        ),
      )
    : Effect.die(e);
/** What it refuses of a write once its expressions are ours. */
const tooLarge = BadRequest.of(
  'the database refused the documents: one is at most 400 KB, its partition key 2 KB, its sort key 1 KB and a number 2^53, and 4 MB are written at once',
);
const isNoTable = (e: { readonly _tag: string }): boolean => e._tag === 'AwsError' && noTable(e as AwsError);
const unknownKey = (collection: string) =>
  `the platform doesn't know ${collection}'s key yet: deploy the app with a current @ericminassian/platform and let it use the collection once`;
const notLive = (collection: string) =>
  `the live deployment hasn't said yet how it defines ${collection}, and what's known is another deployment's: let the app use the collection once, then try again in a minute`;
