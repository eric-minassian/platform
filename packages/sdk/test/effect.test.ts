import { gzipSync } from 'node:zlib';
import { it } from '@effect/vitest';
import { type TelemetryEvent, UNAUTHORIZED_BODY } from '@ericminassian/platform-core';
import { Cause, Effect, Exit, Layer, Option, Redacted, Schema } from 'effect';
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { afterEach, describe, expect } from 'vitest';
import {
  Authentication,
  CurrentUser,
  Db,
  defineWorker,
  Jobs,
  Platform,
  type QueueMessage,
  Queues,
  Secrets,
  Storage,
  toFetchHandler,
  Unauthorized,
  type User,
} from '../src/index.ts';
import { uninstallConsoleCapture } from '../src/runtime/telemetry.ts';
import { uninstallFetchInstrumentation } from '../src/runtime/tracer.ts';
import { createWorkerHandler } from '../src/runtime/worker.ts';
import { captureTelemetry, PlatformTest, type TelemetryCapture } from '../src/testing.ts';
import { batchContract, countersContract, dbContract, transactContract } from './effect-db-contract.ts';
import { recorder, stage } from './support.ts';

const linesOf = (telemetry: TelemetryCapture, t: TelemetryEvent['t']) =>
  telemetry.events.filter((e) => e.t === t);

describe('Db in memory', () => {
  it.effect('behaves like DynamoDB', () => dbContract('notes').pipe(Effect.provide(Db.layerMemory())));
  it.effect('writes batches like DynamoDB', () =>
    batchContract('notes').pipe(Effect.provide(Db.layerMemory())),
  );
  it.effect('runs transactions like DynamoDB', () =>
    transactContract('notes').pipe(Effect.provide(Db.layerMemory())),
  );

  it.effect('a transaction whose row fails to build writes nothing', () =>
    Effect.gen(function* () {
      const db = yield* Db;
      const Doc = Schema.Struct({ id: Schema.String, group: Schema.Boolean, title: Schema.String });
      const plain = db.collection('docs', { schema: Doc, partition: 'id' });
      // Another handle indexes a field the stored document holds as a boolean, which no key can be.
      const indexed = db.collection('docs', {
        schema: Doc,
        partition: 'id',
        indexes: { byGroup: { slot: 1, partition: 'group' } },
      });
      yield* plain.put({ id: 'a', group: true, title: 'old' });
      const exit = yield* Effect.exit(
        db.transact([
          plain.tx.put({ id: 'b', group: false, title: 'new' }),
          indexed.tx.update({ id: 'a' }, { title: 'new' }),
        ]),
      );
      expect(Exit.hasDies(exit)).toBe(true);
      expect(yield* plain.get({ id: 'b' })).toEqual(Option.none());
      expect(Option.map(yield* plain.get({ id: 'a' }), (d) => d.title)).toEqual(Option.some('old'));
    }).pipe(Effect.provide(Db.layerMemory())),
  );

  it.effect('transact refuses writes made by another Db', () =>
    Effect.gen(function* () {
      const Doc = Schema.Struct({ id: Schema.String });
      const write = yield* Effect.provide(
        Db.useSync((db) => db.collection('docs', { schema: Doc, partition: 'id' }).tx.put({ id: 'a' })),
        Db.layerMemory(),
      );
      const exit = yield* Effect.exit(
        Effect.provide(
          Db.use((db) => db.transact([write])),
          Db.layerMemory(),
        ),
      );
      expect(Exit.hasDies(exit)).toBe(true);
      expect(Exit.isFailure(exit) && String(Cause.squash(exit.cause))).toMatch(/writes from this database/);
    }),
  );

  it.effect('increments and updates conditionally like DynamoDB', () =>
    countersContract('mem').pipe(Effect.provide(Db.layerMemory())),
  );
});

