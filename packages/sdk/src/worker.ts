import type { AppConfig } from '@ericminassian/platform-core';
import { Cause, type Effect, Exit, Layer, ManagedRuntime } from 'effect';
import { observability } from './observability.ts';
import type { AnyPayload, AppOptions } from './register.ts';
import { payloadsLayer } from './runtime/payloads.ts';
import {
  type AppWorkerHandlers,
  type EffectHandlers,
  type JobContext,
  type JobHandlers,
  type LogsBatch,
  WorkerId,
  type WorkerSpec,
} from './runtime/worker.ts';

type Job<R> = Effect.Effect<unknown, unknown, R>;

export type WorkerDefinition<R, E> = {
  /** Services the handlers use (usually `Platform.layer` and the app's own), built once per instance. */
  readonly layer: Layer.Layer<R, E>;
  /** Direct invocations by name (`invokeJob`); the result is the invoke's result. */
  readonly invoke?: Readonly<Record<string, (payload: AnyPayload, ctx: JobContext) => Job<NoInfer<R>>>>;
  /**
   * CloudWatch Logs subscription deliveries (system use: the platform's
   * telemetry processor). A failure fails the delivery, which Lambda retries.
   */
  readonly logs?: (batch: LogsBatch, ctx: JobContext) => Job<NoInfer<R>>;
} & AppWorkerHandlers<Job<NoInfer<R>>> &
  AppOptions[0];

/** What `defineWorker` returns: the worker's `JobHandlers`, and its handlers as Effects for `runJob`. */
export type Worker<R, E> = JobHandlers & {
  readonly [WorkerId]: WorkerSpec<R, E>;
  /** The handlers as written, their requirements left open: `runJob` runs them on any layer. */
  readonly handlers: EffectHandlers<R>;
};

/**
 * The worker's entry: `export default defineWorker({ app, layer, queues, events, crons })`.
 * It must handle exactly the queues, events and crons in `plat.config.ts`, and
 * handlers get the declared payload types, decoded with `app`'s schemas before
 * they run (`app` is the default export of `plat.config.ts`). A handler that
 * fails (an error or a defect) fails the job: it is retried, then
 * dead-lettered; a payload that doesn't decode, or a `PermanentFailure`, is
 * dead-lettered at once. `Effect.log*` writes platform log lines.
 *
 * Nothing is built until the worker runs a job: tests run its handlers with
 * `runJob` from the testing module, on the layer they choose.
 */
export function defineWorker<R, E>(definition: WorkerDefinition<R, E>): Worker<R, E> {
  const app: AppConfig | undefined = (definition as { readonly app?: AppConfig }).app;
  const d = definition as unknown as EffectHandlers<R>;
  const handlers: EffectHandlers<R> = {
    ...(d.queues ? { queues: d.queues } : {}),
    ...(d.events ? { events: d.events } : {}),
    ...(d.crons ? { crons: d.crons } : {}),
    ...(d.invoke ? { invoke: d.invoke } : {}),
    ...(d.logs ? { logs: d.logs } : {}),
  };
  const spec: WorkerSpec<R, E> = {
    layer: definition.layer,
    handlers,
    app,
    memoMap: Layer.makeMemoMapUnsafe(),
  };

  // The `JobHandlers` shape: each handler as a promise, on a runtime built when one is first called.
  let runtime: ManagedRuntime.ManagedRuntime<R, E> | undefined;
  const run = (job: Job<R>): Promise<unknown> => {
    runtime ??= ManagedRuntime.make(
      definition.layer.pipe(Layer.provideMerge(Layer.mergeAll(observability, payloadsLayer(app)))),
      { memoMap: spec.memoMap },
    );
    return runtime.runPromiseExit(job).then((exit) => {
      if (Exit.isSuccess(exit)) return exit.value;
      throw Cause.prettyErrors(exit.cause)[0] ?? Cause.squash(exit.cause);
    });
  };
  const wrap = <F extends (...args: never[]) => Job<R>>(table: Readonly<Record<string, F>> | undefined) =>
    table &&
    Object.fromEntries(
      Object.entries(table).map(([name, handler]) => [
        name,
        (...args: Parameters<F>) => run(handler(...args)),
      ]),
    );
  const logs = handlers.logs;
  return {
    ...(handlers.queues ? { queues: wrap(handlers.queues) } : {}),
    ...(handlers.events ? { events: wrap(handlers.events) } : {}),
    ...(handlers.crons ? { crons: wrap(handlers.crons) } : {}),
    ...(handlers.invoke ? { invoke: wrap(handlers.invoke) } : {}),
    ...(logs ? { logs: (batch: LogsBatch, ctx: JobContext) => run(logs(batch, ctx)) } : {}),
    handlers,
    [WorkerId]: spec,
  };
}
