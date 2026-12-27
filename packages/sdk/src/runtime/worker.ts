/**
 * Worker (Lambda Event Function) runtime. An app's `src/worker.ts` exports
 * `defineWorker({ app, layer, queues, events, crons })` (`../worker.ts`);
 * `plat build` generates `export const handler = createWorkerHandler(def)`.
 *
 * One bundle per stage handles every queue, event subscription, cron and
 * direct invocation; the handler decodes what Lambda delivers and dispatches
 * on it. It runs in the worker's function, and in each function of a handler
 * that sets its own memory, timeout or concurrency, which only that
 * handler's jobs reach.
 *
 * Queue messages, events and cron firings are all jobs (core `jobs.ts`): a run
 * that fails is delivered again after a backoff until its handler's
 * `maxAttempts`, then dead-lettered, and the invocation itself succeeds so
 * Lambda doesn't retry it too. A payload that doesn't decode, or a handler
 * that fails with `PermanentFailure`, is dead-lettered at once. A run stops
 * shortly before Lambda's own timeout, so its finalizers run and its `job`
 * line is written, and is retried like any failure. Lambda's own retries are
 * left for crashes. Each job is auto-instrumented (`job`/`err` telemetry,
 * trace propagation from the producer).
 *
 * CONTRACT: used by the CLI build. Keep stable.
 */

import { gunzipSync } from 'node:zlib';
import {
  type AppConfig,
  CronFiring,
  DEFAULT_ATTEMPTS,
  EventBridgeEvent,
  type HandlerKind,
  InvokePayload,
  JobPayload,
  newId,
  toJob,
} from '@ericminassian/platform-core';
import {
  Cause,
  Clock,
  type Config,
  Duration,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Option,
  Predicate,
  Schema,
} from 'effect';
import { observability } from '../observability.ts';
import { decodePayload } from '../payload.ts';
import { infrastructure } from '../platform.ts';
import type { AnyPayload, CronName, EventDetail, EventType, QueueBody, QueueName } from '../register.ts';
import { Bindings } from './bindings.ts';
import { newContext, RequestContext, type RootContext, startRoot } from './context.ts';
import { JobDelivery, type Next, retryAt } from './jobs.ts';
import { Payloads, payloadsLayer, withPayloads } from './payloads.ts';
import {
  emit,
  emitError,
  endRoot,
  installConsoleCapture,
  jobPayload,
  jobSaid,
  TelemetryLive,
  TelemetrySink,
  toError,
} from './telemetry.ts';
import { installFetchInstrumentation, rootSpan } from './tracer.ts';

export interface JobContext {
  /** Trace id propagated from whoever enqueued/published/invoked this job. */
  trace: string;
  attempt: number;
  /** Remaining Lambda time in ms. */
  remainingMs(): number;
}

export interface QueueMessage<T = unknown> {
  id: string;
  body: T;
  attempt: number;
  sentAt: Date;
}

export interface PlatformEvent<T = unknown> {
  id: string;
  type: string;
  detail: T;
  time: Date;
}

/** A CloudWatch Logs subscription's payload, decoded (system use: the telemetry processor). */
export const LogsBatch = Schema.Struct({
  messageType: Schema.optionalKey(Schema.String),
  logGroup: Schema.String,
  logStream: Schema.String,
  logEvents: Schema.Array(
    Schema.Struct({ id: Schema.String, timestamp: Schema.Finite, message: Schema.String }),
  ),
});
export type LogsBatch = typeof LogsBatch.Type;

/**
 * Fails a job for good: it goes to the stage's dead-letter queue at once, with
 * `message`, instead of using up its retries. For input no retry will fix.
 */
export class PermanentFailure extends Schema.TaggedError<
  PermanentFailure,
  { readonly brand: unique symbol }
>()('PermanentFailure', { message: Schema.String }) {}

