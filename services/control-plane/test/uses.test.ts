import { assert, describe, it } from '@effect/vitest';
import { type TelemetryEvent, telemetryKeys, usesOfRows } from '@ericminassian/platform-core';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { Aws } from '../src/aws/clients.ts';
import type { Item } from '../src/aws/dynamodb.ts';
import { memoryDynamo } from '../src/aws/memory.ts';
import { TelemetryTable } from '../src/repos/telemetry.ts';
import { aggregate, rollupUpdateInput } from '../src/telemetry/aggregate.ts';
import { batchWrites } from '../src/telemetry/batch.ts';
import { lateMark, readUses } from '../src/telemetry/uses.ts';
import { runtime, settingsLayer } from './support.ts';

const at = (iso: string) => Date.parse(`2026-12-${iso}:00.000Z`);
const day = (n: string) => `2026-12-${n}T00:00:00.000Z`;
const NOW = at('10T12:30');
const WEEK = { from: at('03T12:30'), to: NOW };
const HOURS = telemetryKeys.uses('shop', 'prod');
const DAYS = telemetryKeys.usesDay('shop', 'prod');

/** A request that read the collection `items` `n` times. */
const reading = (ts: number, n: number): TelemetryEvent => ({
  _p: 1,
  app: 'shop',
  stage: 'prod',
  rev: 'd1',
  t: 'req',
  ts,
  trace: 'abcdef0123456789',
  method: 'GET',
  route: '/items',
  status: 200,
  dur: 5,
  uses: [{ op: 'db.get', name: 'items', n, ms: n * 2 }],
});

/** The telemetry table in memory, what the processor writes to it, and what reads ask of it. */
const setup = () => {
  const db = memoryDynamo();
  const queries: Array<{ pk: string; from: string; to: string; consistent: boolean }> = [];
  /** Runs before a day is stored. */
  const storing = { before: async () => {} };
  const layer = Layer.fresh(TelemetryTable.layer).pipe(
    Layer.provide([
      Aws.layerFake({
        ddb: async (command) => {
          const input = command.input as {
            Item?: Item;
            ConsistentRead?: boolean;
            ExpressionAttributeValues: Record<string, string>;
          };
          if (command.constructor.name === 'QueryCommand')
            queries.push({
              pk: input.ExpressionAttributeValues[':pk']!,
              from: input.ExpressionAttributeValues[':a']!,
              to: input.ExpressionAttributeValues[':b']!,
              consistent: input.ConsistentRead === true,
            });
          if (input.Item?.['pk'] === DAYS && !('late' in input.Item)) await storing.before();
          return db.send(command);
        },
      }),
      settingsLayer(),
    ]),
  );
  const run = <A, E>(f: (table: TelemetryTable['Service']) => Effect.Effect<A, E>) =>
    Effect.provide(TelemetryTable.use(f), layer);
  return {
    storing,
    queries,
    /** The processor's writes for a batch of lines it has at `now`. */
    process: (now: number, ...events: ReadonlyArray<TelemetryEvent>) =>
      run((table) =>
        Effect.forEach(
          batchWrites(
            aggregate(events, () => undefined),
            now,
          ),
          (w): Effect.Effect<unknown, unknown> => {
            if (w.kind === 'rollup') return table.update(rollupUpdateInput(w.update));
            return w.kind === 'late' ? table.put({ Item: lateMark(w.day) }) : Effect.void;
          },
          { discard: true },
        ),
      ),
    days: () => db.items(runtime.telemetryTable).filter((row) => row['pk'] === DAYS),
    /** The reads of `items` over a range, by row. */
    read: Effect.fnUntraced(function* (range: { readonly from: number; readonly to: number }) {
      queries.length = 0;
      const { res, calls } = yield* run((table) => readUses(table, 'shop', 'prod', range));
      return { res, calls: calls.map((row) => [row['sk'], usesOfRows([row])[0]?.calls]) };
    }),
  };
};

