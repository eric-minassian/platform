/**
 * Pushed jobs (see core `jobs.ts`): delivering a job now (an async Lambda
 * invoke) or later (a one-shot EventBridge Scheduler schedule), and what a
 * worker does with a failed run: schedule the next attempt, or put the job in
 * the stage's dead-letter queue.
 *
 * Under `plat dev` / `plat test` jobs go to the CLI's local worker
 * (`PLATFORM_LOCAL_WORKER_URL`), which waits out delays itself: the
 * emulator's Lambda can't run the worker and its Scheduler never fires.
 */
import {
  APP_CONFIG_FILE,
  atExpression,
  type DeadLetter,
  DEFAULT_ATTEMPTS,
  type HandlerKind,
  handlerKey,
  type InvokePayload,
  JOB_PAYLOAD_MAX_BYTES,
  type JobBindings,
  type JobPayload,
  jobScheduleName,
  MIN_SCHEDULE_LEAD_SECONDS,
  newId,
  retryDelaySeconds,
} from '@ericminassian/platform-core';
import { Clock, Context, Effect, Layer } from 'effect';
import { Bindings, PlatformEnv } from './bindings.ts';
import { AwsClients, aws, orDieAws } from './clients.ts';
import { appendTo, MemoryLog, PlatformMemory } from './memory-log.ts';
import { uninstrumentedFetch } from './tracer.ts';

/** The local worker reads this header and runs the job once that time (epoch ms) comes. */
export const LOCAL_DELIVER_AT_HEADER = 'x-platform-deliver-at';

/** What a failed run was followed by: another attempt later, or the dead-letter queue. */
export type Next = 'retry' | 'dead';

/** Where jobs go: the stage's functions and its dead-letter queue, or memory. */
export class JobDelivery extends Context.Service<
  JobDelivery,
  {
    /** Runs `job` on the function its handler runs in, now or at `at`. */
    deliver(job: JobPayload, at?: Date): Effect.Effect<void>;
    /** Runs the worker's `invoke` handler for `payload`, asynchronously. */
    invoke(payload: InvokePayload): Effect.Effect<void>;
    /** Runs a handler gets: `maxAttempts`, or its kind's default. */
    attemptsFor(kind: HandlerKind, name: string): number;
    /** Whether a run's payload goes on its `job` line (`logPayload`). */
    logsPayload(kind: HandlerKind | 'invoke', name: string): boolean;
    /** Keeps a job that won't run again, with why, in the stage's dead-letter queue. */
    deadLetter(job: JobPayload, error: unknown): Effect.Effect<void>;
  }