/** A delivery the worker can't read: not a job, an event, an invoke or a logs batch. */
class UnrecognizedEvent extends Schema.TaggedError<UnrecognizedEvent, { readonly brand: unique symbol }>()(
  'UnrecognizedEvent',
  {
    message: Schema.String,
  },
) {}

/** A run that would have outlived its function's timeout: stopped, so its finalizers and line still run. */
export class JobTimedOut extends Schema.TaggedError<JobTimedOut, { readonly brand: unique symbol }>()(
  'JobTimedOut',
  { message: Schema.String },
) {}

/** The dispatch table `createWorkerHandler` runs: one promise-returning handler per job. */
export interface JobHandlers {
  queues?: Record<string, (message: QueueMessage<AnyPayload>, ctx: JobContext) => unknown>;
  events?: Record<string, (event: PlatformEvent<AnyPayload>, ctx: JobContext) => unknown>;
  crons?: Record<string, (ctx: JobContext) => unknown>;
  /** Direct invocations by name, e.g. the control plane's `deploy`. Return value is the invoke result. */
  invoke?: Record<string, (payload: AnyPayload, ctx: JobContext) => unknown>;
  /** CloudWatch Logs subscription deliveries (system use). */
  logs?: (batch: LogsBatch, ctx: JobContext) => unknown;
}

type QueueHandlers<Out> = {
  [K in QueueName]: (message: QueueMessage<QueueBody<K>>, ctx: JobContext) => Out;
};
type EventHandlers<Out> = {
  [K in EventType]: (event: PlatformEvent<EventDetail<K>>, ctx: JobContext) => Out;
};
type CronHandlers<Out> = { [K in CronName]: (ctx: JobContext) => Out };

/**
 * Unregistered (names are `string`): an optional map. Registered: required
 * when the config declares any, and not allowed when it declares none.
 */
type Section<Key extends string, Name extends string, Handlers> = string extends Name
  ? { [P in Key]?: Handlers }
  : [Name] extends [never]
    ? { [P in Key]?: never }
    : { [P in Key]: Handlers };

/** Queue, event and cron handlers returning `Out`, checked against the registered config. */
export type AppWorkerHandlers<Out> = Section<'queues', QueueName, QueueHandlers<Out>> &
  Section<'events', EventType, EventHandlers<Out>> &
  Section<'crons', CronName, CronHandlers<Out>>;

/** A worker's handlers as Effects: what `defineWorker` keeps, and what the dispatch runs. */
export interface EffectHandlers<R> {
  readonly queues?: Readonly<Record<string, (message: QueueMessage<AnyPayload>, ctx: JobContext) => Job<R>>>;
  readonly events?: Readonly<Record<string, (event: PlatformEvent<AnyPayload>, ctx: JobContext) => Job<R>>>;
  readonly crons?: Readonly<Record<string, (ctx: JobContext) => Job<R>>>;
  readonly invoke?: Readonly<Record<string, (payload: AnyPayload, ctx: JobContext) => Job<R>>>;
  readonly logs?: (batch: LogsBatch, ctx: JobContext) => Job<R>;
}

export type Job<R> = Effect.Effect<unknown, unknown, R>;

export const WorkerId: unique symbol = Symbol.for('@ericminassian/platform/Worker');

/** What `defineWorker` returns beside the `JobHandlers` shape: how the worker runs its jobs. */
export interface WorkerSpec<R, E> {
  readonly layer: Layer.Layer<R, E>;
  readonly handlers: EffectHandlers<R>;
  readonly app: AppConfig | undefined;
  /** Shared by the worker's layer and the stage's infrastructure, so each is built once. */
  readonly memoMap: Layer.MemoMap;
}

export const isWorker = (u: unknown): u is { readonly [WorkerId]: WorkerSpec<unknown, unknown> } =>
  Predicate.hasProperty(u, WorkerId);

interface LambdaContextLike {
  getRemainingTimeInMillis?: () => number;
  awsRequestId?: string;
}

// ---------------------------------------------------------------- what Lambda delivers