describe('a range of calls', () => {
  it.effect('is read by hour up to two days, and adds none up', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const { process, read, days } = setup();
      yield* process(NOW, reading(at('08T13:00'), 1), reading(at('09T09:10'), 2), reading(at('09T09:50'), 3));
      assert.deepStrictEqual(yield* read({ from: at('08T13:00'), to: at('10T13:00') }), {
        res: '1h',
        calls: [
          ['2026-12-08T13:00:00.000Z', 1],
          ['2026-12-09T09:00:00.000Z', 5],
        ],
      });
      assert.isEmpty(days().filter((row) => !('late' in row)));
    }),
  );

  it.effect('adds each day that’s over up once, and reads that row from then on', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const { process, read, days, queries } = setup();
      // In the hours before the range's first, of its first day, of days inside it, and of today.
      yield* process(at('03T12:01'), reading(at('03T11:59'), 100));
      yield* process(at('03T12:46'), reading(at('03T12:45'), 1));
      yield* process(at('05T08:01'), reading(at('05T08:00'), 2), reading(at('05T01:00'), 3));
      yield* process(at('06T23:59'), reading(at('06T23:58'), 4));
      yield* process(at('10T12:01'), reading(at('10T12:00'), 5));
      const answer = {
        res: '1d' as const,
        calls: [
          [day('03'), 1],
          [day('05'), 5],
          [day('06'), 4],
          [day('10'), 5],
        ],
      };
      assert.deepStrictEqual(yield* read(WEEK), answer);
      assert.deepStrictEqual(
        days().map((row) => row['sk']),
        [day('05'), day('06')],
      );
      assert.deepStrictEqual(
        queries.filter((q) => q.pk === HOURS).map((q) => [q.from, q.to, q.consistent]),
        [
          ['2026-12-03T12:00:00.000Z', '2026-12-03T23:00:00.000Z', false],
          [day('10'), '2026-12-10T12:00:00.000Z', false],
          [day('04'), '2026-12-09T23:00:00.000Z', true],
        ],
      );

      assert.deepStrictEqual(yield* read(WEEK), answer);
      const again = queries
        .filter((q) => q.pk === HOURS)
        .map((q) => [q.from.slice(8, 13), q.to.slice(8, 13)]);
      assert.notDeepInclude(again, ['05T00', '05T23']);
      assert.notInclude(again.flat(), '06T23');
    }),
  );

  it.effect('leaves yesterday in its hours until its last lines are in', () =>
    Effect.gen(function* () {
      const { process, read, days } = setup();
      yield* process(at('09T23:59'), reading(at('09T23:58'), 1));
      const range = (now: number) => ({ from: at('05T00:00'), to: now });
      yield* TestClock.setTime(at('10T00:30'));
      assert.deepStrictEqual((yield* read(range(at('10T00:30')))).calls, [[day('09'), 1]]);
      assert.isEmpty(days());
      yield* TestClock.setTime(at('10T01:00'));
      yield* read(range(at('10T01:00')));
      assert.lengthOf(days(), 1);
    }),
  );

  it.effect('adds a day up again after lines of it came in late', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const { process, read, storing } = setup();
      yield* process(at('05T08:01'), reading(at('05T08:00'), 2));
      assert.deepStrictEqual((yield* read(WEEK)).calls, [[day('05'), 2]]);
      // A buffer the processor had failed on, run again days later.
      yield* process(NOW, reading(at('05T09:00'), 3));
      assert.deepStrictEqual((yield* read(WEEK)).calls, [[day('05'), 5]]);
      assert.deepStrictEqual((yield* read(WEEK)).calls, [[day('05'), 5]]);

      // Lines that come in while a reader adds the day up aren't lost for the next one.
      yield* process(NOW, reading(at('05T10:00'), 1));
      storing.before = () => {
        storing.before = async () => {};
        return Effect.runPromise(Effect.asVoid(process(NOW, reading(at('05T11:00'), 10))));
      };
      assert.deepStrictEqual((yield* read(WEEK)).calls, [[day('05'), 6]]);
      assert.deepStrictEqual((yield* read(WEEK)).calls, [[day('05'), 16]]);
    }),
  );

  it.effect('answers when a day can’t be stored', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const { process, read, storing, days } = setup();
      yield* process(at('05T08:01'), reading(at('05T08:00'), 2));
      storing.before = () =>
        Promise.reject(Object.assign(new Error('no'), { name: 'AccessDeniedException' }));
      assert.deepStrictEqual((yield* read(WEEK)).calls, [[day('05'), 2]]);
      assert.isEmpty(days());
    }),
  );
});
