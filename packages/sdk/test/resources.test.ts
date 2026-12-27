import { assert, describe, it } from '@effect/vitest';
import {
  type Bindings as StageBindings,
  DEV_STORAGE_PATH,
  type TelemetryEvent,
} from '@ericminassian/platform-core';
import { Cause, DateTime, Effect, Exit, Fiber, Layer, Option, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { defineApp, event, queue } from '../src/config.ts';
import { observability } from '../src/observability.ts';
import { Bindings, PlatformEnv } from '../src/runtime/bindings.ts';
import { AwsClients } from '../src/runtime/clients.ts';
import { newContext, RequestContext } from '../src/runtime/context.ts';
import { JobDelivery } from '../src/runtime/jobs.ts';
import { withPayloads } from '../src/runtime/payloads.ts';
import { TelemetrySink } from '../src/runtime/telemetry.ts';
import { rootSpan } from '../src/runtime/tracer.ts';
import { Events, Metrics, Queues, Secrets, Storage } from '../src/services.ts';
import { captureTelemetry, testBindings } from '../src/testing.ts';
import { type Fakes, recorder, stage, UNSAMPLED } from './support.ts';

const bindings = {
  app: 'todo',
  worker: 'todo--test--worker',
  jobs: {
    queues: ['emails', 'slow'],
    fns: { 'queue:slow': 'todo--test--worker--queue-slow' },
    attempts: {},
    dead: 'https://sqs.us-east-1.amazonaws.com/000000000000/todo--test--jobs--dead',
    group: 'todo--test',
    role: 'arn:aws:iam::000000000000:role/platform/apps/todo--test',
  },
  bus: { name: 'todo--test', arn: 'arn:bus' },
  storage: { bucket: 'storage-bucket', prefix: 'todo/test/', stores: ['uploads'] },
};

/** The live resource services on test bindings and fake AWS clients. */
const resources = (aws: Fakes, overrides: Partial<StageBindings> = {}) =>
  Layer.mergeAll(Queues.layer, Events.layer, Storage.layer, Secrets.layer).pipe(
    Layer.provideMerge(stage({ bindings: { ...bindings, ...overrides }, aws })),
  );

const defect = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : 'succeeded';

describe('Queues', () => {
  it.effect('sends a message as an async invoke of the function its handler runs in', () =>
    Effect.gen(function* () {
      const lambda = recorder(() => ({ StatusCode: 202 }));
      const queues = yield* Effect.provide(Queues, resources({ lambda: lambda.fake }));
      yield* queues.send('emails', { to: 'a' });
      const [invoke] = lambda.inputs();
      assert.include(invoke, { FunctionName: 'todo--test--worker', InvocationType: 'Event' });
      const job = JSON.parse(new TextDecoder().decode(invoke!.Payload as Uint8Array)) as Record<
        string,
        unknown
      >;
      assert.deepInclude(job, {
        __platform: 'job',
        kind: 'queue',
        name: 'emails',
        attempt: 1,
        body: { to: 'a' },
      });
      assert.match(job.trace as string, /^[0-9a-f]{32}$/);
      assert.match(job.id as string, /^m[0-9a-z]{26}$/);

      yield* queues.sendBatch(
        'slow',
        Array.from({ length: 23 }, (_, i) => i),
      );
      assert.deepStrictEqual(
        lambda
          .inputs()
          .slice(1)
          .map((i) => i.FunctionName),
        Array(23).fill('todo--test--worker--queue-slow'),
      );

      assert.match(defect(yield* Effect.exit(queues.send('nope', 1))), /Declared queues: emails, slow/);
      assert.match(
        defect(yield* Effect.exit(queues.send('emails', 'x'.repeat(250 * 1024)))),
        /over the 240 KB limit/,
      );
    }),
  );

  it.effect('sends a delayed message as a one-shot schedule, at least a minute out', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse('2026-11-16T10:00:00Z'));
      const scheduler = recorder();
      const queues = yield* Effect.provide(Queues, resources({ scheduler: scheduler.fake }));
      const before = Date.parse('2026-11-16T10:00:00Z');
      yield* queues.send('emails', { to: 'a' }, { delay: '1 hour' });
      yield* queues.send('emails', { to: 'b' }, { delay: '5 seconds' });
      const [hour, soon] = scheduler.inputs() as Array<{
        Name: string;
        GroupName: string;
        ScheduleExpression: string;
        ActionAfterCompletion: string;
        Target: { Arn: string; RoleArn: string; Input: string; DeadLetterConfig: { Arn: string } };
      }>;
      assert.match(hour!.Name, /^_q-emails-[0-9a-z]{26}$/);
      assert.include(hour, { GroupName: 'todo--test', ActionAfterCompletion: 'DELETE' });
      assert.deepInclude(hour!.Target, {
        Arn: 'arn:aws:lambda:us-east-1:000000000000:function:todo--test--worker',
        RoleArn: 'arn:aws:iam::000000000000:role/platform/apps/todo--test',
        DeadLetterConfig: { Arn: 'arn:aws:sqs:us-east-1:000000000000:todo--test--jobs--dead' },
      });
      assert.deepInclude(JSON.parse(hour!.Target.Input), {
        kind: 'queue',
        name: 'emails',
        body: { to: 'a' },
      });
      const at = (expr: string) => Date.parse(`${expr.slice(3, -1)}Z`);
      assert.strictEqual(at(hour!.ScheduleExpression), before + 3_600_000);
      // Scheduler fires within about a minute and refuses past times: short delays wait a minute.
      assert.strictEqual(at(soon!.ScheduleExpression), before + 60_000);
      assert.match(defect(yield* Effect.exit(queues.send('emails', {}, { delay: -5_000 }))), /delaySeconds/);
    }),
  );

  it.effect('encodes bodies with the queue’s schema, keeping plain JSON as it is', () =>
    Effect.gen(function* () {
      const lambda = recorder(() => ({ StatusCode: 202 }));
      const Job = Schema.Struct({
        to: Schema.String,
        at: Schema.DateTimeUtcFromString,
        n: Schema.FiniteFromString,
      });
      const app = defineApp({
        name: 'todo',
        queues: { emails: queue(Job), slow: queue(Schema.Struct({ to: Schema.String })) },
      });
      const queues = yield* Effect.provide(Queues, resources({ lambda: lambda.fake }));
      // What `toFetchHandler({ app })` and `defineWorker({ app })` install for every fiber.
      const sending = withPayloads(app);
      yield* sending(queues.send('emails', { to: 'a', at: DateTime.makeUnsafe(0), n: 7 }));
      // A body its own schema rejects is a defect, and isn't sent.
      assert.match(
        defect(yield* Effect.exit(sending(queues.send('emails', { to: 'a', at: 'soon', n: 7 })))),
        /queue "emails": the body doesn't match its schema/,
      );
      yield* sending(queues.send('slow', { to: 'b' }));
      const bodies = lambda
        .inputs()
        .map(
          (i) => (JSON.parse(new TextDecoder().decode(i.Payload as Uint8Array)) as { body: unknown }).body,
        );
      assert.deepStrictEqual(bodies, [{ to: 'a', at: '1970-01-01T00:00:00.000Z', n: '7' }, { to: 'b' }]);
    }),
  );
});