>()('@ericminassian/platform/JobDelivery') {
  static readonly layer: Layer.Layer<JobDelivery, never, Bindings | PlatformEnv | AwsClients> = Layer.effect(
    JobDelivery,
    Effect.gen(function* () {
      const b = yield* Bindings;
      const env = yield* PlatformEnv;
      const clients = yield* AwsClients;

      const jobs = (): Effect.Effect<JobBindings> =>
        b.jobs
          ? Effect.succeed(b.jobs)
          : Effect.die(
              new Error(
                `This app has no worker. Add queues, events or crons (or \`worker\`) to ${APP_CONFIG_FILE}.`,
              ),
            );

      /** The function a handler runs in: its own, or the worker's. */
      const functionFor = Effect.fnUntraced(function* (kind: HandlerKind, name: string) {
        const fn = (yield* jobs()).fns[handlerKey(kind, name)] ?? b.worker;
        if (!fn) return yield* Effect.die(new Error(`no function runs the ${kind} handler "${name}"`));
        return fn;
      });

      const arn = (service: 'lambda' | 'sqs', resource: string) =>
        service === 'lambda'
          ? `arn:aws:lambda:${b.region}:${b.account}:function:${resource}`
          : `arn:aws:sqs:${b.region}:${b.account}:${resource}`;

      /** Posts to the local worker; it answers once the job ran (or was queued for later). */
      const local = Effect.fnUntraced(function* (
        url: string,
        body: string | Uint8Array,
        what: string,
        headers: Record<string, string> = {},
      ) {
        const status = yield* Effect.promise(async (signal) => {
          const res = await uninstrumentedFetch()(url, { method: 'POST', body, headers, signal });
          await res.body?.cancel();
          return res.status;
        });
        return yield* status >= 500
          ? Effect.die(new Error(`the local worker refused ${what} (${status})`))
          : Effect.void;
      });

      const invokeAsync = Effect.fnUntraced(function* (fn: string, payload: Uint8Array) {
        const lambda = yield* clients.lambda;
        const { InvokeCommand } = yield* Effect.promise(() => import('@aws-sdk/client-lambda'));
        const out = yield* aws((signal) =>
          lambda.send(new InvokeCommand({ FunctionName: fn, InvocationType: 'Event', Payload: payload }), {
            abortSignal: signal,
          }),
        ).pipe(orDieAws);
        return yield* out.FunctionError
          ? Effect.die(new Error(`invoking ${fn} failed: ${out.FunctionError}`))
          : Effect.void;
      });

      const deliver = Effect.fnUntraced(function* (job: JobPayload, at?: Date) {
        const payload = yield* encodeJob(job);
        if (env.localWorkerUrl)
          return yield* local(
            env.localWorkerUrl,
            payload,
            `${job.kind} "${job.name}"`,
            at ? { [LOCAL_DELIVER_AT_HEADER]: String(at.getTime()) } : {},
          );
        const fn = yield* functionFor(job.kind, job.name);
        if (!at) return yield* invokeAsync(fn, payload);
        const { group, role, dead } = yield* jobs();
        const earliest = (yield* Clock.currentTimeMillis) + MIN_SCHEDULE_LEAD_SECONDS * 1000;
        const scheduler = yield* clients.scheduler;
        const { CreateScheduleCommand } = yield* Effect.promise(() => import('@aws-sdk/client-scheduler'));
        return yield* aws((signal) =>
          scheduler.send(
            new CreateScheduleCommand({
              Name: jobScheduleName(job.kind, job.name, newId()),
              GroupName: group,
              ScheduleExpression: atExpression(new Date(Math.max(at.getTime(), earliest))),
              ScheduleExpressionTimezone: 'UTC',
              FlexibleTimeWindow: { Mode: 'OFF' },
              ActionAfterCompletion: 'DELETE',
              Target: {
                Arn: arn('lambda', fn),
                RoleArn: role,
                Input: new TextDecoder().decode(payload),
                // Scheduler's own retries cover throttling and outages; a job it can't deliver is
                // dead-lettered rather than lost.
                RetryPolicy: { MaximumRetryAttempts: 10, MaximumEventAgeInSeconds: 86_400 },
                DeadLetterConfig: { Arn: arn('sqs', deadQueueName(dead)) },
              },
            }),
            { abortSignal: signal },
          ),
        ).pipe(orDieAws, Effect.asVoid);
      });

      const invoke = Effect.fnUntraced(function* (payload: InvokePayload) {
        if (!b.worker)
          return yield* Effect.die(
            new Error(
              `This app has no worker. Add \`worker\` (or queues, events or crons) to ${APP_CONFIG_FILE}.`,
            ),
          );
        const body = new TextEncoder().encode(JSON.stringify(payload));
        if (!env.localWorkerUrl) return yield* invokeAsync(b.worker, body);
        // Fire-and-forget like an async Lambda invoke; failures surface in the worker's logs.
        return yield* local(env.localWorkerUrl, body, `invoke "${payload.name}"`).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(`Jobs.invoke(${payload.name}) could not reach the local worker`, cause),
          ),
          Effect.forkDetach,
          Effect.asVoid,
        );
      });

      const deadLetter = Effect.fnUntraced(function* (job: JobPayload, error: unknown) {
        const sqs = yield* clients.sqs;
        const { SendMessageCommand } = yield* Effect.promise(() => import('@aws-sdk/client-sqs'));
        const body = JSON.stringify(yield* letterFor(job, error));
        const { dead } = yield* jobs();
        yield* aws((signal) =>
          sqs.send(new SendMessageCommand({ QueueUrl: dead, MessageBody: body }), { abortSignal: signal }),
        ).pipe(orDieAws);
      });

      return JobDelivery.of({
        deliver,
        invoke,
        attemptsFor: (kind, name) => b.jobs?.attempts[handlerKey(kind, name)] ?? DEFAULT_ATTEMPTS[kind],
        logsPayload: (kind, name) => {
          // Bindings from before a config could say so: it may have, and gone unheard.
          const unlogged = b.jobs?.unlogged;
          return (
            unlogged !== undefined && !unlogged.includes(kind === 'invoke' ? kind : handlerKey(kind, name))
          );
        },
        deadLetter,
      });
    }),
  );

  /**
   * In memory: nothing reaches AWS. A retry or invoke is checked as it
   * would be sent, and dead letters are recorded (`Platform.Memory`'s
   * `deadLetters`); handlers get their kind's default attempts.
   */
  static readonly layerMemory: Layer.Layer<JobDelivery | PlatformMemory> = Layer.effect(
    JobDelivery,
    MemoryLog.useSync((log) =>
      JobDelivery.of({
        deliver: (job) => Effect.asVoid(encodeJob(job)),
        invoke: () => Effect.void,
        attemptsFor: (kind) => DEFAULT_ATTEMPTS[kind],
        logsPayload: () => true,
        deadLetter: (job, error) =>
          Effect.flatMap(letterFor(job, error), (letter) => appendTo(log.deadLetters, letter)),
      }),
    ),
  ).pipe(Layer.provideMerge(PlatformMemory.layer));
}

/** The dead-letter queue's name: the last segment of its URL. */
const deadQueueName = (url: string) => url.slice(url.lastIndexOf('/') + 1);

/** A job as the bytes a function receives; one past the size limit is a defect saying what to do. */
const encodeJob = (job: JobPayload): Effect.Effect<Uint8Array> =>
  Effect.suspend(() => {
    const bytes = new TextEncoder().encode(JSON.stringify(job));
    if (bytes.length <= JOB_PAYLOAD_MAX_BYTES) return Effect.succeed(bytes);
    const what = job.kind === 'queue' ? 'message' : 'job';
    return Effect.die(
      new Error(
        `${job.kind} "${job.name}": the ${what} is ${Math.ceil(bytes.length / 1024)} KB, over the ` +
          `${JOB_PAYLOAD_MAX_BYTES / 1024} KB limit. Store large payloads with Storage and send their key.`,
      ),
    );
  });

/** The longest error message a dead letter keeps; the error group has the rest. */
const ERROR_MESSAGE_MAX = 2000;

const letterFor = (job: JobPayload, error: unknown): Effect.Effect<DeadLetter> =>
  Effect.map(Clock.currentTimeMillis, (failedAt) => {
    const e = error instanceof Error ? error : new Error(String(error));
    return {
      v: 1,
      job,
      failedAt,
      error: { name: e.name, message: e.message.slice(0, ERROR_MESSAGE_MAX) },
    };
  });

/**
 * When a failed run's next attempt runs: 1, 2, 4 … minutes after `now`
 * (`retryDelaySeconds`), at most an hour.
 */
export const retryAt = (job: JobPayload, now: number): Date =>
  new Date(now + retryDelaySeconds(job.attempt) * 1000);