describe('toFetchHandler', () => {
  class Gone extends Schema.TaggedError<Gone, { readonly brand: unique symbol }>()(
    'Gone',
    {},
    { httpApiStatus: 410 },
  ) {}

  const Api = HttpApi.make('test')
    .add(
      HttpApiGroup.make('public', { topLevel: true }).add(
        HttpApiEndpoint.get('hello', '/hello/:name', {
          params: { name: Schema.String },
          success: Schema.String,
        }),
        HttpApiEndpoint.get('crash', '/crash', { success: Schema.String }),
        HttpApiEndpoint.get('gone', '/gone', { success: Schema.String, error: Gone }),
        HttpApiEndpoint.post('echo', '/echo', {
          payload: Schema.Struct({ n: Schema.Finite }),
          success: Schema.Finite,
        }),
      ),
    )
    .add(
      HttpApiGroup.make('private', { topLevel: true })
        .add(HttpApiEndpoint.get('me', '/me', { success: Schema.String }))
        .middleware(Authentication),
    )
    .prefix('/api');

  const Handlers = Layer.mergeAll(
    HttpApiBuilder.group(Api, 'public', (handlers) =>
      handlers
        .handle('hello', ({ params }) =>
          Effect.logInfo('greeting').pipe(
            Effect.annotateLogs({ name: params.name }),
            Effect.as(`hi ${params.name}`),
          ),
        )
        .handle('crash', () => Effect.die(new Error('kaboom 42')))
        .handle('gone', () => Effect.fail(new Gone()))
        .handle('echo', ({ payload }) => Effect.succeed(payload.n)),
    ),
    HttpApiBuilder.group(Api, 'private', (handlers) =>
      handlers.handle('me', () => Effect.map(CurrentUser, (u) => u.id)),
    ),
  );

  const alice: User = { id: 'alice', groups: [], mfa: false };
  /** Runs `body` against the app behind the server wrapper; `get` asks it for `path`. */
  const withServer = (
    body: (
      get: (path: string, init?: RequestInit) => Promise<Response>,
      ofType: (t: TelemetryEvent['t']) => TelemetryEvent[],
    ) => Promise<void>,
  ) =>
    Effect.gen(function* () {
      const { fetch, telemetry } = yield* PlatformTest.fetch(
        toFetchHandler(
          HttpApiBuilder.layer(Api).pipe(
            Layer.provide(Handlers),
            Layer.provide(Platform.layerMemory({ users: [alice] })),
          ),
        ),
        { bindings: { app: 'todo' } },
      );
      yield* Effect.promise(() =>
        body(
          (path, init) => fetch(new Request(`http://localhost${path}`, init)),
          (t) => linesOf(telemetry, t),
        ),
      );
    });

  it.live('records route patterns and writes Effect logs as platform log lines', () =>
    withServer(async (get, ofType) => {
      const res = await get('/api/hello/ada');
      expect(await res.json()).toBe('hi ada');
      expect(ofType('req')).toMatchObject([{ route: '/api/hello/:name', status: 200 }]);
      const [log] = ofType('log');
      expect(log).toMatchObject({
        level: 'info',
        msg: 'greeting',
        name: 'ada',
        trace: ofType('req')[0]!.trace,
      });
    }),
  );

  it.live('reports a defect once, with its own stack, and answers 500', () =>
    withServer(async (get, ofType) => {
      const res = await get('/api/crash');
      expect(res.status).toBe(500);
      const errors = ofType('err');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        source: 'http',
        name: 'Error',
        message: 'kaboom 42',
        route: '/api/crash',
      });
      expect((errors[0] as { stack?: string }).stack).toContain('effect.test.ts');
    }),
  );

  it.live('answers declared errors and bad requests without recording errors', () =>
    withServer(async (get, ofType) => {
      expect((await get('/api/gone')).status).toBe(410);
      const bad = await get('/api/echo', {
        method: 'POST',
        body: '{bad',
        headers: { 'content-type': 'application/json' },
      });
      expect(bad.status).toBe(400);
      const wrong = await get('/api/echo', {
        method: 'POST',
        body: '{"n":"x"}',
        headers: { 'content-type': 'application/json' },
      });
      expect(wrong.status).toBe(400);
      expect(ofType('err')).toEqual([]);
    }),
  );

  it.live('requires sign-in behind Authentication, with the platform 401 body', () =>
    withServer(async (get) => {
      const signedOut = await get('/api/me');
      expect(signedOut.status).toBe(401);
      const body = await signedOut.json();
      expect(body).toEqual(UNAUTHORIZED_BODY);
      expect(Schema.decodeUnknownSync(Unauthorized)(body)).toBeInstanceOf(Unauthorized);

      const signedIn = await get('/api/me', { headers: { authorization: 'Bearer alice' } });
      expect(await signedIn.json()).toBe('alice');
    }),
  );
});

