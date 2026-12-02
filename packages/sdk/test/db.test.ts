import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { it } from '@effect/vitest';
import type { TelemetryEvent } from '@ericminassian/platform-core';
import { Cause, Effect, Exit, Fiber, Layer, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect } from 'vitest';
import { InvalidCursor } from '../src/api.ts';
import { ConditionFailed, Db, DocumentNotFound, TransactionCanceled } from '../src/index.ts';
import { observability } from '../src/observability.ts';
import type { AwsCommand } from '../src/runtime/clients.ts';
import { newContext, RequestContext } from '../src/runtime/context.ts';
import { makeCursors } from '../src/runtime/cursor.ts';
import {
  conditionExpression,
  createKeyMapper,
  type Doc,
  dynamoBackend,
  incrementExpression,
  type QueryOptions,
  setExpression,
  stripInternal,
} from '../src/runtime/db.ts';
import { rootSpan } from '../src/runtime/tracer.ts';
import { captureTelemetry, testBindings } from '../src/testing.ts';
import { stage, UNSAMPLED } from './support.ts';

interface Todo extends Record<string, unknown> {
  userId: string;
  id: string;
  title: string;
  status?: string;
  createdAt?: string;
  expiresAt?: number;
}

const opts = {
  partition: 'userId',
  sort: 'id',
  indexes: { byStatus: { slot: 2, partition: ['userId', 'status'], sort: 'createdAt' } },
  ttl: 'expiresAt',
} as const;

describe('key mapping', () => {
  const m = createKeyMapper<Todo>('todos', opts);

  it('builds primary, index and ttl attributes', () => {
    const item = m.toItem({
      userId: 'u1',
      id: 't1',
      title: 'x',
      status: 'open',
      createdAt: '2026-01-01',
      expiresAt: 123.9,
    });
    expect(item).toMatchObject({
      pk: 'todos#u1',
      sk: 't1',
      _c: 'todos',
      gsi2pk: 'todos#byStatus#u1#open',
      gsi2sk: '2026-01-01',
      _ttl: 123,
    });
  });

  it('leaves sparse indexes and ttl off when fields are missing', () => {
    const item = m.toItem({ userId: 'u1', id: 't1', title: 'x' });
    expect(item).not.toHaveProperty('gsi2pk');
    expect(item).not.toHaveProperty('_ttl');
  });

  it('uses # as the sort key without a sort field', () => {
    const m2 = createKeyMapper<{ email: string } & Record<string, unknown>>('users', { partition: 'email' });
    expect(m2.primaryKey({ email: 'a@b.c' })).toEqual({ pk: 'users#a@b.c', sk: '#' });
  });

  it('rejects missing key attributes and slot collisions', () => {
    expect(() => m.primaryKey({ userId: 'u1' })).toThrow(/missing key attribute "id"/);
    expect(() =>
      createKeyMapper<Todo>('x', {
        partition: 'userId',
        indexes: { a: { slot: 1, partition: 'id' }, b: { slot: 1, partition: 'title' } },
      }),
    ).toThrow(/slot 1/);
  });

  it('builds queries with sort conditions, index and order', () => {
    const q = m.queryInput({ userId: 'u1' }, { beginsWith: 't', limit: 5, reverse: true }, 'tbl');
    expect(q).toEqual({
      TableName: 'tbl',
      KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :b)',
      ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk' },
      ExpressionAttributeValues: { ':pk': 'todos#u1', ':b': 't' },
      ScanIndexForward: false,
      Limit: 5,
    });
    const ix = m.queryInput(
      { userId: 'u1', status: 'open' },
      { index: 'byStatus', between: ['2026-01', '2026-02'] },
      'tbl',
    );
    expect(ix.IndexName).toBe('gsi2');
    expect(ix.ExpressionAttributeNames).toEqual({ '#pk': 'gsi2pk', '#sk': 'gsi2sk' });
    expect(ix.ExpressionAttributeValues).toEqual({
      ':pk': 'todos#byStatus#u1#open',
      ':lo': '2026-01',
      ':hi': '2026-02',
    });
    expect(() => m.queryInput({ userId: 'u1' }, { gt: 1, lt: 2 }, 't')).toThrow(/between/);
    expect(() => m.queryInput({ userId: 'u1' }, { index: 'nope' }, 't')).toThrow(/no index/);
  });

  it('strips internal attributes', () => {
    expect(stripInternal({ pk: 'a', sk: 'b', gsi1pk: 'c', _c: 'x', _ttl: 1, title: 't' })).toEqual({
      title: 't',
    });
  });

  it('rebuilds index and ttl attributes from an update patch alone', () => {
    // byStatus is userId (from the key) + status, sorted by createdAt.
    const key = { userId: 'u1', id: 't1' };
    expect(m.derivedForPatch(key, { title: 'x' })).toEqual({});
    expect(m.derivedForPatch(key, { status: 'done', createdAt: '2026-02-01', expiresAt: 9.5 })).toEqual({
      gsi2pk: 'todos#byStatus#u1#done',
      gsi2sk: '2026-02-01',
      _ttl: 9,
    });
    expect(m.derivedForPatch(key, { status: null, createdAt: '2026', expiresAt: null })).toEqual({
      gsi2pk: null,
      gsi2sk: null,
      _ttl: null,
    });
    expect(() => m.derivedForPatch(key, { status: 'done' })).toThrow(
      /changes "status" must also set "createdAt", so index "byStatus"/,
    );
    // Only key fields come from the key: a stale document passed as one doesn't fill in the rest.
    expect(() => m.derivedForPatch({ ...key, createdAt: 'stale' }, { status: 'done' })).toThrow(
      /must also set "createdAt"/,
    );
  });

  it('builds SET/REMOVE update expressions', () => {
    expect(setExpression({ title: 'x', status: undefined, id: 'k' }, new Set(['id']))).toEqual({
      expr: 'SET #f0 = :v0 REMOVE #f1',
      names: { '#f0': 'title', '#f1': 'status' },
      values: { ':v0': 'x' },
    });
  });

  it('builds conditions: equal values, and absent or null fields for undefined', () => {
    expect(conditionExpression({ status: 'open', assignee: undefined, version: 0 })).toEqual({
      expr: 'attribute_exists(#pk) AND #i0 = :i0 AND (attribute_not_exists(#i1) OR attribute_type(#i1, :i1)) AND #i2 = :i2',
      names: { '#pk': 'pk', '#i0': 'status', '#i1': 'assignee', '#i2': 'version' },
      values: { ':i0': 'open', ':i1': 'NULL', ':i2': 0 },
    });
  });

  it('builds increments: SET, SET where missing, then ADD', () => {
    expect(incrementExpression({ userId: 'u1' }, { title: 't' }, { n: 2 })).toEqual({
      expr: 'SET #f0 = :v0, #f1 = if_not_exists(#f1, :v1) ADD #f2 :v2',
      names: { '#f0': 'userId', '#f1': 'title', '#f2': 'n' },
      values: { ':v0': 'u1', ':v1': 't', ':v2': 2 },
    });
  });
});

