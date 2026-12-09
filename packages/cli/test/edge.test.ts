import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { assert, describe, expect, it } from '@effect/vitest';
import {
  ACCESS_COOKIE,
  type AppConfig,
  agentPath,
  DEPLOYMENT_HEADER,
  agentScriptTag,
  injectAgentTag,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import { Conflict } from '@ericminassian/platform-core/platform-api';
import { Clock, Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import {
  browserTestsIgnorePin,
  confirmServedHere,
  EDGE_CONFIRMATIONS,
  edgeChecksFor,
  hasEdgeChecks,
  servesBuild,
  startEdgeCheck,
  waitForEdge,
} from '../src/edge.ts';
import type { TestIo } from '../src/runtime/stdio.ts';
import { CliError, EXIT, Output } from '../src/util/output.ts';
import { tempDir } from './helpers.ts';

const INDEX = '<!doctype html><script type="module" src="/assets/index-new.js"></script>';

function checksFor(
  web: AppConfig['web'],
  opts: { index?: boolean; hasStatic?: boolean; auth?: AppConfig['auth'] } = {},
) {
  const root = tempDir();
  if (opts.index !== false) {
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'dist', 'index.html'), INDEX);
  }
  return edgeChecksFor({
    root,
    manifest: parseManifestSync({
      name: 'shop',
      ...(web ? { web } : {}),
      ...(opts.auth ? { auth: opts.auth } : {}),
      queues: { jobs: {} },
    }),
    stage: 'prod',
    deploymentId: 'd-new',
    hasStatic: opts.hasStatic ?? !!web?.static,
  });
}

describe('edgeChecksFor', () => {
  it('checks the server revision and the built index.html', () => {
    const c = checksFor({ server: 'src/server.ts', static: 'dist' });
    expect(c.health).toBe(true);
    expect(c.indexHtml?.toString()).toBe(INDEX);
  });

  it('checks the health the edge answers for a static site, and its index.html', () => {
    const c = checksFor({ static: 'dist' });
    expect(c).toEqual({ health: true, indexHtml: Buffer.from(INDEX) });
  });

  it('checks only the revision for a server-only app', () => {
    expect(checksFor({ server: 'src/server.ts' }, { index: false })).toEqual({ health: true });
  });

  it('skips index.html when the server routes claim it', () => {
    expect(checksFor({ server: 'src/server.ts', static: 'dist', serverRoutes: ['/'] })).toEqual({
      health: true,
    });
  });

  it('checks only the revision of an `auth.required` app, whose pages the edge keeps to signed-in browsers', () => {
    const web = { server: 'src/server.ts', static: 'dist' };
    expect(checksFor(web, { auth: { required: true } })).toEqual({ health: true });
    expect(checksFor(web, { auth: true }).indexHtml?.toString()).toBe(INDEX);
  });

  it('checks only health for a static site without index.html', () => {
    expect(checksFor({ static: 'dist', spa: false }, { index: false })).toEqual({ health: true });
  });

  it('has nothing to check for an app without a web part (it has no route)', () => {
    expect(hasEdgeChecks(checksFor(undefined, { index: false }))).toBe(false);
  });
});

/** Builds a fresh answer per request: a Response body can only be read once. */
type Answer = () => Response | Error;

/** Serves each path's answers in order, repeating the last one. */
function edge(answers: Record<string, Answer[]>, calls: string[] = []) {
  return (async (input: string | URL | Request) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    calls.push(path);
    const list = answers[path] ?? [];
    const a = (list.length > 1 ? list.shift() : list[0])?.();
    if (!a) return new Response('Nothing is deployed here.', { status: 404 });
    if (a instanceof Error) throw a;
    return a;
  }) as typeof fetch;
}

/** The edge as `fetch` answers, and a terminal (its progress lines land in `io`). */
const onEdge = (fetch: typeof globalThis.fetch, io: TestIo = { out: '', err: '' }) =>
  Layer.mergeAll(FetchHttpClient.layer, Output.layerTest({ json: false }, io)).pipe(
    Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, fetch)),
  );

const health = (revision: string) => () => Response.json({ ok: true, app: 'shop', stage: 'prod', revision });