/** A queue's SQS batch: only from a queue created before 0.4.0, while it drains. */
const SqsRecord = Schema.Struct({
  messageId: Schema.String,
  body: Schema.String,
  eventSource: Schema.Literal('aws:sqs'),
  eventSourceARN: Schema.String,
  attributes: Schema.optionalKey(
    Schema.Struct({
      ApproximateReceiveCount: Schema.optionalKey(Schema.String),
      SentTimestamp: Schema.optionalKey(Schema.String),
    }),
  ),
  messageAttributes: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Struct({ stringValue: Schema.optionalKey(Schema.String) })),
  ),
});
type SqsRecord = typeof SqsRecord.Type;
const SqsBatch = Schema.Struct({ Records: Schema.NonEmptyArray(SqsRecord) });

/** A CloudWatch Logs subscription delivery: the batch, gzipped and base64-encoded. */
const LogsDelivery = Schema.Struct({ awslogs: Schema.Struct({ data: Schema.String }) });

/** Everything a worker function can receive. */
const WorkerEvent = Schema.Union([
  InvokePayload,
  JobPayload,
  CronFiring,
  EventBridgeEvent,
  LogsDelivery,
  SqsBatch,
]);
const decodeWorkerEvent = Schema.decodeUnknownEffect(WorkerEvent);
const decodeLogsBatch = Schema.decodeUnknownEffect(Schema.fromJsonString(LogsBatch));

// ---------------------------------------------------------------- running jobs

/** Stops a run this long before Lambda would, so it can still schedule its retry and write its line. */
const DEADLINE_MARGIN = Duration.millis(1_500);

const remainingOf = (lambdaCtx: LambdaContextLike | undefined) => () =>
  lambdaCtx?.getRemainingTimeInMillis?.() ?? Number.POSITIVE_INFINITY;

/** `run`, stopped with `JobTimedOut` short of the function's own timeout. */
const withDeadline = <A, E, R>(run: Effect.Effect<A, E, R>, remainingMs: () => number) => {
  const remaining = remainingMs();
  if (!Number.isFinite(remaining)) return run;
  const duration = Duration.millis(Math.max(0, remaining - Duration.toMillis(DEADLINE_MARGIN)));
  return Effect.timeoutOrElse(run, {
    duration,
    orElse: () =>
      Effect.fail(
        new JobTimedOut({
          message: `stopped after ${Duration.format(duration)}, ${Duration.format(DEADLINE_MARGIN)} short of the function's timeout`,
        }),
      ),
  });
};

/** The failure behind a failed run, for its `err` line and dead letter. */
function failureOf(cause: Cause.Cause<unknown>): { error: Error; permanent: boolean } {
  const permanent = cause.reasons.some(
    (r) => Cause.isFailReason(r) && Predicate.isTagged(r.error, 'PermanentFailure'),
  );
  return { error: Cause.prettyErrors(cause)[0] ?? toError(Cause.squash(cause)), permanent };
}

const ms = (start: bigint, end: bigint) => Math.round(Number(end - start) / 100_000) / 10;

type Kind = HandlerKind | 'invoke';

/** How a run ended, for `runJob` and the dispatch. */
export type JobRun =
  | { readonly status: 'ok'; readonly value: unknown }
  | { readonly status: 'error'; readonly error: unknown; readonly next?: Next };

/** One run of a handler. */
interface Run<R> {
  readonly kind: Kind;
  readonly name: string;
  readonly trace: string | undefined;
  readonly attempt: number;
  /** What it was given, for its `job` line (`givenTo`). */
  readonly given: ReturnType<typeof jobPayload>;
  readonly run: (ctx: JobContext) => Job<R>;
}

/**
 * What a handler's run is given, as its `job` line says it, unless its config keeps payloads out of
 * the log. Read before it runs: without a schema a handler gets this very value, and may change it.
 */
const givenTo = (kind: Kind, name: string, payload: unknown) =>
  Effect.map(JobDelivery, (delivery) => (delivery.logsPayload(kind, name) ? jobPayload(payload) : {}));