const STAGE_KEY = testBindings().stageKey;

/** The stage table, through a document client whose calls `answer` answers (throwing as DynamoDB fails). */
const dynamo = (answer: (command: AwsCommand) => unknown, stageKey: string | null = STAGE_KEY ?? null) =>
  dynamoBackend(
    { send: async (command: AwsCommand) => answer(command) } as unknown as DynamoDBDocumentClient,
    'app--test',
    makeCursors(stageKey ?? undefined),
  );

/** `effect` in a request, and the ops of the spans it wrote. */
const withSpans = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const tel = captureTelemetry({ spans: 'all' });
    const ctx = newContext(tel.sink, 0n, UNSAMPLED);
    const result = yield* effect.pipe(
      Effect.provideService(RequestContext, ctx),
      Effect.withParentSpan(rootSpan(ctx)),
      Effect.provide(Layer.merge(observability, tel.layer)),
    );
    const spans = tel.events.filter((e): e is Extract<TelemetryEvent, { t: 'span' }> => e.t === 'span');
    return { result, spans: spans.map((e) => e.op), named: spans.map((e) => [e.op, e.name]) };
  });

/** What `effect` died with, as a message. */
const defect = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.exit(effect), (exit) =>
    Exit.isFailure(exit) && Exit.hasDies(exit) ? String(Cause.squash(exit.cause)) : 'no defect',
  );

/** The error DynamoDB fails a call with. */
const failure = (name: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(name), { name, ...extra });
const canceled = (...codes: string[]) =>
  failure('TransactionCanceledException', { CancellationReasons: codes.map((Code) => ({ Code })) });

