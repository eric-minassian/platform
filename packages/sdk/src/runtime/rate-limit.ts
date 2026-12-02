import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { APP_CONFIG_FILE } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { Bindings } from './bindings.ts';
import { AwsClients, aws, catchAws, orDieAws } from './clients.ts';
import { sdkSpan } from './tracer.ts';

/**
 * Rate-limit counters on the stage's table, for `RateLimits`. One item per
 * limit, key and window:
 *
 *   pk  = `_rl#<limit>#<key>`               (`RATE_LIMIT_PK_PREFIX`)
 *   sk  = `<window length ms>#<window number>`
 *   n   = the uses counted in that window
 *   _ttl = when the window after it ends: until then it is the previous window
 *
 * Items are never read past their `_ttl`, so the lag of DynamoDB's TTL
 * deletes doesn't matter.
 */

/** One check's write: add `cost` to the window `sk` of counter `pk` while its count is at most `room`. */
export interface CounterWrite {
  readonly pk: string;
  readonly sk: string;
  readonly cost: number;
  readonly room: number;
  /** Epoch seconds. */
  readonly expiresAt: number;
}

/** A count as DynamoDB returned it: unmarshalled in outputs, raw in a failed condition's `Item`. */
function countOf(value: unknown): number {
  if (typeof value === 'number') return value;
  const n = (value as { N?: unknown } | null | undefined)?.N;
  return typeof n === 'string' ? Number(n) : 0;
}

/**
 * The write behind a check: adds `cost` to the window's count only while the
 * count is at most `room`, in one conditional UpdateItem, so concurrent
 * checks can't add past it. A failed condition returns the count as it stood.
 */
export function counterUpdate(opts: CounterWrite & { readonly table: string }) {
  return {
    TableName: opts.table,
    Key: { pk: opts.pk, sk: opts.sk },
    UpdateExpression: 'SET #ttl = :ttl ADD #n :cost',
    ConditionExpression: 'attribute_not_exists(#n) OR #n <= :room',
    ExpressionAttributeNames: { '#n': 'n', '#ttl': '_ttl' },
    ExpressionAttributeValues: { ':cost': opts.cost, ':room': opts.room, ':ttl': opts.expiresAt },
    ReturnValues: 'UPDATED_NEW' as const,
    ReturnValuesOnConditionCheckFailure: 'ALL_OLD' as const,
  };
}

/** The stage's counters: reads and conditional adds on its table. */
export const makeDynamoCounters = Effect.gen(function* () {
  const b = yield* Bindings;
  const clients = yield* AwsClients;
  const table = (): Effect.Effect<string> =>
    b.table
      ? Effect.succeed(b.table)
      : Effect.die(
          new Error(
            `RateLimits keeps its counts in the stage's database. Add \`db: true\` to ${APP_CONFIG_FILE}.`,
          ),
        );

  /** The uses counted in one window (0 when it has none), read consistently. */
  const read = (limit: string, pk: string, sk: string): Effect.Effect<number> =>
    Effect.gen(function* () {
      const TableName = yield* table();
      const ddb = yield* clients.ddb;
      const out = yield* aws((signal) =>
        ddb.send(
          new GetCommand({
            TableName,
            Key: { pk, sk },
            ConsistentRead: true,
            ProjectionExpression: '#n',
            ExpressionAttributeNames: { '#n': 'n' },
          }),
          { abortSignal: signal },
        ),
      ).pipe(orDieAws);
      return countOf(out.Item?.n);
    }).pipe(sdkSpan('rateLimit.read', limit));

  /** Runs `counterUpdate`: the count after the add, or the count that refused it. */
  const add = (
    limit: string,
    write: CounterWrite,
  ): Effect.Effect<{ readonly added: boolean; readonly count: number }> =>
    Effect.gen(function* () {
      const update = counterUpdate({ table: yield* table(), ...write });
      const ddb = yield* clients.ddb;
      return yield* aws((signal) => ddb.send(new UpdateCommand(update), { abortSignal: signal })).pipe(
        Effect.map((out) => ({ added: true, count: countOf(out.Attributes?.n) })),
        catchAws(['ConditionalCheckFailedException'], (e) =>
          Effect.succeed({ added: false, count: countOf((e.cause as { Item?: { n?: unknown } }).Item?.n) }),
        ),
        orDieAws,
      );
    }).pipe(sdkSpan('rateLimit.add', limit));

  return { read, add };
});