/** A lambda fake answering every invoke as accepted. */
const recorderFake = () => ({ StatusCode: 202 });

describe('Events', () => {
  it.effect('publishes events in an envelope and surfaces failures', () =>
    Effect.gen(function* () {
      let fail = false;
      const eventbridge = recorder(() =>
        fail ? { FailedEntryCount: 1, Entries: [{ ErrorCode: 'Throttled' }] } : { FailedEntryCount: 0 },
      );
      const app = defineApp({
        name: 'todo',
        events: { 'order.created': event(Schema.Struct({ id: Schema.FiniteFromString })) },
      });
      const events = yield* Effect.provide(Events, resources({ events: eventbridge.fake }));
      yield* events.publish('order.created', { id: 1 }).pipe(withPayloads(app));
      const entry = (eventbridge.inputs()[0]!.Entries as Record<string, string>[])[0]!;
      assert.include(entry, {
        EventBusName: 'todo--test',
        Source: 'platform.todo',
        DetailType: 'order.created',
      });
      assert.deepInclude(JSON.parse(entry.Detail!), { data: { id: '1' } });
      fail = true;
      assert.match(defect(yield* Effect.exit(events.publish('x', {}))), /Throttled/);
    }),
  );
});

describe('Storage', () => {
  it.effect('scopes keys under the store prefix', () =>
    Effect.gen(function* () {
      const s3 = recorder((cmd) => {
        if (cmd.constructor.name === 'GetObjectCommand')
          throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
        if (cmd.constructor.name === 'ListObjectsV2Command')
          return { Contents: [{ Key: 'todo/test/uploads/a/b.txt', Size: 3 }], NextContinuationToken: 'n' };
        return {};
      });
      const storage = yield* Effect.provide(Storage, resources({ s3: s3.fake }));
      const s = storage.store('uploads');
      yield* s.put('/a/b.txt', 'hey', { contentType: 'text/plain' });
      assert.include(s3.inputs()[0], {
        Bucket: 'storage-bucket',
        Key: 'todo/test/uploads/a/b.txt',
        ContentType: 'text/plain',
      });
      // S3 refuses a file with more than 2 KB of metadata: what put it is cut to fit.
      const tel = captureTelemetry();
      const long = { method: 'GET', path: `/${'é'.repeat(3_000)}`, route: `/${'é'.repeat(3_000)}` };
      yield* s
        .put('b.txt', 'hey')
        .pipe(Effect.provideService(RequestContext, { ...newContext(tel.sink, 0n), request: long }));
      const { Metadata = {} } = s3.inputs()[1] as { Metadata?: Record<string, string> };
      assert.match(Metadata['plat-by'] ?? '', /^route%3AGET%20%2F%C3%A9/);
      assert.isBelow(Object.entries(Metadata).flat().join('').length, 2_048);
      assert.isTrue(Option.isNone(yield* s.get('missing.txt')));
      assert.deepStrictEqual(yield* s.list('a/'), { objects: [{ key: 'a/b.txt', size: 3 }], cursor: 'n' });
      assert.match(defect(yield* Effect.exit(s.put('../escape', 'x'))), /Invalid storage key/);
      assert.match(defect(yield* Effect.exit(storage.store('other').get('x'))), /Declared storage: uploads/);
      assert.match(
        defect(
          yield* Effect.exit(
            (s as unknown as { publicUrl(k: string): Effect.Effect<string> }).publicUrl('a.png'),
          ),
        ),
        /Store "uploads" isn't public/,
      );
    }),
  );

  it.effect('keeps public stores under their own prefix and names their edge URLs', () =>
    Effect.gen(function* () {
      const s3 = recorder();
      const storage = yield* Effect.provide(
        Storage,
        resources(
          { s3: s3.fake },
          {
            app: 'atlas',
            url: 'https://atlas.example.com',
            storage: {
              bucket: 'storage-bucket',
              prefix: 'atlas/test/',
              stores: ['uploads', 'snapshots'],
              public: ['snapshots'],
              publicPrefix: '_public/atlas/test/',
            },
          },
        ),
      );
      const snapshots = storage.store('snapshots') as unknown as {
        put: (k: string, b: string, o: object) => Effect.Effect<void>;
        publicUrl(k: string): Effect.Effect<string>;
      };
      yield* snapshots.put('fires/1105.json', '{}', { cacheControl: 'public, max-age=31536000, immutable' });
      assert.include(s3.inputs()[0], {
        Bucket: 'storage-bucket',
        Key: '_public/atlas/test/snapshots/fires/1105.json',
        ContentType: 'application/json; charset=utf-8',
        CacheControl: 'public, max-age=31536000, immutable',
      });
      yield* storage.store('uploads').put('raw', new Uint8Array([1]));
      assert.include(s3.inputs()[1], {
        Key: 'atlas/test/uploads/raw',
        ContentType: 'application/octet-stream',
      });
      assert.notProperty(s3.inputs()[1], 'CacheControl');
      assert.strictEqual(
        yield* snapshots.publicUrl('fires/today 1.json'),
        'https://atlas.example.com/__platform/storage/snapshots/fires/today%201.json',
      );
      assert.match(defect(yield* Effect.exit(snapshots.publicUrl('a/../b'))), /can't be served/);
    }),
  );

  it.effect('hands out presigned upload URLs, through the router’s relay only under plat dev', () =>
    Effect.gen(function* () {
      // Presigning runs locally: a real client with throwaway credentials, no network.
      const saved = { id: process.env.AWS_ACCESS_KEY_ID, secret: process.env.AWS_SECRET_ACCESS_KEY };
      process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE';
      process.env.AWS_SECRET_ACCESS_KEY = 'secret';
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (saved.id === undefined) delete process.env.AWS_ACCESS_KEY_ID;
          else process.env.AWS_ACCESS_KEY_ID = saved.id;
          if (saved.secret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
          else process.env.AWS_SECRET_ACCESS_KEY = saved.secret;
        }),
      );
      const realS3 = (
        env: Partial<PlatformEnv['Service']>,
        b: Partial<typeof bindings> & Record<string, unknown>,
      ) =>
        Storage.layer.pipe(
          Layer.provide(AwsClients.layer),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Bindings, testBindings({ ...bindings, ...b })),
              PlatformEnv.layerTest(env),
            ),
          ),
        );
      const deployed = yield* Effect.provide(Storage, realS3({}, {}));
      const url = new URL(
        yield* deployed.store('uploads').uploadUrl('covers/a.png', { contentType: 'image/png' }),
      );
      assert.include(url.pathname, 'todo/test/uploads/covers/a.png');
      assert.isTrue(url.searchParams.has('X-Amz-Signature'));
      // Its type is signed: S3 refuses a PUT with another Content-Type, or none.
      assert.strictEqual(url.searchParams.get('X-Amz-SignedHeaders'), 'content-type;host');
      // No checksum of the empty body it was signed with, which isn't the file's.
      assert.deepStrictEqual(
        [...url.searchParams.keys()].filter((k) => k.startsWith('x-amz-checksum')),
        [],
      );
      // Bound to a size: S3 refuses a body whose length doesn't match the signed one.
      const sized = new URL(
        yield* deployed
          .store('uploads')
          .uploadUrl('receipts/r.pdf', { contentType: 'application/pdf', contentLength: 10_485_760 }),
      );
      assert.strictEqual(sized.searchParams.get('X-Amz-SignedHeaders'), 'content-length;content-type;host');
      // Without a type, the browser's is stored as it sends it.
      const untyped = new URL(yield* deployed.store('uploads').uploadUrl('covers/b.bin'));
      assert.strictEqual(untyped.searchParams.get('X-Amz-SignedHeaders'), 'host');
      for (const contentLength of [-1, 2.5, Number.POSITIVE_INFINITY, 5 * 1024 ** 3 + 1])
        assert.match(
          defect(yield* Effect.exit(deployed.store('uploads').uploadUrl('r.pdf', { contentLength }))),
          /contentLength must be a whole number of bytes/,
        );

      // Under `plat dev`, the browser reaches the bucket through the router's relay, which forwards to that URL.
      const local = yield* Effect.provide(
        Storage,
        realS3(
          { storageRelay: true },
          {
            url: 'http://todo.localhost:3000',
            storage: { bucket: 'storage-bucket', prefix: 'todo/local/', stores: ['uploads'] },
          },
        ),
      );
      const relay = new URL(
        yield* local.store('uploads').uploadUrl('covers/a.png', { contentType: 'image/png' }),
      );
      assert.strictEqual(`${relay.origin}${relay.pathname}`, `http://todo.localhost:3000${DEV_STORAGE_PATH}`);
      const to = new URL(relay.searchParams.get('to')!);
      assert.include(to.pathname, 'todo/local/uploads/covers/a.png');
      assert.isTrue(to.searchParams.has('X-Amz-Signature'));
      // Downloads too: a script fetching one (as `Vault.openFile` does) sends an `Origin`.
      const download = new URL(yield* local.store('uploads').downloadUrl('covers/a.png'));
      assert.strictEqual(
        `${download.origin}${download.pathname}`,
        `http://todo.localhost:3000${DEV_STORAGE_PATH}`,
      );
      assert.include(new URL(download.searchParams.get('to')!).pathname, 'todo/local/uploads/covers/a.png');
    }),
  );
});

