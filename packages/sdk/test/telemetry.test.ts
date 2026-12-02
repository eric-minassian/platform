import { stripVTControlCharacters } from 'node:util';
import { assert, describe, it } from '@effect/vitest';
import {
  invokePayload,
  SLOW_TRACE_MS,
  type TelemetryEvent,
  traceSampled,
} from '@ericminassian/platform-core';
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpRouter, HttpServerResponse } from 'effect/http';
import { TestClock } from 'effect/testing';
import { toFetchHandler } from '../src/http.ts';
import { observability } from '../src/observability.ts';
import { newContext, RequestContext } from '../src/runtime/context.ts';
import { emit, MAX_HELD_SPANS, prettyLine } from '../src/runtime/telemetry.ts';
import {
  installFetchInstrumentation,
  rootSpan,
  sdkSpan,
  uninstallFetchInstrumentation,
} from '../src/runtime/tracer.ts';
import { captureTelemetry, PlatformTest, type TelemetryCapture, runJob } from '../src/testing.ts';
import { defineWorker } from '../src/worker.ts';
import { SAMPLED, UNSAMPLED } from './support.ts';

class Throttled extends Schema.TaggedError<Throttled, { readonly brand: unique symbol }>()('Throttled', {
  message: Schema.String,
}) {}

const bindings = {
  app: 'todo',
  stage: 'prod',
  revision: 'd01m7gsrgesfbngnr0s9yseggvm',
  url: 'https://todo.ericminassian.com',
  host: 'todo.ericminassian.com',
};

const ofType =
  (tel: TelemetryCapture) =>
  <T extends TelemetryEvent['t']>(t: T) =>
    tel.events.filter((e): e is Extract<TelemetryEvent, { t: T }> => e.t === t);

/** An SDK call that takes `ms` on the test's clock. */
const call = (op: string, name: string, ms = 4) => TestClock.adjust(ms).pipe(sdkSpan(op, name));

/** An app whose one route makes three calls, runs `more`, then answers `status`. */
const appOf = (options: { status?: number; more?: Effect.Effect<unknown> } = {}) =>
  toFetchHandler(
    HttpRouter.add(
      'GET',
      '/api/todos',
      Effect.gen(function* () {
        yield* call('db.get', 'users');
        yield* call('db.query', 'todos');
        yield* call('db.put', 'todos');
        if (options.more) yield* options.more;
        const body = JSON.stringify({ items: [] });
        return HttpServerResponse.text(body, {
          status: options.status ?? 200,
          contentType: 'application/json',
          headers: { 'content-length': String(body.length) },
        });
      }),
    ),
  );

/** The wrapper over an app made as `appOf(options)`, writing to `telemetry`. */
const serving = (telemetry: TelemetryCapture, options?: Parameters<typeof appOf>[0]) =>
  Effect.map(
    PlatformTest.fetch(appOf(options), { bindings, telemetry }),
    ({ fetch }) =>
      (trace: string) =>
        Effect.promise(() =>
          fetch(
            new Request('https://todo.ericminassian.com/api/todos', {
              headers: { 'x-platform-trace': trace, 'cloudfront-viewer-country': 'US' },
            }),
          ),
        ),
  );

const capture = (options: Parameters<typeof captureTelemetry>[0] = {}) =>
  captureTelemetry({ bindings, ...options });