function page(body: string, status = 200): Answer {
  return () => new Response(body, { status, headers: { 'content-type': 'text/html' } });
}

describe('waitForEdge', () => {
  const checks = { health: true, indexHtml: Buffer.from(INDEX) };

  it.live('waits until both the revision and index.html are the new deployment', () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const fetch = edge(
        {
          '/__platform/health': [
            () =>
              new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND shop.example.com') }),
            health('d-old'),
            health('d-new'),
          ],
          '/index.html': [page('old'), page('old'), page('old'), page(INDEX)],
        },
        calls,
      );
      const r = yield* waitForEdge('https://shop.example.com', 'd-new', checks, { intervalMs: 1 }).pipe(
        Effect.provide(onEdge(fetch)),
      );
      assert.isTrue(r.ok);
      assert.deepStrictEqual(r.pending, []);
      // Each check stops once it has seen the deployment EDGE_CONFIRMATIONS times in a row.
      assert.lengthOf(
        calls.filter((c) => c === '/__platform/health'),
        2 + EDGE_CONFIRMATIONS,
      );
      assert.lengthOf(
        calls.filter((c) => c === '/index.html'),
        3 + EDGE_CONFIRMATIONS,
      );
    }),
  );

  it.live('starts counting again when a server of the edge still serves the previous deployment', () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const fetch = edge(
        { '/__platform/health': [health('d-new'), health('d-new'), health('d-old'), health('d-new')] },
        calls,
      );
      const r = yield* waitForEdge(
        'https://shop.example.com',
        'd-new',
        { health: true },
        { intervalMs: 1 },
      ).pipe(Effect.provide(onEdge(fetch)));
      assert.isTrue(r.ok);
      assert.lengthOf(calls, 3 + EDGE_CONFIRMATIONS);
      // What a check that ran out of time was still counting.
      const short = yield* waitForEdge(
        'https://shop.example.com',
        'd-new',
        { health: true },
        // Two rounds (at 0 and 100 ms) before the deadline, the third after it.
        { timeoutMs: 150, intervalMs: 100 },
      ).pipe(Effect.provide(onEdge(edge({ '/__platform/health': [health('d-new')] }))));
      assert.deepStrictEqual(short.pending, [
        `/__platform/health → this deployment, 2 of ${EDGE_CONFIRMATIONS} times in a row`,
      ]);
    }),
  );

  it.live('asks each time on a new connection', () =>
    Effect.gen(function* () {
      const sent: Array<string | null> = [];
      const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get('connection'));
        return health('d-new')();
      }) as typeof globalThis.fetch;
      yield* waitForEdge('https://shop.example.com', 'd-new', { health: true }, { intervalMs: 1 }).pipe(
        Effect.provide(onEdge(fetch)),
      );
      assert.deepStrictEqual(
        sent,
        Array.from({ length: EDGE_CONFIRMATIONS }, () => 'close'),
      );
    }),
  );

  it.live("opens a protected stage's pages with the access cookie, asked for when its gate answers", () =>
    Effect.gen(function* () {
      const cookie = `${ACCESS_COOKIE}=1767225600.sig`;
      const sent: Array<[string, string | null]> = [];
      const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const path = new URL(input instanceof Request ? input.url : input).pathname;
        const sentCookie = new Headers(init?.headers).get('cookie');
        sent.push([path, sentCookie]);
        if (path === '/__platform/health') return health('d-new')();
        return sentCookie === cookie ? page(INDEX)() : page('Sign in to open shop.example.com.', 401)();
      }) as typeof globalThis.fetch;
      let minted = 0;
      const access = Effect.sync(() => {
        minted += 1;
        return cookie;
      });
      const r = yield* waitForEdge('https://shop.example.com', 'd-new', checks, {
        intervalMs: 1,
        access,
      }).pipe(Effect.provide(onEdge(fetch)));
      assert.isTrue(r.ok);
      assert.strictEqual(minted, 1);
      assert.deepStrictEqual(
        sent.filter(([path]) => path === '/index.html').map(([, sentCookie]) => sentCookie),
        [null, ...Array.from({ length: EDGE_CONFIRMATIONS }, () => cookie)],
      );
    }),
  );

  it.live('says why it has no access token, and that the gate is all it saw without one', () =>
    Effect.gen(function* () {
      const fetch = edge({ '/index.html': [page('Sign in to open shop.example.com.', 401)] });
      const index = { health: false, indexHtml: Buffer.from(INDEX) };
      const refused = Effect.fail(
        new Conflict({
          code: 'changed',
          message: "shop's prod is taking a new access key; try again in a minute",
        }),
      );
      const r = yield* waitForEdge('https://shop.example.com', 'd-new', index, {
        timeoutMs: 20,
        intervalMs: 5,
        access: refused,
      }).pipe(Effect.provide(onEdge(fetch)));
      assert.deepStrictEqual(r.pending, [
        "/index.html → HTTP 401, and no access token: shop's prod is taking a new access key; try again in a minute",
      ]);
      const gated = yield* waitForEdge('https://shop.example.com', 'd-new', index, {
        timeoutMs: 20,
        intervalMs: 5,
      }).pipe(Effect.provide(onEdge(fetch)));
      assert.deepStrictEqual(gated.pending, ['/index.html → HTTP 401']);
    }),
  );

  it.live('reports what each unconfirmed check saw last when it times out', () =>
    Effect.gen(function* () {
      const fetch = edge({
        '/__platform/health': [health('d-old')],
        '/index.html': [page('', 503)],
      });
      const r = yield* waitForEdge('https://shop.example.com/', 'd-new', checks, {
        timeoutMs: 20,
        intervalMs: 5,
      }).pipe(Effect.provide(onEdge(fetch)));
      assert.strictEqual(r.ok, false);
      assert.deepStrictEqual(r.pending, ['/__platform/health → revision d-old', '/index.html → HTTP 503']);
    }),
  );

  it.live('says what a network failure was, while a new hostname propagates', () =>
    Effect.gen(function* () {
      const fetch = edge({
        '/__platform/health': [
          () => new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND shop.example.com') }),
        ],
      });
      const r = yield* waitForEdge(
        'https://shop.example.com',
        'd-new',
        { health: true },
        {
          timeoutMs: 10,
          intervalMs: 5,
        },
      ).pipe(Effect.provide(onEdge(fetch)));
      assert.deepStrictEqual(r.pending, ['/__platform/health → getaddrinfo ENOTFOUND shop.example.com']);
    }),
  );

  it.live('treats a changed index.html as not yet served', () =>
    Effect.gen(function* () {
      const fetch = edge({ '/index.html': [page(`${INDEX}\n`)] });
      const r = yield* waitForEdge(
        'https://shop.example.com',
        'd-new',
        { health: false, indexHtml: Buffer.from(INDEX) },
        { timeoutMs: 10, intervalMs: 5 },
      ).pipe(Effect.provide(onEdge(fetch)));
      assert.deepStrictEqual(r.pending, ['/index.html → not this build']);
    }),
  );
});

