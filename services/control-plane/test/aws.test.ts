import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { assert, describe, it } from '@effect/vitest';
import { Deferred, Effect, Exit, Fiber, Option, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { Aws } from '../src/aws/clients.ts';
import {
  type AwsError,
  type ConditionFailed,
  toAwsError,
  type TransactionCancelled,
} from '../src/aws/error.ts';
import { memoryDynamo } from '../src/aws/memory.ts';
import { pagedItems } from '../src/aws/paginate.ts';

const table = (send: Parameters<typeof Aws.layerFake>[0]['ddb']) =>
  Aws.use((aws) => Effect.succeed(aws.ddb.table(Effect.succeed('t')))).pipe(
    Effect.provide(Aws.layerFake({ ddb: send })),
  );

const throttled = () =>
  Object.assign(new Error('Rate exceeded'), {
    name: 'ProvisionedThroughputExceededException',
    $metadata: { httpStatusCode: 400 },
  });

describe('AwsError', () => {
  it('classifies throttling, 5xx and network failures as retryable, as the SDK does', () => {
    assert.isTrue(toAwsError(throttled()).retryable);
    assert.isTrue(
      toAwsError(Object.assign(new Error('x'), { name: 'X', $metadata: { httpStatusCode: 503 } })).retryable,
    );
    assert.isTrue(toAwsError(Object.assign(new Error('reset'), { code: 'ECONNRESET' })).retryable);
    const condition = new ConditionalCheckFailedException({
      message: 'no',
      $metadata: { httpStatusCode: 400 },
    });
    assert.isFalse(toAwsError(condition).retryable);
    assert.strictEqual(toAwsError(condition).code, 'ConditionalCheckFailedException');
  });
});

describe('Aws clients', () => {
  it.effect('retry a throttled call on the Effect clock, and no other failure', () =>
    Effect.gen(function* () {
      let calls = 0;
      const t = yield* table(() => {
        calls++;
        if (calls < 3) throw throttled();
        return { Item: { pk: 'a', sk: 'b' } };
      });
      const fiber = yield* Effect.forkChild(t.get({ pk: 'a', sk: 'b' }));
      yield* TestClock.adjust('1 minute');
      assert.deepStrictEqual(yield* Fiber.join(fiber), Option.some({ pk: 'a', sk: 'b' }));
      assert.strictEqual(calls, 3);

      let failed = 0;
      const t2 = yield* table(() => {
        failed++;
        throw new Error('nope');
      });
      const exit = yield* Effect.exit(t2.get({ pk: 'a', sk: 'b' }));
      assert.isTrue(Exit.isFailure(exit));
      assert.strictEqual(failed, 1);
    }),
  );

  it.effect('hand the SDK an abort signal that an interruption fires', () =>
    Effect.gen(function* () {
      const sent = yield* Deferred.make<AbortSignal | undefined>();
      const t = yield* table((_command, options) => {
        Deferred.doneUnsafe(sent, Exit.succeed(options?.abortSignal));
        return new Promise(() => {});
      });
      const fiber = yield* Effect.forkChild(t.get({ pk: 'a', sk: 'b' }));
      const signal = yield* Deferred.await(sent);
      assert.isFalse(signal?.aborted);
      yield* Fiber.interrupt(fiber);
      assert.isTrue(signal?.aborted);
    }),
  );

  it.effect('page with a token until the last page, reading no further than taken', () =>
    Effect.gen(function* () {
      const read: Array<string | undefined> = [];
      const items = pagedItems(
        (token) =>
          Effect.sync(() => {
            read.push(token);
            const n = Number(token ?? 0);
            return { items: [n * 2, n * 2 + 1], next: n < 4 ? String(n + 1) : undefined };
          }),
        (page) => page.next,
        (page) => page.items,
      );
      assert.deepStrictEqual(yield* Stream.runCollect(Stream.take(items, 3)), [0, 1, 2]);
      assert.deepStrictEqual(read, [undefined, '1']);
      assert.strictEqual((yield* Stream.runCollect(items)).length, 10);
    }),
  );
});

describe('memory DynamoDB', () => {
  it.effect('keeps conditions, update expressions and sets as DynamoDB does', () =>
    Effect.gen(function* () {
      const db = memoryDynamo();
      const t = yield* table(db.send);
      yield* t.put({
        Item: { pk: 'ORG#a', sk: 'META', version: 1 },
        ConditionExpression: 'attribute_not_exists(pk)',
      });
      const again = yield* Effect.flip(
        t.put({ Item: { pk: 'ORG#a', sk: 'META' }, ConditionExpression: 'attribute_not_exists(pk)' }),
      );
      assert.strictEqual(again._tag, 'ConditionFailed');

      const res = yield* t.update({
        Key: { pk: 'ORG#a', sk: 'META' },
        UpdateExpression: 'ADD apps :a SET #v = #v + :one, #n = if_not_exists(#n, :n)',
        ConditionExpression: '#v = :v AND attribute_not_exists(apps)',
        ExpressionAttributeNames: { '#v': 'version', '#n': 'name' },
        ExpressionAttributeValues: { ':a': new Set(['x', 'y']), ':one': 1, ':v': 1, ':n': 'a' },
        ReturnValues: 'ALL_NEW',
      });
      assert.deepStrictEqual(res.Attributes, {
        pk: 'ORG#a',
        sk: 'META',
        version: 2,
        name: 'a',
        apps: new Set(['x', 'y']),
      });
      yield* t.update({
        Key: { pk: 'ORG#a', sk: 'META' },
        UpdateExpression: 'DELETE apps :a REMOVE #n',
        ExpressionAttributeNames: { '#n': 'name' },
        ExpressionAttributeValues: { ':a': new Set(['x', 'y']) },
      });
      assert.deepStrictEqual(
        yield* t.get({ pk: 'ORG#a', sk: 'META' }),
        Option.some({ pk: 'ORG#a', sk: 'META', version: 2 }),
      );

      const cancelled = yield* Effect.flip(
        t.transactWrite([
          { Put: { Item: { pk: 'APP#b', sk: 'META' }, ConditionExpression: 'attribute_not_exists(pk)' } },
          {
            ConditionCheck: {
              Key: { pk: 'ORG#zzz', sk: 'META' },
              ConditionExpression: 'attribute_exists(pk)',
            },
          },
        ]),
      );
      assert.strictEqual(cancelled._tag, 'TransactionCancelled');
      if (cancelled._tag === 'TransactionCancelled') {
        assert.deepStrictEqual(cancelled.reasons, ['None', 'ConditionalCheckFailed']);
        assert.isTrue(cancelled.byCondition(1));
        assert.isFalse(cancelled.byCondition(0));
      }
      assert.isTrue(Option.isNone(yield* t.get({ pk: 'APP#b', sk: 'META' })));
    }),
  );

  /** Why DynamoDB refuses a call, whatever its table holds. */
  const refusedFor = <A>(call: Effect.Effect<A, AwsError | ConditionFailed | TransactionCancelled>) =>
    Effect.map(Effect.flip(call), (e) => {
      if (e._tag !== 'AwsError') return assert.fail(e._tag);
      assert.strictEqual(e.code, 'ValidationException');
      return e.message;
    });

  it.effect('refuses the expressions DynamoDB does', () =>
    Effect.gen(function* () {
      const db = memoryDynamo();
      db.put('t', { pk: 'a', sk: '1', n: 1, title: 'x' });
      const t = yield* table(db.send);
      const when = (expr: string, values: Record<string, unknown>, names?: Record<string, string>) =>
        refusedFor(
          t.delete({
            Key: { pk: 'a', sk: '1' },
            ConditionExpression: expr,
            ExpressionAttributeValues: values,
            ...(names ? { ExpressionAttributeNames: names } : {}),
          }),
        );
      assert.include(yield* when('n < :v', { ':v': true }), 'Incorrect operand type');
      assert.include(yield* when('begins_with(title, :v)', { ':v': 1 }), 'Incorrect operand type');
      assert.include(yield* when('n BETWEEN :a AND :b', { ':a': 2, ':b': 1 }), 'upper bound');
      assert.include(yield* when('n BETWEEN :a AND :b', { ':a': 2, ':b': 'x' }), 'same data type');
      assert.include(yield* when('n = :v', { ':v': 1, ':w': 2 }), 'unused in expressions: keys: {:w}');
      assert.include(yield* when('n = :v', { ':v': 1 }, { '#n': 'n' }), 'unused in expressions: keys: {#n}');
      assert.include(yield* when('n = :v', { ':v': 1 }, {}), 'must not be empty');
      assert.include(yield* when('n = :w', { ':v': 1 }), 'is not defined');
      assert.include(yield* when('status = :v', { ':v': 1 }), 'reserved keyword: status');
      assert.include(yield* when('n = n', { ':v': 1 }), 'must be distinct');
      assert.include(yield* when('', { ':v': 1 }), 'can not be empty');
      const many = Array.from({ length: 160 }, (_, i) => `n = :v${i}`).join(' OR ');
      const values = Object.fromEntries(Array.from({ length: 160 }, (_, i) => [`:v${i}`, i]));
      assert.include(yield* when(many, values), 'too many operators');
      assert.include(yield* when(`n = :v OR ${'x'.repeat(4096)} = :v`, { ':v': 1 }), 'maximum allowed size');

      const set = (UpdateExpression: string, given?: Record<string, unknown>) =>
        refusedFor(
          t.update({
            Key: { pk: 'a', sk: '1' },
            UpdateExpression,
            ...(given ? { ExpressionAttributeValues: given } : {}),
          }),
        );
      assert.include(yield* set('SET sk = :v', { ':v': '2' }), 'part of the key');
      assert.include(yield* set('SET n = :v REMOVE n', { ':v': 2 }), 'paths overlap');
      assert.include(yield* set('SET n = :v SET title = :v', { ':v': 2 }), 'only be used once');
      assert.include(yield* set('SET n = gone'), 'does not exist in the item');
      assert.include(yield* set('ADD title :v', { ':v': 1 }), 'incorrect data type');
      assert.deepStrictEqual(db.items('t'), [{ pk: 'a', sk: '1', n: 1, title: 'x' }]);
    }),
  );

  it.effect('refuses items and keys past their sizes, and what has no form in DynamoDB', () =>
    Effect.gen(function* () {
      const db = memoryDynamo();
      const t = yield* table(db.send);
      const put = (item: Record<string, unknown>) =>
        refusedFor(t.put({ Item: { pk: 'a', sk: '1', ...item } }));
      assert.include(yield* put({ body: 'x'.repeat(410_000) }), 'Item size');
      assert.include(yield* put({ pk: '' }), 'empty string');
      assert.include(yield* put({ gsi1pk: '' }), 'empty string');
      assert.include(yield* put({ gsi1sk: 1 }), 'Type mismatch');
      assert.include(yield* put({ pk: 'x'.repeat(2_049) }), 'hashkey');
      assert.include(yield* put({ sk: 'x'.repeat(1_025) }), 'rangekey');
      yield* t.put({ Item: { pk: 'a', sk: '1', body: 'x'.repeat(300_000), gone: undefined } });
      assert.notProperty(db.items('t')[0]!, 'gone');
      const more = refusedFor(
        t.update({
          Key: { pk: 'a', sk: '1' },
          UpdateExpression: 'SET more = :m',
          ExpressionAttributeValues: { ':m': 'x'.repeat(110_000) },
        }),
      );
      assert.include(yield* more, 'Item size to update');
      assert.include(
        yield* refusedFor(t.get({ pk: 'a', sk: '1', gsi1pk: 'x' })),
        'does not match the schema',
      );
      // The document client's own error, before anything is sent.
      const e = yield* Effect.flip(t.put({ Item: { pk: 'a', sk: '1', n: 2 ** 60 } }));
      assert.strictEqual(e.code, 'Error');
    }),
  );

  it.effect('refuses a request with one item twice, and cancels a transaction whole', () =>
    Effect.gen(function* () {
      const db = memoryDynamo();
      db.put('t', { pk: 'a', sk: '1' });
      const t = yield* table(db.send);
      const key = { pk: 'a', sk: '1' };
      assert.include(
        yield* refusedFor(
          t.transactWrite([{ Delete: { Key: key } }, { Put: { Item: { ...key, title: 'x' } } }]),
        ),
        'multiple operations on one item',
      );
      assert.include(yield* refusedFor(t.batchGet([key, key])), 'duplicates');
      assert.include(yield* refusedFor(t.batchWrite([{ put: key }, { delete: key }])), 'duplicates');
      const cancelled = yield* Effect.flip(
        t.transactWrite([
          { Put: { Item: { pk: 'b', sk: '1' } } },
          { Put: { Item: { pk: 'c', sk: '1', body: 'x'.repeat(410_000) } } },
        ]),
      );
      assert.deepStrictEqual(cancelled._tag === 'TransactionCancelled' && cancelled.reasons, [
        'None',
        'ValidationError',
      ]);
      assert.deepStrictEqual(db.items('t'), [key]);
    }),
  );

  it.effect('refuses the reads DynamoDB does', () =>
    Effect.gen(function* () {
      const db = memoryDynamo();
      for (const sk of ['1', '2', '3']) db.put('t', { pk: 'a', sk, gsi1pk: 'g', gsi1sk: sk });
      const t = yield* table(db.send);
      const query = (
        KeyConditionExpression: string,
        values: Record<string, unknown>,
        more: Partial<Parameters<typeof t.queryPage>[0]> = {},
        start?: Record<string, unknown>,
      ) =>
        refusedFor(
          t.queryPage({ KeyConditionExpression, ExpressionAttributeValues: values, ...more }, start),
        );
      const pk = { ':p': 'a' };
      assert.include(yield* query('sk = :p', pk), 'missed key schema element: pk');
      assert.include(yield* query('pk = :p AND sk <> :s', { ...pk, ':s': '1' }), 'not supported');
      assert.include(yield* query('pk = :p AND title = :s', { ...pk, ':s': '1' }), 'not supported');
      assert.include(yield* query('pk = :p AND sk > :s', { ...pk, ':s': '' }), 'empty string');
      assert.include(
        yield* query('pk = :p', { ...pk, ':s': '1' }, { FilterExpression: 'sk = :s' }),
        'non-primary key attributes',
      );
      assert.include(yield* query('pk = :p', pk, { Limit: 0 }), "'limit'");
      assert.include(
        yield* query('gsi1pk = :p', pk, { IndexName: 'gsi1', ConsistentRead: true }),
        'Consistent reads',
      );
      assert.include(yield* query('pk = :p', pk, {}, { pk: 'b', sk: '1' }), 'starting key');
      assert.include(yield* query('pk = :p', pk, {}, { pk: 'a' }), 'starting key');
      assert.include(
        yield* query('pk = :p AND sk >= :s', { ...pk, ':s': '2' }, {}, { pk: 'a', sk: '1' }),
        'starting key',
      );
    }),
  );

  it.effect('ends a page at 1 MB, whatever its `Limit` and filter', () =>
    Effect.gen(function* () {
      const db = memoryDynamo();
      for (let i = 0; i < 9; i++)
        db.put('t', { pk: 'a', sk: String(i), text: 'x'.repeat(300 * 1024), kept: i === 8 });
      const t = yield* table(db.send);
      const input = {
        KeyConditionExpression: 'pk = :p',
        FilterExpression: 'kept = :k',
        ExpressionAttributeValues: { ':p': 'a', ':k': true },
        Limit: 100,
      };
      const first = yield* t.queryPage(input);
      assert.deepStrictEqual(
        [first.items.length, first.scanned, Option.getOrUndefined(first.next)],
        [0, 3, { pk: 'a', sk: '2' }],
      );
      assert.strictEqual((yield* t.scanPage({ Limit: 100 })).scanned, 3);
      assert.deepStrictEqual(
        (yield* Stream.runCollect(t.query(input))).map((i) => i.sk),
        ['8'],
      );
    }),
  );

  it.effect('queries keys and indexes in order, paging past `Limit`', () =>
    Effect.gen(function* () {
      const db = memoryDynamo();
      for (const i of [3, 1, 2, 5, 4])
        db.put('t', { pk: 'APP#a', sk: `DEP#${i}`, gsi1pk: i % 2 ? 'ODD' : 'EVEN', gsi1sk: String(i) });
      db.put('t', { pk: 'APP#a', sk: 'META' });
      const t = yield* table(db.send);
      const newest = yield* Stream.runCollect(
        t.query({
          KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
          ExpressionAttributeValues: { ':p': 'APP#a', ':s': 'DEP#' },
          ScanIndexForward: false,
          Limit: 2,
        }),
      );
      assert.deepStrictEqual(
        newest.map((i) => i.sk),
        ['DEP#5', 'DEP#4', 'DEP#3', 'DEP#2', 'DEP#1'],
      );
      const odd = yield* Stream.runCollect(
        t.query({
          IndexName: 'gsi1',
          KeyConditionExpression: 'gsi1pk = :p',
          ExpressionAttributeValues: { ':p': 'ODD' },
        }),
      );
      assert.deepStrictEqual(
        odd.map((i) => i.gsi1sk),
        ['1', '3', '5'],
      );
      const between = yield* Stream.runCollect(
        t.query({
          KeyConditionExpression: 'pk = :p AND sk BETWEEN :a AND :b',
          FilterExpression: 'NOT begins_with(#g, :e)',
          ExpressionAttributeNames: { '#g': 'gsi1pk' },
          ExpressionAttributeValues: { ':p': 'APP#a', ':a': 'DEP#2', ':b': 'DEP#4', ':e': 'E' },
        }),
      );
      assert.deepStrictEqual(
        between.map((i) => i.sk),
        ['DEP#3'],
      );
    }),
  );
});
