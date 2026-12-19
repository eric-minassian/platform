import { stripVTControlCharacters } from 'node:util';
import { it } from '@effect/vitest';
import {
  type Bindings as StageBindings,
  fingerprint,
  FLAGS_CACHE_MS,
  type FlagsDocument,
  newFlagState,
  type PlatformUser,
  SESSION_HEADER,
  type TelemetryEvent,
} from '@ericminassian/platform-core';
import { Cause, Effect, Exit, Layer, Schema } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { TestClock } from 'effect/testing';
import { describe, expect } from 'vitest';
import { Analytics, Flags } from '../src/analytics.ts';
import type { User } from '../src/api.ts';
import { observability } from '../src/observability.ts';
import * as Platform from '../src/platform.ts';
import { RequestContext, startRoot } from '../src/runtime/context.ts';
import type { FetchHandlerLike } from '../src/runtime/server.ts';
import { prettyLine } from '../src/runtime/telemetry.ts';
import { captureTelemetry, PlatformTest, type TelemetryCapture } from '../src/testing.ts';
import { stage } from './support.ts';

const SID = 'a1b2c3d4e5f60718';
const alice: User = { id: 'alice', email: 'Alice@Example.com', groups: [], mfa: false };
/** Alice as the server wrapper's context holds her once signed in. */
const signedIn: PlatformUser = { id: 'alice', email: 'Alice@Example.com', groups: [], mfa: false };

const doc = (flags: FlagsDocument['flags']): FlagsDocument => ({ v: 1, updatedAt: 1, flags });
const on = (rollout: number, variants?: string[]) => ({
  ...newFlagState(variants, 'salt'),
  enabled: true,
  rollout,
});

const ofKind = <T extends TelemetryEvent['t']>(tel: TelemetryCapture, t: T) =>
  tel.events.filter((e): e is Extract<TelemetryEvent, { t: T }> => e.t === t);

/** `Analytics` and `Flags` on a stage with `bindings`, DynamoDB answered by `ddb`. */
const services = (
  bindings: Partial<StageBindings>,
  ddb?: (command: { input: Record<string, unknown> }) => unknown,
) =>
  Layer.mergeAll(Analytics.layer, Flags.layer).pipe(
    Layer.provide(stage({ bindings, aws: ddb ? { ddb } : {} })),
  );

/**
 * Runs `effect` as a request (or, without `request`, a job) would, inside the server
 * wrapper's context, writing to `tel`.
 */
const within = <A, E, R>(
  tel: TelemetryCapture,
  effect: Effect.Effect<A, E, R>,
  options: { sid?: string; user?: PlatformUser } = {},
) =>
  Effect.suspend(() =>
    effect.pipe(
      Effect.provideService(RequestContext, {
        ...startRoot(tel.sink, 0n),
        ...(options.sid ? { sid: options.sid } : {}),
        ...(options.user ? { user: options.user } : {}),
      }),
      Effect.provide(Layer.merge(observability, tel.layer)),
    ),
  );
const inRequest = <A, E, R>(
  tel: TelemetryCapture,
  effect: Effect.Effect<A, E, R>,
  options: { sid?: string; user?: PlatformUser } = {},
) =>
  within(
    tel,
    effect.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request('https://todo.example.com/api/x')),
      ),
    ),
    options,
  );

describe('Analytics.track', () => {
  const bindings = { app: 'todo', stage: 'prod' };

  it.effect("writes a server track line with the request's user and session", () =>
    Effect.gen(function* () {
      const tel = captureTelemetry({ bindings });
      yield* inRequest(
        tel,
        Analytics.use((analytics) => analytics.track('list.shared', { size: 3, nested: { no: 1 } as never })),
        { sid: SID, user: signedIn },
      );
      expect(ofKind(tel, 'track')).toEqual([
        expect.objectContaining({
          t: 'track',
          app: 'todo',
          stage: 'prod',
          name: 'list.shared',
          props: { size: 3 },
          src: 'server',
          user: fingerprint(['alice']),
          sid: SID,
        }),
      ]);
    }).pipe(Effect.provide(services(bindings))),
  );

  it.effect('works in a worker job, with neither', () =>
    Effect.gen(function* () {
      const tel = captureTelemetry({ bindings });
      yield* within(
        tel,
        Analytics.use((a) => a.track('signup')),
      );
      const [line] = ofKind(tel, 'track');
      expect(line).toMatchObject({ name: 'signup', src: 'server' });
      expect(line).not.toHaveProperty('user');
      expect(line).not.toHaveProperty('sid');
    }).pipe(Effect.provide(services(bindings))),
  );
});

