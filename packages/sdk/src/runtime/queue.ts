import {
  APP_CONFIG_FILE,
  JOB_MARKER,
  type JobPayload,
  MAX_JOB_DELAY_SECONDS,
  newId,
} from '@ericminassian/platform-core';
import { Cause, Clock, Duration, Effect, Exit } from 'effect';
import { encodePayload } from '../payload.ts';
import type { QueueBody, QueueName } from '../register.ts';
import { Bindings } from './bindings.ts';
import { currentTrace } from './context.ts';
import { JobDelivery } from './jobs.ts';
import { Payloads } from './payloads.ts';
import { sdkSpan } from './tracer.ts';

/** Sends in a batch at once; each is its own async invoke. */
const BATCH_CONCURRENCY = 10;

export interface SendOptions {
  /**
   * Run it no sooner than this, up to a year. Delays are kept to the minute:
   * one shorter than a minute waits about a minute.
   */
  readonly delay?: Duration.Input;
}

export const delaySeconds = (delay: Duration.Input): number => Math.round(Duration.toSeconds(delay));

/**
 * Queues declared under `queues` in `plat.config.ts`. A message is an async
 * invoke of the function its handler runs in; a delayed one is a one-shot
 * schedule. Its body is encoded with the queue's schema.
 */
export const makeQueues = Effect.gen(function* () {
  const { jobs } = yield* Bindings;
  const delivery = yield* JobDelivery;

  const declared = (name: string): Effect.Effect<void> => {
    const queues = jobs?.queues ?? [];
    return queues.includes(name)
      ? Effect.void
      : Effect.die(
          new Error(
            `Unknown queue "${name}". Declared queues: ${queues.length ? queues.join(', ') : '(none)'}. Add it under \`queues\` in ${APP_CONFIG_FILE}.`,
          ),
        );
  };

  /** A message for `name` with `body` encoded, as the queue's handler will receive it. */
  const message = Effect.fnUntraced(function* (name: string, body: unknown) {
    const payloads = yield* Payloads;
    const encoded = yield* encodePayload(payloads.queue(name), body, `queue "${name}": the body`);
    const job: JobPayload = {
      __platform: JOB_MARKER,
      kind: 'queue',
      name,
      id: newId('m'),
      attempt: 1,
      sentAt: yield* Clock.currentTimeMillis,
      body: encoded,
      trace: yield* currentTrace,
    };
    return job;
  });

  const send = <K extends QueueName>(
    name: K,
    body: QueueBody<K>,
    options?: SendOptions,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* declared(name);
      const delay = options?.delay === undefined ? 0 : delaySeconds(options.delay);
      if (!(delay >= 0 && delay <= MAX_JOB_DELAY_SECONDS))
        return yield* Effect.die(
          new Error(`queue "${name}": delaySeconds must be 0-${MAX_JOB_DELAY_SECONDS}, got ${delay}`),
        );
      const job = yield* message(name, body);
      return yield* delivery.deliver(job, delay > 0 ? new Date(job.sentAt + delay * 1000) : undefined);
    }).pipe(sdkSpan('queue.send', name));

  const sendBatch = <K extends QueueName>(name: K, bodies: Iterable<QueueBody<K>>): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* declared(name);
      const all = [...bodies];
      // Every message gets its try, so a failure sends the caller back for the failed ones only
      // if it retries; the first error says why.
      const exits = yield* Effect.forEach(
        all,
        (body) => Effect.exit(Effect.flatMap(message(name, body), (job) => delivery.deliver(job))),
        { concurrency: BATCH_CONCURRENCY },
      );
      const failed = exits.filter(Exit.isFailure);
      if (failed.length === 0) return yield* Effect.void;
      const first = Cause.squash(failed[0]!.cause);
      const why = first instanceof Error ? first.message : String(first);
      return yield* Effect.die(
        new Error(`queue "${name}": ${failed.length} of ${all.length} messages failed: ${why}`),
      );
    }).pipe(sdkSpan('queue.send', name));

  return { send, sendBatch };
});
