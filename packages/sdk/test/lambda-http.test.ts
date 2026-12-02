import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { brotliDecompressSync, constants, gunzipSync } from 'node:zlib';
import { ORIGIN_HEADER, originSecret } from '@ericminassian/platform-core';
import type { Bindings as StageBindings } from '@ericminassian/platform-core';
import { Layer } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observability } from '../src/observability.ts';
import type { FunctionUrlEvent, LambdaStreaming, ResponsePrelude } from '../src/runtime/lambda-http.ts';
import {
  edgeRuntime,
  type FetchHandlerLike,
  requestModeHandler as serverRequestModeHandler,
  requestModeOn,
} from '../src/runtime/server.ts';
import { uninstallConsoleCapture } from '../src/runtime/telemetry.ts';
import { uninstallFetchInstrumentation } from '../src/runtime/tracer.ts';
import { captureTelemetry, testBindings } from '../src/testing.ts';
import { stage } from './support.ts';

/**
 * The Lambda runtime's response streaming, as far as the handler can tell: like the real one, it
 * only sends the prelude with the first write.
 */
function fakeStreaming() {
  const sent: Array<{ prelude?: ResponsePrelude; body: Buffer }> = [];
  const streaming: LambdaStreaming = {
    streamifyResponse: (handler) => handler,
    HttpResponseStream: {
      from: (_stream, prelude) => {
        const response: { prelude?: ResponsePrelude; body: Buffer } = { body: Buffer.alloc(0) };
        sent.push(response);
        return new Writable({
          write(chunk: Buffer | string, _encoding, done) {
            response.prelude ??= prelude;
            response.body = Buffer.concat([response.body, Buffer.from(chunk)]);
            done();
          },
        });
      },
    },
  };
  return { streaming, sent };
}

const event = (over: Partial<FunctionUrlEvent> & { method?: string } = {}): FunctionUrlEvent => ({
  rawPath: '/api/echo',
  rawQueryString: 'a=1&a=2',
  headers: { host: 'abc.lambda-url.us-east-1.on.aws', 'x-platform-host': 'todo.example.com' },
  requestContext: {
    domainName: 'abc.lambda-url.us-east-1.on.aws',
    http: { method: over.method ?? 'GET' },
  },
  ...over,
});

