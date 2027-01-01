import { ResourceNotFoundException } from '@aws-sdk/client-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { assert, describe, it } from '@effect/vitest';
import {
  type CollectionDefinition,
  type DataFilter,
  type DataQueryRequest,
  type DataWrite,
  documentJsonSchema,
  documentMapper,
  names,
  type SortCondition,
} from '@ericminassian/platform-core';
import { Effect, Exit, Layer, Schema } from 'effect';
import type { FakeSend } from '../src/aws/clients.ts';
import { type MemoryDynamo, memoryDynamo } from '../src/aws/memory.ts';
import { DataBrowser, READ_ITEMS_MAX } from '../src/data.ts';
import { Storage } from '../src/layers.ts';
import {
  awsLayer,
  dataOver,
  prodStage,
  refusal,
  runtime,
  seedDefinition,
  seedState,
  settingsLayer,
} from './support.ts';

type Command = { readonly input: Record<string, unknown> };

/** The data browser over a DynamoDB client that answers with `send`: what it asks of the app's table. */
const browser = (send: (command: Command) => Promise<unknown>) => {
  const sent: Command[] = [];
  const ddb = {
    send: async (command: Command) => {
      // No app reported how its collections are defined, or is deployed.
      if (command.input.TableName === runtime.telemetryTable) return { Items: [] };
      if (command.input.TableName === runtime.stateTable) return {};
      sent.push(command);
      return send(command);
    },
  } as unknown as DynamoDBDocumentClient;
  const layer = DataBrowser.layer.pipe(
    Layer.provide(Layer.fresh(Storage)),
    Layer.provide([awsLayer({ ddb: () => ddb }), settingsLayer()]),
  );
  return {
    sent,
    use: <A, E>(f: (data: DataBrowser['Service']) => Effect.Effect<A, E>) =>
      Effect.provide(DataBrowser.use(f), layer),
  };
};

const noTable = () =>
  Promise.reject(new ResourceNotFoundException({ message: 'Requested resource not found', $metadata: {} }));

/** The schema the app gives its collection. */
const Item = Schema.Struct({
  sourceId: Schema.String,
  at: Schema.String,
  title: Schema.NonEmptyString,
  tag: Schema.optional(Schema.NullOr(Schema.String)),
  score: Schema.optional(Schema.Finite),
  expiresAt: Schema.optional(Schema.Finite),
  note: Schema.optional(Schema.NullOr(Schema.String)),
  prefs: Schema.optional(Schema.Struct({ digest: Schema.String })),
});
const ITEMS: CollectionDefinition = {
  name: 'items',
  partition: ['sourceId'],
  sort: ['at'],
  indexes: [{ name: 'byTag', slot: 1, partition: ['tag'], sort: ['at'] }],
  ttl: 'expiresAt',
  schema: documentJsonSchema(Item),
};
const NOTES: CollectionDefinition = {
  name: 'notes',
  partition: ['id'],
  sort: [],
  indexes: [],
  sealed: ['body'],
};

const TABLE = names.table('shop', 'prod');

interface Doc {
  readonly [field: string]: unknown;
}
const item = (at: string, more: Doc = {}): Doc => ({
  sourceId: 's1',
  at,
  title: `T${at}`,
  tag: 'web',
  ...more,
});

/**
 * Shop's table with `documents` in `items`, and its collections' definitions as its live deployment reported
 * them.
 */
const table = (
  documents: ReadonlyArray<Doc>,
  definitions: ReadonlyArray<CollectionDefinition> = [ITEMS, NOTES],
) => {
  const db = memoryDynamo();
  for (const d of documents) db.put(TABLE, documentMapper(ITEMS).toItem(d));
  seedState(db, { stages: [prodStage()] });
  for (const def of definitions) seedDefinition(db, def);
  return db;
};

const using = (db: MemoryDynamo, wrap?: (send: FakeSend) => FakeSend) => {
  const layer = dataOver(db, wrap);
  const run = <A, E>(f: (data: DataBrowser['Service']) => Effect.Effect<A, E>) =>
    Effect.provide(DataBrowser.use(f), layer);
  return {
    run,
    query: (request: Omit<DataQueryRequest, 'collection'> & { collection?: string }) =>
      run((d) => d.query('shop', 'prod', { collection: 'items', ...request })),
    write: (
      writes: ReadonlyArray<DataWrite>,
      collection = 'items',
      options?: { readonly restore?: boolean },
    ) => run((d) => d.write('shop', 'prod', collection, writes, options)),
  };
};

