/**
 * Daily, just after 00:00 UTC: deletes the analytics ingest's visitor salts
 * (`salt#analytics` rows, one per UTC day) older than yesterday. Without a
 * day's salt nobody can recompute that day's visitor hashes from an address
 * and a user agent. Yesterday's stays a day longer: a session in progress at
 * midnight keeps its hash for its idle window.
 */
import { telemetryKeys, utcDay } from '@ericminassian/platform-core';
import { Clock, Context, Effect, Layer, Schema } from 'effect';
import { TelemetryTable } from '../repos/telemetry.ts';

/** The days whose salts go at `now` (pure): those before yesterday, as `salt#analytics` sort keys. */
export function expiredSaltDays(days: ReadonlyArray<string>, now: number): string[] {
  const yesterday = utcDay(now - 86_400_000);
  return days.filter((d) => d < yesterday);
}

/** A day's salt row, read only for its day (the sort key). */
const SaltRow = Schema.Struct({ sk: Schema.String });

export class AnalyticsSalt extends Context.Service<
  AnalyticsSalt,
  {
    /** Deletes the expired salts; answers their days. */
    readonly run: Effect.Effect<{ readonly deleted: ReadonlyArray<string> }>;
  }
>()('@ericminassian/platform-control-plane/AnalyticsSalt') {
  static readonly layer: Layer.Layer<AnalyticsSalt, never, TelemetryTable> = Layer.effect(
    AnalyticsSalt,
    Effect.gen(function* () {
      const telemetry = yield* TelemetryTable;

      const run = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const yesterday = utcDay(now - 86_400_000);
        const rows = yield* telemetry.partition(SaltRow, telemetryKeys.salt, {
          before: yesterday,
          attributes: [],
        });
        const deleted = expiredSaltDays(
          rows.map((r) => r.sk),
          now,
        );
        yield* Effect.forEach(deleted, (sk) => telemetry.delete({ pk: telemetryKeys.salt, sk }), {
          concurrency: 4,
          discard: true,
        });
        return { deleted };
      }).pipe(Effect.orDie, Effect.withSpan('AnalyticsSalt.run'));

      return AnalyticsSalt.of({ run });
    }),
  );
}