describe('servesBuild', () => {
  const html = '<!doctype html><html><head><title>Café</title></head><body>é</body></html>';
  const built = Buffer.from(html);
  const tagged = (rev: string) =>
    Buffer.from(
      injectAgentTag(html, agentScriptTag({ path: agentPath('6f8009b337'), rev, flags: { beta: false } })),
    );

  it('takes the built page as it was built', () => {
    expect(servesBuild(built, built, 'd-new')).toBeUndefined();
  });

  it('takes the built page with the agent tag the deploy added for this deployment (analytics)', () => {
    expect(servesBuild(built, tagged('d-new'), 'd-new')).toBeUndefined();
  });

  it('refuses the tag of another deployment, and a different page under the tag', () => {
    expect(servesBuild(built, tagged('d-old'), 'd-new')).toBe('agent tag of d-old');
    const other = Buffer.from(
      injectAgentTag(
        html.replace('é<', 'e<'),
        agentScriptTag({ path: agentPath('6f8009b337'), rev: 'd-new' }),
      ),
    );
    expect(servesBuild(built, other, 'd-new')).toBe('not this build');
    expect(servesBuild(built, Buffer.from(`${html}\n`), 'd-new')).toBe('not this build');
  });
});

describe('confirmServedHere', () => {
  it.live('fails with what it saw when this machine never gets the deployment', () =>
    Effect.gen(function* () {
      const fetch = edge({ '/__platform/health': [health('d-old')] });
      const err = yield* confirmServedHere(
        'https://shop.example.com',
        'd-new',
        { health: true },
        {
          timeoutMs: 10,
        },
      ).pipe(Effect.provide(onEdge(fetch)), Effect.flip);
      assert.instanceOf(err, CliError);
      assert.strictEqual(err.exitCode, EXIT.deployFailed);
      assert.match(err.message, /^the platform reports d-new live, but https:\/\/shop\.example\.com did not/);
      assert.strictEqual(err.hint, 'last seen: /__platform/health → revision d-old');
    }),
  );
});