const documents = (page: { readonly documents: ReadonlyArray<{ readonly document: Doc }> }) =>
  page.documents.map((d) => d.document);
const key = (at: string, sourceId = 's1') => ({ pk: `items#${sourceId}`, sk: at });
const partitions = (...all: ReadonlyArray<DataQueryRequest['partition']>) => all;
const messageOf = <A, E extends { readonly message: string }>(call: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(call), (e) => e.message);

describe('a stage without a table', () => {
  it.effect('has no database, and answers 404 for its documents', () =>
    Effect.gen(function* () {
      const { sent, use } = browser(noTable);
      assert.deepStrictEqual(yield* use((d) => d.collections('todo', 'prod')), {
        database: false,
        collections: [],
      });
      assert.strictEqual(sent[0]?.input.TableName, 'todo--prod');
      for (const partition of partitions(undefined, { pk: '1' }, { userId: '1' })) {
        const error = yield* Effect.flip(
          use((d) => d.items({ app: 'todo', stage: 'pr-3', collection: 'todos', partition })),
        );
        assert.strictEqual(error._tag, 'NotFound');
        assert.include(error.message, 'todo/pr-3 has no database');
      }
      assert.include(
        yield* messageOf(use((d) => d.query('todo', 'pr-3', { collection: 'todos' }))),
        'todo/pr-3 has no database',
      );
    }),
  );

  it.effect('treats other DynamoDB failures as defects', () =>
    Effect.gen(function* () {
      const { use } = browser(() =>
        Promise.reject(Object.assign(new Error('denied'), { name: 'AccessDeniedException' })),
      );
      const exit = yield* Effect.exit(use((d) => d.collections('todo', 'prod')));
      assert.isTrue(Exit.isFailure(exit) && Exit.hasDies(exit));
    }),
  );
});

describe('collections', () => {
  it.effect('counts across scan pages, leaving rate-limit counters out', () =>
    Effect.gen(function* () {
      const { sent, use } = browser(async (cmd) =>
        cmd.input.ExclusiveStartKey
          ? { Items: [{ _c: 'todos' }, {}], ScannedCount: 2 }
          : { Items: [{ _c: 'users' }, { _c: 'todos' }], ScannedCount: 2, LastEvaluatedKey: { pk: 'x' } },
      );
      const { database, collections } = yield* use((d) => d.collections('todo', 'prod'));
      assert.isTrue(database);
      assert.deepStrictEqual(
        collections.map((c) => [c.name, c.sampled, c.size?.documents, c.size?.exact]),
        [
          ['(untyped)', 1, 1, true],
          ['todos', 2, 2, true],
          ['users', 1, 1, true],
        ],
      );
      assert.strictEqual(sent[0]?.input.FilterExpression, 'NOT begins_with(#pk, :rl)');
      assert.deepStrictEqual(sent[0]?.input.ExpressionAttributeValues, { ':rl': '_rl#' });
    }),
  );

  it.effect('stops at its bound, and says the rest is an estimate from the table’s own count', () =>
    Effect.gen(function* () {
      let scans = 0;
      const { use } = browser(async (cmd) => {
        if (!('Limit' in cmd.input)) return { Table: { ItemCount: READ_ITEMS_MAX * 4 } };
        scans++;
        return {
          Items: Array.from({ length: 1_000 }, (_, i) => ({ _c: i % 4 ? 'items' : 'users', n: 'abc' })),
          ScannedCount: 1_000,
          LastEvaluatedKey: { pk: 'x', sk: 'y' },
        };
      });
      const { collections } = yield* use((d) => d.collections('todo', 'prod'));
      assert.strictEqual(scans, READ_ITEMS_MAX / 1_000);
      assert.deepStrictEqual(
        collections.map((c) => [c.name, c.sampled, c.size?.documents, c.size?.exact]),
        [
          ['items', 3_750, 15_000, false],
          ['users', 1_250, 5_000, false],
        ],
      );
    }),
  );

  it.effect('says which documents are from before a field was required', () =>
    Effect.gen(function* () {
      const old = ({ title: _, ...rest }: Doc) => rest;
      const { run } = using(table([item('1'), old(item('2')), old(item('3', { score: 1 }))]));
      const { collections } = yield* run((d) => d.collections('shop', 'prod'));
      assert.deepStrictEqual(
        collections.map((c) => c.incomplete),
        [{ documents: 2, name: 's1/2', fields: ['title'] }, undefined],
      );
    }),
  );

  it.effect('lists what the app reported, with documents or without', () =>
    Effect.gen(function* () {
      const { run } = using(table([item('1')]));
      const { collections } = yield* run((d) => d.collections('shop', 'prod'));
      assert.deepStrictEqual(
        collections.map((c) => [c.name, c.size?.documents, c.definition?.partition, c.rev]),
        [
          ['items', 1, ['sourceId'], 'd1'],
          ['notes', 0, ['id'], 'd1'],
        ],
      );
      assert.isAbove(collections[0]!.size!.bytes, 0);
    }),
  );
});