/**
 * Runs one job as the root of its trace, with its telemetry. `onFailure`
 * decides what happens after a failed run (`next` on the `job` line); when it
 * fails itself (a defect), the job line says so and the defect is the
 * invocation's, so Lambda retries it.
 */
const runRoot = <R, R2 = never>(
  { kind, name, trace, attempt, given, run }: Run<R>,
  remainingMs: () => number,
  onFailure?: (error: Error, permanent: boolean) => Effect.Effect<Next, never, R2>,
): Effect.Effect<JobRun, never, R | R2> =>
  Effect.gen(function* () {
    const sink = yield* TelemetrySink;
    const clock = yield* Clock.Clock;
    const t0 = clock.currentTimeNanosUnsafe();
    const ctx = startRoot(sink, t0, trace);
    ctx.job = `${kind}:${name}`;
    const jobCtx: JobContext = { trace: ctx.trace, attempt, remainingMs };
    const exit = yield* Effect.suspend(() => withDeadline(run(jobCtx), remainingMs)).pipe(
      Effect.provideService(RequestContext, ctx),
      Effect.withParentSpan(rootSpan(ctx)),
      Effect.exit,
    );
    const ended = () => {
      const now = clock.currentTimeNanosUnsafe();
      return { ts: Number(now / 1_000_000n), dur: ms(t0, now) };
    };
    const line = { kind, name, attempt, ...given };
    if (Exit.isSuccess(exit)) {
      endRoot(ctx, 'job', { ...line, status: 'ok', ...ended(), ...jobSaid(ctx) });
      return { status: 'ok', value: exit.value } as const;
    }
    const { error, permanent } = failureOf(exit.cause);
    emitError(sink, ctx, error, 'job', { job: ctx.job, ts: clock.currentTimeMillisUnsafe() });
    const failed = { ...line, status: 'error' as const, ...jobSaid(ctx, error) };
    if (!onFailure) {
      endRoot(ctx, 'job', { ...failed, ...ended() });
      return { status: 'error', error } as const;
    }
    const next = yield* Effect.exit(
      onFailure(error, permanent).pipe(Effect.provideService(RequestContext, ctx)),
    );
    if (Exit.isFailure(next)) {
      endRoot(ctx, 'job', { ...failed, ...ended() });
      return yield* Effect.failCause(next.cause).pipe(Effect.orDie);
    }
    endRoot(ctx, 'job', { ...failed, ...ended(), next: next.value });
    return { status: 'error', error, next: next.value } as const;
  });

/** The attempts a handler gets: as `app` declares them when given, else as the stage's bindings say. */
const attemptsFor = (app: AppConfig | undefined, kind: HandlerKind, name: string) =>
  Effect.map(JobDelivery, (delivery) => {
    const declared =
      kind === 'queue'
        ? app?.queues?.[name]?.maxAttempts
        : kind === 'event'
          ? Array.isArray(app?.events)
            ? undefined
            : (app?.events as Record<string, { maxAttempts?: number }> | undefined)?.[name]?.maxAttempts
          : (() => {
              const cron = app?.crons?.[name];
              return typeof cron === 'object' ? cron.maxAttempts : undefined;
            })();
    return declared ?? (app ? DEFAULT_ATTEMPTS[kind] : delivery.attemptsFor(kind, name));
  });

/**
 * What a worker does with a job whose run failed: deliver the next attempt
 * after a backoff, or, after its last (or a permanent failure), put it in the
 * dead-letter queue.
 */
const afterFailure = (app: AppConfig | undefined, job: JobPayload, error: unknown, permanent: boolean) =>
  Effect.gen(function* () {
    const delivery = yield* JobDelivery;
    if (!permanent && job.attempt < (yield* attemptsFor(app, job.kind, job.name))) {
      yield* delivery.deliver(
        { ...job, attempt: job.attempt + 1 },
        retryAt(job, yield* Clock.currentTimeMillis),
      );
      return 'retry' as const;
    }
    yield* delivery.deadLetter(job, error);
    return 'dead' as const;
  });