describe('spans of a request or job', () => {
  it('use trace ids on both sides of the sample', () => {
    assert.isTrue(traceSampled(SAMPLED));
    assert.isFalse(traceSampled(UNSAMPLED));
  });

  it.effect('are counted on the line of a request that passed', () =>
    Effect.gen(function* () {
      const tel = capture();
      yield* (yield* serving(tel))(UNSAMPLED);
      assert.deepStrictEqual(ofType(tel)('span'), []);
      const [req] = ofType(tel)('req');
      assert.include(req, { status: 200, trace: UNSAMPLED, calls: 3, callMs: 12 });
      // Nothing points to the request's own span id, so it isn't written.
      assert.notProperty(req, 'span');
    }),
  );

  it.effect('are written for a request that failed', () =>
    Effect.gen(function* () {
      const tel = capture();
      yield* (yield* serving(tel, { status: 503 }))(UNSAMPLED);
      const [req] = ofType(tel)('req');
      assert.notProperty(req, 'calls');
      assert.deepStrictEqual(
        ofType(tel)('span').map((s) => s.op),
        ['db.get', 'db.query', 'db.put'],
      );
      for (const s of ofType(tel)('span')) assert.include(s, { trace: UNSAMPLED, parent: req!.span });
      // Spans come before their request's line, and keep the time each ended.
      assert.deepStrictEqual(
        tel.events.map((e) => e.t),
        ['span', 'span', 'span', 'err', 'req'],
      );
      assert.deepStrictEqual(
        ofType(tel)('span').map((s) => [s.start, s.dur]),
        [
          [0, 4],
          [4, 4],
          [8, 4],
        ],
      );
    }),
  );

  it.effect('are written for a request that reported an error, even one it answered', () =>
    Effect.gen(function* () {
      const tel = capture();
      const more = Effect.logError('lookup failed', Cause.fail(new Error('stale cache')));
      yield* (yield* serving(tel, { more }))(UNSAMPLED);
      assert.strictEqual(ofType(tel)('req')[0]?.status, 200);
      assert.lengthOf(ofType(tel)('span'), 3);
      assert.include(ofType(tel)('err')[0], { source: 'log', message: 'stale cache', route: '/api/todos' });
    }),
  );

  it.effect(`are written for a request that took ${SLOW_TRACE_MS} ms or longer`, () =>
    Effect.gen(function* () {
      const tel = capture();
      // Three calls of 4 ms, then one that brings the request to 999 ms, then to 1,000 ms.
      for (const ms of [987, 988])
        yield* (yield* serving(tel, { more: call('fetch', 'GET x', ms) }))(UNSAMPLED);
      assert.deepStrictEqual(
        ofType(tel)('req').map((r) => [r.dur, r.calls]),
        [
          [999, 4],
          [SLOW_TRACE_MS, undefined],
        ],
      );
      assert.lengthOf(ofType(tel)('span'), 4);
    }),
  );

  it.effect('are written on every hop of a sampled trace, and on none of another', () =>
    Effect.gen(function* () {
      const tel = capture();
      const worker = defineWorker({
        layer: Layer.empty,
        invoke: { refresh: () => call('db.query', 'feeds') },
      });
      const request = yield* serving(tel);
      for (const trace of [SAMPLED, UNSAMPLED]) {
        yield* request(trace);
        yield* runJob(worker, invokePayload('refresh', null, trace)).pipe(Effect.provide(tel.layer));
      }
      const spansOf = (trace: string) => ofType(tel)('span').filter((s) => s.trace === trace);
      assert.deepStrictEqual(
        spansOf(SAMPLED).map((s) => s.op),
        ['db.get', 'db.query', 'db.put', 'db.query'],
      );
      assert.deepStrictEqual(spansOf(UNSAMPLED), []);
      const jobs = ofType(tel)('job');
      assert.deepStrictEqual(
        jobs.map((j) => [j.trace, j.kind, j.calls]),
        [
          [SAMPLED, 'invoke', undefined],
          [UNSAMPLED, 'invoke', 1],
        ],
      );
      assert.strictEqual(spansOf(SAMPLED).at(-1)!.parent, jobs[0]!.span);
    }),
  );

  it.effect('are written for a job that failed', () =>
    Effect.gen(function* () {
      const tel = capture();
      const worker = defineWorker({
        layer: Layer.empty,
        invoke: {
          refresh: () =>
            Effect.andThen(call('db.query', 'feeds'), Effect.fail(new Throttled({ message: 'feed down' }))),
        },
      });
      const run = yield* runJob(worker, invokePayload('refresh', null, UNSAMPLED)).pipe(
        Effect.provide(tel.layer),
      );
      assert.strictEqual(run.status, 'error');
      const [job] = ofType(tel)('job');
      assert.include(job, { status: 'error' });
      assert.deepStrictEqual(
        ofType(tel)('span').map((s) => [s.op, s.parent]),
        [['db.query', job!.span]],
      );
    }),
  );

  it.effect(`are held up to ${MAX_HELD_SPANS}, and the rest counted`, () =>
    Effect.gen(function* () {
      const tel = capture();
      const more = Effect.forEach(Array.from({ length: MAX_HELD_SPANS }), () => call('db.get', 'items'), {
        discard: true,
      });
      yield* (yield* serving(tel, { status: 500, more }))(UNSAMPLED);
      assert.lengthOf(ofType(tel)('span'), MAX_HELD_SPANS);
      assert.include(ofType(tel)('req')[0], { calls: 3, callMs: 12 });
    }),
  );

  it.effect('that end after their request follow the choice it made', () =>
    Effect.gen(function* () {
      const tel = capture();
      const late: Array<Fiber.Fiber<unknown>> = [];
      for (const trace of [SAMPLED, UNSAMPLED]) {
        const started = yield* Deferred.make<void>();
        const more = Effect.forkDetach(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.sleep('5 millis')),
            sdkSpan('queue.send', 'emails'),
          ),
        ).pipe(Effect.map((fiber) => void late.push(fiber)));
        yield* (yield* serving(tel, { more }))(trace);
        yield* Deferred.await(started);
      }
      yield* TestClock.adjust('5 millis');
      yield* Fiber.joinAll(late);
      assert.deepStrictEqual(
        ofType(tel)('span')
          .filter((s) => s.op === 'queue.send')
          .map((s) => s.trace),
        [SAMPLED],
      );
    }),
  );

  it.effect('nest under the span that made them, as a unit of work’s do', () =>
    Effect.gen(function* () {
      const tel = capture();
      const worker = defineWorker({
        layer: Layer.empty,
        invoke: {
          flush: (fail: boolean) =>
            call('db.putMany', 'positions').pipe(
              Effect.andThen(fail ? Effect.fail(new Throttled({ message: 'slow down' })) : Effect.void),
              Effect.withSpan('flush'),
            ),
        },
      });
      const ok = yield* runJob(worker, invokePayload('flush', false, UNSAMPLED)).pipe(
        Effect.provide(tel.layer),
      );
      const failed = yield* runJob(worker, invokePayload('flush', true, UNSAMPLED)).pipe(
        Effect.provide(tel.layer),
      );
      assert.strictEqual(ok.status, 'ok');
      assert.strictEqual(failed.status, 'error');
      const jobs = ofType(tel)('job');
      assert.deepStrictEqual(
        jobs.map((j) => [j.status, j.calls]),
        [
          ['ok', 2],
          ['error', undefined],
        ],
      );
      assert.notProperty(jobs[0], 'span');
      assert.match(jobs[1]!.span!, /^[0-9a-f]{16}$/);
      const [putMany, flush] = ofType(tel)('span');
      assert.include(flush, { op: 'traced', name: 'flush', status: 'error', parent: jobs[1]!.span });
      assert.include(putMany, { op: 'db.putMany', status: 'ok', parent: flush!.span });
    }),
  );

  it.effect('are written as they end in a context no request or job ends', () =>
    Effect.gen(function* () {
      const tel = capture();
      const ctx = newContext(tel.sink, 0n, UNSAMPLED);
      yield* call('db.get', 'users').pipe(
        Effect.provideService(RequestContext, ctx),
        Effect.withParentSpan(rootSpan(ctx)),
        Effect.provide(observability),
      );
      assert.deepStrictEqual(
        ofType(tel)('span').map((s) => [s.op, s.trace, s.parent]),
        [['db.get', UNSAMPLED, ctx.span]],
      );
    }),
  );

  it.effect('are all written as they end under plat dev', () =>
    Effect.gen(function* () {
      const tel = capture({ pretty: true });
      yield* (yield* serving(tel))(UNSAMPLED);
      assert.deepStrictEqual(
        tel.events.map((e) => e.t),
        ['span', 'span', 'span', 'req'],
      );
      assert.notProperty(ofType(tel)('req')[0], 'calls');
    }),
  );
});

