/**
 * The telemetry processor: one run per batch of lines. A batch is a buffer Firehose wrote to the
 * telemetry bucket (every subscribed log group's lines for about `TELEMETRY_BUFFER_SECONDS`), or a
 * payload a subscription delivered to the worker itself. Its lines are added into one aggregation,
 * so a row is written once per batch however many lines it has, and its writes are made in chunks,
 * with the ledger (`ledger.ts`) keeping how far they got: a batch that arrives again, or a run that
 * failed and is retried, adds nothing twice.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  names,
  type PlatformConfig,
  platformNames,
  TELEMETRY_BATCH_PREFIX,
  type TelemetryEvent,
} from '@ericminassian/platform-core';
import { absurd, Clock, Context, Data, Effect, Exit, Fiber, Layer } from 'effect';
import { Aws } from '../aws/clients.ts';
import { AwsError, tryAws } from '../aws/error.ts';
import { Settings } from '../config.ts';
import { Stages } from '../repos/stages.ts';
import {
  type Accumulator,
  type Aggregation,
  accumulated,
  accumulator,
  addEdgeLines,
  addLines,
  type DefinitionUpdate,
  type ErrorGroupUpdate,
  parseLogMessage,
  type RollupUpdate,
} from './aggregate.ts';
import { DeclaredAnalytics } from './declared.ts';
import { deliveredPayloads, type LogsPayload } from './delivery.ts';
import { BatchLedger, type BatchProgress } from './ledger.ts';
import { type LoggedEvent, type TraceListItem, traceListItems } from './lists.ts';
import type { UsesDay } from './uses.ts';
import { TelemetryWriter } from './write.ts';

// ---------------------------------------------------------------------------
// Writes (pure)
// ---------------------------------------------------------------------------

/** One write of a batch, by the key it's ordered and its progress recorded by. */
export type BatchWrite =
  | { readonly kind: 'rollup'; readonly key: string; readonly update: RollupUpdate }
  | { readonly kind: 'group'; readonly key: string; readonly group: ErrorGroupUpdate }
  | { readonly kind: 'definition'; readonly key: string; readonly definition: DefinitionUpdate }
  | { readonly kind: 'late'; readonly key: string; readonly day: UsesDay };

/**
 * A batch's writes in the order they're made: its rollup rows, then its error groups, then the
 * collections' definitions, each by key; last the marks of days that were over by `now`, whose calls
 * may have been added up without this batch's (`uses.ts`).
 */