describe('startEdgeCheck', () => {
  it.live('checks from when it starts, so confirming later returns as soon as the edge served it', () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const io: TestIo = { out: '', err: '' };
      const fetch = edge({ '/__platform/health': [health('d-old'), health('d-new')] }, calls);
      yield* Effect.gen(function* () {
        const check = yield* startEdgeCheck(
          'https://shop.example.com',
          'd-new',
          { health: true },
          { intervalMs: 1 },
        );
        // The platform reports the deployment live later; this machine was served it meanwhile.
        yield* Effect.sleep(50);
        assert.deepStrictEqual(
          calls,
          Array.from({ length: 1 + EDGE_CONFIRMATIONS }, () => '/__platform/health'),
        );
        yield* check.confirm(5);
        assert.lengthOf(calls, 1 + EDGE_CONFIRMATIONS);
      }).pipe(Effect.scoped, Effect.provide(onEdge(fetch, io)));
      assert.strictEqual(
        stripVTControlCharacters(io.err).split('\n')[0],
        '› waiting for https://shop.example.com to serve d-new to this machine',
      );
      assert.match(stripVTControlCharacters(io.err), /served to this machine after \d+\.\ds/);
    }),
  );

  it.live('gives the edge `timeoutMs` from the confirm, then fails with what it saw', () =>
    Effect.gen(function* () {
      const fetch = edge({ '/__platform/health': [health('d-old')] });
      const err = yield* Effect.gen(function* () {
        const check = yield* startEdgeCheck(
          'https://shop.example.com',
          'd-new',
          { health: true },
          { intervalMs: 1 },
        );
        const started = yield* Clock.currentTimeMillis;
        const failed = yield* Effect.flip(check.confirm(30));
        assert.isAtLeast((yield* Clock.currentTimeMillis) - started, 25);
        return failed;
      }).pipe(Effect.scoped, Effect.provide(onEdge(fetch)));
      assert.instanceOf(err, CliError);
      assert.strictEqual(err.hint, 'last seen: /__platform/health → revision d-old');
    }),
  );

  it.live('stops asking once stopped, or once its scope closes', () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const fetch = edge({ '/__platform/health': [health('d-old')] }, calls);
      yield* Effect.gen(function* () {
        const check = yield* startEdgeCheck(
          'https://shop.example.com',
          'd-new',
          { health: true },
          { intervalMs: 5 },
        );
        yield* Effect.sleep(12);
        yield* check.stop;
        const asked = calls.length;
        yield* Effect.sleep(30);
        assert.strictEqual(calls.length, asked);
      }).pipe(Effect.scoped, Effect.provide(onEdge(fetch)));

      calls.length = 0;
      yield* startEdgeCheck('https://shop.example.com', 'd-new', { health: true }, { intervalMs: 5 }).pipe(
        Effect.andThen(Effect.sleep(12)),
        Effect.scoped,
        Effect.provide(onEdge(fetch)),
      );
      const asked = calls.length;
      assert.isAbove(asked, 0);
      yield* Effect.sleep(30);
      assert.strictEqual(calls.length, asked);
    }),
  );

  it.live('checks what requests with the deployment’s pin get, sending it with each', () =>
    Effect.gen(function* () {
      const sent: Array<string | null> = [];
      const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        const pin = new Headers(init?.headers).get(DEPLOYMENT_HEADER);
        sent.push(pin);
        return Response.json({ revision: pin === 'the-pin' ? 'd-new' : 'd-old' });
      }) as typeof globalThis.fetch;
      yield* Effect.gen(function* () {
        const check = yield* startEdgeCheck(
          'https://shop.example.com',
          'd-new',
          { health: true },
          { intervalMs: 1, pin: 'the-pin' },
        );
        yield* check.confirm(1_000);
      }).pipe(Effect.scoped, Effect.provide(onEdge(fetch)));
      assert.deepStrictEqual(sent, ['the-pin']);
    }),
  );

  it.live('has nothing to wait for without a check', () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      yield* Effect.gen(function* () {
        const check = yield* startEdgeCheck('https://shop.example.com', 'd-new', { health: false });
        yield* check.confirm(1);
      }).pipe(Effect.scoped, Effect.provide(onEdge(edge({}, calls))));
      assert.deepStrictEqual(calls, []);
    }),
  );
});