describe('defineWorker', () => {
  class Bounced extends Schema.TaggedError<Bounced, { readonly brand: unique symbol }>()('Bounced', {
    message: Schema.String,
  }) {}
  const job = (id: string, body: unknown, attempt: number) => ({
    __platform: 'job',
    kind: 'queue',
    name: 'emails',
    id,
    attempt,
    sentAt: 1_700_000_000_000,
    body,
  });
  const bindings = {
    app: 'todo',
    worker: 'todo--test--worker',
    jobs: {
      queues: ['emails'],
      fns: {},
      attempts: {},
      dead: 'https://sqs/todo--test--jobs--dead',
      group: 'todo--test',
      role: 'arn:role',
    },
  };
  let telemetry: TelemetryCapture;
  let scheduler: ReturnType<typeof recorder>;
  /** The Lambda handler for `worker`, on the stage's infrastructure over fake AWS. */
  const lambda = (worker: Parameters<typeof createWorkerHandler>[0]) => {
    telemetry = captureTelemetry({ bindings });
    scheduler = recorder();
    return createWorkerHandler(
      worker,
      Layer.mergeAll(stage({ bindings, aws: { scheduler: scheduler.fake } }), telemetry.layer),
    );
  };
  afterEach(() => {
    uninstallConsoleCapture();
    uninstallFetchInstrumentation();
  });

  it('runs handlers on one runtime and retries the jobs whose effect fails', async () => {
    let builds = 0;
    const seen: unknown[] = [];
    const handler = lambda(
      defineWorker({
        // Built once, however many jobs run. (No `layerMemory`: its in-memory delivery would take the retry.)
        layer: Layer.effectDiscard(Effect.sync(() => void builds++)),
        queues: {
          emails: (message: QueueMessage<{ to?: string; fail?: boolean }>, ctx) =>
            message.body.fail
              ? Effect.fail(new Bounced({ message: 'bounced' }))
              : Effect.sync(() => {
                  seen.push({ body: message.body, attempt: message.attempt, trace: ctx.trace.length });
                }),
        },
        invoke: { double: (payload: number) => Effect.succeed(payload * 2) },
      }),
    );

    expect(await handler(job('a', { to: 'x' }, 3), {})).toBeUndefined();
    // A failed run isn't the invocation's failure: its next attempt is scheduled instead.
    expect(await handler(job('b', { fail: true }, 3), {})).toBeUndefined();
    expect(await handler({ __platform: 'invoke', name: 'double', payload: 21 }, {})).toBe(42);
    expect(seen).toEqual([{ body: { to: 'x' }, attempt: 3, trace: 32 }]);
    expect(builds).toBe(1);
    expect(linesOf(telemetry, 'err')).toMatchObject([
      { source: 'job', message: 'bounced', job: 'queue:emails' },
    ]);
    const [scheduled] = scheduler.inputs('CreateScheduleCommand');
    expect(JSON.parse((scheduled!.Target as { Input: string }).Input)).toMatchObject({
      id: 'b',
      attempt: 4,
    });
  });

  it('hands CloudWatch Logs batches to the logs handler, failing the delivery when it fails', async () => {
    const messages: string[] = [];
    const handler = lambda(
      defineWorker({
        layer: Platform.layerMemory(),
        logs: (batch) =>
          batch.logGroup.endsWith('/broken')
            ? Effect.fail(new Bounced({ message: 'unreadable' }))
            : Effect.sync(() => {
                messages.push(...batch.logEvents.map((e) => `${batch.logGroup} ${e.message}`));
              }),
      }),
    );
    const delivery = (logGroup: string) => ({
      awslogs: {
        data: gzipSync(
          JSON.stringify({
            messageType: 'DATA_MESSAGE',
            logGroup,
            logStream: 's',
            logEvents: [{ id: '1', timestamp: 1, message: 'hello' }],
          }),
        ).toString('base64'),
      },
    });

    await handler(delivery('/platform/apps/todo/prod/web'), {});
    expect(messages).toEqual(['/platform/apps/todo/prod/web hello']);
    await expect(handler(delivery('/platform/apps/todo/prod/broken'), {})).rejects.toThrow('unreadable');
  });
});

