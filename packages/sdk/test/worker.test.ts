import { gzipSync } from 'node:zlib';
import { assert, describe, it } from '@effect/vitest';
import {
  invokePayload,
  JOB_PAYLOAD_LOG_CHARS,
  type JobBindings,
  type TelemetryEvent,
} from '@ericminassian/platform-core';
import { DateTime, Effect, Fiber, Layer, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { defineApp, queue } from '../src/config.ts';
import { observability } from '../src/observability.ts';
import { dispatch, PermanentFailure, type PlatformEvent, type QueueMessage } from '../src/runtime/worker.ts';
import { Jobs } from '../src/services.ts';
import { captureTelemetry } from '../src/testing.ts';
import { defineWorker } from '../src/worker.ts';
import { type Fakes, recorder, stage } from './support.ts';

/** How a handler's job fails. */
class Bounced extends Schema.TaggedError<Bounced, { readonly brand: unique symbol }>()('Bounced', {
  message: Schema.String,
}) {}

const QUEUE_ARN = 'arn:aws:sqs:us-east-1:000000000000:app--test--emails';
const DEAD = 'https://sqs.us-east-1.amazonaws.com/000000000000/app--test--jobs--dead';

function sqsRecord(id: string, body: unknown, extra: Record<string, unknown> = {}) {
  return {
    messageId: id,
    body: JSON.stringify(body),
    eventSource: 'aws:sqs',
    eventSourceARN: QUEUE_ARN,
    attributes: { ApproximateReceiveCount: '2', SentTimestamp: '1700000000000' },
    messageAttributes: { trace: { stringValue: 'a'.repeat(32), dataType: 'String' } },
    ...extra,
  };
}

function job(kind: 'queue' | 'event' | 'cron', name: string, attempt: number, extra: object = {}) {
  return { __platform: 'job', kind, name, id: `id-${name}`, attempt, sentAt: 1_700_000_000_000, ...extra };
}

const bindings = {
  app: 'app',
  worker: 'app--test--worker',
  jobs: {
    queues: ['emails'],
    fns: { 'event:order.failed': 'app--test--worker--event-order_failed' },
    attempts: { 'queue:emails': 2 },
    dead: DEAD,
    group: 'app--test',
    role: 'arn:aws:iam::000000000000:role/platform/apps/app--test',
  },
};

/** A worker run as Lambda delivers to it, on test bindings with fake AWS clients. */
function harness(aws: Fakes = {}, jobs: Partial<JobBindings> = {}) {
  const tel = captureTelemetry({ bindings });
  const scheduler = recorder();
  const sqs = recorder();
  const services = Layer.mergeAll(
    stage({
      bindings: { ...bindings, jobs: { ...bindings.jobs, ...jobs } },
      aws: { scheduler: scheduler.fake, sqs: sqs.fake, ...aws },
    }),
    observability,
    tel.layer,
  );
  const deliver = (worker: ReturnType<typeof defineWorker<never, never>>, event: unknown, context = {}) =>
    dispatch(worker.handlers, undefined, event, context).pipe(Effect.provide(services));
  const scheduled = () => scheduler.inputs('CreateScheduleCommand');
  const dead = () => sqs.inputs('SendMessageCommand');
  const jobLines = () => tel.events.filter((e): e is Extract<TelemetryEvent, { t: 'job' }> => e.t === 'job');
  return { tel, deliver, scheduled, dead, jobLines, services };
}

const inputOf = (s: Record<string, unknown>) =>
  JSON.parse((s.Target as { Input: string }).Input) as Record<string, unknown>;

describe('worker dispatch', () => {
  it.effect('runs a queue message, retries a failed one later, then dead-letters it', () =>
    Effect.gen(function* () {
      const h = harness();
      const seen: unknown[] = [];
      const worker = defineWorker({
        layer: Layer.empty,
        queues: {
          emails: (msg: QueueMessage<{ to?: string; fail?: boolean }>, ctx) =>
            Effect.suspend(() => {
              seen.push({ id: msg.id, body: msg.body, attempt: msg.attempt, trace: ctx.trace });
              return msg.body.fail ? Effect.fail(new Bounced({ message: 'boom' })) : Effect.void;
            }),
        },
      });
      assert.isUndefined(
        yield* h.deliver(worker, job('queue', 'emails', 1, { body: { to: 'a' }, trace: 'a'.repeat(32) })),
      );
      assert.deepStrictEqual(seen[0], {
        id: 'id-emails',
        body: { to: 'a' },
        attempt: 1,
        trace: 'a'.repeat(32),
      });

      // Attempt 1 of 2 fails: attempt 2 is scheduled a minute out on the same function.
      yield* h.deliver(worker, job('queue', 'emails', 1, { body: { fail: true } }));
      const [retry] = h.scheduled();
      assert.include(retry, { GroupName: 'app--test', ActionAfterCompletion: 'DELETE' });
      assert.match(retry!.Name as string, /^_q-emails-/);
      assert.strictEqual(
        (retry!.Target as { Arn: string }).Arn,
        'arn:aws:lambda:us-east-1:000000000000:function:app--test--worker',
      );
      assert.deepInclude(inputOf(retry!), { id: 'id-emails', attempt: 2, body: { fail: true } });

      // Attempt 2 of 2 fails: the job goes to the dead-letter queue, and the invocation still succeeds.
      yield* h.deliver(worker, job('queue', 'emails', 2, { body: { fail: true } }));
      const [letter] = h.dead();
      assert.strictEqual(letter!.QueueUrl, DEAD);
      const body = JSON.parse(letter!.MessageBody as string) as Record<string, unknown>;
      assert.deepInclude(body, { v: 1, error: { name: 'Bounced', message: 'boom' } });
      assert.deepInclude(body.job as object, { kind: 'queue', name: 'emails', attempt: 2 });
      // A first attempt isn't written (compact lines).
      assert.deepStrictEqual(
        h.jobLines().map((j) => [j.status, j.attempt, j.next]),
        [
          ['ok', undefined, undefined],
          ['error', undefined, 'retry'],
          ['error', 2, 'dead'],
        ],
      );
      assert.deepInclude(
        h.tel.events.find((e) => e.t === 'err'),
        { source: 'job', job: 'queue:emails', message: 'boom' },
      );
    }),
  );

  it.effect('decodes payloads with the app’s schemas, and dead-letters at once what doesn’t decode', () =>
    Effect.gen(function* () {
      const h = harness();
      const Job = Schema.Struct({ count: Schema.FiniteFromString, at: Schema.DateTimeUtcFromString });
      const app = defineApp({ name: 'app', queues: { emails: queue(Job, { maxAttempts: 5 }) } });
      const seen: Array<typeof Job.Type> = [];
      const worker = defineWorker({
        app,
        layer: Layer.empty,
        queues: {
          emails: (msg: QueueMessage<typeof Job.Type>) => Effect.sync(() => void seen.push(msg.body)),
        },
      });
      const deliver = (event: unknown) =>
        dispatch(worker.handlers, app, event, {}).pipe(Effect.provide(h.services));
      yield* deliver(job('queue', 'emails', 1, { body: { count: '3', at: '2026-01-01T00:00:00.000Z' } }));
      assert.strictEqual(seen[0]?.count, 3);
      assert.strictEqual(DateTime.toEpochMillis(seen[0]!.at), Date.parse('2026-01-01T00:00:00.000Z'));

      // A first attempt of five, yet no retry: no later attempt would decode either.
      yield* deliver(job('queue', 'emails', 1, { body: { count: 'three' } }));
      assert.deepStrictEqual(h.scheduled(), []);
      const letter = JSON.parse(h.dead()[0]!.MessageBody as string) as {
        error: { name: string; message: string };
      };
      assert.strictEqual(letter.error.name, 'PermanentFailure');
      assert.match(letter.error.message, /^queue "emails": the body doesn't match its schema: /);
      assert.deepStrictEqual(
        h.jobLines().map((j) => [j.status, j.next]),
        [
          ['ok', undefined],
          ['error', 'dead'],
        ],
      );
    }),
  );

  it.effect('dead-letters at once a job that fails with PermanentFailure', () =>
    Effect.gen(function* () {
      const h = harness();
      const worker = defineWorker({
        layer: Layer.empty,
        queues: { emails: () => new PermanentFailure({ message: 'the account is gone' }) },
      });
      yield* h.deliver(worker, job('queue', 'emails', 1, { body: {} }));
      assert.deepStrictEqual(h.scheduled(), []);
      assert.deepInclude(JSON.parse(h.dead()[0]!.MessageBody as string), {
        error: { name: 'PermanentFailure', message: 'the account is gone' },
      });
    }),
  );

  it.effect('says on a run’s line what it was given, and how it ended', () =>
    Effect.gen(function* () {
      const h = harness({}, { unlogged: ['event:user.joined'] });
      const worker = defineWorker({
        layer: Layer.empty,
        queues: {
          emails: ({ body }: QueueMessage<{ to: string; fail?: boolean }>) =>
            Effect.gen(function* () {
              yield* Effect.logInfo('looking up');
              yield* Effect.logWarning(`sent to\n  ${body.to}`);
              // The line says what it was given, whatever becomes of it since.
              body.to = 'changed';
              if (body.fail) return yield* new Bounced({ message: 'mailbox full' });
              return yield* Effect.void;
            }),
        },
        events: { 'user.joined': () => Effect.void },
        crons: { digest: () => Effect.void },
        invoke: { reindex: () => Effect.void },
      });
      yield* h.deliver(worker, job('queue', 'emails', 1, { body: { to: 'a' } }));
      yield* h.deliver(worker, job('queue', 'emails', 1, { body: { to: 'a', fail: true } }));
      yield* h.deliver(worker, job('event', 'user.joined', 1, { detail: { email: 'a' } }));
      yield* h.deliver(worker, job('cron', 'digest', 1));
      yield* h.deliver(worker, invokePayload('reindex', { all: 'x'.repeat(3_000) }, 'a'.repeat(32)));
      assert.deepStrictEqual(
        h.jobLines().map(({ said, payload, payloadCut }) => ({ said, payload, payloadCut })),
        [
          { said: 'sent to a', payload: '{"to":"a"}', payloadCut: undefined },
          { said: 'Bounced: mailbox full', payload: '{"to":"a","fail":true}', payloadCut: undefined },
          { said: undefined, payload: undefined, payloadCut: undefined },
          { said: undefined, payload: undefined, payloadCut: undefined },
          {
            said: undefined,
            payload: JSON.stringify({ all: 'x'.repeat(3_000) }).slice(0, JOB_PAYLOAD_LOG_CHARS),
            payloadCut: true,
          },
        ],
      );
    }),
  );

  it.effect('writes no payload where the config says so, or the stage can’t say', () =>
    Effect.gen(function* () {
      const worker = defineWorker({
        layer: Layer.empty,
        queues: { emails: () => Effect.void },
        invoke: { reindex: () => Effect.void },
      });
      // Bindings from an engine that doesn't know `logPayload` say nothing of what the config says.
      for (const jobs of [{ unlogged: ['queue:emails', 'invoke'] }, {}]) {
        const h = harness({}, jobs);
        yield* h.deliver(worker, job('queue', 'emails', 1, { body: { to: 'a' } }));
        yield* h.deliver(worker, invokePayload('reindex', {}, 'a'.repeat(32)));
        for (const line of h.jobLines()) assert.notProperty(line, 'payload');
      }
    }),
  );

  it.effect('stops a run short of the function’s timeout, so its finalizers run and it retries', () =>
    Effect.gen(function* () {
      const h = harness();
      let released = false;
      const worker = defineWorker({
        layer: Layer.empty,
        queues: {
          emails: () =>
            Effect.acquireRelease(Effect.void, () => Effect.sync(() => (released = true))).pipe(
              Effect.andThen(Effect.sleep('10 minutes')),
              Effect.scoped,
            ),
        },
      });
      // 3 s left: the run gets 1.5 s, and the rest is for its retry and its line.
      const fiber = yield* h
        .deliver(worker, job('queue', 'emails', 1, { body: {} }), { getRemainingTimeInMillis: () => 3_000 })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust('1500 millis');
      yield* Fiber.join(fiber);
      assert.isTrue(released);
      assert.deepInclude(
        h.tel.events.find((e) => e.t === 'err'),
        { name: 'JobTimedOut' },
      );
      assert.deepStrictEqual(
        h.jobLines().map((j) => [j.status, j.dur, j.next]),
        [['error', 1500, 'retry']],
      );
      assert.deepInclude(inputOf(h.scheduled()[0]!), { attempt: 2 });
    }),
  );

  it.effect('fails the invocation when the next attempt can’t be scheduled, so Lambda retries it', () =>
    Effect.gen(function* () {
      const h = harness({
        scheduler: () => {
          throw new Error('throttled');
        },
      });
      const worker = defineWorker({
        layer: Layer.empty,
        queues: { emails: () => Effect.fail(new Bounced({ message: 'boom' })) },
      });
      const exit = yield* Effect.exit(h.deliver(worker, job('queue', 'emails', 1, { body: {} })));
      assert.isTrue(exit._tag === 'Failure');
      assert.deepStrictEqual(
        h.jobLines().map((j) => [j.status, j.kind, j.name, j.next]),
        [['error', 'queue', 'emails', undefined]],
      );
    }),
  );

  it.effect('dead-letters a job whose handler is gone', () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.deliver(defineWorker({ layer: Layer.empty }), job('queue', 'emails', 1, { body: {} }));
      const letter = JSON.parse(h.dead()[0]!.MessageBody as string) as { error: { name: string } };
      assert.strictEqual(letter.error.name, 'NoHandler');
    }),
  );

  it.effect('runs EventBridge events as jobs, retrying failures on the handler’s own function', () =>
    Effect.gen(function* () {
      const h = harness();
      const got: unknown[] = [];
      const worker = defineWorker({
        layer: Layer.empty,
        events: {
          'order.created': (evt: PlatformEvent, ctx) =>
            Effect.sync(() =>
              got.push({ id: evt.id, detail: evt.detail, trace: ctx.trace, time: evt.time.toISOString() }),
            ),
          'order.failed': () => Effect.fail(new Bounced({ message: 'nope' })),
        },
      });
      const base = { id: 'e1', source: 'platform.app', time: '2026-01-01T00:00:00Z' };
      yield* h.deliver(worker, {
        ...base,
        'detail-type': 'order.created',
        detail: { data: { id: 7 }, trace: 'b'.repeat(32) },
      });
      assert.deepStrictEqual(got, [
        { id: 'e1', detail: { id: 7 }, trace: 'b'.repeat(32), time: '2026-01-01T00:00:00.000Z' },
      ]);
      yield* h.deliver(worker, { ...base, 'detail-type': 'order.failed', detail: { data: {} } });
      const [retry] = h.scheduled();
      assert.match(retry!.Name as string, /^_e-[0-9a-f]{8}-/);
      assert.match((retry!.Target as { Arn: string }).Arn, /function:app--test--worker--event-order_failed$/);
      assert.deepInclude(inputOf(retry!), { kind: 'event', name: 'order.failed', id: 'e1', attempt: 2 });
    }),
  );

  it.effect('drains a queue created before 0.4.0, reporting partial batch failures', () =>
    Effect.gen(function* () {
      const h = harness();
      const seen: unknown[] = [];
      const worker = defineWorker({
        layer: Layer.empty,
        queues: {
          emails: (msg: QueueMessage<{ to?: string; fail?: boolean }>, ctx) =>
            Effect.suspend(() => {
              seen.push({ body: msg.body, attempt: msg.attempt, trace: ctx.trace });
              return msg.body.fail ? Effect.fail(new Bounced({ message: 'boom' })) : Effect.void;
            }),
        },
      });
      const out = yield* h.deliver(worker, {
        Records: [sqsRecord('m1', { to: 'a' }), sqsRecord('m2', { fail: true })],
      });
      assert.deepStrictEqual(out, { batchItemFailures: [{ itemIdentifier: 'm2' }] });
      assert.deepStrictEqual(seen[0], { body: { to: 'a' }, attempt: 2, trace: 'a'.repeat(32) });
      const other = yield* h.deliver(worker, {
        Records: [sqsRecord('m3', {}, { eventSourceARN: 'arn:other' })],
      });
      assert.deepStrictEqual(other, { batchItemFailures: [{ itemIdentifier: 'm3' }] });
    }),
  );

  it.effect('runs crons and returns invoke results', () =>
    Effect.gen(function* () {
      const h = harness();
      let ran = false;
      const worker = defineWorker({
        layer: Layer.empty,
        crons: { nightly: () => Effect.sync(() => (ran = true)) },
        invoke: { add: (p: { a: number; b: number }) => Effect.succeed(p.a + p.b) },
      });
      yield* h.deliver(
        worker,
        { __platform: 'cron', name: 'nightly' },
        { getRemainingTimeInMillis: () => 10_000 },
      );
      assert.isTrue(ran);
      assert.strictEqual(
        yield* h.deliver(worker, { __platform: 'invoke', name: 'add', payload: { a: 2, b: 3 } }),
        5,
      );
      const missing = yield* Effect.exit(
        h.deliver(worker, { __platform: 'invoke', name: 'missing', payload: {} }),
      );
      assert.isTrue(missing._tag === 'Failure');
      assert.deepInclude(
        h.jobLines().find((e) => e.kind === 'invoke'),
        { name: 'add', status: 'ok' },
      );
    }),
  );

  it.effect('decodes CloudWatch Logs subscription batches', () =>
    Effect.gen(function* () {
      const h = harness();
      const batches: unknown[] = [];
      const worker = defineWorker({
        layer: Layer.empty,
        logs: (b) => Effect.sync(() => void batches.push(b)),
      });
      const payload = {
        messageType: 'DATA_MESSAGE',
        logGroup: '/platform/apps/x/prod/web',
        logStream: 's',
        logEvents: [{ id: '1', timestamp: 1, message: '{"_p":1}' }],
      };
      yield* h.deliver(worker, { awslogs: { data: gzipSync(JSON.stringify(payload)).toString('base64') } });
      assert.deepStrictEqual(batches, [payload]);
      const control = { ...payload, messageType: 'CONTROL_MESSAGE' };
      yield* h.deliver(worker, { awslogs: { data: gzipSync(JSON.stringify(control)).toString('base64') } });
      assert.lengthOf(batches, 1);
    }),
  );

  it.effect('rejects unrecognized events', () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(harness().deliver(defineWorker({ layer: Layer.empty }), { hello: 1 }));
      assert.isTrue(exit._tag === 'Failure' && String(exit.cause).includes('Unrecognized worker event'));
    }),
  );
});

describe('Jobs.invoke', () => {
  it.effect('sends an async invoke payload to the worker', () =>
    Effect.gen(function* () {
      const lambda = recorder(() => ({ StatusCode: 202 }));
      const jobs = yield* Effect.provide(
        Jobs,
        Jobs.layer.pipe(Layer.provide(stage({ bindings, aws: { lambda: lambda.fake } }))),
      );
      yield* jobs.invoke('deploy', { id: 'd1' });
      const [call] = lambda.inputs();
      assert.include(call, { FunctionName: 'app--test--worker', InvocationType: 'Event' });
      const body = JSON.parse(new TextDecoder().decode(call!.Payload as Uint8Array)) as ReturnType<
        typeof invokePayload
      >;
      assert.match(body.trace ?? '', /^[0-9a-f]{32}$/);
      // `plat jobs invoke` builds the same with core's `invokePayload`, so a handler can't tell them apart.
      assert.deepStrictEqual(body, invokePayload('deploy', { id: 'd1' }, body.trace!));
    }),
  );
});