describe('Flags', () => {
  const bindings: Partial<StageBindings> = {
    app: 'todo',
    stage: 'prod',
    flags: { table: 'platform-telemetry' },
    analytics: { agent: '/__platform/page.abc.js' },
  };
  /** The flags document the table holds, and the reads it answered. */
  const table = (stored: FlagsDocument | undefined) => {
    const state = { stored, reads: [] as Array<Record<string, unknown>>, failing: false };
    const ddb = (command: { input: Record<string, unknown> }) => {
      if (state.failing) throw new Error('throttled');
      state.reads.push(command.input);
      return { Item: state.stored ? { doc: JSON.stringify(state.stored) } : undefined };
    };
    return { state, ddb };
  };
  const rules = () =>
    doc({
      beta: on(100),
      pricing: on(100, ['control', 'cheap']),
      off: newFlagState(undefined, 's'),
    });

  const get = (name: string) => Flags.use((flags) => flags.get(name));
  const getFor = (name: string, key: string) => Flags.use((flags) => flags.get(name, { key }));

  it.effect("reads the stage's document, caches it 30 s and evaluates it per unit", () => {
    const { state, ddb } = table(rules());
    return Effect.gen(function* () {
      const tel = captureTelemetry({ bindings });
      expect(yield* inRequest(tel, get('beta'), { sid: SID })).toBe(true);
      expect(yield* inRequest(tel, get('pricing'), { user: signedIn })).toBe('cheap');
      expect(yield* inRequest(tel, get('off'))).toBe(false);
      expect(state.reads).toEqual([
        expect.objectContaining({
          TableName: 'platform-telemetry',
          Key: { pk: 'flags#todo#prod', sk: 'rules' },
        }),
      ]);
      state.stored = doc({ beta: newFlagState(undefined, 's') });
      expect(yield* inRequest(tel, get('beta'), { sid: SID })).toBe(true);
      yield* TestClock.adjust(FLAGS_CACHE_MS);
      expect(yield* inRequest(tel, get('beta'), { sid: SID })).toBe(false);
      expect(state.reads).toHaveLength(2);
    }).pipe(Effect.provide(services(bindings, ddb)));
  });

  it.effect('takes a key in a worker job, with no request', () =>
    Effect.gen(function* () {
      const tel = captureTelemetry({ bindings });
      expect(yield* within(tel, getFor('beta', 'account-1'))).toBe(true);
      expect(ofKind(tel, 'exposure')[0]).toMatchObject({
        flag: 'beta',
        variant: 'true',
        unit: 'key',
        src: 'server',
      });
    }).pipe(Effect.provide(services(bindings, table(rules()).ddb))),
  );

  it.effect('writes one exposure per request and flag, with the user and session', () =>
    Effect.gen(function* () {
      const tel = captureTelemetry({ bindings });
      yield* inRequest(tel, Effect.all([get('beta'), get('beta'), get('pricing')]), {
        sid: SID,
        user: signedIn,
      });
      expect(ofKind(tel, 'exposure').map((e) => [e.flag, e.variant, e.unit, e.user, e.sid])).toEqual([
        ['beta', 'true', 'user', fingerprint(['alice']), SID],
        ['pricing', 'cheap', 'user', fingerprint(['alice']), SID],
      ]);
    }).pipe(Effect.provide(services(bindings, table(rules()).ddb))),
  );

  it.effect("applies overrides by the user's email", () =>
    Effect.gen(function* () {
      const tel = captureTelemetry({ bindings });
      expect(yield* inRequest(tel, get('pricing'), { user: signedIn })).toBe('cheap');
      expect(yield* inRequest(tel, get('pricing'), { sid: SID })).toBe('control');
    }).pipe(
      Effect.provide(
        services(
          bindings,
          table(doc({ pricing: { ...on(0, ['control', 'cheap']), users: { 'alice@example.com': 'cheap' } } }))
            .ddb,
        ),
      ),
    ),
  );

  it.effect('reads a flag the document lacks as off, and every flag so when it cannot be read', () =>
    Effect.gen(function* () {
      const tel = captureTelemetry({ bindings });
      const fresh = inRequest(tel, get('fresh'), { sid: SID });
      expect(yield* Effect.provide(fresh, services(bindings, table(rules()).ddb))).toBe(false);
      const failing = table(rules());
      failing.state.failing = true;
      const beta = inRequest(tel, get('beta'), { sid: SID });
      expect(yield* Effect.provide(beta, services(bindings, failing.ddb))).toBe(false);
      expect(ofKind(tel, 'log').some((l) => l.level === 'warn' && l.msg.includes('flags'))).toBe(true);
    }),
  );

  it.effect('keeps the rules it last read while a read fails', () => {
    const { state, ddb } = table(rules());
    return Effect.gen(function* () {
      const tel = captureTelemetry({ bindings });
      expect(yield* inRequest(tel, get('beta'), { sid: SID })).toBe(true);
      state.failing = true;
      yield* TestClock.adjust(FLAGS_CACHE_MS);
      expect(yield* inRequest(tel, get('beta'), { sid: SID })).toBe(true);
      expect(ofKind(tel, 'log').filter((l) => l.level === 'warn')).toHaveLength(1);
    }).pipe(Effect.provide(services(bindings, ddb)));
  });

  it.effect('uses `plat dev --flag` values without reading the table', () => {
    const { state, ddb } = table(rules());
    const local = { flags: { table: 'platform-telemetry', local: { beta: false, pricing: 'cheap' } } };
    return Effect.gen(function* () {
      const tel = captureTelemetry();
      expect(yield* inRequest(tel, get('beta'), { sid: SID })).toBe(false);
      expect(yield* inRequest(tel, get('pricing'))).toBe('cheap');
      expect(state.reads).toEqual([]);
    }).pipe(Effect.provide(services(local, ddb)));
  });

  it.effect('is a defect naming the fix in an app without flags', () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(inRequest(captureTelemetry(), get('beta')));
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain('Add `flags`');
    }).pipe(Effect.provide(services({}))),
  );
});