describe('Platform.layerMemory', () => {
  it.effect('records sends and serves secrets, stores and users', () =>
    Effect.gen(function* () {
      const memory = yield* Platform.Memory;
      yield* (yield* Queues).send('emails', { to: 'a' }, { delay: '1 minute' });
      expect(yield* memory.sent).toEqual([{ queue: 'emails', body: { to: 'a' }, delaySeconds: 60 }]);
      yield* (yield* Jobs).invoke('reindex', { id: 1 });
      expect(yield* memory.invoked).toEqual([{ name: 'reindex', payload: { id: 1 } }]);

      const secrets = yield* Secrets;
      expect(Option.map(yield* secrets.getOptional('KEY'), Redacted.value)).toEqual(Option.some('v'));
      expect(yield* secrets.getOptional('OTHER')).toEqual(Option.none());

      const uploads = (yield* Storage).store('uploads');
      for (const k of ['a/1.txt', 'a/2.txt', 'b/3.txt']) yield* uploads.put(k, k);
      expect(yield* uploads.getText('a/2.txt')).toEqual(Option.some('a/2.txt'));
      const first = yield* uploads.list('a/', { limit: 1 });
      expect(first.objects.map((o) => o.key)).toEqual(['a/1.txt']);
      const rest = yield* uploads.list('a/', { cursor: first.cursor! });
      expect(rest.objects.map((o) => o.key)).toEqual(['a/2.txt']);
      expect((yield* Effect.exit(uploads.put('../escape', 'x')))._tag).toBe('Failure');
      expect(yield* uploads.publicUrl('a/1 2.txt')).toBe(
        'http://test-app.localhost:3000/__platform/storage/uploads/a/1%202.txt',
      );
      // An upload URL bound to a size names it; one S3 couldn't sign is a defect, as deployed.
      expect(yield* uploads.uploadUrl('r/1.pdf')).toBe('memory://uploads/r/1.pdf');
      expect(yield* uploads.uploadUrl('r/1.pdf', { contentLength: 10_000_000 })).toBe(
        'memory://uploads/r/1.pdf?content-length=10000000',
      );
      for (const contentLength of [-1, 1.5, Number.NaN, 6 * 1024 ** 3]) {
        const exit = yield* Effect.exit(uploads.uploadUrl('r/1.pdf', { contentLength }));
        expect(exit._tag === 'Failure' && Cause.hasDies(exit.cause)).toBe(true);
      }

      // A PUT to it is held to what it was signed for, as S3 holds a presigned one.
      const signed = yield* uploads.uploadUrl('r/2.pdf', {
        contentType: 'application/pdf',
        contentLength: 3,
      });
      expect(signed).toBe('memory://uploads/r/2.pdf?content-type=application%2Fpdf&content-length=3');
      expect(yield* memory.upload(signed, 'abc', { contentType: 'text/javascript' })).toBe(403);
      expect(yield* memory.upload(signed, 'abc')).toBe(403);
      expect(yield* memory.upload(signed, 'abcd', { contentType: 'application/pdf' })).toBe(403);
      expect(yield* uploads.get('r/2.pdf')).toEqual(Option.none());
      expect(yield* memory.upload(signed, 'abc', { contentType: 'application/pdf' })).toBe(200);
      expect(yield* uploads.getText('r/2.pdf')).toEqual(Option.some('abc'));
      // Without a type, whatever the browser sends is taken, as deployed.
      expect(
        yield* memory.upload(yield* uploads.uploadUrl('r/3 a.txt'), 'x', { contentType: 'text/html' }),
      ).toBe(200);
      expect(yield* uploads.getText('r/3 a.txt')).toEqual(Option.some('x'));
    }).pipe(Effect.provide(Platform.layerMemory({ secrets: { KEY: 'v' } }))),
  );

  it.effect('is every service’s own layerMemory, which record to one Memory when built together', () =>
    Effect.gen(function* () {
      yield* (yield* Queues).send('emails', { to: 'a' });
      yield* (yield* Jobs).invoke('reindex', { id: 1 });
      const memory = yield* Platform.Memory;
      expect(yield* memory.sent).toEqual([{ queue: 'emails', body: { to: 'a' } }]);
      expect(yield* memory.invoked).toEqual([{ name: 'reindex', payload: { id: 1 } }]);
      // A service used alone needs nothing else.
      const value = yield* Secrets.use((secrets) => secrets.get('KEY')).pipe(
        Effect.provide(Secrets.layerMemory({ secrets: { KEY: 'v' } })),
      );
      expect(Redacted.value(value)).toBe('v');
    }).pipe(Effect.provide(Layer.mergeAll(Queues.layerMemory, Jobs.layerMemory))),
  );

  it.effect('starts empty, even built inside another', () =>
    Effect.gen(function* () {
      yield* (yield* Queues).send('emails', { to: 'outer' });
      const inner = yield* Effect.gen(function* () {
        yield* (yield* Queues).send('emails', { to: 'inner' });
        return yield* (yield* Platform.Memory).sent;
      }).pipe(Effect.provide(Platform.layerMemory()));
      expect(inner).toEqual([{ queue: 'emails', body: { to: 'inner' } }]);
      expect(yield* (yield* Platform.Memory).sent).toEqual([{ queue: 'emails', body: { to: 'outer' } }]);
    }).pipe(Effect.provide(Platform.layerMemory())),
  );
});
