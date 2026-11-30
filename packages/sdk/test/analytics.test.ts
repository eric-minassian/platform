import { stripVTControlCharacters } from 'node:util';
import {
  fingerprint,
  FLAGS_CACHE_MS,
  type FlagsDocument,
  newFlagState,
  type PlatformUser,
  SESSION_HEADER,
  type TelemetryEvent,
} from '@ericminassian/platform-core';
import { Cause, Context, Effect, Exit, Layer, Schema } from 'effect';
import { HttpServerRequest } from 'effect/http';
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Analytics, Flags } from '../src/analytics.ts';
import type { User } from '../src/api.ts';
import { toFetchHandler } from '../src/http.ts';
import * as Platform from '../src/platform.ts';
import { currentContext, runWithContext, startRoot } from '../src/runtime/context.ts';
import { resetFlagsCache } from '../src/runtime/flags.ts';
import { pretty } from '../src/runtime/telemetry.ts';
import {
  captureTelemetry,
  createPlatformFetch,
  mockClient,
  resetPlatform,
  useTestBindings,
} from '../src/testing.ts';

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

let tel: ReturnType<typeof captureTelemetry>;
beforeEach(() => {
  tel = captureTelemetry();
});
afterEach(() => {
  tel.stop();
  resetFlagsCache();
  resetPlatform();
  vi.useRealTimers();
});

const ofKind = <T extends TelemetryEvent['t']>(t: T) =>
  tel.events.filter((e): e is Extract<TelemetryEvent, { t: T }> => e.t === t);

/** Runs `effect` as a request with these headers would, inside the server wrapper's context. */
function inRequest<A>(
  effect: Effect.Effect<A, never, HttpServerRequest.HttpServerRequest>,
  options: { sid?: string; user?: PlatformUser } = {},
): Promise<A> {
  const ctx = startRoot();
  if (options.sid) ctx.sid = options.sid;
  if (options.user) ctx.user = options.user;
  const request = HttpServerRequest.fromWeb(new Request('https://todo.example.com/api/x'));
  return runWithContext(ctx, () =>
    Effect.runPromise(effect.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request))),
  );
}

