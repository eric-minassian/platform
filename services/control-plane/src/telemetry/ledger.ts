/**
 * The processor's record of each batch it processes (`telemetryKeys.batch` rows). A batch's rollups
 * are `ADD`s, which a second application would count twice, and a batch can arrive again: a retry
 * of a run that failed or timed out, or the same buffer's event delivered twice (S3 and EventBridge
 * both deliver at least once). So a run claims its batch first, records how far it got as it goes
 * and when it fails, and marks it done; a batch that's done is skipped, and one another run holds
 * is left to that run.
 */
import { TELEMETRY_BATCH_RETENTION_DAYS, telemetryKeys } from '@ericminassian/platform-core';
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect';
import type { AwsError, ConditionFailed } from '../aws/error.ts';
import { TelemetryTable } from '../repos/telemetry.ts';

/** How far a batch's writes got (`batch.ts`). */
export interface BatchProgress {
  /** Every write whose key sorts at or before this one is in. */
  readonly after?: string;
  /** Writes past `after` that are in too, by `writeId`. */
  readonly applied: ReadonlyArray<string>;
}

export const NO_PROGRESS: BatchProgress = { applied: [] };

export type BatchClaim =
  | { readonly status: 'claimed'; readonly progress: BatchProgress }
  | { readonly status: 'done' }
  | { readonly status: 'busy' };

/** The ledger rows' sort key. */
const SK = '-';

/** A buffer's ledger row: who holds it until when, how far its writes got, and whether it's done. */
const BatchRow = Schema.Struct({
  owner: Schema.optional(Schema.String),
  lease: Schema.optional(Schema.Finite),
  done: Schema.optional(Schema.Finite),
  after: Schema.optional(Schema.String),
  applied: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});

/**
 * Kept past the buffer itself (`TELEMETRY_BATCH_RETENTION_DAYS`, as long as a dead letter), so a
 * buffer redriven from the dead letters is still known.
 */
const TTL_DAYS = TELEMETRY_BATCH_RETENTION_DAYS + 2;

const ttlFrom = (ms: number) => Math.floor(ms / 1000) + TTL_DAYS * 86_400;

export class BatchLedger extends Context.Service<
  BatchLedger,
  {
    /**
     * Takes batch `id` for `owner` until `until` (epoch ms) and answers how far earlier runs got; or
     * answers that it's done, or that another run holds it.
     */
    claim(id: string, owner: string, until: number): Effect.Effect<BatchClaim, AwsError>;
    /** Holds the batch for `owner` until `until`; false when it no longer holds it. */
    renew(id: string, owner: string, until: number): Effect.Effect<boolean, AwsError>;
    /** Records how far `owner` got and holds the batch until `until`; false when it no longer holds it. */
    progress(
      id: string,
      owner: string,
      progress: BatchProgress,
      until: number,
    ): Effect.Effect<boolean, AwsError>;
    /** Records how far `owner` got and lets the batch go, for its retry to go on from there. */
    release(id: string, owner: string, progress: BatchProgress): Effect.Effect<void, AwsError>;
    /** Marks the batch done; false when `owner` no longer held it. */
    finish(id: string, owner: string): Effect.Effect<boolean, AwsError>;
  }