describe('collection operations', () => {
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  const answer = (cmd: AwsCommand) => {
    sent.push({ name: cmd.constructor.name, input: cmd.input });
    switch (cmd.constructor.name) {
      case 'GetCommand':
        return { Item: { pk: 'todos#u1', sk: 't1', _c: 'todos', userId: 'u1', id: 't1', title: 'hi' } };
      case 'QueryCommand':
        return {
          Items: [{ pk: 'todos#u1', sk: 't1', userId: 'u1', id: 't1', title: 'hi' }],
          LastEvaluatedKey: { pk: 'p', sk: 's' },
        };
      case 'UpdateCommand':
        return {
          Attributes: {
            pk: 'todos#u1',
            sk: 't1',
            userId: 'u1',
            id: 't1',
            title: 'new',
            status: 'done',
            createdAt: 'c',
          },
        };
      default:
        return {};
    }
  };
  const backend = () => {
    sent.length = 0;
    return dynamo(answer);
  };
  const todos = (b = backend()) => b.collection('todos', opts);

  it.effect('get/put/delete/query send the right commands and emit spans', () =>
    Effect.gen(function* () {
      const t = todos();
      const { result: page, spans } = yield* withSpans(
        Effect.gen(function* () {
          expect(yield* t.get({ userId: 'u1', id: 't1' }, {})).toEqual({
            userId: 'u1',
            id: 't1',
            title: 'hi',
          });
          yield* t.insert({ userId: 'u1', id: 't2', title: 'x' });
          yield* t.delete({ userId: 'u1', id: 't2' });
          return yield* t.query({ userId: 'u1' }, {});
        }),
      );
      expect(page.items).toEqual([{ userId: 'u1', id: 't1', title: 'hi' }]);
      expect(page.cursor).toEqual(expect.any(String));

      expect(sent.map((s) => s.name)).toEqual(['GetCommand', 'PutCommand', 'DeleteCommand', 'QueryCommand']);
      expect(sent[0]!.input).toEqual({ TableName: 'app--test', Key: { pk: 'todos#u1', sk: 't1' } });
      expect(sent[1]!.input).toMatchObject({
        ConditionExpression: 'attribute_not_exists(pk)',
        Item: { pk: 'todos#u1', sk: 't2', _c: 'todos' },
      });
      expect(spans).toEqual(['db.get', 'db.put', 'db.delete', 'db.query']);
    }),
  );

  it.effect('asks DynamoDB for a strongly consistent read only when told to', () =>
    Effect.gen(function* () {
      const t = todos();
      yield* t.get({ userId: 'u1', id: 't1' }, { consistent: true });
      yield* t.query({ userId: 'u1' }, { consistent: true, limit: 5 });
      yield* t.get({ userId: 'u1', id: 't1' }, { consistent: false });
      yield* t.query({ userId: 'u1' }, {});
      expect(sent.map((s) => [s.name, s.input.ConsistentRead])).toEqual([
        ['GetCommand', true],
        ['QueryCommand', true],
        ['GetCommand', undefined],
        ['QueryCommand', undefined],
      ]);
    }),
  );

  it.effect('refuses a consistent read of an index, even from an untyped caller', () =>
    Effect.gen(function* () {
      // Typed callers get a compile error instead (test/types/registered.ts).
      const t = todos();
      const q = { index: 'byStatus', consistent: true } as unknown as QueryOptions;
      const partition = { userId: 'u1', status: 'open' };
      expect(yield* defect(t.query(partition, q))).toMatch(/index "byStatus" is eventually consistent/);
      expect(yield* defect(t.queryAll(partition, q))).toMatch(/index "byStatus" is eventually consistent/);
      expect(sent).toEqual([]);
    }),
  );

  it.effect('update writes the indexes the key and patch determine with the patch, in one call', () =>
    Effect.gen(function* () {
      yield* todos().update(
        { userId: 'u1', id: 't1' },
        { status: 'done', createdAt: '2026', expiresAt: 7.9 },
      );
      expect(sent).toHaveLength(1);
      expect(sent[0]!.input).toMatchObject({
        UpdateExpression: 'SET #f0 = :v0, #f1 = :v1, #f2 = :v2, #f3 = :v3, #f4 = :v4, #f5 = :v5',
        ExpressionAttributeNames: {
          '#f0': 'status',
          '#f1': 'createdAt',
          '#f2': 'expiresAt',
          '#f3': 'gsi2pk',
          '#f4': 'gsi2sk',
          '#f5': '_ttl',
        },
        ExpressionAttributeValues: {
          ':v0': 'done',
          ':v1': '2026',
          ':v2': 7.9,
          ':v3': 'todos#byStatus#u1#done',
          ':v4': '2026',
          ':v5': 7,
        },
        ConditionExpression: 'attribute_exists(#pk)',
      });
    }),
  );

  it.effect('update rebuilds an index the patch only partly gives, if its fields still hold', () =>
    Effect.gen(function* () {
      const out = yield* todos().update({ userId: 'u1', id: 't1' }, { title: 'new', status: 'done' });
      expect(out).toEqual({ userId: 'u1', id: 't1', title: 'new', status: 'done', createdAt: 'c' });
      expect(sent).toHaveLength(2);
      expect(sent[0]!.input).toMatchObject({
        UpdateExpression: 'SET #f0 = :v0, #f1 = :v1',
        ConditionExpression: 'attribute_exists(#pk)',
        ReturnValues: 'ALL_NEW',
      });
      // Built from the item the first call returned, and only while status and createdAt are unchanged.
      expect(sent[1]!.input).toMatchObject({
        UpdateExpression: 'SET #f0 = :v0, #f1 = :v1',
        ExpressionAttributeNames: { '#f0': 'gsi2pk', '#f1': 'gsi2sk', '#c0': 'status', '#c1': 'createdAt' },
        ExpressionAttributeValues: { ':v0': 'todos#byStatus#u1#done', ':v1': 'c', ':c0': 'done', ':c1': 'c' },
        ConditionExpression: 'attribute_exists(#pk) AND #c0 = :c0 AND #c1 = :c1',
      });
    }),
  );

  it.effect('update without index sources is a single call; changing keys is rejected', () =>
    Effect.gen(function* () {
      const t = todos();
      yield* t.update({ userId: 'u1', id: 't1' }, { title: 'only' });
      expect(sent).toHaveLength(1);
      expect(yield* defect(t.update({ userId: 'u1', id: 't1' }, { id: 'other' }))).toMatch(
        /cannot change key/,
      );
    }),
  );

  it.effect('builds transaction writes with their conditions and index attributes', () =>
    Effect.gen(function* () {
      const b = backend();
      const t = todos(b).tx;
      const items = [
        t.put({ userId: 'u1', id: 'a', title: 'a' }, false),
        t.put({ userId: 'u1', id: 'b', title: 'b' }, true),
        t.update({ userId: 'u1', id: 'c' }, { status: 'done', createdAt: '2026' }),
        t.delete({ userId: 'u1', id: 'd' }),
        t.check({ userId: 'u1', id: 'e' }, true),
        t.check({ userId: 'u1', id: 'f' }, false),
      ];
      expect(items.map((i) => [i.collection, i.id])).toEqual(
        ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ['todos', JSON.stringify(['todos#u1', id])]),
      );
      expect(() => t.update({ userId: 'u1', id: 'c' }, { id: 'other' })).toThrow(/cannot change key/);
      expect(() => t.update({ userId: 'u1', id: 'c' }, { status: 'done' })).toThrow(
        /must also set "createdAt"/,
      );

      const { named } = yield* withSpans(b.transact(items));
      yield* b.transact([]);
      expect(sent.map((s) => s.name)).toEqual(['TransactWriteCommand']);
      const TableName = 'app--test';
      const Key = (sk: string) => ({ pk: 'todos#u1', sk });
      expect(sent[0]!.input.TransactItems).toEqual([
        {
          Put: {
            TableName,
            Item: { userId: 'u1', id: 'a', title: 'a', pk: 'todos#u1', sk: 'a', _c: 'todos' },
          },
        },
        {
          Put: {
            TableName,
            Item: { userId: 'u1', id: 'b', title: 'b', pk: 'todos#u1', sk: 'b', _c: 'todos' },
            ConditionExpression: 'attribute_not_exists(pk)',
          },
        },
        {
          Update: {
            TableName,
            Key: Key('c'),
            UpdateExpression: 'SET #f0 = :v0, #f1 = :v1, #f2 = :v2, #f3 = :v3',
            ExpressionAttributeNames: {
              '#f0': 'status',
              '#f1': 'createdAt',
              '#f2': 'gsi2pk',
              '#f3': 'gsi2sk',
              '#pk': 'pk',
            },
            ExpressionAttributeValues: {
              ':v0': 'done',
              ':v1': '2026',
              ':v2': 'todos#byStatus#u1#done',
              ':v3': '2026',
            },
            ConditionExpression: 'attribute_exists(#pk)',
          },
        },
        { Delete: { TableName, Key: Key('d') } },
        { ConditionCheck: { TableName, Key: Key('e'), ConditionExpression: 'attribute_exists(pk)' } },
        { ConditionCheck: { TableName, Key: Key('f'), ConditionExpression: 'attribute_not_exists(pk)' } },
      ]);
      expect(named).toEqual([['db.transact', 'todos']]);
    }),
  );

  it.effect('explains a missing database binding', () =>
    Effect.gen(function* () {
      const Todo = Schema.Struct({ userId: Schema.String, id: Schema.String });
      const use = Effect.gen(function* () {
        const todo = (yield* Db).collection('todos', { schema: Todo, partition: 'userId', sort: 'id' });
        return yield* todo.get({ userId: 'u1', id: 't1' });
      });
      expect(yield* defect(Effect.provide(use, Db.layer.pipe(Layer.provide(stage()))))).toMatch(
        /`db: true` to plat\.config\.ts/,
      );
    }),
  );
});

