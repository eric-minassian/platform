import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { assert, describe, it } from '@effect/vitest';
import { Deferred, Effect, Exit, Fiber, Option, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import { Aws } from '../src/aws/clients.ts';
import { toAwsError } from '../src/aws/error.ts';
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