/** The handler `job` runs, with its payload decoded; `undefined` when the worker has none. */
function handlerFor<R>(
  handlers: EffectHandlers<R>,
  job: JobPayload,
): ((ctx: JobContext) => Job<R>) | undefined {
  const payload = (
    schemaOf: (p: { queue(n: string): unknown; event(t: string): unknown }) => unknown,
    value: unknown,
    what: string,
  ) =>
    Effect.flatMap(Payloads, (payloads) =>
      decodePayload(schemaOf(payloads) as Parameters<typeof decodePayload>[0], value).pipe(
        // No retry will make it decode: it goes to the dead-letter queue now, saying why.
        Effect.mapError(
          (e) => new PermanentFailure({ message: `${what} doesn't match its schema: ${e.message}` }),
        ),
      ),
    );
  if (job.kind === 'queue') {
    const handler = handlers.queues?.[job.name];
    return (
      handler &&
      ((ctx) =>
        Effect.flatMap(
          payload((p) => p.queue(job.name), job.body, `queue "${job.name}": the body`),
          (body) => handler({ id: job.id, body, attempt: job.attempt, sentAt: new Date(job.sentAt) }, ctx),
        ))
    );
  }
  if (job.kind === 'event') {
    const handler = handlers.events?.[job.name];
    return (
      handler &&
      ((ctx) =>
        Effect.flatMap(
          payload((p) => p.event(job.name), job.detail, `event "${job.name}": the detail`),
          (detail) => handler({ id: job.id, type: job.name, detail, time: new Date(job.sentAt) }, ctx),
        ))
    );
  }
  const handler = handlers.crons?.[job.name];
  return handler && ((ctx) => handler(ctx));
}

/** Runs a queue, event or cron job; a failed run is retried later or dead-lettered, never rethrown. */
export const runJobPayload = <R>(
  handlers: EffectHandlers<R>,
  app: AppConfig | undefined,
  job: JobPayload,
  remainingMs: () => number = () => Number.POSITIVE_INFINITY,
): Effect.Effect<JobRun, never, R | JobDelivery> =>
  Effect.gen(function* () {
    const run = handlerFor(handlers, job);
    if (!run) {
      // A handler removed while jobs for it were waiting (a retry, a delayed send): keep the job.
      const error = new Error(`the worker has no ${job.kind} handler "${job.name}"`);
      error.name = 'NoHandler';
      const sink = yield* TelemetrySink;
      emitError(sink, undefined, error, 'job', { job: `${job.kind}:${job.name}` });
      yield* (yield* JobDelivery).deadLetter(job, error);
      return { status: 'error', error, next: 'dead' } as const;
    }
    const { kind, name, trace, attempt } = job;
    const given = yield* givenTo(kind, name, kind === 'queue' ? job.body : job.detail);
    return yield* runRoot({ kind, name, trace, attempt, given, run }, remainingMs, (error, permanent) =>
      afterFailure(app, job, error, permanent),
    );
  }).pipe(withPayloads(app));

/** Runs an `invoke` handler: its result, or its failure. */
export const runInvoke = <R>(
  handlers: EffectHandlers<R>,
  { name, payload, trace }: InvokePayload,
  given: ReturnType<typeof jobPayload> = jobPayload(payload),
  remainingMs: () => number = () => Number.POSITIVE_INFINITY,
): Effect.Effect<JobRun, never, R> => {
  const handler = handlers.invoke?.[name];
  if (!handler) return Effect.die(new Error(`no invoke handler "${name}"`));
  return runRoot(
    { kind: 'invoke', name, trace, attempt: 1, given, run: (ctx) => handler(payload, ctx) },
    remainingMs,
  );
};