describe('Secrets', () => {
  it.effect('reads the stage’s value, else the shared one, once per 5 minutes', () =>
    Effect.gen(function* () {
      const ssm = recorder((cmd) => {
        const name = String(cmd.input.Name);
        if (name.includes('/_shared/') && name.endsWith('/API_KEY'))
          return { Parameter: { Value: 'shared-value' } };
        throw Object.assign(new Error('nf'), { name: 'ParameterNotFound' });
      });
      const secrets = yield* Effect.provide(Secrets, resources({ ssm: ssm.fake }));
      const [first, second] = yield* Effect.all([secrets.get('API_KEY'), secrets.get('API_KEY')], {
        concurrency: 2,
      });
      assert.strictEqual(Redacted.value(first), 'shared-value');
      assert.strictEqual(Redacted.value(second), 'shared-value');
      // Asked twice at once, read once.
      assert.deepStrictEqual(
        ssm.inputs().map((i) => i.Name),
        ['/platform/apps/test-app/test/secrets/API_KEY', '/platform/apps/test-app/_shared/secrets/API_KEY'],
      );
      yield* TestClock.adjust('5 minutes');
      yield* secrets.get('API_KEY');
      assert.lengthOf(ssm.inputs(), 4);
      assert.isTrue(Option.isNone(yield* secrets.getOptional('NOPE')));
      assert.match(defect(yield* Effect.exit(secrets.get('NOPE'))), /plat secrets set/);
    }),
  );

  it.effect('reads again after a failed read', () =>
    Effect.gen(function* () {
      let down = true;
      const ssm = recorder(() => {
        if (down) throw Object.assign(new Error('slow down'), { name: 'ThrottlingException' });
        return { Parameter: { Value: 'v' } };
      });
      const secrets = yield* Effect.provide(Secrets, resources({ ssm: ssm.fake }));
      assert.match(defect(yield* Effect.exit(secrets.get('API_KEY'))), /slow down/);
      down = false;
      assert.strictEqual(Redacted.value(yield* secrets.get('API_KEY')), 'v');
    }),
  );
});

