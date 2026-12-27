/**
 * Jobs on the control plane's own worker.
 *
 * Engine operations that write the CloudFront KeyValueStore run in the worker
 * (an Event Function), never in the API: KVS PutKey is SigV4A-signed, and
 * from the Web Function runtime it failed with "Authentication failed" while
 * the same call from the worker succeeds. The API runs in request mode, a
 * plain function, but a rollback to an earlier deployment can put it back on
 * its Web Function. So the API runs rollbacks with `call` and waits for the
 * result, and starts deploys and destroys on the `stages` queue, whose
 * handler has a function of its own with Lambda's full 15 minutes and room
 * for artifacts (plat.config.ts).
 */
import { Queues } from '@ericminassian/platform';
import { BINDINGS_ENV, decodeBindings, RollbackResponse } from '@ericminassian/platform-core';
import { Config, Context, Effect, Layer, Option, Schema } from 'effect';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { Aws } from '../aws/clients.ts';
import type { StageJob } from './stage-job.ts';

/** The job ran and failed; `message` is its error's. */
export class WorkerJobFailed extends Schema.TaggedError<WorkerJobFailed, { readonly brand: unique symbol }>()(
  'WorkerJobFailed',
  { message: Schema.String },
) {}

/** What `plat dev`'s local worker answers for an invoke. */
const LocalReply = Schema.Struct({
  ok: Schema.Boolean,
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Struct({ message: Schema.optional(Schema.String) })),
});

const LambdaError = Schema.fromJsonString(Schema.Struct({ errorMessage: Schema.optional(Schema.String) }));

/** A job the API runs on the worker and waits for: its name, what it takes and what it answers. */
export interface WorkerInvoke<P extends Schema.Top, S extends Schema.Top> {
  readonly name: string;
  readonly payload: P;
  readonly success: S;
}

/** A rollback (why it runs on the worker: see above), answering the deployment now live and its URL. */
export const Rollback = {
  name: 'rollback',
  payload: Schema.Struct({
    app: Schema.String,
    stage: Schema.String,
    deploymentId: Schema.optional(Schema.String),
    /** The member who asked. */
    by: Schema.optional(Schema.String),
  }),
  success: RollbackResponse,
} satisfies WorkerInvoke<Schema.Top, Schema.Top>;

export class WorkerJobs extends Context.Service<
  WorkerJobs,
  {
    /** Starts a deploy or destroy and returns without waiting: one run, no retries (see plat.config.ts). */
    start(job: StageJob): Effect.Effect<void>;
    /** Runs `job` on the worker with `input` and answers its result. */
    call<P extends Schema.Top, S extends Schema.Top>(
      job: WorkerInvoke<P, S>,
      input: P['Type'],
    ): Effect.Effect<S['Type'], WorkerJobFailed, P['EncodingServices'] | S['DecodingServices']>;
  }
>()('@ericminassian/platform-control-plane/WorkerJobs') {
  static readonly layer: Layer.Layer<WorkerJobs, never, Aws | HttpClient.HttpClient | Queues> = Layer.effect(
    WorkerJobs,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const http = yield* HttpClient.HttpClient;
      const queues = yield* Queues;
      const env = yield* Config.all({
        // `plat dev` runs the worker as a local process that answers { ok, result | error }.
        localWorker: Config.option(Config.String('PLATFORM_LOCAL_WORKER_URL')),
        bindings: Config.option(Config.String(BINDINGS_ENV)),
      }).pipe(Effect.orDie);
      const worker = yield* Option.match(env.bindings, {
        onNone: () => Effect.succeedNone,
        onSome: (raw) =>
          Effect.map(
            Effect.try(() => decodeBindings(raw)),
            (b) => Option.fromNullishOr(b.worker),
          ),
      }).pipe(Effect.orDie);

      const start = Effect.fn('WorkerJobs.start')(function* (job: StageJob) {
        yield* queues.send('stages', job);
      });

      /** The job's result as the worker answered it (JSON). */
      const callLocal = Effect.fnUntraced(function* (url: string, body: string, name: string) {
        const res = yield* HttpClientRequest.post(url).pipe(HttpClientRequest.bodyText(body), http.execute);
        const reply = yield* HttpClientResponse.schemaBodyJson(LocalReply)(res);
        if (!reply.ok)
          return yield* new WorkerJobFailed({ message: reply.error?.message ?? `worker job ${name} failed` });
        return reply.result;
      });

      const callLambda = Effect.fnUntraced(function* (body: string, name: string) {
        if (Option.isNone(worker))
          return yield* Effect.die(new Error('the control plane has no worker binding'));
        const out = yield* aws.lambda.send(
          (m) =>
            new m.InvokeCommand({
              FunctionName: worker.value,
              InvocationType: 'RequestResponse',
              Payload: new TextEncoder().encode(body),
            }),
        );
        const text = out.Payload ? new TextDecoder().decode(out.Payload) : 'null';
        if (out.FunctionError) {
          const err = yield* Schema.decodeEffect(LambdaError)(text);
          return yield* new WorkerJobFailed({
            message: err.errorMessage ?? `worker job ${name} failed (${out.FunctionError})`,
          });
        }
        return yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text);
      });

      const call = <P extends Schema.Top, S extends Schema.Top>(job: WorkerInvoke<P, S>, input: P['Type']) =>
        Effect.gen(function* () {
          const payload = yield* Schema.encodeEffect(job.payload)(input);
          const body = JSON.stringify({ __platform: 'invoke', name: job.name, payload });
          const result = yield* Option.match(env.localWorker, {
            onSome: (url) => callLocal(url, body, job.name),
            onNone: () => callLambda(body, job.name),
          });
          // The worker answers what `success` says: anything else is a defect.
          return yield* Schema.decodeUnknownEffect(job.success)(result);
        }).pipe(
          Effect.catchTags({ AwsError: Effect.die, HttpClientError: Effect.die, SchemaError: Effect.die }),
          Effect.withSpan('WorkerJobs.call', { attributes: { job: job.name } }),
        );

      return WorkerJobs.of({ start, call });
    }),
  );
}