describe('query cursors', () => {
  const queries: Array<Record<string, unknown>> = [];
  let pages: Array<{ Items: Doc[]; LastEvaluatedKey?: Doc }> = [];

  const row = (id: string, status?: string) => ({
    pk: 'todos#u1',
    sk: id,
    _c: 'todos',
    userId: 'u1',
    id,
    title: id,
    ...(status ? { status, gsi2pk: `todos#byStatus#u1#${status}`, gsi2sk: '2026' } : {}),
  });

  /** The stage's table with `stageKey` (`null`: none); each query takes the next of `pages`. */
  const table = (stageKey: string | null = STAGE_KEY ?? null) => {
    queries.length = 0;
    pages = [];
    return dynamo((cmd) => {
      queries.push(cmd.input);
      return pages.shift() ?? { Items: [] };
    }, stageKey);
  };
  const todos = (stageKey?: string | null) => table(stageKey).collection('todos', opts);
  type Todos = ReturnType<typeof todos>;

  /** A cursor the SDK issued for `todos.query(partition, q)`, whose start key is `lastKey`. */
  const issue = (t: Todos, lastKey: Doc, partition: Doc = { userId: 'u1' }, q: QueryOptions = {}) =>
    Effect.gen(function* () {
      pages.push({ Items: [], LastEvaluatedKey: lastKey });
      const { cursor } = yield* t.query(partition, q);
      queries.length = 0;
      return cursor!;
    });

  it.effect('hides the key layout and resumes from the start key it sealed', () =>
    Effect.gen(function* () {
      const t = todos();
      const lastKey = { pk: 'todos#u1', sk: 't5' };
      const cursor = yield* issue(t, lastKey, { userId: 'u1' }, { beginsWith: 't', limit: 2 });
      expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(Buffer.from(cursor, 'base64url').toString('latin1')).not.toMatch(/todos#u1|"pk"|"sk"/);
      expect(yield* issue(t, lastKey)).not.toBe(yield* issue(t, lastKey));

      // Limit, order and consistency may change between pages; the key condition may not.
      yield* t.query(
        { userId: 'u1' },
        { beginsWith: 't', limit: 10, reverse: true, consistent: true, cursor },
      );
      expect(queries[0]).toMatchObject({
        ExclusiveStartKey: lastKey,
        Limit: 10,
        ScanIndexForward: false,
        ConsistentRead: true,
      });
    }),
  );

  it.effect('works on indexes and treats an empty cursor as the first page', () =>
    Effect.gen(function* () {
      const t = todos();
      const lastKey = { gsi2pk: 'todos#byStatus#u1#open', gsi2sk: '2026', pk: 'todos#u1', sk: 't1' };
      const partition = { userId: 'u1', status: 'open' };
      const cursor = yield* issue(t, lastKey, partition, { index: 'byStatus' });
      yield* t.query(partition, { index: 'byStatus', cursor });
      expect(queries[0]).toMatchObject({ IndexName: 'gsi2', ExclusiveStartKey: lastKey });

      yield* t.query({ userId: 'u1' }, { cursor: '' });
      expect(queries[1]).not.toHaveProperty('ExclusiveStartKey');
    }),
  );

  it.effect('rejects edited, made-up and raw-key cursors without calling DynamoDB', () =>
    Effect.gen(function* () {
      const t = todos();
      const cursor = yield* issue(t, { pk: 'todos#u1', sk: 't5' });
      const edited = cursor.slice(0, 20) + (cursor[20] === 'A' ? 'B' : 'A') + cursor.slice(21);
      const rawKey = Buffer.from(JSON.stringify({ pk: 'todos#u1', sk: 't5' })).toString('base64url');
      for (const bad of [edited, cursor.slice(0, -4), rawKey, '%%%', 'abc', 42])
        expect(yield* Effect.flip(t.query({ userId: 'u1' }, { cursor: bad as string }))).toBeInstanceOf(
          InvalidCursor,
        );
      expect(queries).toEqual([]);
    }),
  );

  it.effect('rejects cursors issued for another query or stage', () =>
    Effect.gen(function* () {
      const b = table();
      const t = b.collection('todos', opts);
      const cursor = yield* issue(t, { pk: 'todos#u1', sk: 't5' }, { userId: 'u1' }, { gt: 't1' });
      const rejected = (query: Effect.Effect<unknown, InvalidCursor>) =>
        Effect.map(Effect.flip(query), (e) => expect(e).toBeInstanceOf(InvalidCursor));

      yield* rejected(t.query({ userId: 'u2' }, { gt: 't1', cursor })); // another partition
      yield* rejected(t.query({ userId: 'u1' }, { gt: 't9', cursor })); // another sort condition
      yield* rejected(t.query({ userId: 'u1' }, { cursor })); // no sort condition
      yield* rejected(t.query({ userId: 'u1', status: 'open' }, { index: 'byStatus', gt: 't1', cursor }));
      yield* rejected(b.collection('notes', opts).query({ userId: 'u1' }, { gt: 't1', cursor }));
      const otherStage = dynamo(() => ({ Items: [] }), Buffer.alloc(32, 7).toString('base64url'));
      yield* rejected(otherStage.collection('todos', opts).query({ userId: 'u1' }, { gt: 't1', cursor }));
      expect(queries).toEqual([]);
    }),
  );

  it.effect('omits the cursor on the last page and explains a stage without a key', () =>
    Effect.gen(function* () {
      const t = todos();
      pages.push({ Items: [row('t1')] });
      expect(yield* t.query({ userId: 'u1' }, {})).toEqual({
        items: [{ userId: 'u1', id: 't1', title: 't1' }],
      });

      const keyless = todos(null);
      pages.push({ Items: [row('t1')], LastEvaluatedKey: { pk: 'todos#u1', sk: 't1' } });
      expect(yield* defect(keyless.query({ userId: 'u1' }, {}))).toMatch(/no stage key.*Redeploy/);
    }),
  );

  it.effect('queryAll follows every page, including short and empty ones', () =>
    Effect.gen(function* () {
      const t = todos();
      pages.push(
        { Items: [row('t1'), row('t2')], LastEvaluatedKey: { pk: 'todos#u1', sk: 't2' } },
        { Items: [row('t3')], LastEvaluatedKey: { pk: 'todos#u1', sk: 't3' } },
        { Items: [], LastEvaluatedKey: { pk: 'todos#u1', sk: 't3' } },
        { Items: [row('t4', 'open')] },
      );
      const { result: items, spans } = yield* withSpans(
        t.queryAll({ userId: 'u1' }, { reverse: true, consistent: true }),
      );
      expect(items.map((i) => i.id)).toEqual(['t1', 't2', 't3', 't4']);
      expect(items[3]).toEqual({ userId: 'u1', id: 't4', title: 't4', status: 'open' });
      expect(queries.map((q) => q.ExclusiveStartKey)).toEqual([
        undefined,
        { pk: 'todos#u1', sk: 't2' },
        { pk: 'todos#u1', sk: 't3' },
        { pk: 'todos#u1', sk: 't3' },
      ]);
      expect(
        queries.every((q) => q.ScanIndexForward === false && q.ConsistentRead === true && !('Limit' in q)),
      ).toBe(true);
      expect(spans).toEqual(['db.query', 'db.query', 'db.query', 'db.query']);
    }),
  );
});

describe('batch writes and retries', () => {
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];

  /** The stage's table, each call answered by `respond`. */
  const table = (respond: (name: string, input: Record<string, unknown>) => unknown) => {
    calls.length = 0;
    return dynamo((cmd) => {
      calls.push({ name: cmd.constructor.name, input: cmd.input });
      return respond(cmd.constructor.name, cmd.input);
    });
  };
  /** Answers with each of `failures` in turn, then succeeds. */
  const failing = (failures: Error[]) => () => {
    const f = failures.shift();
    if (f) throw f;
    return {};
  };
  const requests = (input: Record<string, unknown>) =>
    (input.RequestItems as Record<string, Array<Record<string, { Item?: Doc; Key?: unknown }>>>)[
      'app--test'
    ]!;

  /** Runs `effect` while the clock runs ahead, as backoff between tries needs. */
  const withClockRunning = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.exit(effect));
      yield* TestClock.adjust('1 minute');
      return yield* Fiber.join(fiber);
    });

  it.effect('putMany sends batches of 25, keeps the last item per key and resends unprocessed ones', () =>
    Effect.gen(function* () {
      let first = true;
      const todos = table((_, input) => {
        if (!first) return {};
        first = false;
        return { UnprocessedItems: { 'app--test': requests(input).slice(20) } };
      }).collection('todos', opts);
      const items = Array.from({ length: 30 }, (_, i) => ({ userId: 'u1', id: `t${i}`, title: 'v1' }));
      const { spans } = yield* withSpans(
        withClockRunning(
          todos.putMany([...items, { userId: 'u1', id: 't0', title: 'v2', status: 'open', createdAt: 'c' }]),
        ),
      );

      expect(calls.map((c) => [c.name, requests(c.input).length])).toEqual([
        ['BatchWriteCommand', 25],
        ['BatchWriteCommand', 5],
        ['BatchWriteCommand', 5],
      ]);
      expect(requests(calls[1]!.input)).toEqual(requests(calls[0]!.input).slice(20));
      const written = calls
        .slice(0, 1)
        .concat(calls.slice(2))
        .flatMap((c) => requests(c.input));
      expect(written.map((r) => r.PutRequest!.Item!.id)).toEqual(items.map((i) => i.id));
      expect(written[0]!.PutRequest!.Item).toEqual({
        userId: 'u1',
        id: 't0',
        title: 'v2',
        status: 'open',
        createdAt: 'c',
        pk: 'todos#u1',
        sk: 't0',
        _c: 'todos',
        gsi2pk: 'todos#byStatus#u1#open',
        gsi2sk: 'c',
      });
      // One span per batch, its retries included.
      expect(spans).toEqual(['db.putMany', 'db.putMany']);
    }),
  );

  it.effect('deleteMany sends each key once, retries a conflict, and sends nothing for no keys', () =>
    Effect.gen(function* () {
      const todos = table(failing([failure('TransactionConflictException')])).collection('todos', opts);
      yield* withClockRunning(
        todos.deleteMany([
          { userId: 'u1', id: 't1' },
          { userId: 'u1', id: 't1' },
          { userId: 'u1', id: 't2' },
        ]),
      );
      yield* todos.putMany([]);
      yield* todos.deleteMany([]);
      expect(calls).toHaveLength(2);
      expect(requests(calls[1]!.input)).toEqual(requests(calls[0]!.input));
      expect(requests(calls[0]!.input)).toEqual([
        { DeleteRequest: { Key: { pk: 'todos#u1', sk: 't1' } } },
        { DeleteRequest: { Key: { pk: 'todos#u1', sk: 't2' } } },
      ]);
    }),
  );

  it.effect('gives up on writes DynamoDB keeps leaving unprocessed', () =>
    Effect.gen(function* () {
      const todos = table((_, input) => ({ UnprocessedItems: { 'app--test': requests(input) } })).collection(
        'todos',
        opts,
      );
      const exit = yield* withClockRunning(todos.deleteMany([{ userId: 'u1', id: 't1' }]));
      expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toBe(
        'Error: collection "todos": DynamoDB left 1 write(s) unprocessed after 8 tries',
      );
      expect(calls).toHaveLength(8);
    }),
  );

  it.effect('retries a transaction canceled by a conflict, but not by a failed condition', () =>
    Effect.gen(function* () {
      let failures = [canceled('None', 'TransactionConflict'), canceled('ThrottlingError', 'None')];
      const b = table(() => failing(failures)());
      const t = b.collection('todos', opts).tx;
      const items = [
        t.put({ userId: 'u1', id: 'a', title: 'a' }, false),
        t.check({ userId: 'u1', id: 'b' }, true),
      ];
      yield* withClockRunning(b.transact(items));
      expect(calls).toHaveLength(3);

      calls.length = 0;
      failures = [canceled('TransactionConflict', 'ConditionalCheckFailed')];
      expect(yield* Effect.flip(b.transact(items))).toEqual(new TransactionCanceled({ failed: [1] }));
      expect(calls).toHaveLength(1);
    }),
  );

  it.effect("update leaves an index to the later write that changed the index's fields", () =>
    Effect.gen(function* () {
      const stored = {
        pk: 'todos#u1',
        sk: 't1',
        userId: 'u1',
        id: 't1',
        title: 'x',
        status: 'done',
        createdAt: 'c',
      };
      const todos = table((_, input) => {
        if (String(input.ConditionExpression).includes('#c0'))
          throw failure('ConditionalCheckFailedException');
        return { Attributes: stored };
      }).collection('todos', opts);
      const out = yield* todos.update({ userId: 'u1', id: 't1' }, { status: 'done' });
      expect(out).toEqual({ userId: 'u1', id: 't1', title: 'x', status: 'done', createdAt: 'c' });
      expect(calls).toHaveLength(2);
    }),
  );

  it.effect('update rebuilds each index on its own, so a later write to one leaves the other rebuilt', () =>
    Effect.gen(function* () {
      const stored = { pk: 'pairs#u1', sk: 'p1', userId: 'u1', id: 'p1', a: 'a2', b: 'b1', c: 'c2', d: 'd1' };
      // A later write changed `a` (and so rebuilt byA) between the two calls.
      const twoIndexes = table((_, input) => {
        const names = (input.ExpressionAttributeNames ?? {}) as Record<string, string>;
        if (names['#c0'] === 'a') throw failure('ConditionalCheckFailedException');
        return { Attributes: stored };
      }).collection('pairs', {
        partition: 'userId',
        sort: 'id',
        indexes: {
          byA: { slot: 1, partition: 'a', sort: 'b' },
          byC: { slot: 3, partition: 'c', sort: 'd' },
        },
      });
      const out = yield* twoIndexes.update({ userId: 'u1', id: 'p1' }, { a: 'a2', c: 'c2' });
      expect(out).toEqual({ userId: 'u1', id: 'p1', a: 'a2', b: 'b1', c: 'c2', d: 'd1' });
      expect(calls).toHaveLength(3);
      expect(calls[2]!.input).toMatchObject({
        UpdateExpression: 'SET #f0 = :v0, #f1 = :v1',
        ExpressionAttributeNames: { '#f0': 'gsi3pk', '#f1': 'gsi3sk', '#c0': 'c', '#c1': 'd' },
        ExpressionAttributeValues: { ':v0': 'pairs#byC#c2', ':v1': 'd1', ':c0': 'c2', ':c1': 'd1' },
        ConditionExpression: 'attribute_exists(#pk) AND #c0 = :c0 AND #c1 = :c1',
      });
    }),
  );

  it.effect('single writes retry a conflict with a transaction in flight, and nothing else', () =>
    Effect.gen(function* () {
      let failures = [failure('TransactionConflictException'), failure('TransactionConflictException')];
      const todos = table(() => failing(failures)()).collection('todos', opts);
      yield* withClockRunning(todos.put({ userId: 'u1', id: 't1', title: 'x' }));
      expect(calls.map((c) => c.name)).toEqual(['PutCommand', 'PutCommand', 'PutCommand']);

      calls.length = 0;
      failures = [failure('ValidationException')];
      expect(yield* defect(todos.delete({ userId: 'u1', id: 't1' }))).toBe(
        'ValidationException: ValidationException',
      );
      expect(calls).toHaveLength(1);
    }),
  );

  it.effect('Db.transact fails with the writes whose condition failed; anything else is a defect', () =>
    Effect.gen(function* () {
      const Note = Schema.Struct({ id: Schema.String, title: Schema.String });
      const transact = (error: Error) =>
        Effect.gen(function* () {
          const notes = (yield* Db).collection('notes', { schema: Note, partition: 'id' });
          yield* (yield* Db).transact([
            notes.tx.put({ id: 'a', title: 'a' }),
            notes.tx.insert({ id: 'b', title: 'b' }),
          ]);
        }).pipe(
          Effect.provide(
            Db.layer.pipe(
              Layer.provide(
                stage({
                  bindings: { table: 'app--test' },
                  aws: {
                    ddb: () => {
                      throw error;
                    },
                  },
                }),
              ),
            ),
          ),
          Effect.exit,
        );
      const refused = yield* transact(canceled('None', 'ConditionalCheckFailed'));
      expect(Exit.isFailure(refused) && !Exit.hasDies(refused) && Cause.squash(refused.cause)).toEqual(
        new TransactionCanceled({ failed: [1] }),
      );
      const exit = yield* transact(failure('ValidationException'));
      expect(Exit.hasDies(exit)).toBe(true);
      expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({ name: 'ValidationException' });
    }),
  );
});