describe('Platform.layerMemory', () => {
  const Api = HttpApi.make('test').add(
    HttpApiGroup.make('public', { topLevel: true }).add(
      HttpApiEndpoint.get('board', '/board', { success: Schema.String }),
    ),
  );
  const Handlers = HttpApiBuilder.group(
    Api,
    'public',
    Effect.fn(function* (handlers) {
      const flags = yield* Flags;
      const analytics = yield* Analytics;
      return handlers.handle('board', () =>
        Effect.gen(function* () {
          yield* analytics.track('board.opened', { from: 'nav' });
          const layout = yield* flags.get('layout');
          yield* flags.get('layout');
          return String(layout);
        }),
      );
    }),
  );

  it.effect('records tracks and exposures, and answers the flags it was given', () =>
    Effect.gen(function* () {
      const { client, memory } = yield* PlatformTest.client(
        Api,
        HttpApiBuilder.layer(Api).pipe(Layer.provide(Handlers)),
        { users: [alice], flags: { layout: 'grid' }, bindings: { app: 'todo' } },
      );
      expect(yield* (yield* client(alice)).board()).toBe('grid');
      yield* (yield* client()).board();
      expect(yield* memory.tracked).toEqual([
        { name: 'board.opened', props: { from: 'nav' }, userId: 'alice' },
        { name: 'board.opened', props: { from: 'nav' } },
      ]);
      expect(yield* memory.exposures).toEqual([
        { flag: 'layout', variant: 'grid' },
        { flag: 'layout', variant: 'grid' },
      ]);
    }),
  );

  it.effect('dies naming a flag the test did not set', () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Flags.use((f) => f.get('layout', { key: 'k' })).pipe(Effect.provide(Platform.layerMemory())),
      );
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain(
        'Flag layout is not set in layerMemory({ flags })',
      );
    }),
  );
});

/** What the server wrapper on a stage with `bindings` answers `app` for `request`. */
const respond = (app: FetchHandlerLike, request: Request, bindings: Partial<StageBindings>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(PlatformTest.fetch(app, { bindings }), ({ fetch }) =>
        Effect.promise(() => fetch(request)),
      ),
    ),
  );