describe('items', () => {
  it.effect('pages without internal attributes, keeping each one’s key', () =>
    Effect.gen(function* () {
      const { sent, use } = browser(async () => ({
        Items: [{ pk: 'todos#u1', sk: '1', gsi1pk: 'x', _c: 'todos', title: 'milk' }],
        LastEvaluatedKey: { pk: 'todos#u1', sk: '1' },
      }));
      const page = yield* use((d) =>
        d.items({ app: 'todo', stage: 'prod', collection: 'todos', partition: { pk: 'u1' }, limit: 1 }),
      );
      assert.deepStrictEqual(page.items, [{ title: 'milk', _key: { pk: 'todos#u1', sk: '1' } }]);
      yield* use((d) =>
        d.items({ app: 'todo', stage: 'prod', collection: 'todos', cursor: page.cursor, limit: 1 }),
      );
      assert.deepStrictEqual(sent[1]?.input.ExclusiveStartKey, { pk: 'todos#u1', sk: '1' });
    }),
  );

  it.effect('reads a partition by its fields, and refuses others than its key’s', () =>
    Effect.gen(function* () {
      const { run } = using(table([item('1'), item('2'), item('9', { sourceId: 's2' })]));
      const items = (partition: DataQueryRequest['partition'], cursor?: string) =>
        run((d) => d.items({ app: 'shop', stage: 'prod', collection: 'items', partition, cursor, limit: 1 }));
      const first = yield* items({ sourceId: 's1' });
      const second = yield* items({ sourceId: 's1' }, first.cursor);
      assert.deepStrictEqual(
        [...first.items, ...second.items].map((i) => i._key),
        [key('1'), key('2')],
      );
      assert.deepStrictEqual((yield* items({ sourceId: 'none' })).items, []);
      assert.strictEqual(
        yield* messageOf(items({ sourceId: 's1', tag: 'web' })),
        'a query of items takes a value for sourceId, and none for tag',
      );
      for (const partition of partitions({}, { sourceId: '' }))
        assert.strictEqual(yield* messageOf(items(partition)), 'a query of items takes a value for sourceId');
    }),
  );
});