describe('Analytics.track', () => {
  beforeEach(() => {
    useTestBindings({ app: 'todo', stage: 'prod' });
  });

  it("writes a server track line with the request's user and session", async () => {
    await inRequest(
      Effect.gen(function* () {
        const analytics = yield* Analytics;
        yield* analytics.track('list.shared', { size: 3, nested: { no: 1 } as never });
      }).pipe(Effect.provide(Analytics.layer)),
      { sid: SID, user: signedIn },
    );
    expect(ofKind('track')).toEqual([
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
  });

  it('works in a worker job, with neither', async () => {
    await runWithContext(startRoot(), () =>
      Effect.runPromise(
        Effect.flatMap(Analytics, (a) => a.track('signup')).pipe(Effect.provide(Analytics.layer)),
      ),
    );
    const [line] = ofKind('track');
    expect(line).toMatchObject({ name: 'signup', src: 'server' });
    expect(line).not.toHaveProperty('user');
    expect(line).not.toHaveProperty('sid');
  });
});

describe('Flags', () => {
  const reads: Array<Record<string, unknown>> = [];
  let stored: FlagsDocument | undefined;
  beforeEach(() => {
    reads.length = 0;
    stored = doc({
      beta: on(100),
      pricing: on(100, ['control', 'cheap']),
      off: newFlagState(undefined, 's'),
    });
    useTestBindings({
      app: 'todo',
      stage: 'prod',
      flags: { table: 'platform-telemetry' },
      analytics: { agent: '/__platform/page.abc.js' },
    });
    mockClient('ddb', (cmd) => {
      reads.push(cmd.input);
      return { Item: stored ? { doc: JSON.stringify(stored) } : undefined };
    });
  });

  const get = (name: string) =>
    Effect.flatMap(Flags, (flags) => flags.get(name)).pipe(Effect.provide(Flags.layer));
  const getFor = (name: string, key: string) =>
    Effect.flatMap(Flags, (flags) => flags.get(name, { key })).pipe(Effect.provide(Flags.layer));

  it("reads the stage's document, caches it 30 s and evaluates it per unit", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    expect(await inRequest(get('beta'), { sid: SID })).toBe(true);
    expect(await inRequest(get('pricing'), { user: signedIn })).toBe('cheap');
    expect(await inRequest(get('off'))).toBe(false);
    expect(reads).toEqual([
      expect.objectContaining({
        TableName: 'platform-telemetry',
        Key: { pk: 'flags#todo#prod', sk: 'rules' },
      }),
    ]);
    stored = doc({ beta: newFlagState(undefined, 's') });
    expect(await inRequest(get('beta'), { sid: SID })).toBe(true);
    vi.advanceTimersByTime(FLAGS_CACHE_MS);
    expect(await inRequest(get('beta'), { sid: SID })).toBe(false);
    expect(reads).toHaveLength(2);
  });

  it('takes a key in a worker job, with no request', async () => {
    const value = await runWithContext(startRoot(), () => Effect.runPromise(getFor('beta', 'account-1')));
    expect(value).toBe(true);
    expect(ofKind('exposure')[0]).toMatchObject({
      flag: 'beta',
      variant: 'true',
      unit: 'key',
      src: 'server',
    });
  });

  it('writes one exposure per request and flag, with the user and session', async () => {
    const ctx = startRoot();
    ctx.sid = SID;
    ctx.user = signedIn;
    const request = HttpServerRequest.fromWeb(new Request('https://todo.example.com/'));
    await runWithContext(ctx, () =>
      Effect.runPromise(
        Effect.all([get('beta'), get('beta'), get('pricing')]).pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        ),
      ),
    );
    expect(ofKind('exposure').map((e) => [e.flag, e.variant, e.unit, e.user, e.sid])).toEqual([
      ['beta', 'true', 'user', fingerprint(['alice']), SID],
      ['pricing', 'cheap', 'user', fingerprint(['alice']), SID],
    ]);
    expect(currentContext()).toBeUndefined();
  });

  it("applies overrides by the user's email", async () => {
    stored = doc({ pricing: { ...on(0, ['control', 'cheap']), users: { 'alice@example.com': 'cheap' } } });
    expect(await inRequest(get('pricing'), { user: signedIn })).toBe('cheap');
    expect(await inRequest(get('pricing'), { sid: SID })).toBe('control');
  });

  it('reads a flag the document lacks as off, and every flag so when it cannot be read', async () => {
    expect(await inRequest(get('fresh'), { sid: SID })).toBe(false);
    resetFlagsCache();
    mockClient('ddb', () => {
      throw new Error('throttled');
    });
    expect(await inRequest(get('beta'), { sid: SID })).toBe(false);
    expect(ofKind('log').some((l) => l.level === 'warn' && l.msg.includes('flags'))).toBe(true);
  });

  it('uses `plat dev --flag` values without reading the table', async () => {
    useTestBindings({ flags: { table: 'platform-telemetry', local: { beta: false, pricing: 'cheap' } } });
    expect(await inRequest(get('beta'), { sid: SID })).toBe(false);
    expect(await inRequest(get('pricing'))).toBe('cheap');
    expect(reads).toEqual([]);
  });

  it('is a defect naming the fix in an app without flags', async () => {
    useTestBindings({});
    const exit = await inRequest(Effect.exit(get('beta')));
    expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain('Add `flags`');
  });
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

  it('records tracks and exposures, and answers the flags it was given', async () => {
    useTestBindings({ app: 'todo' });
    const platform = await Effect.runPromise(
      Layer.build(Platform.layerMemory({ users: [alice], flags: { layout: 'grid' } })).pipe(Effect.scoped),
    );
    const app = createPlatformFetch(
      toFetchHandler(
        HttpApiBuilder.layer(Api).pipe(
          Layer.provide(Handlers),
          Layer.provide(Layer.succeedContext(platform)),
        ),
      ),
    );
    const res = await app(
      new Request('http://localhost/board', { headers: { authorization: 'Bearer alice' } }),
    );
    expect(await res.json()).toBe('grid');
    await app(new Request('http://localhost/board'));
    const memory = Context.get(platform, Platform.Memory);
    expect(await Effect.runPromise(memory.tracked)).toEqual([
      { name: 'board.opened', props: { from: 'nav' }, userId: 'alice' },
      { name: 'board.opened', props: { from: 'nav' } },
    ]);
    expect(await Effect.runPromise(memory.exposures)).toEqual([
      { flag: 'layout', variant: 'grid' },
      { flag: 'layout', variant: 'grid' },
    ]);
  });

  it('dies naming a flag the test did not set', async () => {
    const exit = await Effect.runPromise(
      Effect.exit(
        Effect.flatMap(Flags, (f) => f.get('layout', { key: 'k' })).pipe(
          Effect.provide(Platform.layerMemory()),
        ),
      ),
    );
    expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain(
      'Flag layout is not set in Platform.layerMemory({ flags })',
    );
  });
});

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
  const bytesOf = async (chunks: Array<string | Uint8Array>, headers?: Record<string, string>) =>
    new Uint8Array(
      await (
        await createPlatformFetch(page(chunks, headers))(new Request('http://localhost/'))
      ).arrayBuffer(),
    );
  const run = async (chunks: Array<string | Uint8Array>, headers?: Record<string, string>) =>
    new TextDecoder().decode(await bytesOf(chunks, headers));

  beforeEach(() => {
    useTestBindings({ app: 'todo', revision: 'd7', analytics: { agent: '/__platform/page.abc.js' } });
  });

  it('puts the agent tag before </head>, split across chunks anywhere, and drops content-length', async () => {
    const res = await createPlatformFetch(
      page(['<html><head><title>x</title></he', 'ad><body>hi</body></html>']),
    )(new Request('http://localhost/'));
    expect(res.headers.get('content-length')).toBeNull();
    expect(await res.text()).toBe(`<html><head><title>x</title>${tag}</head><body>hi</body></html>`);
    expect(await run(['<head><', '/HEAD', ' ', '>', '<body>'])).toBe(`<head>${tag}</HEAD ><body>`);
    expect(await run(['<head></header>', '</head>'])).toBe(`<head></header>${tag}</head>`);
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
    const res = await createPlatformFetch(app)(new Request('http://localhost/'));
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
    const served = async (init: RequestInit, headers?: Record<string, string>) =>
      (
        await createPlatformFetch(page(['<head></head>'], headers))(new Request('http://localhost/', init))
      ).text();
    expect(await served({ method: 'POST' })).toBe('<head></head>');
    expect(await served({}, { 'content-type': 'application/json' })).toBe('<head></head>');
    expect(await served({}, { 'content-encoding': 'gzip' })).toBe('<head></head>');
    expect(await served({}, { 'content-type': 'text/html; charset=iso-8859-1' })).toBe('<head></head>');
    useTestBindings({ app: 'todo' });
    expect(await served({})).toBe('<head></head>');
  });

  it("keeps the page view as the request's parent span, and the session", async () => {
    const f = createPlatformFetch(() => new Response('ok'));
    const trace = 'ab'.repeat(16);
    await f(
      new Request('http://localhost/api/x', {
        headers: { traceparent: `00-${trace}-00f067aa0ba902b7-01`, [SESSION_HEADER]: SID },
      }),
    );
    await f(new Request('http://localhost/api/y', { headers: { 'x-platform-trace': trace } }));
    await f(new Request('http://localhost/api/z', { headers: { [SESSION_HEADER]: 'not a session' } }));
    const [withParent, platformOnly, badSid] = ofKind('req');
    expect(withParent).toMatchObject({ trace, parent: '00f067aa0ba902b7', sid: SID });
    expect(platformOnly).toMatchObject({ trace });
    expect(platformOnly).not.toHaveProperty('parent');
    expect(badSid).not.toHaveProperty('sid');
  });
});

describe('pretty', () => {
  const base = { _p: 1 as const, ts: Date.UTC(2026, 10, 28, 12), app: 'todo', stage: 'local', rev: 'd1' };
  const plain = (e: TelemetryEvent) => stripVTControlCharacters(pretty(e));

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