describe('the server wrapper', () => {
  const utf8 = (s: string) => new TextEncoder().encode(s);
  const join = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  };
  const page =
    (chunks: Array<string | Uint8Array>, headers: Record<string, string> = {}) =>
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            for (const chunk of chunks) c.enqueue(typeof chunk === 'string' ? utf8(chunk) : chunk);
            c.close();
          },
        }),
        { headers: { 'content-type': 'text/html; charset=utf-8', 'content-length': '999', ...headers } },
      );
  const tag = '<script async src="/__platform/page.abc.js" data-rev="d7"></script>';
  const withAnalytics: Partial<StageBindings> = {
    app: 'todo',
    revision: 'd7',
    analytics: { agent: '/__platform/page.abc.js' },
  };
  const serve = (
    app: FetchHandlerLike,
    request = new Request('http://localhost/'),
    bindings = withAnalytics,
  ) => respond(app, request, bindings);
  const bytesOf = async (chunks: Array<string | Uint8Array>, headers?: Record<string, string>) =>
    new Uint8Array(await (await serve(page(chunks, headers))).arrayBuffer());
  const run = async (chunks: Array<string | Uint8Array>, headers?: Record<string, string>) =>
    new TextDecoder().decode(await bytesOf(chunks, headers));

  it('puts the agent tag before </head>, split across chunks anywhere, and drops content-length', async () => {
    const res = await serve(page(['<html><head><title>x</title></he', 'ad><body>hi</body></html>']));
    expect(res.headers.get('content-length')).toBeNull();
    expect(await res.text()).toBe(`<html><head><title>x</title>${tag}</head><body>hi</body></html>`);
    expect(await run(['<head><', '/HEAD', ' ', '>', '<body>'])).toBe(`<head>${tag}</HEAD ><body>`);
    expect(await run(['<head></header>', '</head>'])).toBe(`<head></header>${tag}</head>`);
  });

  it('reads past a <body> in a comment or script that chunks split', async () => {
    expect(
      await run(['<head><!-- as its <bo', 'dy> begins -', '-><script>"</he', 'ad>"</script></head>']),
    ).toBe(`<head><!-- as its <body> begins --><script>"</head>"</script>${tag}</head>`);
  });

  it('passes split multi-byte characters through byte for byte, before and after the tag', async () => {
    const e = utf8('é');
    const out = await bytesOf([
      join(utf8('<head><title>caf'), e.subarray(0, 1)),
      join(e.subarray(1), utf8('</title></head><body>caf'), e.subarray(0, 1)),
      join(e.subarray(1), utf8(' 日本</body>')),
    ]);
    expect(out).toEqual(utf8(`<head><title>café</title>${tag}</head><body>café 日本</body>`));
  });

  it('goes after <body> without a head, adds the CSP nonce, and leaves a page’s own tag', async () => {
    expect(await run(['<body class="a"', '>hi'])).toBe(`<body class="a">${tag}hi`);
    expect(
      await run(['<head></head>'], { 'content-security-policy': "script-src 'self' 'nonce-r4nd0m+/='" }),
    ).toBe(`<head>${tag.replace('></script>', ' nonce="r4nd0m+/="></script>')}</head>`);
    const own = '<head><script async src="/__platform/page.old.js"></script></head>';
    expect(await run([own])).toBe(own);
  });

  it('marks an `e2ee` stage’s tag, so its replays record no text', async () => {
    const masked = { ...withAnalytics, analytics: { agent: '/__platform/page.abc.js', maskText: true } };
    const res = await serve(page(['<head></head>']), new Request('http://localhost/'), masked);
    expect(await res.text()).toBe(`<head>${tag.replace('></script>', ' data-mask="text"></script>')}</head>`);
  });

  it('leaves a fragment as it is', async () => {
    expect(await run(['<li>one</li>', '<li>two', '</li>'])).toBe('<li>one</li><li>two</li>');
    expect(await run(['<header>x</header><bo'])).toBe('<header>x</header><bo');
  });

  it('gives up after 64 KB without a place, sending what it held at once', async () => {
    let feed!: ReadableStreamDefaultController<Uint8Array>;
    const app = () =>
      new Response(new ReadableStream<Uint8Array>({ start: (c) => void (feed = c) }), {
        headers: { 'content-type': 'text/html' },
      });
    const res = await serve(app);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const head = utf8(`<head><style>${'x'.repeat(40_000)}`);
    feed.enqueue(head);
    feed.enqueue(utf8('y'.repeat(30_000)));
    const first = await reader.read();
    expect(first.value!.length).toBe(70_013);
    feed.enqueue(utf8('</style></head>'));
    feed.close();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('</style></head>');
    expect((await reader.read()).done).toBe(true);
  });

  it('leaves alone what is not an uncompressed HTML GET, and stages without analytics', async () => {
    const served = async (init: RequestInit, headers?: Record<string, string>, bindings = withAnalytics) =>
      (
        await serve(page(['<head></head>'], headers), new Request('http://localhost/', init), bindings)
      ).text();
    expect(await served({ method: 'POST' })).toBe('<head></head>');
    expect(await served({}, { 'content-type': 'application/json' })).toBe('<head></head>');
    expect(await served({}, { 'content-encoding': 'gzip' })).toBe('<head></head>');
    expect(await served({}, { 'content-type': 'text/html; charset=iso-8859-1' })).toBe('<head></head>');
    expect(await served({}, {}, { app: 'todo', revision: 'd7' })).toBe('<head></head>');
  });

  it.effect("keeps the page view as the request's parent span, and the session", () =>
    Effect.gen(function* () {
      const { fetch: f, telemetry } = yield* PlatformTest.fetch(() => new Response('ok'), {
        bindings: withAnalytics,
      });
      const trace = 'ab'.repeat(16);
      yield* Effect.promise(async () => {
        await f(
          new Request('http://localhost/api/x', {
            headers: { traceparent: `00-${trace}-00f067aa0ba902b7-01`, [SESSION_HEADER]: SID },
          }),
        );
        await f(new Request('http://localhost/api/y', { headers: { 'x-platform-trace': trace } }));
        await f(new Request('http://localhost/api/z', { headers: { [SESSION_HEADER]: 'not a session' } }));
      });
      const [withParent, platformOnly, badSid] = ofKind(telemetry, 'req');
      expect(withParent).toMatchObject({ trace, parent: '00f067aa0ba902b7', sid: SID });
      expect(platformOnly).toMatchObject({ trace });
      expect(platformOnly).not.toHaveProperty('parent');
      expect(badSid).not.toHaveProperty('sid');
    }),
  );
});

