import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { gzipSync } from 'node:zlib';
import {
  ANALYTICS_APP_HEADER,
  ANALYTICS_ORIGIN_HEADER,
  ANALYTICS_REPLAY_HEADER,
  ANALYTICS_STAGE_HEADER,
  agentPath,
  BEACON_PATH,
  evaluateFlags,
  REPLAY_PATH,
  type TelemetryEvent,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import type { IngestRequest, IngestResponse } from '@ericminassian/platform-engine/analytics';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localFlagsDocument, localFlagValues, localIssuers } from '../src/dev/analytics.ts';
import { formatEvent } from '../src/dev/pretty.ts';
import {
  type LocalAnalytics,
  type LocalRouterState,
  localDecision,
  localRouteRecord,
  startLocalRouter,
} from '../src/dev/router.ts';
import { tempDir } from './helpers.ts';

const TAG = `<script async src="${agentPath('abc123')}" data-rev="d1"></script>`;
const record = localRouteRecord({
  app: 'shop',
  stage: 'local',
  deploymentId: 'd1',
  hasServer: true,
  hasStatic: true,
  serverRoutes: ['/api/'],
  spa: true,
  analytics: { replay: 0.5 },
});

function analytics(seen: IngestRequest[] = []): LocalAnalytics {
  return {
    files: { '_platform/page.abc123.js': 'agent()', '_platform/page.def456.js': 'recorder()' },
    tag: TAG,
    secret: 'local-secret',
    ingest: async (req): Promise<IngestResponse> => {
      seen.push(req);
      return req.path === BEACON_PATH
        ? {
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: '{"sid":"0123456789abcdef","n":1}',
          }
        : { status: 204, headers: {} };
    },
  };
}