/** The dispatch of one invocation: what Lambda delivered, decoded and run. */
export const dispatch = <R>(
  handlers: EffectHandlers<R>,
  app: AppConfig | undefined,
  input: unknown,
  lambdaCtx: LambdaContextLike | undefined,
): Effect.Effect<unknown, unknown, R | JobDelivery | Bindings> =>
  withPayloads(app)(
    Effect.gen(function* () {
      const remainingMs = remainingOf(lambdaCtx);
      const event = yield* decodeWorkerEvent(input).pipe(
        Effect.mapError(() => new UnrecognizedEvent({ message: 'Unrecognized worker event' })),
      );
      if ('Records' in event) return yield* drainLegacySqs(handlers, event.Records, remainingMs);
      if ('awslogs' in event) return yield* deliverLogs(handlers, event.awslogs.data, remainingMs);
      if ('__platform' in event && event.__platform === 'invoke') {
        const given = yield* givenTo('invoke', event.name, event.payload);
        const r = yield* runInvoke(handlers, event, given, remainingMs);
        // A direct invoke's caller gets the error, and an async one's goes to Lambda's retries and
        // then the dead-letter queue (the on-failure destination).
        if (r.status === 'error') return yield* Effect.fail(r.error);
        return r.value;
      }
      // A queue message, an event from EventBridge, a cron firing from Scheduler, or a retry.
      const now = yield* Clock.currentTimeMillis;
      const job = toJob(event, lambdaCtx?.awsRequestId ?? newId('j'), now);
      if (!job) return yield* new UnrecognizedEvent({ message: 'Unrecognized worker event' });
      yield* runJobPayload(handlers, app, job, remainingMs);
      return undefined;
    }),
  );

/** A CloudWatch Logs subscription delivery: no job line; its spans are written as they end. */
const deliverLogs = <R>(handlers: EffectHandlers<R>, data: string, remainingMs: () => number) =>
  Effect.gen(function* () {
    const batch = yield* decodeLogsBatch(gunzipSync(Buffer.from(data, 'base64')).toString('utf8')).pipe(
      Effect.orDie,
    );
    if (batch.messageType === 'CONTROL_MESSAGE') return undefined;
    if (!handlers.logs) {
      yield* Effect.logWarning('worker received a CloudWatch Logs batch but defines no `logs` handler');
      return undefined;
    }
    const sink = yield* TelemetrySink;
    const ctx: RootContext = newContext(sink, (yield* Clock.Clock).currentTimeNanosUnsafe());
    const logs = handlers.logs;
    return yield* Effect.suspend(() => logs(batch, { trace: ctx.trace, attempt: 1, remainingMs })).pipe(
      Effect.provideService(RequestContext, ctx),
      Effect.withParentSpan(rootSpan(ctx)),
    );
  });

/**
 * A pre-0.4.0 queue still draining: the engine keeps its event source mapping
 * until it's empty. Its name is `<app>--<stage>--<queue>`. Failures go back to
 * SQS (partial batch response), whose redrive policy moves them to the old
 * dead-letter queue; the next deploy moves those into the stage's.
 */
const drainLegacySqs = <R>(
  handlers: EffectHandlers<R>,
  records: ReadonlyArray<SqsRecord>,
  remainingMs: () => number,
) =>
  Effect.gen(function* () {
    const b = yield* Bindings;
    const sink = yield* TelemetrySink;
    const prefix = `${b.app}--${b.stage}--`;
    const failures: Array<{ itemIdentifier: string }> = [];
    for (const record of records) {
      const queueName = record.eventSourceARN.slice(record.eventSourceARN.lastIndexOf(':') + 1);
      const name = queueName.startsWith(prefix) ? queueName.slice(prefix.length) : undefined;
      const handler = name ? handlers.queues?.[name] : undefined;
      if (!name || !handler) {
        emitError(sink, undefined, new Error(`no queue handler for ${record.eventSourceARN}`), 'job');
        failures.push({ itemIdentifier: record.messageId });
        continue;
      }
      const attempt = Number(record.attributes?.ApproximateReceiveCount ?? '1');
      const trace = record.messageAttributes?.trace?.stringValue;
      const sentAt = new Date(Number(record.attributes?.SentTimestamp ?? (yield* Clock.currentTimeMillis)));
      const body = Option.getOrElse(
        Schema.decodeOption(Schema.fromJsonString(Schema.Unknown))(record.body),
        () => record.body,
      );
      const run = (ctx: JobContext) =>
        Effect.flatMap(Payloads, (payloads) =>
          decodePayload(payloads.queue(name), body).pipe(
            Effect.mapError(
              (e) =>
                new PermanentFailure({
                  message: `queue "${name}": the body doesn't match its schema: ${e.message}`,
                }),
            ),
            Effect.flatMap((decoded) =>
              handler({ id: record.messageId, body: decoded, attempt, sentAt }, ctx),
            ),
          ),
        );
      const given = yield* givenTo('queue', name, body);
      const r = yield* runRoot({ kind: 'queue', name, trace, attempt, given, run }, remainingMs);
      if (r.status === 'error') failures.push({ itemIdentifier: record.messageId });
    }
    return { batchItemFailures: failures };
  });

