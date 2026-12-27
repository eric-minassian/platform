/**
 * How many of an app's issues need attention, as last counted: a row of the telemetry table
 * (`telemetryKeys.issueCounts`). The console asks for every app's each minute, on every page, and
 * counting reads all of its error groups, its secrets' names and its dead letters.
 */
import { telemetryKeys } from '@ericminassian/platform-core';
import { Clock, Effect, Option, Schema } from 'effect';
import type { TelemetryTable } from './telemetry.ts';

/** How long a count stands, unless something about the app is changed in the console meanwhile. */
const COUNT_FRESH_MS = 60_000;
/** How long the last count is kept, for when the next can't be made in time. */
const COUNT_KEPT_S = 86_400;

export interface IssueCounts {
  readonly open: number;
  readonly firing: number;
  readonly secrets: number;
  /** Each stage's own, for those with any. */
  readonly stages: Readonly<Record<string, { readonly open: number; readonly firing: number }>>;
}

const SK = '-';
const CountsRow = Schema.Struct({
  open: Schema.optional(Schema.Finite),
  firing: Schema.optional(Schema.Finite),
  secrets: Schema.optional(Schema.Finite),
  stages: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ open: Schema.Finite, firing: Schema.Finite })),
  ),
  /** When it was counted (epoch ms). */
  at: Schema.optional(Schema.Finite),
  /** When something was changed after that. */
  changed: Schema.optional(Schema.Finite),
});

const ttlOf = (now: number) => Math.floor(now / 1000) + COUNT_KEPT_S;

/** The last count, and whether it still stands. */
export const lastCounts = Effect.fnUntraced(function* (telemetry: TelemetryTable['Service'], app: string) {
  // Consistent: the console asks right after a change.
  const row = yield* telemetry.get(CountsRow, telemetryKeys.issueCounts(app), SK, { consistent: true });
  const { open, firing, secrets, stages, at, changed } = Option.getOrElse(
    row,
    (): typeof CountsRow.Type => ({}),
  );
  if (
    open === undefined ||
    firing === undefined ||
    secrets === undefined ||
    stages === undefined ||
    at === undefined
  )
    return undefined;
  const now = yield* Clock.currentTimeMillis;
  return {
    counts: { open, firing, secrets, stages } satisfies IssueCounts,
    fresh: changed === undefined && now - at < COUNT_FRESH_MS,
  };
});

/**
 * Keeps a count begun at `began`; not when something was changed since. Never fails: the next read counts
 * again.
 */
export const keepCounts = Effect.fnUntraced(function* (
  telemetry: TelemetryTable['Service'],
  app: string,
  counts: IssueCounts,
  began: number,
) {
  yield* telemetry
    .put({
      Item: { pk: telemetryKeys.issueCounts(app), sk: SK, ...counts, at: began, ttl: ttlOf(began) },
      ConditionExpression: 'attribute_not_exists(changed) OR changed < :began',
      ExpressionAttributeValues: { ':began': began },
    })
    .pipe(
      Effect.catchTags({
        ConditionFailed: () => Effect.void,
        AwsError: (e) =>
          Effect.logWarning('an issue count was not kept').pipe(Effect.annotateLogs({ app, code: e.code })),
      }),
    );
});

/** Has the next read count again: something about the app was changed. */
export const outdateCounts = Effect.fnUntraced(function* (telemetry: TelemetryTable['Service'], app: string) {
  const now = yield* Clock.currentTimeMillis;
  yield* telemetry.update({
    Key: { pk: telemetryKeys.issueCounts(app), sk: SK },
    UpdateExpression: 'SET changed = :now, #ttl = :ttl',
    ExpressionAttributeNames: { '#ttl': 'ttl' },
    ExpressionAttributeValues: { ':now': now, ':ttl': ttlOf(now) },
  });
});
