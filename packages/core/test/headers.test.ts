import { runInNewContext } from 'node:vm';
import { Result } from 'effect';
import { describe, expect, it } from 'vitest';
import { buildHeadersFunctionCode } from '../src/headers-function.ts';
import {
  checkManifest,
  applyResponseHeaders,
  cspIssues,
  DEFAULT_RESPONSE_HEADERS,
  edgeResponseHeaders,
  encodeHeaderChunks,
  HEADER_CHUNK_BYTES,
  type HeaderNeeds,
  headerNeeds,
  headerSetFingerprint,
  headersKvsKey,
  mergeCsp,
  resolveResponseHeaders,
} from '../src/index.ts';
import { parseManifestSync } from '../src/parse-manifest.ts';

const ORIGIN = 'https://orbit.example.com';
const AGENT = '/__platform/page.6f8009b337.js';
const RECORDER = '/__platform/page.b15b71badb.js';
const none: HeaderNeeds = { origins: [ORIGIN], scripts: [], connect: false, socket: false, media: false };
const STORAGE = 'https://platform-1-us-east-1-storage.s3.us-east-1.amazonaws.com';
const LOGIN = 'https://login.platform.example.com';
const everything: HeaderNeeds = {
  origins: [ORIGIN],
  scripts: [AGENT, RECORDER],
  connect: true,
  socket: true,
  media: true,
  storage: STORAGE,
  login: LOGIN,
};

/** Orbit's policy before it moved, as its own CloudFront sent it. */
const ORBIT =
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' https://cdn.plaid.com/link/v2/stable/link-initialize.js; frame-src https://cdn.plaid.com/; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' https://api.example.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