describe('AWS calls', () => {
  it.effect('are aborted when their fiber is interrupted', () =>
    Effect.gen(function* () {
      let signal: AbortSignal | undefined;
      const ssm = (_: unknown, options?: { readonly abortSignal?: AbortSignal }) => {
        signal = options?.abortSignal;
        return new Promise(() => {});
      };
      const secrets = yield* Effect.provide(Secrets, resources({ ssm }));
      const fiber = yield* Effect.forkChild(secrets.get('API_KEY'));
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.isFalse(signal?.aborted);
      yield* Fiber.interrupt(fiber);
      assert.isTrue(signal?.aborted);
    }),
  );

  it.effect('are spans under the span that made them', () =>
    Effect.gen(function* () {
      const tel = captureTelemetry({ spans: 'all' });
      const ctx = newContext(tel.sink, 0n, UNSAMPLED);
      const queues = yield* Effect.provide(Queues, resources({ lambda: recorderFake }));
      yield* queues
        .send('emails', { to: 'a' })
        .pipe(
          Effect.withSpan('notify'),
          Effect.provideService(RequestContext, ctx),
          Effect.withParentSpan(rootSpan(ctx)),
          Effect.provide(observability),
        );
      const spans = tel.events.filter((e): e is Extract<TelemetryEvent, { t: 'span' }> => e.t === 'span');
      const notify = spans.find((s) => s.name === 'notify');
      assert.deepStrictEqual(
        spans.map((s) => [s.op, s.name, s.parent]),
        [
          ['queue.send', 'emails', notify!.span],
          ['traced', 'notify', ctx.span],
        ],
      );
    }),
  );
});

