/**
 * What a stage's parts called over a range (core's uses.ts), from its rows by the minute for a few hours
 * and by the hour past that. Each holds every pair that called in its time, so a busy stage's month of
 * hours is megabytes. A day is over for good soon after it ends, so the first read of a long range adds
 * each up into one row (`telemetryKeys.usesDay`), and later ones read a row a day.
 *
 * A buffer the processor failed on can still bring lines of a day added up: the processor then puts a
 * mark in that row's place (`lateMark`), after the lines are in their hours. A day is stored only
 * over the mark its reader saw before it read the hours, so none that misses a line stays.
 */
import {
  bucketStart,
  newId,
  countedRange,
  type Resolution,
  RESOLUTION_MS,
  RESOLUTION_TTL_DAYS,
  storedHorizonMs,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { Clock, Effect, Schema } from 'effect';
import type { Item } from '../aws/dynamodb.ts';
import type { Row, RowSchema, TelemetryTable } from '../repos/telemetry.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A range longer than this is read, and answered, by day. */
export const BY_DAY_PAST_MS = 2 * DAY;
/** How long after its end a day is added up: its last lines are in their hours by then. */
export const DAY_SETTLED_MS = HOUR;
/** A read waits this long for the days it added up to be stored: those left are for the next. */
const STORE_TIMEOUT = '2 seconds';

/** A row whose attributes are its data: `useAttribute`s, or an edge row's stores. */
const TallyRow: RowSchema<Item> = Schema.Record(Schema.String, Schema.Unknown);

/** A stage's day of calls: its row, and since when it has been over. */
export interface UsesDay {
  readonly pk: string;
  readonly sk: string;
  readonly end: number;
  readonly ttl: number;
}

export const usesDay = (app: string, stage: string, ts: number): UsesDay => {
  const start = bucketStart(ts, '1d');
  return {
    pk: telemetryKeys.usesDay(app, stage),
    sk: telemetryKeys.time(start),
    end: start + DAY,
    // Its hours' own.
    ttl: start / 1000 + RESOLUTION_TTL_DAYS['1h'] * 86_400,
  };
};

/** What the processor puts in place of a day it has added late lines to. */
export const lateMark = ({ pk, sk, ttl }: UsesDay): Row => ({ pk, sk, ttl, late: newId() });

/** Rows' counts added up (pure). */
export function summed(rows: Iterable<Item>): Record<string, number> {
  const sum: Record<string, number> = {};
  for (const { ttl: _ttl, ...row } of rows)
    for (const [attribute, n] of Object.entries(row))
      if (typeof n === 'number') sum[attribute] = (sum[attribute] ?? 0) + n;
  return sum;
}

/** Rows as one a day, by the day (pure). */
const byDay = (rows: ReadonlyArray<Item>): Item[] =>
  [...Map.groupBy(rows, (row) => telemetryKeys.time(bucketStart(Date.parse(String(row['sk'])), '1d')))]
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([sk, all]) => ({ sk, ...summed(all) }));

/** The stretches of `days` that follow one another, as `[from, to)` (pure). */
const stretches = (days: ReadonlyArray<number>): ReadonlyArray<readonly [number, number]> => {
  const out: Array<[number, number]> = [];
  for (const day of days) {
    const last = out.at(-1);
    if (last?.[1] === day) last[1] = day + DAY;
    else out.push([day, day + DAY]);
  }
  return out;
};

/** What `readUses` answers: rows of calls and of what the edge answered, one a `res` with any. */
export interface StageCalls {
  readonly res: Resolution;
  readonly from: number;
  readonly to: number;
  /** How far back calls are kept, for a range that starts before that: the edge's days are kept longer. */
  readonly kept?: number;
  readonly calls: ReadonlyArray<Item>;
  readonly edge: ReadonlyArray<Item>;
}

/**
 * A stage's calls and what the edge answered for it, over the minutes or hours a range touches, up to now: a
 * row a minute, an hour, or a day (`res`).
 */