describe('increments and conditional updates', () => {
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  let replies: unknown[] = [];

  /** The usage collection; each call takes the next of `replies` (an Error fails it). */
  const usage = () => {
    sent.length = 0;
    replies = [];
    return dynamo((cmd) => {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply ?? {};
    }).collection('usage', {
      partition: 'clientId',
      sort: 'minute',
      ttl: 'expiresAt',
      indexes: { byPlan: { slot: 1, partition: 'plan', sort: 'clientId' } },
    });
  };
  const key = { clientId: 'c1', minute: 5 };
  const stored = (fields: Doc) => ({
    Attributes: { pk: 'usage#c1', sk: '5', _c: 'usage', ...key, ...fields },
  });
  const conditionFailed = (item?: Doc) =>
    Object.assign(new Error('The conditional request failed'), {
      name: 'ConditionalCheckFailedException',
      ...(item ? { Item: item } : {}),
    });

  it.effect('increment creates in one write, with the ttl and index attributes `create` determines', () =>
    Effect.gen(function* () {
      const u = usage();
      replies.push(
        stored({
          strokes: 1,
          points: 3,
          expiresAt: 420,
          plan: 'pro',
          _ttl: 420,
          gsi1pk: 'usage#byPlan#pro',
          gsi1sk: 'c1',
        }),
      );
      const { result: out, spans } = yield* withSpans(
        u.increment(key, { strokes: 1, points: 3 }, { expiresAt: 420.7, plan: 'pro' }),
      );
      expect(out).toEqual({ ...key, strokes: 1, points: 3, expiresAt: 420, plan: 'pro' });
      expect(sent).toHaveLength(1);
      expect(sent[0]!.input).toEqual({
        TableName: 'app--test',
        Key: { pk: 'usage#c1', sk: '5' },
        UpdateExpression:
          'SET #f0 = :v0, #f1 = :v1, #f2 = :v2, #f3 = if_not_exists(#f3, :v3), #f4 = if_not_exists(#f4, :v4), ' +
          '#f5 = if_not_exists(#f5, :v5), #f6 = if_not_exists(#f6, :v6), #f7 = if_not_exists(#f7, :v7) ' +
          'ADD #f8 :v8, #f9 :v9',
        ExpressionAttributeNames: {
          '#f0': 'clientId',
          '#f1': 'minute',
          '#f2': '_c',
          '#f3': 'expiresAt',
          '#f4': 'plan',
          '#f5': 'gsi1pk',
          '#f6': 'gsi1sk',
          '#f7': '_ttl',
          '#f8': 'strokes',
          '#f9': 'points',
        },
        ExpressionAttributeValues: {
          ':v0': 'c1',
          ':v1': 5,
          ':v2': 'usage',
          ':v3': 420.7,
          ':v4': 'pro',
          ':v5': 'usage#byPlan#pro',
          ':v6': 'c1',
          ':v7': 420,
          ':v8': 1,
          ':v9': 3,
        },
        ReturnValues: 'ALL_NEW',
      });
      expect(spans).toEqual(['db.increment']);
    }),
  );

  it.effect('increment without `create` requires the item', () =>
    Effect.gen(function* () {
      const u = usage();
      replies.push(stored({ strokes: 2 }));
      yield* u.increment(key, { strokes: 1 });
      expect(sent[0]!.input).toMatchObject({
        UpdateExpression: 'SET #f0 = :v0, #f1 = :v1, #f2 = :v2 ADD #f3 :v3',
        ConditionExpression: 'attribute_exists(#pk)',
        ExpressionAttributeNames: { '#pk': 'pk' },
      });
      replies.push(conditionFailed());
      expect(yield* Effect.flip(u.increment(key, { strokes: 1 }))).toEqual(
        new DocumentNotFound({ collection: 'usage' }),
      );
    }),
  );

  it.effect(
    'increment rebuilds stale index and ttl attributes, each guarded by the fields it comes from',
    () =>
      Effect.gen(function* () {
        const u = usage();
        // A document written before the index and TTL existed keeps its own plan and
        // expiry, so the attributes guessed from `create` don't match it.
        replies.push(
          stored({ strokes: 4, plan: 'free', expiresAt: 300, gsi1pk: 'usage#byPlan#pro', gsi1sk: 'c1' }),
        );
        const out = yield* u.increment(key, { strokes: 1 }, { plan: 'pro', expiresAt: 900 });
        expect(out).toEqual({ ...key, strokes: 4, plan: 'free', expiresAt: 300 });
        expect(sent.map((c) => c.input)).toEqual([
          expect.anything(),
          {
            TableName: 'app--test',
            Key: { pk: 'usage#c1', sk: '5' },
            UpdateExpression: 'SET #f0 = :v0, #f1 = :v1',
            ConditionExpression: 'attribute_exists(#pk) AND #c0 = :c0',
            ExpressionAttributeNames: { '#f0': 'gsi1pk', '#f1': 'gsi1sk', '#pk': 'pk', '#c0': 'plan' },
            ExpressionAttributeValues: { ':v0': 'usage#byPlan#free', ':v1': 'c1', ':c0': 'free' },
          },
          {
            TableName: 'app--test',
            Key: { pk: 'usage#c1', sk: '5' },
            UpdateExpression: 'SET #f0 = :v0',
            ConditionExpression: 'attribute_exists(#pk) AND #c0 = :c0',
            ExpressionAttributeNames: { '#f0': '_ttl', '#pk': 'pk', '#c0': 'expiresAt' },
            ExpressionAttributeValues: { ':v0': 300, ':c0': 300 },
          },
        ]);
      }),
  );

  it.effect(
    'a rebuild that loses to a later write, or to a delete, is dropped and the increment keeps its totals',
    () =>
      Effect.gen(function* () {
        const u = usage();
        replies.push(stored({ strokes: 4, plan: 'free', gsi1pk: 'usage#byPlan#pro', gsi1sk: 'c1' }));
        // Meanwhile another write moved the plan on (and wrote its index), or deleted the item.
        replies.push(conditionFailed());
        const out = yield* u.increment(key, { strokes: 1 }, { plan: 'pro' });
        expect(out).toEqual({ ...key, strokes: 4, plan: 'free' });
        expect(sent.map((c) => c.name)).toEqual(['UpdateCommand', 'UpdateCommand']);
      }),
  );

  it.effect('increment refuses key, index and ttl counters, bad amounts and key changes before writing', () =>
    Effect.gen(function* () {
      const u = usage();
      const refused: Array<[Record<string, number>, Doc | undefined, RegExp]> = [
        [{ minute: 1 }, {}, /cannot increment "minute": it is part of the key/],
        [{ plan: 1 }, {}, /cannot increment "plan": index "byPlan" is built from it/],
        [{ expiresAt: 60 }, {}, /cannot increment "expiresAt": it is the ttl field/],
        [{ strokes: Number.NaN }, {}, /increment "strokes" by a finite number/],
        [{ strokes: 1 }, { strokes: 0 }, /"strokes" is incremented, so leave it out of `create`/],
        [{ strokes: 1 }, { clientId: 'c2' }, /cannot change key attribute "clientId"/],
      ];
      for (const [amounts, create, message] of refused)
        expect(yield* defect(u.increment(key, amounts, create))).toMatch(message);
      expect(sent).toEqual([]);
    }),
  );

  it.effect('update with `if` checks the values in the same write and reports which check failed', () =>
    Effect.gen(function* () {
      const u = usage();
      replies.push(stored({ strokes: 2, plan: 'pro' }));
      yield* u.update(key, { strokes: 2 }, { strokes: 1, plan: null });
      expect(sent[0]!.input).toMatchObject({
        UpdateExpression: 'SET #f0 = :v0',
        ConditionExpression:
          'attribute_exists(#pk) AND #i0 = :i0 AND (attribute_not_exists(#i1) OR attribute_type(#i1, :i1))',
        ExpressionAttributeNames: { '#f0': 'strokes', '#pk': 'pk', '#i0': 'strokes', '#i1': 'plan' },
        ExpressionAttributeValues: { ':v0': 2, ':i0': 1, ':i1': 'NULL' },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      });
      // DynamoDB returns the document that failed the check; a missing one fails without it.
      replies.push(conditionFailed({ pk: { S: 'usage#c1' } }));
      expect(yield* Effect.flip(u.update(key, { strokes: 3 }, { strokes: 1 }))).toEqual(
        new ConditionFailed({ collection: 'usage' }),
      );
      replies.push(conditionFailed());
      expect(yield* Effect.flip(u.update(key, { strokes: 3 }, { strokes: 1 }))).toEqual(
        new DocumentNotFound({ collection: 'usage' }),
      );

      // Without `if`, a missing item is the only way to fail: nothing extra comes back.
      replies.push(stored({ strokes: 2 }));
      yield* u.update(key, { strokes: 2 });
      expect(sent[3]!.input).not.toHaveProperty('ReturnValuesOnConditionCheckFailure');
      expect(sent[3]!.input.ConditionExpression).toBe('attribute_exists(#pk)');
    }),
  );
});