describe('telemetry', () => {
  it.effect('writes well-formed metric, log and err lines', () =>
    Effect.gen(function* () {
      const tel = captureTelemetry({ bindings: { app: 'todo', stage: 'prod', revision: 'd9' } });
      const metrics = yield* Metrics;
      yield* Effect.gen(function* () {
        yield* metrics.count('signup');
        yield* metrics.value('order_total', 42.5, 'usd');
        yield* Effect.logInfo('hello').pipe(Effect.annotateLogs({ user: 'u1' }));
        yield* Effect.logError('failed', Cause.fail(new TypeError('bad input')));
      }).pipe(Effect.provide(Layer.merge(observability, tel.layer)));
      const [count, value, info, errLog, err] = tel.events;
      assert.deepInclude(count, {
        _p: 1,
        t: 'metric',
        name: 'signup',
        value: 1,
        app: 'todo',
        stage: 'prod',
        rev: 'd9',
      });
      assert.deepInclude(value, { t: 'metric', name: 'order_total', value: 42.5, unit: 'usd' });
      assert.deepInclude(info, { t: 'log', level: 'info', msg: 'hello', user: 'u1' });
      assert.deepInclude(errLog, { t: 'log', level: 'error', msg: 'failed' });
      assert.deepInclude(err, { t: 'err', source: 'log', name: 'TypeError', message: 'bad input' });
      assert.match((err as { fingerprint: string }).fingerprint, /^[0-9a-f]{8}$/);
      assert.lengthOf(tel.events, 5);
      for (const e of tel.events) assert.isNumber(e.ts);
    }).pipe(Effect.provide(Metrics.layer)),
  );

  it.effect('names an unknown app and stage outside the platform', () =>
    Effect.gen(function* () {
      const lines: TelemetryEvent[] = [];
      const metrics = yield* Metrics;
      const sink = {
        ...captureTelemetry().sink,
        app: 'unknown',
        stage: 'unknown',
        write: (l: TelemetryEvent) => void lines.push(l),
      };
      yield* metrics.count('x').pipe(Effect.provideService(TelemetrySink, sink));
      assert.deepInclude(lines[0], { app: 'unknown', stage: 'unknown' });
    }).pipe(Effect.provide(Metrics.layer)),
  );
});

describe('JobDelivery', () => {
  it.effect('dead-letters with the error’s name and message', () =>
    Effect.gen(function* () {
      const sqs = recorder();
      const delivery = yield* Effect.provide(JobDelivery, stage({ bindings, aws: { sqs: sqs.fake } }));
      yield* delivery.deadLetter(
        { __platform: 'job', kind: 'queue', name: 'emails', id: 'm1', attempt: 5, sentAt: 1 },
        new TypeError('bad'),
      );
      assert.deepInclude(JSON.parse(sqs.inputs()[0]!.MessageBody as string), {
        v: 1,
        error: { name: 'TypeError', message: 'bad' },
      });
    }),
  );
});