describe('outgoing calls', () => {
  // `FetchHttpClient` reads `globalThis.fetch` on each request (since Effect 4.1.6), so its
  // calls go through the platform's instrumented `fetch`: each is one `fetch` span.
  const withFetch = <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const original = globalThis.fetch;
        globalThis.fetch = async () => new Response('ok');
        installFetchInstrumentation();
        return original;
      }),
      () => self,
      (original) =>
        Effect.sync(() => {
          uninstallFetchInstrumentation();
          globalThis.fetch = original;
        }),
    );

  it.effect('are spans under the span that made them, once each', () =>
    withFetch(
      Effect.gen(function* () {
        const tel = capture({ spans: 'all' });
        const more = Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient;
          yield* http.get('https://api.example.com/v1/items?token=secret');
          yield* Effect.promise(() => fetch('https://other.example.com:8443/x', { method: 'POST' }));
        }).pipe(Effect.withSpan('sync'), Effect.provide(FetchHttpClient.layer), Effect.orDie);
        yield* (yield* serving(tel, { more }))(UNSAMPLED);
        const spans = ofType(tel)('span');
        const sync = spans.find((s) => s.op === 'traced' && s.name === 'sync');
        assert.deepStrictEqual(
          spans.filter((s) => s.op === 'fetch').map((s) => [s.name, s.parent]),
          [
            ['GET api.example.com', sync!.span],
            ['POST other.example.com:8443', sync!.span],
          ],
        );
      }),
    ),
  );
});