describe('query', () => {
  const docs = ['1', '2', '3', '4', '5'].map((at) =>
    item(at, {
      tag: Number(at) % 2 ? 'web' : 'db',
      score: Number(at),
      prefs: { digest: at === '3' ? 'off' : 'on' },
    }),
  );

  it.effect('reads a partition by its key: sort conditions, order and pages', () =>
    Effect.gen(function* () {
      const { query } = using(table([...docs, item('9', { sourceId: 's2' })]));
      const partition = { sourceId: 's1' };
      const ats = (request: Parameters<typeof query>[0]) =>
        Effect.map(query(request), (page) => documents(page).map((d) => d.at));
      assert.deepStrictEqual(yield* ats({ partition }), ['1', '2', '3', '4', '5']);
      assert.deepStrictEqual(yield* ats({ partition, sort: { op: 'gt', values: ['3'] } }), ['4', '5']);
      assert.deepStrictEqual(yield* ats({ partition, sort: { op: 'eq', values: ['3'] } }), ['3']);
      assert.deepStrictEqual(yield* ats({ partition, sort: { op: 'between', values: ['2', '4'] } }), [
        '2',
        '3',
        '4',
      ]);

      const first = yield* query({ partition, reverse: true, limit: 2 });
      assert.deepStrictEqual(
        [first.read.mode, documents(first).map((d) => d.at), first.documents[0]?.key],
        ['query', ['5', '4'], key('5')],
      );
      // Its fields alone: the key is beside it, and what an index needs isn't shown.
      assert.notProperty(first.documents[0]!.document, 'gsi1pk');
      const second = yield* query({ partition, reverse: true, limit: 2, cursor: first.cursor });
      const third = yield* query({ partition, reverse: true, limit: 2, cursor: second.cursor });
      assert.deepStrictEqual(
        [documents(second).map((d) => d.at), documents(third).map((d) => d.at), third.cursor],
        [['3', '2'], ['1'], undefined],
      );
    }),
  );

  it.effect('reads a partition by its value whole when the key isn’t known', () =>
    Effect.gen(function* () {
      const { query } = using(table([...docs, item('9', { sourceId: 's2' })], []));
      const page = yield* query({
        partition: { pk: 's1' },
        reverse: true,
        filters: [{ field: 'tag', op: 'eq', value: 'web' }],
      });
      assert.deepStrictEqual([page.read.mode, documents(page).map((d) => d.at)], ['query', ['5', '3', '1']]);
      for (const partition of partitions({ sourceId: 's1' }, { pk: '' })) {
        const e = yield* Effect.flip(query({ partition }));
        assert.strictEqual(e._tag, 'BadRequest');
        assert.include(
          e.message,
          "until then a partition is read by its key's values joined by #, given as pk",
        );
      }
    }),
  );

  it.effect('reads an index by name, and pages through it', () =>
    Effect.gen(function* () {
      const { query } = using(table(docs));
      const byTag = { index: 'byTag', partition: { tag: 'web' }, limit: 2 };
      const first = yield* query(byTag);
      const rest = yield* query({ ...byTag, cursor: first.cursor });
      assert.deepStrictEqual(
        [...documents(first), ...documents(rest)].map((d) => d.at),
        ['1', '3', '5'],
      );
      // An index's page doesn't continue a scan, which has another key.
      assert.strictEqual(
        yield* messageOf(query({ cursor: first.cursor })),
        'the cursor is not from this query',
      );
      assert.strictEqual(
        yield* messageOf(query({ cursor: '!!' })),
        'the cursor is not one this API gave out',
      );
    }),
  );

  it.effect('narrows with filters, on fields and on paths into them', () =>
    Effect.gen(function* () {
      const { query } = using(table([...docs, item('6', { note: 'late' })]));
      const ats = (filters: NonNullable<DataQueryRequest['filters']>) =>
        Effect.map(query({ filters }), (page) => documents(page).map((d) => d.at));
      assert.deepStrictEqual(yield* ats([{ field: 'score', op: 'gte', value: 4 }]), ['4', '5']);
      assert.deepStrictEqual(yield* ats([{ field: 'prefs.digest', op: 'eq', value: 'off' }]), ['3']);
      assert.deepStrictEqual(yield* ats([{ field: 'note', op: 'exists' }]), ['6']);
      assert.deepStrictEqual(
        yield* ats([
          { field: 'note', op: 'missing' },
          { field: 'title', op: 'contains', value: '2' },
        ]),
        ['2'],
      );
      assert.strictEqual(
        yield* messageOf(query({ filters: [{ field: 'pk', op: 'eq', value: 'x' }] })),
        'pk is not a field of the document',
      );
      assert.strictEqual(
        yield* messageOf(query({ filters: [{ field: 'score', op: 'gt' }] })),
        'the condition on score needs a value',
      );
    }),
  );

  it.effect('stops after its bound however few match, and goes on from there', () =>
    Effect.gen(function* () {
      const many = Array.from({ length: READ_ITEMS_MAX + 500 }, (_, i) =>
        item(String(i).padStart(5, '0'), { score: i === READ_ITEMS_MAX + 400 ? 1 : 0 }),
      );
      const { query } = using(table(many));
      const filters = [{ field: 'score', op: 'eq' as const, value: 1 }];
      const first = yield* query({ filters });
      assert.deepStrictEqual(documents(first), []);
      assert.isAtLeast(first.read.scanned, 1_000);
      assert.isBelow(first.read.scanned, READ_ITEMS_MAX + 1_000);
      assert.isString(first.cursor);
      let { cursor } = first;
      let found: Doc[] = [];
      for (let i = 0; i < 20 && cursor && !found.length; i++) {
        const page = yield* query({ filters, cursor });
        cursor = page.cursor;
        found = documents(page);
      }
      assert.deepStrictEqual(
        found.map((d) => d.at),
        [String(READ_ITEMS_MAX + 400).padStart(5, '0')],
      );
    }),
  );

  it.effect('says why a condition can’t be asked, which DynamoDB refuses whole', () =>
    Effect.gen(function* () {
      const { query } = using(table(docs));
      const partition = { sourceId: 's1' };
      const sorted = (op: SortCondition['op'], ...values: ReadonlyArray<string | number>) =>
        messageOf(query({ partition, sort: { op, values } }));
      assert.strictEqual(
        yield* sorted('between', 9, 10),
        "between takes the lower value first, and a sort key's values are in the order of text: 10 comes before 9",
      );
      assert.strictEqual(yield* sorted('begins_with', ''), "begins_with takes a value that isn't empty");
      assert.strictEqual(yield* sorted('gt', '1', '2'), 'gt takes one value');
      const filtered = (op: DataFilter['op'], value: unknown) =>
        messageOf(query({ filters: [{ field: 'score', op, value }] }));
      assert.strictEqual(yield* filtered('begins_with', 1), 'score begins_with takes text');
      assert.strictEqual(yield* filtered('lt', true), 'score lt takes text or a number');
      assert.include(yield* filtered('gt', 2 ** 60), 'DynamoDB refused the query');
      assert.include(
        yield* messageOf(query({ partition: { sourceId: 'x'.repeat(3_000) } })),
        'DynamoDB refused the query',
      );
      // What's wrong with a query isn't its cursor, and a cursor of another partition is.
      const { cursor } = yield* query({ partition, limit: 1 });
      assert.include(
        yield* messageOf(
          query({ partition, cursor, filters: [{ field: 'score', op: 'gt', value: 2 ** 60 }] }),
        ),
        'DynamoDB refused the query',
      );
      assert.strictEqual(
        yield* messageOf(query({ partition: { sourceId: 's2' }, cursor })),
        'the cursor is not from this query',
      );
    }),
  );

  it.effect('says what a query of a key takes', () =>
    Effect.gen(function* () {
      const { query } = using(table(docs));
      const partition = { sourceId: 's1' };
      assert.strictEqual(
        yield* messageOf(query({ partition: { tag: 'web' } })),
        'a query of items takes a value for sourceId, and none for tag',
      );
      assert.strictEqual(
        yield* messageOf(query({ index: 'byScore', partition })),
        'items has no index byScore (it has byTag)',
      );
      assert.strictEqual(
        yield* messageOf(query({ partition, sort: { op: 'between', values: ['1'] } })),
        'between takes two values',
      );
      assert.strictEqual(
        yield* messageOf(query({ sort: { op: 'gt', values: ['1'] } })),
        'an index, a sort condition and an order need a partition',
      );
      assert.include(
        yield* messageOf(query({ collection: 'links', partition: { slug: 'a' } })),
        "the platform doesn't know links's key yet",
      );
    }),
  );
});

