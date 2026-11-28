/**
 * Daily, just after 00:00 UTC: deletes the analytics ingest's visitor salts
 * (`salt#analytics` rows, one per UTC day) older than yesterday. Without a
 * day's salt nobody can recompute that day's visitor hashes from an address
 * and a user agent. Yesterday's stays a day longer: a session in progress at
 * midnight keeps its hash for its idle window.
 */
import { DeleteCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { telemetryKeys, utcDay } from '@ericminassian/platform-core';
import { Clock, Context, Effect, Layer } from 'effect';
import { Aws, tryAws } from '../aws.ts';
import { Settings } from '../config.ts';

/** The days whose salts go at `now` (pure): those before yesterday, as `salt#analytics` sort keys. */
export function expiredSaltDays(days: ReadonlyArray<string>, now: number): string[] {
  const yesterday = utcDay(now - 86_400_000);
  return days.filter((d) => d < yesterday);
}

export class AnalyticsSalt extends Context.Service<
  AnalyticsSalt,
  {
    /** Deletes the expired salts; answers their days. */
    readonly run: Effect.Effect<{ readonly deleted: ReadonlyArray<string> }>;
  }
>()('@ericminassian/platform-control-plane/AnalyticsSalt') {
  static readonly layer: Layer.Layer<AnalyticsSalt, never, Aws | Settings> = Layer.effect(
    AnalyticsSalt,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const settings = yield* Settings;

      const run = Effect.gen(function* () {
        const { telemetryTable } = yield* settings.runtime;
        const now = yield* Clock.currentTimeMillis;
        const yesterday = utcDay(now - 86_400_000);
        const days: string[] = [];
        let ExclusiveStartKey: Record<string, unknown> | undefined;
        do {
          const res = yield* tryAws(() =>
            aws.ddb().send(
              new QueryCommand({
                TableName: telemetryTable,
                KeyConditionExpression: 'pk = :pk AND sk < :day',
                ExpressionAttributeValues: { ':pk': telemetryKeys.salt, ':day': yesterday },
                ProjectionExpression: 'sk',
                ExclusiveStartKey,
              }),
            ),
          );
          for (const item of res.Items ?? []) if (typeof item.sk === 'string') days.push(item.sk);
          ExclusiveStartKey = res.LastEvaluatedKey;
        } while (ExclusiveStartKey);
        const deleted = expiredSaltDays(days, now);
        yield* Effect.forEach(
          deleted,
          (sk) =>
            tryAws(() =>
              aws
                .ddb()
                .send(new DeleteCommand({ TableName: telemetryTable, Key: { pk: telemetryKeys.salt, sk } })),
            ),
          { concurrency: 4, discard: true },
        );
        return { deleted };
      }).pipe(Effect.orDie, Effect.withSpan('AnalyticsSalt.run'));

      return AnalyticsSalt.of({ run });
    }),
  );
}