describe('browserTestsIgnorePin', () => {
  const app = (
    files: Record<string, string>,
    scripts: Record<string, string> = { 'test:e2e': 'playwright test' },
  ) => {
    const root = tempDir();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'shop', scripts }));
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(join(root, name, '..'), { recursive: true });
      writeFileSync(join(root, name), body);
    }
    return root;
  };
  const sending = [
    "import { deploymentState } from '@ericminassian/platform/e2e';",
    "import { defineConfig } from '@playwright/test';",
    'export default defineConfig({ use: { baseURL: process.env.BASE_URL, storageState: deploymentState() } });',
  ].join('\n');
  const plain = "import { defineConfig } from '@playwright/test';\nexport default defineConfig({});";

  it('is false for a Playwright config that sets storageState: deploymentState()', () => {
    expect(browserTestsIgnorePin(app({ 'playwright.config.ts': sending }))).toBe(false);
    expect(browserTestsIgnorePin(app({ 'playwright.config.mjs': sending }))).toBe(false);
    // A signed-in project's state, through it too.
    const projects = sending.replace(
      '} });',
      "}, projects: [{ name: 'signed-in', use: { storageState: deploymentState('playwright/.auth/user.json') } }] });",
    );
    expect(browserTestsIgnorePin(app({ 'playwright.config.ts': projects }))).toBe(false);
    // The config `test:e2e` names.
    expect(
      browserTestsIgnorePin(
        app(
          { 'e2e/pw.config.ts': sending, 'playwright.config.ts': plain },
          { 'test:e2e': 'playwright test -c e2e/pw.config.ts' },
        ),
      ),
    ).toBe(false);
    expect(
      browserTestsIgnorePin(
        app({ 'e2e/pw.config.ts': sending }, { 'test:e2e': 'playwright test --config=e2e/pw.config.ts' }),
      ),
    ).toBe(false);
  });

  it('is false without browser tests', () => {
    expect(browserTestsIgnorePin(app({}, { test: 'vitest run' }))).toBe(false);
  });

  it('is true for a config that would test whatever the public route serves', () => {
    expect(browserTestsIgnorePin(app({ 'playwright.config.ts': plain }))).toBe(true);
    // Imported but not set, or only in comments.
    const imported = `import { deploymentState } from '@ericminassian/platform/e2e';\n${plain}`;
    expect(browserTestsIgnorePin(app({ 'playwright.config.ts': imported }))).toBe(true);
    const commented = `${plain}\n// ${sending.replace(/\n/g, '\n// ')}\n/* ${sending} */`;
    expect(browserTestsIgnorePin(app({ 'playwright.config.ts': commented }))).toBe(true);
    // A project whose own state goes without the pin.
    const unpinned = sending.replace(
      '} });',
      "}, projects: [{ name: 'signed-in', use: { storageState: 'playwright/.auth/user.json' } }] });",
    );
    expect(browserTestsIgnorePin(app({ 'playwright.config.ts': unpinned }))).toBe(true);
    // No config where `test:e2e` looks, or no package.json to tell.
    expect(browserTestsIgnorePin(app({ 'e2e/playwright.config.ts': sending }))).toBe(true);
    expect(browserTestsIgnorePin(tempDir())).toBe(true);
  });
});
