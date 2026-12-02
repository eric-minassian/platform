import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AppConfig,
  agentPath,
  DEPLOYMENT_HEADER,
  agentScriptTag,
  injectAgentTag,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import { describe, expect, it } from 'vitest';
import {
  browserTestsIgnorePin,
  confirmServedHere,
  edgeChecksFor,
  hasEdgeChecks,
  servesBuild,
  startEdgeCheck,
  waitForEdge,
} from '../src/edge.ts';
import { CliError, EXIT } from '../src/util/output.ts';
import { tempDir } from './helpers.ts';

const INDEX = '<!doctype html><script type="module" src="/assets/index-new.js"></script>';

function checksFor(web: AppConfig['web'], opts: { index?: boolean; hasStatic?: boolean } = {}) {
  const root = tempDir();
  if (opts.index !== false) {
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'dist', 'index.html'), INDEX);
  }
  return edgeChecksFor({
    root,
    manifest: parseManifestSync({ name: 'shop', ...(web ? { web } : {}), queues: { jobs: {} } }),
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

const health = (revision: string) => () => Response.json({ ok: true, app: 'shop', stage: 'prod', revision });
function page(body: string, status = 200): Answer {
  return () => new Response(body, { status, headers: { 'content-type': 'text/html' } });
}

describe('waitForEdge', () => {
  const checks = { health: true, indexHtml: Buffer.from(INDEX) };

  it('waits until both the revision and index.html are the new deployment', async () => {
    const calls: string[] = [];
    const fetch = edge(
      {
        '/__platform/health': [
          () => new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND shop.example.com') }),
          health('d-old'),
          health('d-new'),
        ],
        '/index.html': [page('old'), page('old'), page('old'), page(INDEX)],
      },
      calls,
    );
    const r = await waitForEdge('https://shop.example.com', 'd-new', checks, { fetch, intervalMs: 1 });
    expect(r).toMatchObject({ ok: true, pending: [] });
    // A check that passed is not repeated.
    expect(calls.filter((c) => c === '/__platform/health')).toHaveLength(3);
    expect(calls.filter((c) => c === '/index.html')).toHaveLength(4);
  });

  it('reports what each unconfirmed check saw last when it times out', async () => {
    const fetch = edge({
      '/__platform/health': [health('d-old')],
      '/index.html': [page('', 503)],
    });
    const r = await waitForEdge('https://shop.example.com/', 'd-new', checks, {
      fetch,
      timeoutMs: 20,
      intervalMs: 5,
    });
    expect(r.ok).toBe(false);
    expect(r.pending).toEqual(['/__platform/health → revision d-old', '/index.html → HTTP 503']);
  });

  it('treats a changed index.html as not yet served', async () => {
    const fetch = edge({ '/index.html': [page(`${INDEX}\n`)] });
    const r = await waitForEdge(
      'https://shop.example.com',
      'd-new',
      { health: false, indexHtml: Buffer.from(INDEX) },
      { fetch, timeoutMs: 10, intervalMs: 5 },
    );
    expect(r.pending).toEqual(['/index.html → not this build']);
  });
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
  it('fails with what it saw when this machine never gets the deployment', async () => {
    const fetch = edge({ '/__platform/health': [health('d-old')] });
    const err = await confirmServedHere(
      'https://shop.example.com',
      'd-new',
      { health: true },
      {
        fetch,
        timeoutMs: 10,
      },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(EXIT.deployFailed);
    expect((err as CliError).message).toMatch(
      /^the platform reports d-new live, but https:\/\/shop\.example\.com did not/,
    );
    expect((err as CliError).hint).toBe('last seen: /__platform/health → revision d-old');
  });
});

describe('startEdgeCheck', () => {
  it('checks from when it starts, so confirming later returns as soon as the edge served it', async () => {
    const calls: string[] = [];
    const fetch = edge({ '/__platform/health': [health('d-old'), health('d-new')] }, calls);
    const check = startEdgeCheck(
      'https://shop.example.com',
      'd-new',
      { health: true },
      { fetch, intervalMs: 1 },
    );
    // The platform reports the deployment live later; this machine was served it meanwhile.
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual(['/__platform/health', '/__platform/health']);
    await check.confirm(5);
    expect(calls).toHaveLength(2);
  });

  it('gives the edge `timeoutMs` from the confirm, then fails with what it saw', async () => {
    const fetch = edge({ '/__platform/health': [health('d-old')] });
    const check = startEdgeCheck(
      'https://shop.example.com',
      'd-new',
      { health: true },
      { fetch, intervalMs: 1 },
    );
    const started = performance.now();
    const err = await check.confirm(30).catch((e: unknown) => e);
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).hint).toBe('last seen: /__platform/health → revision d-old');
  });

  it('stops asking once stopped', async () => {
    const calls: string[] = [];
    const fetch = edge({ '/__platform/health': [health('d-old')] }, calls);
    const check = startEdgeCheck(
      'https://shop.example.com',
      'd-new',
      { health: true },
      { fetch, intervalMs: 5 },
    );
    await new Promise((r) => setTimeout(r, 12));
    check.stop();
    const asked = calls.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.length).toBeLessThanOrEqual(asked + 1);
  });

  it('checks what requests with the deployment’s pin get, sending it with each', async () => {
    const sent: Array<string | null> = [];
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const pin = new Headers(init?.headers).get(DEPLOYMENT_HEADER);
      sent.push(pin);
      return Response.json({ revision: pin === 'the-pin' ? 'd-new' : 'd-old' });
    }) as typeof globalThis.fetch;
    const check = startEdgeCheck(
      'https://shop.example.com',
      'd-new',
      { health: true },
      { fetch, intervalMs: 1, pin: 'the-pin' },
    );
    await check.confirm(1_000);
    expect(sent).toEqual(['the-pin']);
  });

  it('has nothing to wait for without a check', async () => {
    const check = startEdgeCheck('https://shop.example.com', 'd-new', { health: false });
    await expect(check.confirm(1)).resolves.toBeUndefined();
  });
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