describe('write', () => {
  it.effect('inserts what the app would have written', () =>
    Effect.gen(function* () {
      const db = table([]);
      const { write } = using(db);
      const document = item('1', { expiresAt: 1_900_000_000 });
      const { documents: written, changes } = yield* write([{ op: 'insert', document }]);
      assert.deepStrictEqual(written, [{ key: key('1'), document }]);
      assert.deepStrictEqual(changes, [{ name: 's1/1', key: key('1'), after: document }]);
      assert.deepStrictEqual(db.items(TABLE), [documentMapper(ITEMS).toItem(document)]);
      // The same key again is a conflict, with what has it.
      const taken = yield* Effect.flip(write([{ op: 'insert', document: item('1', { title: 'Other' }) }]));
      assert.strictEqual(taken._tag, 'Conflict');
      if (taken._tag !== 'Conflict') return;
      assert.deepStrictEqual([taken.code, taken.current], ['exists', [{ key: key('1'), document }]]);
    }),
  );

  it.effect('updates the fields given, with the index attributes and expiry that follow', () =>
    Effect.gen(function* () {
      const db = table([item('1', { expiresAt: 1_900_000_000, note: 'x' })]);
      const { write } = using(db);
      const { documents: written } = yield* write([
        {
          op: 'update',
          key: key('1'),
          set: { tag: 'db', expiresAt: 1_950_000_000 },
          remove: ['note'],
          expect: { tag: 'web', expiresAt: 1_900_000_000, note: 'x' },
        },
      ]);
      const after = item('1', { tag: 'db', expiresAt: 1_950_000_000 });
      assert.deepStrictEqual(written, [{ key: key('1'), document: after }]);
      assert.deepStrictEqual(db.items(TABLE), [documentMapper(ITEMS).toItem(after)]);
    }),
  );

  it.effect('takes a document off an index when it loses a field of it', () =>
    Effect.gen(function* () {
      const db = table([item('1')]);
      yield* using(db).write([{ op: 'update', key: key('1'), remove: ['tag'], expect: { tag: 'web' } }]);
      assert.notProperty(db.items(TABLE)[0]!, 'gsi1pk');
    }),
  );

  it.effect('moves a document whose key changed, unless something is there', () =>
    Effect.gen(function* () {
      const db = table([item('1'), item('2')]);
      const { write } = using(db);
      const move = (at: string): DataWrite => ({
        op: 'update',
        key: key('1'),
        set: { at },
        expect: { at: '1' },
      });
      const e = yield* Effect.flip(write([move('2')]));
      if (e._tag !== 'Conflict') throw new Error(e.message);
      assert.deepStrictEqual(
        [e.code, e.message, e.current],
        ['exists', 'items already has s1/2: nothing was written', [{ key: key('2'), document: item('2') }]],
      );
      const { documents: written } = yield* write([move('3')]);
      assert.deepStrictEqual(written[0]?.key, key('3'));
      assert.deepStrictEqual(
        db.items(TABLE).map((i) => [i.sk, i.title]),
        [
          ['2', 'T2'],
          ['3', 'T1'],
        ],
      );
    }),
  );

  it.effect('refuses two operations on one key, which a transaction can’t hold', () =>
    Effect.gen(function* () {
      const db = table([item('1'), item('2')]);
      const { write } = using(db);
      const move = (from: string, at: string): DataWrite => ({
        op: 'update',
        key: key(from),
        set: { at },
        expect: { at: from },
      });
      for (const writes of [
        [move('1', '3'), move('2', '3')],
        // To the key another leaves, or that's deleted, or made.
        [move('1', '2'), move('2', '3')],
        [move('1', '2'), { op: 'delete' as const, key: key('2'), expect: item('2') }],
        [move('1', '3'), { op: 'insert' as const, document: item('3') }],
      ])
        assert.match(yield* messageOf(write(writes)), /^items#s1 \([23]\) is written twice in one request$/);
      assert.deepStrictEqual(
        db.items(TABLE).map((i) => i.title),
        ['T1', 'T2'],
      );
    }),
  );

  it.effect('refuses a change to what the caller didn’t see, with the document as it is', () =>
    Effect.gen(function* () {
      const now = item('1', { score: 7 });
      const db = table([now, item('2')]);
      const { write } = using(db);
      const conflict = Effect.fnUntraced(function* (writes: ReadonlyArray<DataWrite>) {
        const e = yield* Effect.flip(write(writes));
        if (e._tag !== 'Conflict') return assert.fail(e.message);
        return [e.code, e.message, e.current, e.gone];
      });
      const mine = [{ key: key('1'), document: now }];
      assert.deepStrictEqual(
        yield* conflict([
          { op: 'update', key: key('2'), set: { title: 'New' }, expect: { title: 'T2' } },
          { op: 'update', key: key('1'), set: { score: 8 }, expect: { score: 5 } },
        ]),
        ['changed', 's1/1 has a new score since you read them: nothing was written', mine, []],
      );
      // All or none: the first, which would have passed, wasn't written either.
      assert.strictEqual(db.items(TABLE)[1]?.title, 'T2');
      // A field it didn't mention is one it hasn't seen.
      assert.deepStrictEqual(
        yield* conflict([{ op: 'update', key: key('1'), set: { score: 8 }, expect: {} }]),
        ['changed', 's1/1 has a new score since you read it: nothing was written', mine, []],
      );
      // A delete is of the whole document.
      assert.deepStrictEqual(yield* conflict([{ op: 'delete', key: key('1'), expect: item('1') }]), [
        'changed',
        's1/1 has a new score since you read it: nothing was written',
        mine,
        [],
      ]);
      assert.deepStrictEqual(yield* conflict([{ op: 'delete', key: key('4'), expect: item('4') }]), [
        'changed',
        's1/4 is gone since you read it: nothing was written',
        [],
        [key('4')],
      ]);
      yield* write([{ op: 'delete', key: key('1'), expect: now }]);
      assert.deepStrictEqual(
        db.items(TABLE).map((i) => i.sk),
        ['2'],
      );
    }),
  );

  it.effect('writes several in one transaction', () =>
    Effect.gen(function* () {
      const db = table([item('1'), item('2')]);
      const sent: string[] = [];
      const { write } = using(db, (send) => (command, options) => {
        sent.push(command.constructor.name);
        return send(command, options);
      });
      const { documents: written, changes } = yield* write([
        { op: 'insert', document: item('3') },
        { op: 'update', key: key('1'), set: { title: 'One' }, expect: { title: 'T1' } },
        { op: 'delete', key: key('2'), expect: item('2') },
      ]);
      assert.deepStrictEqual(
        written.map((d) => d.document.title),
        ['T3', 'One'],
      );
      assert.deepStrictEqual(
        changes.map((c) => [c.name, c.before?.title, c.after?.title]),
        [
          ['s1/3', undefined, 'T3'],
          ['s1/1', 'T1', 'One'],
          ['s1/2', 'T2', undefined],
        ],
      );
      assert.deepStrictEqual(
        db.items(TABLE).map((i) => i.title),
        ['One', 'T3'],
      );
      assert.include(sent, 'TransactWriteCommand');
    }),
  );

  it.effect('reads again when another write gets in between, and gives up on the second', () =>
    Effect.gen(function* () {
      /** Another writer, who sets `score` right before each of the first `times` writes. */
      const racing = (times: number) => {
        const db = table([item('1', { score: 1 })]);
        let raced = 0;
        const { write } = using(db, (send) => (command, options) => {
          if (command.constructor.name === 'UpdateCommand' && raced < times) {
            raced++;
            db.put(TABLE, documentMapper(ITEMS).toItem(item(String(1), { score: 1 + raced, title: 'T1' })));
          }
          return send(command, options);
        });
        return { db, write };
      };
      // The other write is to a field this one read: seen on the second look.
      const seen = racing(1);
      const e = yield* Effect.flip(
        seen.write([{ op: 'update', key: key('1'), set: { score: 9 }, expect: { score: 1 } }]),
      );
      assert.deepStrictEqual(
        [e._tag, e.message],
        ['Conflict', 's1/1 has a new score since you read it: nothing was written'],
      );
      assert.strictEqual(seen.db.items(TABLE)[0]?.score, 2);
      // One to another field isn't in the way.
      const beside = racing(1);
      yield* beside.write([{ op: 'update', key: key('1'), set: { title: 'New' }, expect: { title: 'T1' } }]);
      assert.deepStrictEqual(
        [beside.db.items(TABLE)[0]?.score, beside.db.items(TABLE)[0]?.title],
        [2, 'New'],
      );
    }),
  );

  it.effect('refuses what the app couldn’t read back', () =>
    Effect.gen(function* () {
      const db = table([item('1')]);
      const { write } = using(db);
      const insert = (document: Doc) => messageOf(write([{ op: 'insert', document }]));
      assert.include(
        yield* insert({ sourceId: 's1', at: '2', title: '' }),
        "s1/2 doesn't fit the collection's schema",
      );
      assert.include(yield* insert({ at: '2', title: 'x' }), 'missing key attribute "sourceId"');
      assert.strictEqual(
        yield* messageOf(write([{ op: 'update', key: key('1'), set: { _ttl: 1 }, expect: {} }])),
        '_ttl is not a field of the document',
      );
      assert.strictEqual(yield* insert(item('2', { gsi2pk: 'x' })), 'gsi2pk is not a field of the document');
      // Past what DynamoDB holds, or the client can say exactly.
      assert.include(yield* insert(item('2', { note: 'x'.repeat(410_000) })), 'at most 400 KB');
      assert.include(yield* insert(item('2', { huge: 2 ** 60 })), 'a number 2^53');
      assert.include(yield* insert(item('y'.repeat(1_100))), 'its sort key 1 KB');
      assert.strictEqual(
        yield* messageOf(write([{ op: 'update', key: key('1'), expect: {} }])),
        'the update of s1/1 changes nothing',
      );
      assert.include(
        yield* messageOf(
          write([
            { op: 'insert', document: item('5') },
            { op: 'insert', document: item('5') },
          ]),
        ),
        'is written twice in one request',
      );
      assert.lengthOf(db.items(TABLE), 1);
    }),
  );

  it.effect('takes fields the schema doesn’t have, as the app reads them', () =>
    Effect.gen(function* () {
      const db = table([item('1', { was: 'here' })]);
      yield* using(db).write([
        { op: 'insert', document: item('2', { titel: 'x' }) },
        { op: 'update', key: key('1'), set: { title: 'New', titel: 'x' }, expect: { title: 'T1' } },
      ]);
      const [first, second] = db.items(TABLE);
      assert.deepInclude(first, { title: 'New', titel: 'x', was: 'here' });
      assert.deepInclude(second, { titel: 'x' });
      yield* Schema.decodeUnknownEffect(Item)(first);
    }),
  );

  it.effect('stores a null as one, which the app’s schema reads and a missing field wouldn’t be', () =>
    Effect.gen(function* () {
      const Source = Schema.Struct({
        id: Schema.String,
        etag: Schema.NullOr(Schema.String),
        n: Schema.Finite,
      });
      const sources: CollectionDefinition = {
        name: 'sources',
        partition: ['id'],
        sort: [],
        indexes: [],
        schema: documentJsonSchema(Source),
      };
      const db = table([], [sources]);
      db.put(TABLE, documentMapper(sources).toItem({ id: 'a', etag: 'x', n: 1 }));
      const at = { pk: 'sources#a', sk: '#' };
      const { documents: written } = yield* using(db).write(
        [{ op: 'update', key: at, set: { etag: null, n: 2 }, expect: { etag: 'x', n: 1 } }],
        'sources',
      );
      assert.deepStrictEqual(written[0]?.document, { id: 'a', etag: null, n: 2 });
      assert.deepStrictEqual(yield* Schema.decodeUnknownEffect(Source)(db.items(TABLE)[0]), {
        id: 'a',
        etag: null,
        n: 2,
      });
    }),
  );

  it.effect('holds a document of many nulls in place, in a condition DynamoDB takes', () =>
    Effect.gen(function* () {
      const wide = item(
        '1',
        Object.fromEntries(Array.from({ length: 110 }, (_, i) => [`field${i}`, i % 2 ? null : i])),
      );
      const db = table([wide]);
      yield* using(db).write([{ op: 'delete', key: key('1'), expect: wide }]);
      assert.lengthOf(db.items(TABLE), 0);
    }),
  );

  it.effect('puts a document back as it was, whatever its schema says of it now', () =>
    Effect.gen(function* () {
      const db = table([]);
      const { write } = using(db);
      const old = { sourceId: 's1', at: '1' };
      assert.include(yield* messageOf(write([{ op: 'insert', document: old }])), 'title is required');
      yield* write([{ op: 'insert', document: old }], 'items', { restore: true });
      assert.deepStrictEqual(db.items(TABLE), [documentMapper(ITEMS).toItem(old)]);
    }),
  );

  it.effect('leaves the index attributes and expiry that aren’t made of what it changes', () =>
    Effect.gen(function* () {
      const db = table([]);
      // As a deployment with another index and expiry wrote it.
      const extra = { gsi1pk: 'items#byOld#x', gsi1sk: '#', gsi2pk: 'items#byScore#7', gsi2sk: '#', _ttl: 5 };
      db.put(TABLE, { ...documentMapper(ITEMS).toItem(item('1', { score: 7 })), ...extra });
      const { write } = using(db);
      yield* write([{ op: 'update', key: key('1'), set: { score: 8 }, expect: { score: 7 } }]);
      assert.deepInclude(db.items(TABLE)[0], { score: 8, ...extra });
      yield* write([{ op: 'update', key: key('1'), set: { tag: 'db' }, expect: { tag: 'web' } }]);
      assert.deepInclude(db.items(TABLE)[0], { ...extra, gsi1pk: 'items#byTag#db', gsi1sk: '1' });
    }),
  );

  it.effect('writes nothing by a definition that isn’t the live deployment’s', () =>
    Effect.gen(function* () {
      const db = table([item('1')], []);
      seedDefinition(db, ITEMS, 'd0');
      const { run, query, write } = using(db);
      const { collections } = yield* run((d) => d.collections('shop', 'prod'));
      assert.deepStrictEqual(
        collections.map((c) => [c.name, c.rev, c.outdated]),
        [['items', 'd0', true]],
      );
      assert.lengthOf(documents(yield* query({ partition: { sourceId: 's1' } })), 1);
      const e = yield* Effect.flip(write([{ op: 'update', key: key('1'), set: { score: 8 }, expect: {} }]));
      assert.deepStrictEqual([e._tag, e._tag === 'Conflict' && e.code], ['Conflict', 'undeclared']);
      assert.include(e.message, 'let the app use the collection once');
      assert.notProperty(db.items(TABLE)[0]!, 'score');
    }),
  );

  it.effect('leaves alone sealed collections and those whose key it doesn’t know', () =>
    Effect.gen(function* () {
      const { write } = using(table([]));
      const insert = (collection: string) =>
        refusal(write([{ op: 'insert', document: { id: 'a' } }], collection));
      assert.deepStrictEqual(yield* insert('notes'), ['BadRequest', 'bad_request']);
      assert.deepStrictEqual(yield* insert('links'), ['Conflict', 'undeclared']);
    }),
  );
});
