import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEV_STORAGE_PATH } from '@ericminassian/platform-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localRouteRecord, startLocalRouter } from '../src/dev/router.ts';
import { allowedOrigin, relayStorage } from '../src/dev/storage-relay.ts';

const record = localRouteRecord({
  app: 'shop',
  stage: 'local',
  deploymentId: 'd1',
  hasServer: true,
  hasStatic: false,
  serverRoutes: ['/api/'],
  spa: false,
});

describe('plat dev storage relay', () => {
  let emulator: Server;
  let router: Server;
  let base: string;
  let endpoint: string;
  let port: number;
  const received: Array<{ method: string; url: string; headers: IncomingHttpHeaders; body: string }> = [];

  beforeAll(async () => {
    // Stands in for the emulator's S3: records what reached it and answers like a PUT, or a GET
    // of the object `sealed-bytes` (a range of it when asked).
    emulator = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        received.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
        const common = { etag: '"abc"', 'x-amz-request-id': 'r1', 'set-cookie': 'x=1' };
        if (req.url?.includes('fail') || req.method === 'PUT') {
          res.writeHead(req.url?.includes('fail') ? 403 : 200, common).end();
          return;
        }
        const object = 'sealed-bytes';
        const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
        const part = range ? object.slice(Number(range[1]), Number(range[2]) + 1) : object;
        res.writeHead(range ? 206 : 200, {
          ...common,
          'content-type': 'application/octet-stream',
          'content-length': String(part.length),
          ...(range ? { 'content-range': `bytes ${range[1]}-${range[2]}/${object.length}` } : {}),
        });
        res.end(req.method === 'HEAD' ? undefined : part);
      });
    });
    await new Promise<void>((r) => emulator.listen(0, '127.0.0.1', r));
    endpoint = `http://127.0.0.1:${(emulator.address() as AddressInfo).port}`;

    router = await startLocalRouter({
      port: 0,
      state: () => ({ record }),
      intercept: [
        async (req, res, url) => {
          if (url.pathname !== DEV_STORAGE_PATH) return false;
          await relayStorage(req, res, url, { endpoint, port });
          return true;
        },
      ],
    });
    port = (router.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
  });

  afterAll(() => {
    router?.close();
    emulator?.close();
  });

  const relayUrl = (to: string) => `${base}${DEV_STORAGE_PATH}?to=${encodeURIComponent(to)}`;
  const signed = () =>
    `${endpoint}/storage-bucket/app/local/covers/a.png?X-Amz-Signature=s1&X-Amz-Expires=900`;

  it('forwards the upload to the presigned URL without the browser’s headers', async () => {
    const origin = `http://shop.localhost:${port}`;
    const res = await fetch(relayUrl(signed()), {
      method: 'PUT',
      headers: { origin, 'content-type': 'image/png', cookie: 'session=1', referer: `${origin}/x` },
      body: 'png-bytes',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(origin);
    expect(res.headers.get('etag')).toBe('"abc"');
    expect(res.headers.get('set-cookie')).toBeNull();

    const got = received.at(-1)!;
    expect(got.url).toBe('/storage-bucket/app/local/covers/a.png?X-Amz-Signature=s1&X-Amz-Expires=900');
    expect(got.body).toBe('png-bytes');
    expect(got.headers['content-type']).toBe('image/png');
    // A URL bound to a size has signed it: the emulator checks it, as S3 does.
    expect(got.headers['content-length']).toBe(String('png-bytes'.length));
    expect(got.headers.host).toBe(new URL(endpoint).host);
    for (const dropped of ['origin', 'cookie', 'referer']) expect(got.headers).not.toHaveProperty(dropped);
  });

  it('forwards a download, so a script can read the object', async () => {
    const origin = `http://shop.localhost:${port}`;
    const res = await fetch(relayUrl(signed()), { headers: { origin, cookie: 'session=1' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(origin);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await res.text()).toBe('sealed-bytes');
    const got = received.at(-1)!;
    expect(got.method).toBe('GET');
    for (const dropped of ['origin', 'cookie']) expect(got.headers).not.toHaveProperty(dropped);

    const part = await fetch(relayUrl(signed()), { headers: { origin, range: 'bytes=0-5' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe('bytes 0-5/12');
    expect(await part.text()).toBe('sealed');

    const head = await fetch(relayUrl(signed()), { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('12');
    expect(received.at(-1)!.method).toBe('HEAD');
  });

  it('passes the emulator’s answer through', async () => {
    const res = await fetch(relayUrl(`${endpoint}/storage-bucket/fail.png?X-Amz-Signature=s2`), {
      method: 'PUT',
      body: 'x',
    });
    expect(res.status).toBe(403);
  });

  it('relays only presigned URLs on the emulator', async () => {
    const before = received.length;
    for (const to of ['https://example.com/steal?X-Amz-Signature=s', 'not a url']) {
      const res = await fetch(relayUrl(to), { method: 'PUT', body: 'x' });
      expect(res.status).toBe(400);
    }
    expect((await fetch(`${base}${DEV_STORAGE_PATH}`, { method: 'PUT', body: 'x' })).status).toBe(400);
    expect(received.length).toBe(before);
  });

  it('answers preflights from the app’s local hosts only', async () => {
    const preflight = (origin: string) =>
      fetch(relayUrl(signed()), {
        method: 'OPTIONS',
        headers: {
          origin,
          'access-control-request-method': 'PUT',
          'access-control-request-headers': 'content-type',
        },
      });
    const ok = await preflight(`http://localhost:${port}`);
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-origin')).toBe(`http://localhost:${port}`);
    expect(ok.headers.get('access-control-allow-methods')).toBe('GET, HEAD, PUT');
    expect(ok.headers.get('access-control-allow-headers')).toBe('content-type');
    expect((await preflight('https://evil.example')).status).toBe(403);
    expect((await preflight('http://localhost:1')).status).toBe(403);
  });

  it('refuses other origins and methods', async () => {
    const put = await fetch(relayUrl(signed()), {
      method: 'PUT',
      headers: { origin: 'https://evil.example' },
      body: 'x',
    });
    expect(put.status).toBe(403);
    expect((await fetch(relayUrl(signed()), { headers: { origin: 'https://evil.example' } })).status).toBe(
      403,
    );
    expect((await fetch(relayUrl(signed()), { method: 'DELETE' })).status).toBe(405);
    expect((await fetch(relayUrl(signed()), { method: 'POST', body: 'x' })).status).toBe(405);
  });

  it('allows localhost and its subdomains at the router’s port', () => {
    expect(allowedOrigin('http://localhost:3000', 3000)).toBe('http://localhost:3000');
    expect(allowedOrigin('http://shop--pr-1.localhost:3000', 3000)).toBe('http://shop--pr-1.localhost:3000');
    expect(allowedOrigin('http://localhost:3001', 3000)).toBeUndefined();
    expect(allowedOrigin('https://localhost:3000', 3000)).toBeUndefined();
    expect(allowedOrigin('http://localhost.evil.com:3000', 3000)).toBeUndefined();
    expect(allowedOrigin(undefined, 3000)).toBeUndefined();
  });
});