describe('request mode', () => {
  let tel: ReturnType<typeof captureTelemetry>;
  let secret: string;
  let bindings: Partial<StageBindings>;
  beforeEach(async () => {
    bindings = { url: 'https://todo.example.com', host: 'todo.example.com' };
    secret = await originSecret(testBindings(bindings).stageKey!);
    tel = captureTelemetry();
  });
  afterEach(() => {
    uninstallConsoleCapture();
    uninstallFetchInstrumentation();
  });

  /** The request-mode handler as `serve` makes it, on test bindings, writing to `tel`. */
  const requestModeHandler = (app: FetchHandlerLike, streaming: LambdaStreaming) =>
    requestModeOn(
      edgeRuntime(app, {}, Layer.mergeAll(stage({ bindings }), observability, tel.layer)),
      streaming,
    );

  const fromEdge = (headers: Record<string, string> = {}) => ({
    host: 'abc.lambda-url.us-east-1.on.aws',
    'x-platform-host': 'todo.example.com',
    [ORIGIN_HEADER]: secret,
    ...headers,
  });

  it('turns the function URL event into the request the app sees', async () => {
    let seen: Request | undefined;
    let body: string | undefined;
    const { streaming } = fakeStreaming();
    const handler = await requestModeHandler(async (req) => {
      seen = req;
      body = await req.text();
      return new Response('ok');
    }, streaming);

    await handler(
      event({
        method: 'POST',
        headers: fromEdge({ 'content-type': 'application/json', accept: 'a/b, c/d' }),
        cookies: ['session=s1', 'theme=dark'],
        body: Buffer.from('{"title":"ü"}').toString('base64'),
        isBase64Encoded: true,
      }),
      new Writable(),
      {},
    );
    expect(seen?.method).toBe('POST');
    // The public URL, from the router's host header, with the query string as sent.
    expect(seen?.url).toBe('https://todo.example.com/api/echo?a=1&a=2');
    expect(seen?.headers.get('cookie')).toBe('session=s1; theme=dark');
    expect(seen?.headers.get('accept')).toBe('a/b, c/d');
    expect(body).toBe('{"title":"ü"}');
    // The secret never reaches app code.
    expect(seen?.headers.has(ORIGIN_HEADER)).toBe(false);
  });

  it('streams status, headers, cookies and a binary body back', async () => {
    const { streaming, sent } = fakeStreaming();
    const bytes = new Uint8Array([0, 255, 1, 254, 10, 13]);
    const handler = await requestModeHandler(() => {
      const headers = new Headers({ 'content-type': 'application/octet-stream', vary: 'accept' });
      headers.append('vary', 'cookie');
      headers.append('set-cookie', 'a=1; Path=/; HttpOnly');
      headers.append('set-cookie', 'b=2; Path=/');
      return new Response(bytes, { status: 201, headers });
    }, streaming);

    await handler(event({ headers: fromEdge() }), new Writable(), {});
    const [res] = sent;
    expect(res?.prelude?.statusCode).toBe(201);
    expect(res?.prelude?.headers).toMatchObject({
      'content-type': 'application/octet-stream',
      vary: 'accept, cookie',
    });
    expect(res?.prelude?.headers['set-cookie']).toBeUndefined();
    expect(res?.prelude?.cookies).toEqual(['a=1; Path=/; HttpOnly', 'b=2; Path=/']);
    expect(new Uint8Array(res!.body)).toEqual(bytes);
  });

  it('sends the status of a response without a body', async () => {
    const { streaming, sent } = fakeStreaming();
    const handler = await requestModeHandler(() => new Response(null, { status: 204 }), streaming);
    await handler(event({ headers: fromEdge() }), new Writable(), {});
    expect(sent[0]?.prelude?.statusCode).toBe(204);
    expect(sent[0]?.body.length).toBe(0);
  });

  it('answers 403 to requests that did not come through the router, before any app code', async () => {
    const { streaming, sent } = fakeStreaming();
    let called = false;
    const handler = await requestModeHandler(() => {
      called = true;
      return new Response('ok');
    }, streaming);

    await handler(event(), new Writable(), {});
    await handler(
      event({ headers: fromEdge({ [ORIGIN_HEADER]: `${secret.slice(0, -1)}x` }) }),
      new Writable(),
      {},
    );
    await handler(event({ headers: fromEdge({ [ORIGIN_HEADER]: 'short' }) }), new Writable(), {});
    expect(called).toBe(false);
    expect(sent.map((r) => r.prelude?.statusCode)).toEqual([403, 403, 403]);
    expect(sent[0]?.body.toString()).toBe('Forbidden');
    expect(tel.events.filter((e) => e.t === 'req')).toEqual([]);

    await handler(event({ headers: fromEdge() }), new Writable(), {});
    expect(called).toBe(true);
  });

  it('derives the origin secret while the function starts, and once', async () => {
    const stageKey = randomBytes(32).toString('base64url');
    bindings = { url: 'https://todo.example.com', host: 'todo.example.com', stageKey };
    const own = await originSecret(stageKey);
    const derive = vi.spyOn(globalThis.crypto.subtle, 'importKey');
    try {
      const { streaming, sent } = fakeStreaming();
      const handler = await requestModeHandler(() => new Response('ok'), streaming);
      expect(derive).toHaveBeenCalledTimes(1);
      await handler(event({ headers: fromEdge({ [ORIGIN_HEADER]: own }) }), new Writable(), {});
      await handler(event({ headers: fromEdge({ [ORIGIN_HEADER]: own }) }), new Writable(), {});
      expect(derive).toHaveBeenCalledTimes(1);
      expect(sent.map((r) => r.prelude?.statusCode)).toEqual([200, 200]);
    } finally {
      derive.mockRestore();
    }
  });

  it('fails only a request, not the start, when the secret can’t be derived', async () => {
    bindings = { stageKey: randomBytes(32).toString('base64url') };
    const derive = vi
      .spyOn(globalThis.crypto.subtle, 'importKey')
      .mockRejectedValueOnce(new Error('no HKDF here'));
    try {
      const { streaming } = fakeStreaming();
      const handler = await requestModeHandler(() => new Response('ok'), streaming);
      // Nothing awaits the derivation until a request comes: no unhandled rejection meanwhile.
      await new Promise((r) => setTimeout(r, 10));
      await expect(handler(event({ headers: fromEdge() }), new Writable(), {})).rejects.toThrow(
        'no HKDF here',
      );
    } finally {
      derive.mockRestore();
    }
  });

  it('reports its start, and its first request as cold', async () => {
    const { streaming } = fakeStreaming();
    const handler = await requestModeHandler(() => new Response('ok'), streaming);
    expect(tel.events.find((e) => e.t === 'env')).toMatchObject({
      event: 'start',
      runtime: 'web',
      compute: 'request',
    });
    await handler(event({ headers: fromEdge() }), new Writable(), {});
    await handler(event({ headers: fromEdge() }), new Writable(), {});
    const reqs = tel.events.filter((e) => e.t === 'req');
    expect(reqs).toHaveLength(2);
    expect(reqs[0]).toMatchObject({ route: '/api/echo', status: 200 });
    expect(reqs[1]).not.toHaveProperty('cold');
  });

  it('compresses text for viewers that take it, as CloudFront can’t without a length', async () => {
    const { streaming, sent } = fakeStreaming();
    const rows = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ id: i, name: `row ${i}` })));
    const handler = await requestModeHandler(
      () => new Response(rows, { headers: { 'content-type': 'application/json', etag: '"v1"' } }),
      streaming,
    );
    await handler(event({ headers: fromEdge({ 'accept-encoding': 'br,gzip' }) }), new Writable(), {});
    await handler(event({ headers: fromEdge({ 'accept-encoding': 'gzip' }) }), new Writable(), {});
    await handler(event({ headers: fromEdge() }), new Writable(), {});
    const [br, gz, plain] = sent;
    expect(br?.prelude?.headers).toMatchObject({
      'content-encoding': 'br',
      vary: 'accept-encoding',
      etag: 'W/"v1"',
    });
    expect(br!.body.length).toBeLessThan(rows.length / 3);
    expect(brotliDecompressSync(br!.body).toString()).toBe(rows);
    expect(gz?.prelude?.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(gz!.body).toString()).toBe(rows);
    expect(plain?.prelude?.headers['content-encoding']).toBeUndefined();
    expect(plain?.prelude?.headers.vary).toBe('accept-encoding');
    expect(plain?.body.toString()).toBe(rows);
  });

  it('streams a compressed body chunk by chunk, and leaves event streams alone', async () => {
    const { streaming, sent } = fakeStreaming();
    let push!: (chunk: string) => void;
    let end!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (chunk) => controller.enqueue(new TextEncoder().encode(chunk));
        end = () => controller.close();
      },
    });
    const handler = await requestModeHandler(
      () => new Response(body, { headers: { 'content-type': 'application/x-ndjson' } }),
      streaming,
    );
    const done = handler(event({ headers: fromEdge({ 'accept-encoding': 'gzip' }) }), new Writable(), {});
    push('{"line":1}\n');
    // Each chunk is flushed through the compressor as it comes, before the body ends.
    await expect.poll(() => sent[0]?.body.length ?? 0).toBeGreaterThan(0);
    expect(gunzipSync(sent[0]!.body, { finishFlush: constants.Z_SYNC_FLUSH }).toString()).toBe(
      '{"line":1}\n',
    );
    push('{"line":2}\n');
    end();
    await done;
    expect(sent[0]?.prelude?.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(sent[0]!.body).toString()).toBe('{"line":1}\n{"line":2}\n');

    const events = await requestModeHandler(
      () => new Response('data: x\n\n'.repeat(200), { headers: { 'content-type': 'text/event-stream' } }),
      streaming,
    );
    await events(event({ headers: fromEdge({ 'accept-encoding': 'br' }) }), new Writable(), {});
    expect(sent[1]?.prelude?.headers['content-encoding']).toBeUndefined();
  });

  it('refuses to run outside Lambda’s streaming runtime', async () => {
    await expect(serverRequestModeHandler(() => new Response('ok'), undefined)).rejects.toThrow(
      /response streaming/,
    );
  });
});