describe('lines', () => {
  it('leave out a path that is its route and a first attempt', () => {
    const tel = capture();
    const req = { method: 'GET', status: 200, dur: 3 };
    emit(tel.sink, undefined, 'req', { ...req, route: '/api/todos', path: '/api/todos' });
    emit(tel.sink, undefined, 'req', { ...req, route: '/api/todos/:id', path: '/api/todos/42' });
    const job = { kind: 'queue', name: 'emails', status: 'ok', dur: 3 } as const;
    emit(tel.sink, undefined, 'job', { ...job, attempt: 1 });
    emit(tel.sink, undefined, 'job', { ...job, attempt: 3 });
    const [first, second] = ofType(tel)('req');
    assert.notProperty(first, 'path');
    assert.include(second, { path: '/api/todos/42' });
    const [once, third] = ofType(tel)('job');
    assert.notProperty(once, 'attempt');
    assert.include(third, { attempt: 3 });
  });

  it('read as one line each under plat dev', () => {
    const plain = (e: TelemetryEvent) => stripVTControlCharacters(prettyLine(e));
    const base = {
      _p: 1 as const,
      ts: Date.UTC(2026, 10, 16, 9, 30),
      app: 'todo',
      stage: 'local',
      rev: 'd1',
    };
    assert.strictEqual(
      plain({ ...base, t: 'env', event: 'start', runtime: 'worker', initMs: 40 }),
      '09:30:00.000 worker start (40ms)',
    );
    assert.strictEqual(
      plain({ ...base, t: 'job', kind: 'queue', name: 'emails', status: 'ok', dur: 12.5 }),
      '09:30:00.000 queue:emails ok 12.5ms',
    );
    assert.strictEqual(
      plain({ ...base, t: 'job', kind: 'cron', name: 'listen', status: 'error', dur: 185_000 }),
      '09:30:00.000 cron:listen error 3m 05s',
    );
  });

  it.effect('pin the bytes a typical request writes', () =>
    Effect.gen(function* () {
      // The same request (three calls, a 200) wrote four lines, 1,060 bytes, before spans were held
      // and lines compacted. CloudWatch Logs bills each byte, plus 26 bytes per line.
      yield* TestClock.setTime(Date.parse('2026-11-16T12:00:00Z'));
      const tel = capture();
      const written = () => tel.events.map((e) => `${JSON.stringify(e)}\n`);
      const bytes = (lines: string[]) => lines.reduce((n, l) => n + Buffer.byteLength(l), 0);
      const request = yield* serving(tel);

      yield* request(UNSAMPLED);
      yield* request(UNSAMPLED); // warm
      const warm = written().slice(1);
      assert.deepStrictEqual(warm, [
        '{"_p":1,"t":"req","ts":1794830400024,"app":"todo","stage":"prod","rev":"d01m7gsrgesfbngnr0s9yseggvm","trace":"0123456789abcdef0123456789abcdef","method":"GET","route":"/api/todos","status":200,"dur":12,"bytes":12,"country":"US","calls":3,"callMs":12}\n',
      ]);
      assert.strictEqual(bytes(warm), 251);

      tel.events.length = 0;
      yield* request(SAMPLED);
      assert.lengthOf(written(), 4);
      assert.strictEqual(bytes(written()), 1_040);
    }),
  );
});

describe('Effect.withSpan', () => {
  it.effect('inside a job is a span of its trace, under the span it ran in', () =>
    Effect.gen(function* () {
      const tel = capture();
      const worker = defineWorker({
        layer: Layer.empty,
        invoke: {
          refresh: () =>
            call('db.query', 'feeds').pipe(
              Effect.withSpan('load'),
              Effect.andThen(Effect.void.pipe(Effect.withSpan('store'))),
            ),
        },
      });
      yield* runJob(worker, invokePayload('refresh', null, SAMPLED)).pipe(Effect.provide(tel.layer));
      const [job] = ofType(tel)('job');
      const [query, load, store] = ofType(tel)('span');
      assert.deepStrictEqual(
        [query, load, store].map((s) => [s!.op, s!.name]),
        [
          ['db.query', 'feeds'],
          ['traced', 'load'],
          ['traced', 'store'],
        ],
      );
      assert.strictEqual(query!.parent, load!.span);
      assert.strictEqual(load!.parent, job!.span);
      assert.strictEqual(store!.parent, job!.span);
    }),
  );

  it.effect('outside a request or job runs the effect as it is, and writes nothing', () =>
    Effect.gen(function* () {
      const tel = capture();
      assert.strictEqual(yield* Effect.succeed(7).pipe(Effect.withSpan('batch')), 7);
      const error = new Throttled({ message: 'slow down' });
      const exit = yield* Effect.exit(Effect.fail(error).pipe(Effect.withSpan('batch')));
      assert.strictEqual(Exit.isFailure(exit) && Cause.squash(exit.cause), error);
      assert.deepStrictEqual(tel.events, []);
    }).pipe(Effect.provide(Layer.merge(observability, captureTelemetry().layer))),
  );
});