describe('mergeCsp', () => {
  it('leaves a policy that already allows what the platform needs as it was', () => {
    // 'self' already covers the agent, beacons, realtime (its wss: twin too) and public files.
    expect(mergeCsp(ORBIT, { ...everything, storage: undefined, login: undefined })).toBe(ORBIT);
  });

  it('adds each source to the directive that governs it, and only there', () => {
    expect(mergeCsp(ORBIT, everything)).toBe(
      [
        "default-src 'self'",
        "script-src 'self' 'wasm-unsafe-eval' https://cdn.plaid.com/link/v2/stable/link-initialize.js",
        // Framing stored files is the app's to ask for (platform-storage:).
        'frame-src https://cdn.plaid.com/',
        "style-src 'self' 'unsafe-inline'",
        `img-src 'self' data: ${STORAGE}`,
        "font-src 'self'",
        `connect-src 'self' https://api.example.com ${STORAGE}`,
        "object-src 'none'",
        "base-uri 'self'",
        `form-action 'self' ${LOGIN}`,
        "frame-ancestors 'none'",
        // media-src fell back to default-src: a directive of its own, so default-src stays as strict.
        `media-src 'self' ${STORAGE}`,
      ].join('; '),
    );
  });

  it('names the platform’s exact scripts, never all of the origin, where same-origin scripts are kept out', () => {
    // A hash-only policy: an uploaded public file must not run as script because the agent needs to.
    const hashOnly = "default-src 'none'; script-src 'sha256-abc='";
    const merged = mergeCsp(hashOnly, { ...none, scripts: [AGENT, RECORDER] });
    expect(merged).toBe(
      `default-src 'none'; script-src 'sha256-abc=' ${ORIGIN}${AGENT} ${ORIGIN}${RECORDER}; frame-ancestors 'self'`,
    );
    expect(merged.split('; ')[1]).not.toContain("'self'");
    // On every origin the stage's pages are served at (prod's hosts aliases).
    const www = 'https://www.example.com';
    expect(mergeCsp("script-src 'none'", { ...none, origins: [ORIGIN, www], scripts: [AGENT] })).toBe(
      `script-src ${ORIGIN}${AGENT} ${www}${AGENT}; frame-ancestors 'self'`,
    );
  });

  it('names the platform’s paths for its requests and public files, and realtime’s socket', () => {
    expect(mergeCsp("default-src 'none'", { ...none, connect: true, socket: true, media: true })).toBe(
      [
        "default-src 'none'",
        `connect-src wss://orbit.example.com/__platform/realtime ${ORIGIN}/__platform/`,
        `img-src ${ORIGIN}/__platform/storage/`,
        `media-src ${ORIGIN}/__platform/storage/`,
        "frame-ancestors 'self'",
      ].join('; '),
    );
    // plat dev's origin is http: its socket is ws:.
    expect(
      mergeCsp("connect-src 'none'", { ...none, origins: ['http://orbit.localhost:3000'], socket: true }),
    ).toBe("connect-src ws://orbit.localhost:3000/__platform/realtime; frame-ancestors 'self'");
  });

  it('counts a source that already matches: the origin, a path above, a scheme, a wildcard host', () => {
    const scripts = { ...none, scripts: [AGENT] };
    for (const allowing of [
      ORIGIN,
      `${ORIGIN}/`,
      `${ORIGIN}/__platform/`,
      'https:',
      'https://*.example.com',
      '*',
    ])
      expect(mergeCsp(`script-src ${allowing}`, scripts)).toBe(
        `script-src ${allowing}; frame-ancestors 'self'`,
      );
    // A path that isn't above it, another host or scheme doesn't.
    for (const other of [`${ORIGIN}/assets/`, 'https://cdn.example.com', 'http://orbit.example.com'])
      expect(mergeCsp(`script-src ${other}`, scripts)).toBe(
        `script-src ${other} ${ORIGIN}${AGENT}; frame-ancestors 'self'`,
      );
    expect(mergeCsp('connect-src https:', { ...none, socket: true })).toBe(
      "connect-src https:; frame-ancestors 'self'",
    );
  });

  it("copies default-src into a directive of the kind's own, dropping 'none'", () => {
    expect(mergeCsp("default-src 'none'", { ...none, scripts: [AGENT] })).toBe(
      `default-src 'none'; script-src ${ORIGIN}${AGENT}; frame-ancestors 'self'`,
    );
    // script-src-elem governs <script src> when it's there.
    expect(mergeCsp("script-src 'none'; script-src-elem 'sha256-abc='", { ...none, scripts: [AGENT] })).toBe(
      `script-src 'none'; script-src-elem 'sha256-abc=' ${ORIGIN}${AGENT}; frame-ancestors 'self'`,
    );
  });

  it('leaves what the policy doesn’t restrict, and what a wildcard or https: allows', () => {
    // No connect-src or default-src: requests are unrestricted.
    expect(mergeCsp("img-src 'self'", { ...none, connect: true })).toBe(
      "img-src 'self'; frame-ancestors 'self'",
    );
    expect(mergeCsp('default-src *', everything)).toBe("default-src *; frame-ancestors 'self'");
    expect(mergeCsp("default-src https: 'unsafe-inline'", { ...everything, login: undefined })).toBe(
      "default-src https: 'unsafe-inline'; frame-ancestors 'self'",
    );
    // form-action doesn't fall back to default-src: without one, forms go anywhere.
    expect(mergeCsp("default-src 'self'", { ...none, login: LOGIN })).toBe(
      "default-src 'self'; frame-ancestors 'self'",
    );
  });

  it('puts the storage origin where the app asks for it, and nowhere without storage', () => {
    expect(mergeCsp("frame-src 'self' platform-storage:", { ...none, storage: STORAGE })).toBe(
      `frame-src 'self' ${STORAGE}; frame-ancestors 'self'`,
    );
    expect(mergeCsp('frame-src platform-storage:', none)).toBe("frame-src; frame-ancestors 'self'");
  });

  it('uses only the first of a repeated directive, as browsers do', () => {
    expect(mergeCsp("connect-src 'none'; connect-src *", { ...none, connect: true })).toBe(
      `connect-src ${ORIGIN}/__platform/; connect-src *; frame-ancestors 'self'`,
    );
  });

  it('merges each of several policies, and adds frame-ancestors to enforced ones only', () => {
    expect(mergeCsp("script-src 'none', frame-ancestors 'none'", { ...none, scripts: [AGENT] })).toBe(
      `script-src ${ORIGIN}${AGENT}, frame-ancestors 'none'`,
    );
    expect(mergeCsp("default-src 'none'", { ...none, connect: true }, { enforced: false })).toBe(
      `default-src 'none'; connect-src ${ORIGIN}/__platform/`,
    );
  });
});