>()('@ericminassian/platform-control-plane/BatchLedger') {
  static readonly layer: Layer.Layer<BatchLedger, never, TelemetryTable> = Layer.effect(
    BatchLedger,
    Effect.gen(function* () {
      const telemetry = yield* TelemetryTable;
      const key = (id: string) => ({ pk: telemetryKeys.batch(id), sk: SK });
      const decodeRow = Schema.decodeUnknownEffect(BatchRow);
      /** Whether a write conditioned on holding the batch went in: false when another run holds it now. */
      const held = <A>(write: Effect.Effect<A, AwsError | ConditionFailed>) =>
        write.pipe(
          Effect.as(true),
          Effect.catchTag('ConditionFailed', () => Effect.succeed(false)),
        );
      /** An update that sets `set` (and the progress `p`) and removes `remove` (and progress there's none of). */
      const expression = (p: BatchProgress, set: ReadonlyArray<string>, remove: ReadonlyArray<string>) => {
        const sets = [
          ...set,
          ...(p.after !== undefined ? ['#after = :after'] : []),
          ...(p.applied.length ? ['#applied = :applied'] : []),
        ];
        const removes = [
          ...remove,
          ...(p.after === undefined ? ['#after'] : []),
          ...(p.applied.length ? [] : ['#applied']),
        ];
        return {
          UpdateExpression: [
            sets.length ? `SET ${sets.join(', ')}` : '',
            removes.length ? `REMOVE ${removes.join(', ')}` : '',
          ]
            .filter(Boolean)
            .join(' '),
          values: {
            ...(p.after !== undefined ? { ':after': p.after } : {}),
            ...(p.applied.length ? { ':applied': [...p.applied] } : {}),
          },
        };
      };

      const claim = Effect.fn('BatchLedger.claim')(function* (id: string, owner: string, until: number) {
        const now = yield* Clock.currentTimeMillis;
        const taken = yield* telemetry
          .update({
            Key: key(id),
            UpdateExpression: 'SET #owner = :owner, #lease = :until, #ttl = :ttl',
            ConditionExpression:
              'attribute_not_exists(#done) AND (attribute_not_exists(#lease) OR #lease < :now)',
            ExpressionAttributeNames: {
              '#owner': 'owner',
              '#lease': 'lease',
              '#ttl': 'ttl',
              '#done': 'done',
            },
            ExpressionAttributeValues: {
              ':owner': owner,
              ':until': until,
              ':ttl': ttlFrom(now),
              ':now': now,
            },
            ReturnValues: 'ALL_NEW',
          })
          .pipe(Effect.catchTag('ConditionFailed', () => Effect.succeedNone));
        if (Option.isSome(taken)) {
          const { after, applied } = yield* Effect.orDie(decodeRow(taken.value));
          return {
            status: 'claimed',
            progress: { ...(after !== undefined ? { after } : {}), applied },
          } as const;
        }
        const current = yield* telemetry.get(BatchRow, telemetryKeys.batch(id), SK, { consistent: true });
        return Option.getOrUndefined(current)?.done !== undefined
          ? ({ status: 'done' } as const)
          : ({ status: 'busy' } as const);
      });

      // Only the lease: progress is the chunk loop's to write, and a renewal racing it mustn't undo it.
      const renew = (id: string, owner: string, until: number) =>
        held(
          telemetry.update({
            Key: key(id),
            UpdateExpression: 'SET #lease = :until',
            ConditionExpression: '#owner = :owner',
            ExpressionAttributeNames: { '#owner': 'owner', '#lease': 'lease' },
            ExpressionAttributeValues: { ':owner': owner, ':until': until },
          }),
        ).pipe(Effect.withSpan('BatchLedger.renew'));

      const progress = Effect.fn('BatchLedger.progress')(function* (
        id: string,
        owner: string,
        p: BatchProgress,
        until: number,
      ) {
        const e = expression(p, ['#lease = :until'], []);
        return yield* held(
          telemetry.update({
            Key: key(id),
            UpdateExpression: e.UpdateExpression,
            ConditionExpression: '#owner = :owner',
            ExpressionAttributeNames: {
              '#owner': 'owner',
              '#lease': 'lease',
              '#after': 'after',
              '#applied': 'applied',
            },
            ExpressionAttributeValues: { ':owner': owner, ':until': until, ...e.values },
          }),
        );
      });

      const release = Effect.fn('BatchLedger.release')(function* (
        id: string,
        owner: string,
        p: BatchProgress,
      ) {
        const e = expression(p, [], ['#lease', '#owner']);
        yield* held(
          telemetry.update({
            Key: key(id),
            UpdateExpression: e.UpdateExpression,
            ConditionExpression: '#owner = :owner',
            ExpressionAttributeNames: {
              '#owner': 'owner',
              '#lease': 'lease',
              '#after': 'after',
              '#applied': 'applied',
            },
            ExpressionAttributeValues: { ':owner': owner, ...e.values },
          }),
        );
      });

      const finish = Effect.fn('BatchLedger.finish')(function* (id: string, owner: string) {
        const now = yield* Clock.currentTimeMillis;
        return yield* held(
          telemetry.update({
            Key: key(id),
            UpdateExpression: 'SET #done = :now, #ttl = :ttl REMOVE #lease, #owner, #after, #applied',
            ConditionExpression: '#owner = :owner',
            ExpressionAttributeNames: {
              '#done': 'done',
              '#ttl': 'ttl',
              '#lease': 'lease',
              '#owner': 'owner',
              '#after': 'after',
              '#applied': 'applied',
            },
            ExpressionAttributeValues: { ':owner': owner, ':now': now, ':ttl': ttlFrom(now) },
          }),
        );
      });

      return BatchLedger.of({ claim, renew, progress, release, finish });
    }),
  );
}