export const readUses = Effect.fn('readUses')(function* (
  telemetry: TelemetryTable['Service'],
  app: string,
  stage: string,
  range: { readonly from: number; readonly to: number },
) {
  const now = yield* Clock.currentTimeMillis;
  const read = (pk: string, [a, b]: readonly [number, number], step: number, consistent = false) =>
    a < b
      ? telemetry.range(TallyRow, pk, telemetryKeys.time(a), telemetryKeys.time(b - step), { consistent })
      : Effect.succeed([]);
  const uses = telemetryKeys.uses(app, stage);
  const edge = (res: Resolution) => telemetryKeys.edge(app, stage, res);
  // As the stage's other counts: a short range by the minute, while those are kept.
  const counted = countedRange(range, now);
  if (counted.res === '1m') {
    const step = RESOLUTION_MS['1m'];
    const minutes = [counted.from, bucketStart(range.to - 1, '1m') + step] as const;
    const [calls, answered] = yield* Effect.all(
      [read(telemetryKeys.usesMinute(app, stage), minutes, step), read(edge('1m'), minutes, step)],
      { concurrency: 'unbounded' },
    );
    return { ...counted, res: '1m' as const, calls, edge: answered };
  }

  // Past the hours that are kept, the days are what's left: the whole ones it touches, as the stage's other
  // counts take them.
  const old = range.from < now - storedHorizonMs('1h');
  const ends = old ? '1d' : '1h';
  const from = bucketStart(range.from, ends);
  const to = bucketStart(range.to - 1, ends) + RESOLUTION_MS[ends];
  // The hour that isn't over ends now, so a rate over the range isn't spread over time to come.
  const until = Math.max(from, Math.min(to, now));
  if (!old && to - from <= BY_DAY_PAST_MS) {
    const [calls, answered] = yield* Effect.all(
      [read(uses, [from, to], HOUR), read(edge('1h'), [from, to], HOUR)],
      { concurrency: 'unbounded' },
    );
    return { res: '1h' as const, from, to: until, calls, edge: answered };
  }

  // The whole days of the range that are over for good, and the hours on either side of them.
  const first = bucketStart(from + DAY - 1, '1d');
  const last = Math.max(first, Math.min(bucketStart(to, '1d'), bucketStart(now - DAY_SETTLED_MS, '1d')));
  const days = [first, last] as const;
  const head = [from, first] as const;
  const tail = [last, to] as const;
  const [kept, headCalls, tailCalls, headEdge, daysEdge, tailEdge] = yield* Effect.all(
    [
      read(telemetryKeys.usesDay(app, stage), days, DAY),
      read(uses, head, HOUR),
      read(uses, tail, HOUR),
      read(edge('1h'), head, HOUR),
      read(edge('1d'), days, DAY),
      read(edge('1h'), tail, HOUR),
    ],
    { concurrency: 'unbounded' },
  );
  const stored = new Map(kept.map((row) => [String(row['sk']), row]));
  const lateOf = (sk: string) => stored.get(sk)?.['late'];
  const missing = Array.from({ length: (last - first) / DAY }, (_, i) => first + i * DAY).filter((day) => {
    const sk = telemetryKeys.time(day);
    return !stored.has(sk) || lateOf(sk) !== undefined;
  });
  // Consistent: a mark is seen only once the lines it stands for are.
  const added = byDay(
    (yield* Effect.forEach(stretches(missing), (stretch) => read(uses, stretch, HOUR, true), {
      concurrency: 4,
    })).flat(),
  );
  yield* Effect.forEach(
    added,
    ({ sk, ...counts }) => {
      const late = lateOf(String(sk));
      const { pk, ttl } = usesDay(app, stage, Date.parse(String(sk)));
      return telemetry
        .put({
          Item: { ...counts, pk, sk: String(sk), ttl },
          ...(late === undefined
            ? { ConditionExpression: 'attribute_not_exists(pk)' }
            : { ConditionExpression: 'late = :late', ExpressionAttributeValues: { ':late': late } }),
        })
        .pipe(
          // Another reader stored it, or late lines came in: the next read sees which.
          Effect.catchTag('ConditionFailed', () => Effect.void),
          // The answer has the day either way.
          Effect.catchTag('AwsError', (e) =>
            Effect.logWarning('a day of calls was not stored: the next read adds it up again').pipe(
              Effect.annotateLogs({ row: `${pk} ${String(sk)}`, code: e.code }),
            ),
          ),
        );
    },
    { concurrency: 4, discard: true },
  ).pipe(Effect.timeoutOption(STORE_TIMEOUT));
  return {
    res: '1d' as const,
    from,
    to: until,
    // The first hour that hasn't expired.
    ...(old ? { kept: bucketStart(now - storedHorizonMs('1h'), '1h') + HOUR } : {}),
    calls: byDay([...headCalls, ...kept.filter((row) => row['late'] === undefined), ...added, ...tailCalls]),
    edge: byDay([...headEdge, ...daysEdge, ...tailEdge]),
  };
});