describe('pretty', () => {
  const base = { _p: 1 as const, ts: Date.UTC(2026, 10, 28, 12), app: 'todo', stage: 'local', rev: 'd1' };
  const plain = (e: TelemetryEvent) => stripVTControlCharacters(prettyLine(e));

  it('prints browser lines', () => {
    expect(
      plain({
        ...base,
        t: 'view',
        path: '/board',
        route: '/board',
        ch: 'direct',
        vis: 'v',
        n: 2,
        entry: '/',
        sb: 1,
        ttfb: 80,
        fcp: 420,
      }),
    ).toBe('12:00:00.000 view /board #2 ttfb 80ms fcp 420ms');
    expect(
      plain({
        ...base,
        t: 'leave',
        path: '/board',
        route: '/board',
        ms: 12_300,
        lcp: 5_200,
        lcpEl: 'img.hero',
        cls: 0.02,
        rage: 1,
      }),
    ).toBe('12:00:00.000 leave /board 12.3s lcp 5200ms (img.hero) cls 0.02 1 rage');
    expect(plain({ ...base, t: 'track', name: 'signup', props: { plan: 'pro' }, src: 'server' })).toBe(
      '12:00:00.000 track signup {"plan":"pro"} (server)',
    );
    expect(
      plain({ ...base, t: 'call', method: 'GET', route: '/api/todos', status: 0, ms: 30, reason: 'network' }),
    ).toBe('12:00:00.000 ✖ GET /api/todos network 30ms (browser)');
    expect(plain({ ...base, t: 'exposure', flag: 'beta', variant: 'true', src: 'browser' })).toBe(
      '12:00:00.000 flag beta=true',
    );
    expect(plain({ ...base, t: 'replay', seq: 1001, bytes: 20_480 })).toBe('12:00:00.000 replay #1001 20 KB');
  });
});