export function batchWrites(aggregation: Aggregation, now: number): BatchWrite[] {
  const writes: BatchWrite[] = [
    ...aggregation.rollups.map((update) => ({
      kind: 'rollup' as const,
      key: `1\u0000${update.pk}\u0000${update.sk}${update.part ? `\u0000${update.part}` : ''}`,
      update,
    })),
    ...aggregation.errors.map((group) => ({
      kind: 'group' as const,
      key: `2\u0000${group.pk}\u0000${group.sk}`,
      group,
    })),
    ...aggregation.definitions.map((definition) => ({
      kind: 'definition' as const,
      key: `3\u0000${definition.pk}\u0000${definition.sk}\u0000${definition.rev}`,
      definition,
    })),
    ...aggregation.days
      .filter((day) => day.end <= now)
      .map((day) => ({ kind: 'late' as const, key: `4\u0000${day.pk}\u0000${day.sk}`, day })),
  ];
  return writes.toSorted((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** The short id progress names a write by (72 bits of its key's hash). */
export const writeId = (key: string) => createHash('sha256').update(key).digest('base64url').slice(0, 12);

/** The writes still to make, given how far earlier runs got. */
export function remainingWrites(writes: ReadonlyArray<BatchWrite>, progress: BatchProgress): BatchWrite[] {
  const applied = new Set(progress.applied);
  const { after } = progress;
  return writes.filter((w) => !(after !== undefined && w.key <= after) && !applied.has(writeId(w.key)));
}

/**
 * How far the writes got once a chunk of `remainingWrites` was tried, `made` the ones of it that
 * are in: all of it moves `after` to its end, since the chunks follow the writes' order; otherwise
 * the ones in are named. Names of writes `after` has passed are dropped.
 */
export function progressAfter(
  writes: ReadonlyArray<BatchWrite>,
  progress: BatchProgress,
  chunk: ReadonlyArray<BatchWrite>,
  made: ReadonlyArray<BatchWrite>,
): BatchProgress {
  const whole = made.length === chunk.length && chunk.length > 0;
  const after = whole ? chunk[chunk.length - 1]!.key : progress.after;
  const ids = new Set([...progress.applied, ...(whole ? [] : made.map((w) => writeId(w.key)))]);
  const ahead = new Set(
    writes.filter((w) => after === undefined || w.key > after).map((w) => writeId(w.key)),
  );
  return { ...(after !== undefined ? { after } : {}), applied: [...ids].filter((id) => ahead.has(id)) };
}

export function chunks<T>(items: ReadonlyArray<T>, size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * The writes of a run in the chunks it makes them in, one after another. The marks (`late`) have
 * chunks of their own, tried only once every other write is in: a read adds a marked day up again
 * over its mark, and would leave out a line whose write failed beside the mark.
 */
export function batchChunks(writes: ReadonlyArray<BatchWrite>, size: number): BatchWrite[][] {
  const marks = writes.findIndex((w) => w.kind === 'late');
  return marks < 0
    ? chunks(writes, size)
    : [...chunks(writes.slice(0, marks), size), ...chunks(writes.slice(marks), size)];
}

// ---------------------------------------------------------------------------
// Batches (pure)
// ---------------------------------------------------------------------------

/** A payload's events with the telemetry lines they hold (what `traceListItems` and `addLines` read). */
export function loggedEvents(payload: LogsPayload): LoggedEvent[] {
  return payload.logEvents.flatMap((e) => {
    const event = parseLogMessage(e.message);
    return event ? [{ id: e.id, timestamp: e.timestamp, event }] : [];
  });
}

/** The ledger's id of a payload delivered straight to the worker: its log stream and first and last events. */
export function payloadBatchId(payload: LogsPayload): string {
  const first = payload.logEvents[0]?.id ?? '';
  const last = payload.logEvents[payload.logEvents.length - 1]?.id ?? '';
  return `cwl/${createHash('sha256').update(`${payload.logGroup}\n${payload.logStream}\n${first}\n${last}`).digest('base64url').slice(0, 22)}`;
}

/** A buffer's key in the telemetry bucket, from its event (EventBridge's S3 keys are URL-encoded); undefined for any other. */
export function bufferKey(key: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(key.replace(/\+/g, ' '));
  } catch {
    return undefined;
  }
  return decoded.startsWith(TELEMETRY_BATCH_PREFIX) && !decoded.includes('..') ? decoded : undefined;
}

// ---------------------------------------------------------------------------
// The processor
// ---------------------------------------------------------------------------

/** Writes a chunk makes at once, and between which the ledger records progress. */
export const CHUNK = 100;
/**
 * How long a run's hold on its batch lasts unless renewed, which it is every `HEARTBEAT_MS` while
 * the run lives: a run that died (out of memory, killed at its timeout) frees its batch within
 * this, before Lambda's first retry of it (about a minute on).
 */
export const LEASE_MS = 30_000;
export const HEARTBEAT_MS = 10_000;
/** How often a run that finds its batch held asks again, for up to `LEASE_MS`. */
export const POLL_MS = 5_000;
/** A run stops starting chunks with less time left than this, and its retry goes on. */
export const MIN_REMAINING_MS = 60_000;

export class TelemetryBatchError extends Data.TaggedError('TelemetryBatchError')<{
  readonly batch: string;
  readonly message: string;
}> {}

/** What a run needs of its invocation. */
export interface RunContext {
  remainingMs(): number;
}

export interface BatchSummary {
  /** Telemetry lines and edge records counted. */
  readonly events: number;
  /** Rows, groups and definitions written by this run (not those an earlier run of the batch wrote). */
  readonly writes: number;
  readonly traces: number;
  readonly newGroups: number;
  /**
   * It was done already (delivered again), held by a run that's alive (which owns it, and whose
   * invocation Lambda retries if it fails), not a buffer of the bucket, or expired.
   */
  readonly skipped?: 'done' | 'held' | 'not-a-buffer' | 'gone';
}

const SKIPPED = (skipped: BatchSummary['skipped']): BatchSummary => ({
  events: 0,
  writes: 0,
  traces: 0,
  newGroups: 0,
  skipped,
});

/** Whether the platform serves a stage (it hasn't been destroyed): the hosts the router's access log counts. */
const servedStages = (stageRepo: Stages['Service']) =>
  Effect.map(stageRepo.listAll, (stages) => {
    const served = new Set(
      stages.filter((s) => s.status !== 'destroyed').map((s) => names.base(s.app, s.stage)),
    );
    return (app: string, stage: string) => served.has(names.base(app, stage));
  });

export class TelemetryProcessor extends Context.Service<
  TelemetryProcessor,
  {
    /** A buffer Firehose wrote, as the telemetry bucket's event names it. */
    buffer(
      ref: { readonly bucket: string; readonly key: string },
      run: RunContext,
    ): Effect.Effect<BatchSummary, TelemetryBatchError | AwsError>;
    /** A payload a subscription delivered to the worker itself. */
    payload(
      payload: LogsPayload,
      run: RunContext,
    ): Effect.Effect<BatchSummary, TelemetryBatchError | AwsError>;
  }
>()('@ericminassian/platform-control-plane/TelemetryProcessor') {
  static readonly layer: Layer.Layer<
    TelemetryProcessor,
    never,
    Aws | Settings | Stages | DeclaredAnalytics | TelemetryWriter | BatchLedger
  > = Layer.effect(
    TelemetryProcessor,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const settings = yield* Settings;
      const stageRepo = yield* Stages;
      const declared = yield* DeclaredAnalytics;
      const writer = yield* TelemetryWriter;
      const ledger = yield* BatchLedger;
      const platform: PlatformConfig = settings.platform;

      /** Every payload's lines in one aggregation, and the trace list rows of their root lines. */
      const aggregateBatch = Effect.fnUntraced(function* (payloads: Iterable<LogsPayload>) {
        const acc: Accumulator = accumulator();
        const roots = new Map<string, TraceListItem>();
        let serves: ((app: string, stage: string) => boolean) | undefined;
        for (const payload of payloads) {
          // The router's access log has a subscription of its own (foundation/src/deploy.ts).
          if (payload.logGroup === platformNames.edgeLogGroup) {
            serves ??= yield* servedStages(stageRepo);
            addEdgeLines(
              acc,
              payload.logEvents.map((e) => e.message),
              platform,
              serves,
            );
            continue;
          }
          // Browser, web and worker groups alike: server `track` and `exposure` lines are checked too.
          const logged = loggedEvents(payload);
          const events: TelemetryEvent[] = logged.map((l) => l.event);
          addLines(acc, events, yield* declared.lookup(events));
          for (const item of traceListItems(payload.logGroup, logged, platform))
            roots.set(`${item.pk}\u0000${item.sk}`, item);
        }
        return { aggregation: accumulated(acc), roots: [...roots.values()] };
      });

      /** Makes one write; true for an error group to alert on. */
      const write = (w: BatchWrite): Effect.Effect<boolean, AwsError> => {
        switch (w.kind) {
          case 'rollup':
            return Effect.as(writer.rollup(w.update), false);
          case 'group':
            return writer.group(w.group);
          case 'definition':
            return Effect.as(writer.definition(w.definition), false);
          case 'late':
            return Effect.as(writer.late(w.day), false);
          default:
            return absurd(w);
        }
      };

      /**
       * Processes batch `id`, whose payloads `load` reads. The ledger is claimed before anything is
       * read; from then on a failure records how far the writes got and lets the batch go.
       */
      /**
       * Claims batch `id`, waiting out another run's hold: a dead run's lapses within `LEASE_MS` of
       * its last renewal, so a hold still there after that long is a live run's, renewed meanwhile.
       */
      const claimBatch = Effect.fnUntraced(function* (id: string, owner: string, run: RunContext) {
        const until = Effect.map(Clock.currentTimeMillis, (now) => now + LEASE_MS);
        const giveUp = (yield* Clock.currentTimeMillis) + LEASE_MS + POLL_MS;
        for (;;) {
          const claim = yield* ledger.claim(id, owner, yield* until);
          if (claim.status !== 'busy' || (yield* Clock.currentTimeMillis) >= giveUp) return claim;
          if (run.remainingMs() < MIN_REMAINING_MS + POLL_MS)
            return yield* new TelemetryBatchError({
              batch: id,
              message: 'held by another run, with no time left to wait for it; its retry asks again',
            });
          yield* Effect.sleep(POLL_MS);
        }
      });

      const process = Effect.fnUntraced(function* (
        id: string,
        load: Effect.Effect<Iterable<LogsPayload> | undefined, TelemetryBatchError | AwsError>,
        run: RunContext,
      ) {
        const owner = randomUUID();
        const claim = yield* claimBatch(id, owner, run);
        if (claim.status === 'done') return SKIPPED('done');
        if (claim.status === 'busy') {
          yield* Effect.logInfo('a live run holds this batch: left to it').pipe(
            Effect.annotateLogs({ batch: id }),
          );
          return SKIPPED('held');
        }
        let progress = claim.progress;
        // Set once the hold is lost (renewals stalled past `LEASE_MS`): no write is started after.
        let lost = false;
        const heartbeat = yield* Effect.forkChild(
          Effect.forever(
            Effect.sleep(HEARTBEAT_MS).pipe(
              Effect.andThen(Effect.map(Clock.currentTimeMillis, (now) => now + LEASE_MS)),
              Effect.flatMap((until) => ledger.renew(id, owner, until)),
              Effect.tap((held) => Effect.sync(() => void (lost ||= !held))),
              Effect.catchTag('AwsError', (e) =>
                Effect.logWarning('a batch’s hold was not renewed').pipe(
                  Effect.annotateLogs({ batch: id, code: e.code }),
                ),
              ),
            ),
          ),
        );

        const work = Effect.gen(function* () {
          const payloads = yield* load;
          if (!payloads) return SKIPPED('gone');
          const { aggregation, roots } = yield* aggregateBatch(payloads);
          const writes = batchWrites(aggregation, yield* Clock.currentTimeMillis);
          const todo = batchChunks(remainingWrites(writes, progress), CHUNK);
          let written = 0;
          const fresh: ErrorGroupUpdate[] = [];
          for (const [i, chunk] of todo.entries()) {
            if (lost)
              return yield* new TelemetryBatchError({
                batch: id,
                message: 'the batch’s hold lapsed and another run may have it; its retry goes on',
              });
            if (run.remainingMs() < MIN_REMAINING_MS)
              return yield* new TelemetryBatchError({
                batch: id,
                message: `out of time with ${todo.length - i} of ${todo.length} chunks to write; its retry goes on`,
              });
            const results = yield* Effect.forEach(chunk, (w) => Effect.exit(write(w)), { concurrency: 16 });
            const made = chunk.filter((_, j) => Exit.isSuccess(results[j]!));
            written += made.length;
            progress = progressAfter(writes, progress, chunk, made);
            // A group this chunk found new is new only to this run: it's alerted on even if a later
            // write fails, as the retry won't find it new.
            const newGroups = chunk.flatMap((w, j) => {
              const r = results[j]!;
              return w.kind === 'group' && Exit.isSuccess(r) && r.value ? [w.group] : [];
            });
            fresh.push(...newGroups);
            yield* Effect.forEach(newGroups, (g) => writer.alert(g), { concurrency: 4, discard: true });
            const failure = results.find(Exit.isFailure);
            if (failure) return yield* Effect.failCause(failure.cause);
            if (i < todo.length - 1) {
              const held = yield* ledger.progress(
                id,
                owner,
                progress,
                (yield* Clock.currentTimeMillis) + LEASE_MS,
              );
              if (!held)
                return yield* new TelemetryBatchError({
                  batch: id,
                  message: 'the batch was taken over after this run’s hold on it ran out',
                });
            }
          }
          // After the rollups, which never wait on them; it can't fail (a gap is recorded instead).
          yield* writer.list(roots);
          if (fresh.length)
            yield* Effect.logInfo('new error groups').pipe(
              Effect.annotateLogs({ count: fresh.length, batch: id }),
            );
          return {
            events: aggregation.events,
            writes: written,
            traces: roots.length,
            newGroups: fresh.length,
          };
        });

        const summary = yield* work.pipe(
          Effect.ensuring(Fiber.interrupt(heartbeat)),
          Effect.onError((cause) =>
            ledger.release(id, owner, progress).pipe(
              // Logged with both causes: why the release failed, and why the batch did.
              Effect.catchCause((c) =>
                Effect.logError(
                  'a failed batch’s progress was not recorded: its retry writes those rows again',
                  c,
                  cause,
                ).pipe(Effect.annotateLogs({ batch: id })),
              ),
            ),
          ),
        );
        // Everything is written: a mark that fails is logged rather than failing the run, whose retry
        // would write it all again.
        const marked = yield* ledger
          .finish(id, owner)
          .pipe(
            Effect.catchTag('AwsError', (e) =>
              Effect.as(
                Effect.logError('a batch was not marked done').pipe(
                  Effect.annotateLogs({ batch: id, code: e.code }),
                ),
                true,
              ),
            ),
          );
        if (!marked)
          yield* Effect.logError(
            'a batch was taken over while this run wrote it: its rows may count twice',
          ).pipe(Effect.annotateLogs({ batch: id }));
        return summary;
      });

      const buffer = Effect.fn('TelemetryProcessor.buffer')(function* (
        ref: { readonly bucket: string; readonly key: string },
        run: RunContext,
      ) {
        const { accountId, region } = yield* settings.runtime;
        const key = bufferKey(ref.key);
        if (ref.bucket !== platformNames.telemetryBucket(accountId, region) || !key) {
          yield* Effect.logWarning('not a telemetry buffer').pipe(
            Effect.annotateLogs({ bucket: ref.bucket, key: ref.key }),
          );
          return SKIPPED('not-a-buffer');
        }
        const load = aws.s3
          .send((m) => new m.GetObjectCommand({ Bucket: ref.bucket, Key: key }))
          .pipe(
            Effect.flatMap((res) =>
              tryAws(async () => (res.Body ? await res.Body.transformToByteArray() : new Uint8Array())),
            ),
            // Expired (`TELEMETRY_BATCH_RETENTION_DAYS`): a dead letter redriven too late.
            Effect.catchIf(AwsError.is('NoSuchKey'), () =>
              Effect.as(
                Effect.logWarning('telemetry buffer is gone').pipe(Effect.annotateLogs({ key })),
                undefined,
              ),
            ),
            Effect.flatMap((body) =>
              body === undefined
                ? Effect.undefined
                : Effect.try({
                    try: () => deliveredPayloads(body),
                    catch: (e) =>
                      new TelemetryBatchError({
                        batch: key,
                        message: `the buffer doesn't decompress: ${String(e)}`,
                      }),
                  }),
            ),
          );
        return yield* process(key, load, run);
      });

      const payload = Effect.fn('TelemetryProcessor.payload')(function* (p: LogsPayload, run: RunContext) {
        return yield* process(payloadBatchId(p), Effect.succeed([p]), run);
      });

      return TelemetryProcessor.of({ buffer, payload });
    }),
  );
}