describe('cspIssues', () => {
  it('refuses a nonce, strict-dynamic where the analytics agent must run, and storage without stores', () => {
    expect(cspIssues("script-src 'nonce-abc'", { analytics: false })).toEqual([
      expect.stringMatching(/^a nonce in web.headers is the same on every response/),
    ]);
    const strict = "script-src 'strict-dynamic' 'sha256-x='";
    expect(cspIssues(strict, { analytics: false })).toEqual([]);
    expect(cspIssues(strict, { analytics: true })).toEqual([
      expect.stringMatching(/^'strict-dynamic' ignores the analytics agent's URL/),
    ]);
    // Only where it governs scripts: script-src-elem decides for the agent's tag.
    expect(cspIssues(`${strict}; script-src-elem 'self'`, { analytics: true })).toEqual([]);
    expect(cspIssues(ORBIT, { analytics: true })).toEqual([]);
    expect(cspIssues('frame-src platform-storage:', { analytics: false })).toEqual([
      "platform-storage: names the storage bucket's origin, and the app declares no storage",
    ]);
    expect(cspIssues('frame-src platform-storage:', { analytics: false, storage: true })).toEqual([]);
  });
});

describe('response headers', () => {
  it('gives every app the defaults, and the edge nothing to add without web.headers', () => {
    expect(resolveResponseHeaders(undefined, everything)).toEqual(DEFAULT_RESPONSE_HEADERS);
    expect(edgeResponseHeaders(undefined, everything)).toEqual({});
    expect(edgeResponseHeaders({}, everything)).toEqual({});
  });

  it('puts the app’s headers in place of the defaults, by lowercase name', () => {
    const app = {
      'Content-Security-Policy': "default-src 'self'",
      'Permissions-Policy': 'camera=()',
      'Strict-Transport-Security': 'max-age=63072000; includeSubDomains',
      // The same as the default: nothing for the edge to change.
      'X-Content-Type-Options': 'nosniff',
    };
    const needs: HeaderNeeds = { ...none, scripts: [AGENT], connect: true };
    expect(resolveResponseHeaders(app, needs)).toEqual({
      'strict-transport-security': 'max-age=63072000; includeSubDomains',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'content-security-policy': "default-src 'self'; frame-ancestors 'self'",
      'permissions-policy': 'camera=()',
    });
    expect(edgeResponseHeaders(app, needs)).toEqual({
      'strict-transport-security': 'max-age=63072000; includeSubDomains',
      'content-security-policy': "default-src 'self'; frame-ancestors 'self'",
      'permissions-policy': 'camera=()',
    });
  });

  it('finds what a stage needs in its bindings', () => {
    const base = { region: 'us-east-1', url: ORIGIN };
    expect(headerNeeds(base)).toEqual(none);
    expect(
      headerNeeds({
        ...base,
        analytics: { agent: AGENT, replay: 0.5, recorder: RECORDER },
        realtime: { namespace: 'n', publishUrl: 'https://rt/event', subscribe: 'public', channels: [] },
        storage: { bucket: 'platform-1-us-east-1-storage', prefix: 'a/prod/', stores: ['r'], public: ['p'] },
        auth: {
          mode: 'cognito',
          userPoolId: 'p',
          clientId: 'c',
          issuer: 'i',
          jwksUri: 'j',
          loginUrl: `${LOGIN}/`,
          required: false,
        } as never,
      }),
    ).toEqual(everything);
    // The engine names every origin the stage serves; the SDK the one a request came to.
    expect(headerNeeds(base, { origins: [ORIGIN, 'https://www.example.com'] }).origins).toEqual([
      ORIGIN,
      'https://www.example.com',
    ]);
    // `plat dev`'s presigned URLs name the emulator; its sign-in page is the app's own.
    expect(
      headerNeeds(
        {
          ...base,
          url: 'http://shop.localhost:3000',
          storage: { bucket: 'b', prefix: '', stores: ['r'] },
          auth: { mode: 'local', loginUrl: 'http://shop.localhost:3000' } as never,
        },
        { storageOrigin: 'https://127.0.0.1:4566' },
      ),
    ).toEqual({
      origins: ['http://shop.localhost:3000'],
      scripts: [],
      connect: true,
      socket: false,
      media: false,
      storage: 'https://127.0.0.1:4566',
    });
  });

  it('applies a set over a response’s own headers only where they’re missing or the default', () => {
    const response = new Headers({
      'content-security-policy': "frame-ancestors 'self'",
      'permissions-policy': 'geolocation=(self)',
    });
    applyResponseHeaders(response, {
      'content-security-policy': "default-src 'self'",
      'permissions-policy': 'camera=()',
    });
    // Without replaceDefaults (the SDK's), anything the app's code set stays.
    expect(response.get('content-security-policy')).toBe("frame-ancestors 'self'");
    applyResponseHeaders(
      response,
      { 'content-security-policy': "default-src 'self'" },
      { replaceDefaults: true },
    );
    expect([response.get('content-security-policy'), response.get('permissions-policy')]).toEqual([
      "default-src 'self'",
      'geolocation=(self)',
    ]);
  });

  it('cuts a long set into pieces the route store can hold', () => {
    expect(encodeHeaderChunks({})).toEqual([]);
    const long = {
      'content-security-policy': `default-src 'self' ${'https://a.example.com '.repeat(120).trim()}`,
    };
    const chunks = encodeHeaderChunks(long);
    expect(chunks.length).toBe(3);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(HEADER_CHUNK_BYTES);
    expect(JSON.parse(chunks.join(''))).toEqual(long);
    expect(headersKvsKey('orbit.example.com', 2)).toBe('orbit.example.com#h2');
  });

  it('fingerprints a set, so a route says when its set changed without its piece count', () => {
    const a = encodeHeaderChunks({ 'permissions-policy': 'camera=()' });
    const b = encodeHeaderChunks({ 'permissions-policy': 'camera=(self)' });
    expect([a.length, b.length]).toEqual([1, 1]);
    expect(headerSetFingerprint(a)).toBe(headerSetFingerprint([...a]));
    expect(headerSetFingerprint(a)).not.toBe(headerSetFingerprint(b));
    expect(headerSetFingerprint(a)).toMatch(/^[0-9a-z]{1,7}$/);
  });
});

describe('web.headers in plat.config.ts', () => {
  const input = (headers: Record<string, string>, extra: Record<string, unknown> = {}) => ({
    name: 'orbit',
    web: { static: 'dist', headers },
    ...extra,
  });
  const manifest = (headers: Record<string, string>, extra: Record<string, unknown> = {}) =>
    parseManifestSync(input(headers, extra));
  const issues = (headers: Record<string, string>, extra: Record<string, unknown> = {}) => {
    const result = checkManifest(input(headers, extra));
    return Result.isFailure(result) ? result.failure : [];
  };

  it('keeps them as written', () => {
    expect(manifest({ 'Content-Security-Policy': ORBIT }).web?.headers).toEqual({
      'Content-Security-Policy': ORBIT,
    });
  });

  it('refuses headers of the connection, of one response, CloudFront’s and the platform’s', () => {
    for (const name of [
      'Set-Cookie',
      'content-length',
      'Content-Type',
      'Connection',
      'Transfer-Encoding',
      'Cache-Control',
      'X-Amz-Cf-Id',
      'X-Edge-Location',
      'Via',
      'x-platform-host',
    ])
      expect(issues({ [name]: 'x' })).toEqual([
        expect.stringMatching(new RegExp(`^web\\.headers\\.${name}: can't be set for every response`)),
      ]);
    expect(issues({ 'Bad Name': 'x' })).toEqual(['web.headers.Bad Name: is not a header name']);
  });

  it('refuses values that aren’t one printable line, repeats and too much in all', () => {
    expect(issues({ 'X-A': '' })).toEqual(['web.headers.X-A: must not be empty']);
    expect(issues({ 'X-A': 'a\nb' })).toEqual(['web.headers.X-A: must be printable ASCII on one line']);
    expect(issues({ 'X-A': ' a' })).toEqual(['web.headers.X-A: must not start or end with whitespace']);
    expect(issues({ 'X-A': 'é' })).toEqual(['web.headers.X-A: must be printable ASCII on one line']);
    expect(issues({ 'X-A': '1', 'x-a': '2' })).toEqual([
      'web.headers.x-a: is set twice (names are case-insensitive)',
    ]);
    const big = Object.fromEntries(Array.from({ length: 2 }, (_, i) => [`X-${i}`, 'v'.repeat(3_500)]));
    expect(issues(big)).toEqual([expect.stringMatching(/^web\.headers\.X-1: headers take 7006 characters/)]);
  });

  it('refuses a CSP the platform’s parts can’t run under', () => {
    expect(issues({ 'Content-Security-Policy': "script-src 'strict-dynamic'" }, { analytics: true })).toEqual(
      [
        expect.stringMatching(
          /^web\.headers\.Content-Security-Policy: 'strict-dynamic' ignores the analytics agent's URL/,
        ),
      ],
    );
    expect(issues({ 'Content-Security-Policy': "script-src 'strict-dynamic'" })).toEqual([]);
    expect(issues({ 'Content-Security-Policy': 'frame-src platform-storage:' })).toEqual([
      "web.headers.Content-Security-Policy: platform-storage: names the storage bucket's origin, and the app declares no storage",
    ]);
    expect(
      issues({ 'Content-Security-Policy': 'frame-src platform-storage:' }, { storage: ['receipts'] }),
    ).toEqual([]);
    expect(issues({ 'content-security-policy-report-only': "script-src 'nonce-x'" })).toEqual([
      expect.stringMatching(/^web\.headers\.content-security-policy-report-only: a nonce/),
    ]);
  });
});

describe('the headers edge function', () => {
  /** Runs the generated viewer-response function against `store`, as CloudFront would. */
  function edge(store: Record<string, string>) {
    const cf = {
      kvs: () => ({
        get: async (key: string) => {
          if (!(key in store)) throw new Error('key not found');
          return store[key];
        },
      }),
    };
    const code = buildHeadersFunctionCode({ kvsId: 'kvs-123' }).replace("import cf from 'cloudfront';", '');
    const handler = runInNewContext(`${code}\nhandler`, { cf }) as (event: unknown) => Promise<{
      statusCode: number;
      headers: Record<string, { value: string }>;
    }>;
    return (host: string, headers: Record<string, string>) =>
      handler({
        request: {
          method: 'GET',
          uri: '/',
          querystring: {},
          headers: { host: { value: host } },
          cookies: {},
        },
        response: {
          statusCode: 200,
          headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, { value: v }])),
        },
      }).then((r) => Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k, v.value])));
  }

  const route = (app: string, h?: number) =>
    JSON.stringify({ v: 1, app, stage: 'prod', d: 'd1', s: `${app}/prod/d1`, ...(h ? { h } : {}) });
  const set = {
    'content-security-policy': `default-src 'self'; frame-ancestors 'none'`,
    'permissions-policy': 'camera=()',
  };
  const pieces = encodeHeaderChunks({ ...set, 'x-long': 'y'.repeat(1_500) });
  const store = {
    'orbit.example.com': route('orbit', pieces.length),
    ...Object.fromEntries(pieces.map((c, i) => [headersKvsKey('orbit.example.com', i), c])),
    'www.example.com': JSON.stringify({ v: 1, a: 'orbit.example.com' }),
    'shop.example.com': route('shop'),
  };
  const withDefaults = { ...DEFAULT_RESPONSE_HEADERS, 'content-type': 'text/html' };

  it('puts the app’s headers in place of the defaults, on its host and its aliases', async () => {
    const serve = edge(store);
    for (const host of ['orbit.example.com', 'WWW.example.com']) {
      const out = await serve(host, withDefaults);
      expect(out['content-security-policy']).toBe(set['content-security-policy']);
      expect(out['permissions-policy']).toBe('camera=()');
      expect(out['x-long']).toHaveLength(1_500);
      expect(out['strict-transport-security']).toBe(DEFAULT_RESPONSE_HEADERS['strict-transport-security']);
    }
  });

  it('keeps a header a server set itself', async () => {
    const out = await edge(store)('orbit.example.com', {
      ...withDefaults,
      'content-security-policy': "default-src 'none'",
    });
    expect(out['content-security-policy']).toBe("default-src 'none'");
    expect(out['permissions-policy']).toBe('camera=()');
  });

  it('leaves the defaults where the stage has no headers, or its pieces can’t be read', async () => {
    const serve = edge({ ...store, [headersKvsKey('orbit.example.com', 1)]: '{"broken' });
    expect(await serve('shop.example.com', withDefaults)).toEqual(withDefaults);
    expect(await serve('nowhere.example.com', withDefaults)).toEqual(withDefaults);
    expect(await serve('orbit.example.com', withDefaults)).toEqual(withDefaults);
  });

  it('leaves a WebSocket handshake as AppSync answered it', async () => {
    const cf = { kvs: () => ({ get: async () => store['orbit.example.com'] }) };
    const code = buildHeadersFunctionCode({ kvsId: 'kvs-123' }).replace("import cf from 'cloudfront';", '');
    const handler = runInNewContext(`${code}\nhandler`, { cf }) as (
      e: unknown,
    ) => Promise<{ headers: object }>;
    const res = await handler({
      request: { headers: { host: { value: 'orbit.example.com' } } },
      response: { statusCode: 101, headers: { upgrade: { value: 'websocket' } } },
    });
    expect(res.headers).toEqual({ upgrade: { value: 'websocket' } });
  });

  it('stays small, and in the runtime’s subset', () => {
    const code = buildHeadersFunctionCode({ kvsId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' });
    expect(new TextEncoder().encode(code).byteLength).toBeLessThan(3_000);
    expect(code).not.toMatch(/\(\s*await\b/);
    expect(code).not.toContain('export ');
  });
});