describe('the local router with analytics', () => {
  it('routes the record like the edge: the agent’s files, beacons, and HTML gets the tag', () => {
    expect(record.an).toEqual({ r: 0.5 });
    const s: LocalRouterState = { record, webDev: { host: '127.0.0.1', port: 2 }, analytics: analytics() };
    expect(localDecision(s, agentPath('abc123'))).toEqual({ kind: 'agent', code: 'agent()' });
    expect(localDecision(s, agentPath('def456'), 'HEAD')).toEqual({ kind: 'agent', code: 'recorder()' });
    expect(localDecision(s, agentPath('ffffff'))).toEqual({ kind: 'notfound' });
    expect(localDecision(s, BEACON_PATH, 'POST')).toMatchObject({ kind: 'beacon' });
    expect(localDecision(s, `${REPLAY_PATH}?sid=x`, 'POST')).toMatchObject({ kind: 'beacon' });
    expect(localDecision(s, BEACON_PATH, 'GET')).toEqual({ kind: 'notfound' });
    expect(localDecision(s, '/settings')).toMatchObject({ kind: 'webdev', tag: TAG });
    // Without analytics, the paths are nobody's, as at the edge.
    const plain = localRouteRecord({
      app: 'shop',
      stage: 'local',
      deploymentId: 'd1',
      hasServer: true,
      hasStatic: true,
      serverRoutes: ['/api/'],
      spa: true,
    });
    expect(localDecision({ record: plain }, BEACON_PATH, 'POST')).toEqual({ kind: 'notfound' });
    expect(localDecision({ record: plain, webDev: { host: '127.0.0.1', port: 2 } }, '/')).toEqual({
      kind: 'webdev',
      target: { host: '127.0.0.1', port: 2 },
    });
  });

  describe('serving', () => {
    let dev: Server;
    let router: Server;
    let base: string;
    const seen: IngestRequest[] = [];

    beforeAll(async () => {
      dev = createServer((req, res) => {
        if (req.url === '/gz') {
          res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
          res.end(gzipSync('<html><head></head><body>gz</body></html>'));
        } else if (req.url?.startsWith('/src/')) {
          res.writeHead(200, { 'content-type': 'text/javascript' });
          res.end('export {}');
        } else {
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'x-accept-encoding': String(req.headers['accept-encoding']),
          });
          res.end('<!doctype html><html><head><title>Dev</title></head><body></body></html>');
        }
      });
      await new Promise<void>((r) => dev.listen(0, '127.0.0.1', r));
      const staticDir = tempDir();
      mkdirSync(join(staticDir, 'assets'));
      writeFileSync(join(staticDir, 'index.html'), '<html><body><p>built</p></body></html>');
      writeFileSync(join(staticDir, 'assets', 'app.js'), 'console.log(1)');
      const webDev = { host: '127.0.0.1', port: (dev.address() as AddressInfo).port };
      let useDev = true;
      router = await startLocalRouter({
        port: 0,
        state: () => ({ record, ...(useDev ? { webDev } : { staticDir }), analytics: analytics(seen) }),
        intercept: [
          (_req, res, url) => {
            if (url.pathname !== '/__toggle') return false;
            useDev = !useDev;
            res.writeHead(204).end();
            return true;
          },
        ],
      });
      base = `http://127.0.0.1:${(router.address() as AddressInfo).port}`;
    });

    afterAll(() => {
      router?.close();
      dev?.close();
    });

    it('puts the tag in the frontend dev server’s pages, compressed or not, and nothing else', async () => {
      const page = await fetch(`${base}/settings`, { headers: { 'accept-encoding': 'gzip' } });
      const html = await page.text();
      expect(html).toBe(`<!doctype html><html><head><title>Dev</title>${TAG}</head><body></body></html>`);
      // Asked for uncompressed, so the page can be rewritten.
      expect(page.headers.get('x-accept-encoding')).toBe('undefined');
      expect(page.headers.get('content-length')).toBe(String(Buffer.byteLength(html)));
      expect(await (await fetch(`${base}/gz`)).text()).toBe(
        `<html><head>${TAG}</head><body>gz</body></html>`,
      );
      expect(await (await fetch(`${base}/src/main.tsx`)).text()).toBe('export {}');
    });

    it('puts the tag in built pages too, and serves the agent’s files', async () => {
      await fetch(`${base}/__toggle`);
      try {
        expect(await (await fetch(`${base}/deep/link`)).text()).toBe(
          `<html><body>${TAG}<p>built</p></body></html>`,
        );
        expect(await (await fetch(`${base}/assets/app.js`)).text()).toBe('console.log(1)');
        const agent = await fetch(`${base}${agentPath('abc123')}`);
        expect(agent.headers.get('content-type')).toContain('javascript');
        expect(await agent.text()).toBe('agent()');
      } finally {
        await fetch(`${base}/__toggle`);
      }
    });

    it('hands beacons to the ingest with the headers the edge adds, replacing the client’s', async () => {
      const res = await fetch(`${base}${BEACON_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          cookie: '__plat_id=jwt',
          [ANALYTICS_ORIGIN_HEADER]: 'guess',
          [ANALYTICS_APP_HEADER]: 'other',
          'cloudfront-viewer-address': '203.0.113.1:1',
        },
        body: '{"v":1}',
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ sid: '0123456789abcdef', n: 1 });
      const req = seen.at(-1)!;
      expect(req).toMatchObject({ method: 'POST', path: BEACON_PATH, query: '' });
      expect(new TextDecoder().decode(req.body)).toBe('{"v":1}');
      expect(req.headers).toMatchObject({
        [ANALYTICS_ORIGIN_HEADER]: 'local-secret',
        [ANALYTICS_APP_HEADER]: 'shop',
        [ANALYTICS_STAGE_HEADER]: 'local',
        [ANALYTICS_REPLAY_HEADER]: '0.5',
        cookie: '__plat_id=jwt',
      });
      expect(req.headers['cloudfront-viewer-address']).toMatch(/^127\.0\.0\.1:\d+$/);

      const chunk = await fetch(`${base}${REPLAY_PATH}?sid=0123456789abcdef&seq=1000&start=1`, {
        method: 'POST',
        body: new Uint8Array([0x1f, 0x8b, 1]),
      });
      expect(chunk.status).toBe(204);
      expect(seen.at(-1)).toMatchObject({
        path: REPLAY_PATH,
        query: 'sid=0123456789abcdef&seq=1000&start=1',
      });
      expect(seen.at(-1)?.body).toEqual(new Uint8Array([0x1f, 0x8b, 1]));
    });
  });
});

describe('plat dev --flag', () => {
  const m = parseManifestSync({
    name: 'shop',
    web: { static: 'dist' },
    analytics: true,
    flags: { 'new-board': {}, pricing: { variants: ['control', 'cheap'] } },
  });

  it('fixes each declared flag for the run, the default where none is given', () => {
    expect(localFlagValues(m, [])).toEqual({ 'new-board': false, pricing: 'control' });
    expect(localFlagValues(m, ['new-board=true', 'pricing=cheap'])).toEqual({
      'new-board': true,
      pricing: 'cheap',
    });
    expect(localFlagValues(parseManifestSync({ name: 'plain' }), [])).toBeUndefined();
  });

  it('refuses flags and values the app doesn’t declare', () => {
    expect(() => localFlagValues(m, ['nope=true'])).toThrow(/no flag named nope/);
    expect(() => localFlagValues(m, ['pricing=free'])).toThrow(/has no variant "free"/);
    expect(() => localFlagValues(m, ['new-board=yes'])).toThrow(/on or off/);
    expect(() => localFlagValues(m, ['new-board'])).toThrow(/on or off/);
    expect(() => localFlagValues(parseManifestSync({ name: 'plain' }), ['x=true'])).toThrow(
      /declares no flags/,
    );
  });

  it('answers every browser with the run’s values', () => {
    const values = localFlagValues(m, ['pricing=cheap'])!;
    const doc = localFlagsDocument(m, values);
    for (const unit of [{ sid: '0123456789abcdef' }, { user: 'abc', email: 'a@b.c' }])
      expect(evaluateFlags(doc, unit)).toEqual({ 'new-board': false, pricing: 'cheap' });
    expect(
      evaluateFlags(localFlagsDocument(m, { 'new-board': true, pricing: 'control' }), { sid: 'x' }),
    ).toEqual({
      'new-board': true,
      pricing: 'control',
    });
  });

  it('takes the issuers a local token may name, as the SDK does', () => {
    expect(
      localIssuers({
        issuer: 'https://cognito-idp.us-east-1.amazonaws.com/pool1',
        jwksUri: 'https://127.0.0.1:4566/pool1/.well-known/jwks.json',
      }),
    ).toEqual([
      'https://cognito-idp.us-east-1.amazonaws.com/pool1',
      'https://127.0.0.1:4566/pool1',
      'https://cognito-idp.us-east-1.localhost:4566/pool1',
    ]);
  });
});

describe('browser lines in the terminal', () => {
  const base = {
    _p: 1,
    ts: 0,
    app: 'shop',
    stage: 'local',
    rev: 'd1',
    sid: '0123456789abcdef',
    view: 'abcdef0123456789',
  } as const;
  const strip = (s: string | null) => (s === null ? null : stripVTControlCharacters(s));

  it('prints errors, failed calls, events and poor vitals, and keeps quiet about the rest', () => {
    const lines = (e: Record<string, unknown>) =>
      strip(formatEvent({ ...base, ...e } as unknown as TelemetryEvent));
    expect(
      lines({
        t: 'err',
        source: 'browser',
        name: 'TypeError',
        message: 'no items',
        stack: 'TypeError: no items\n    at render (src/board.ts:5:9)',
        route: '/board/:id',
        path: '/board/7',
        fingerprint: 'f',
      }),
    ).toBe('✗ TypeError: no items at /board/:id\n    at render (src/board.ts:5:9)');
    expect(
      lines({ t: 'call', method: 'POST', route: '/api/todos', status: 0, ms: 30_000, reason: 'timeout' }),
    ).toBe('✗ POST   /api/todos timeout 30000ms');
    expect(lines({ t: 'call', method: 'GET', route: '/api/x', status: 503, ms: 12, reason: 'http' })).toBe(
      '✗ GET    /api/x 503 12ms',
    );
    expect(
      lines({
        t: 'leave',
        path: '/board',
        route: '/board',
        ms: 9000,
        lcp: 4600,
        lcpEl: 'img.hero',
        inp: 120,
        cls: 0.4,
      }),
    ).toBe('poor LCP 4.6s (img.hero), CLS 0.40 on /board');
    expect(lines({ t: 'leave', path: '/', route: '/', ms: 9000, lcp: 1200, inp: 80 })).toBeNull();
    expect(
      lines({
        t: 'view',
        path: '/',
        route: '/',
        ch: 'direct',
        vis: 'v',
        n: 1,
        entry: '/',
        sb: 1,
        ttfb: 2500,
      }),
    ).toBe('poor TTFB 2.5s on /');
    expect(
      lines({ t: 'view', path: '/', route: '/', ch: 'direct', vis: 'v', n: 1, entry: '/', sb: 1 }),
    ).toBeNull();
    expect(lines({ t: 'track', name: 'list.shared', props: { size: 3 }, src: 'browser' })).toBe(
      'event list.shared {"size":3}',
    );
    expect(lines({ t: 'exposure', flag: 'pricing', variant: 'cheap', src: 'server' })).toBe(
      'flag pricing = cheap',
    );
    expect(lines({ t: 'replay', seq: 1, bytes: 10 })).toBeNull();
  });
});