// ---------------------------------------------------------------- the Lambda handler

/** A plain `JobHandlers` table as Effect handlers. */
function fromPromises(def: JobHandlers): EffectHandlers<never> {
  const wrap =
    <Args extends unknown[]>(f: (...args: Args) => unknown) =>
    (...args: Args) =>
      // A handler that rejects fails its run with what it rejected with.
      Effect.promise(async () => f(...args));
  const each = <F extends (...args: never[]) => unknown>(table: Record<string, F> | undefined) =>
    table && Object.fromEntries(Object.entries(table).map(([n, f]) => [n, wrap(f)]));
  return {
    ...(def.queues ? { queues: each(def.queues) } : {}),
    ...(def.events ? { events: each(def.events) } : {}),
    ...(def.crons ? { crons: each(def.crons) } : {}),
    ...(def.invoke ? { invoke: each(def.invoke) } : {}),
    ...(def.logs ? { logs: wrap(def.logs) } : {}),
  } as EffectHandlers<never>;
}

/** The stage's infrastructure and its telemetry on stdout, from the function's environment. */
const WorkerLive = TelemetryLive.pipe(Layer.provideMerge(infrastructure));

/**
 * Lambda handler for a worker definition, on the stage's infrastructure
 * (`WorkerLive`, from the environment, unless given).
 */
export function createWorkerHandler(
  def: JobHandlers,
  live: Layer.Layer<Layer.Success<typeof WorkerLive>, Config.ConfigError> = WorkerLive,
): (event: unknown, context: unknown) => Promise<unknown> {
  const initMs = Math.round(performance.now());
  const spec: WorkerSpec<unknown, unknown> = isWorker(def)
    ? def[WorkerId]
    : {
        layer: Layer.empty as Layer.Layer<unknown>,
        handlers: fromPromises(def),
        app: undefined,
        memoMap: Layer.makeMemoMapUnsafe(),
      };
  const runtime = ManagedRuntime.make(
    (spec.layer as Layer.Layer<never, unknown>).pipe(
      Layer.provideMerge(Layer.mergeAll(observability, payloadsLayer(spec.app))),
      Layer.provideMerge(live),
    ),
    { memoMap: spec.memoMap },
  );
  // Built while the function starts: the stage's bindings decode, the console and fetch are
  // instrumented, and the start line is written. A first job waits for it.
  const ready = runtime.runPromise(
    Effect.map(TelemetrySink, (sink) => {
      installConsoleCapture(sink);
      installFetchInstrumentation();
      emit(sink, undefined, 'env', { event: 'start', runtime: 'worker', initMs });
    }),
  );
  ready.catch(() => {});

  return async (event: unknown, context: unknown) => {
    await ready;
    const lambdaCtx = context as LambdaContextLike | undefined;
    return runtime.runPromise(dispatch(spec.handlers as EffectHandlers<never>, spec.app, event, lambdaCtx));
  };
}
