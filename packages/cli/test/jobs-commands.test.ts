import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveCredentials } from '../src/credentials.ts';
import { createProgram } from '../src/main.ts';
import { setJsonMode } from '../src/util/output.ts';
import { tempDir } from './helpers.ts';

const stdin = vi.hoisted(() => ({ text: '' }));
vi.mock('../src/commands/observe.ts', async (original) => ({
  ...(await original<typeof import('../src/commands/observe.ts')>()),
  readStdin: () => stdin.text,
}));

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';

describe('plat jobs invoke', () => {
  const sent: Array<{ method: string; url: URL; body: unknown }> = [];
  let out = '';
  let err = '';
  let dir = '';
  const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const stdinIsTty = (value: boolean) =>
    Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });

  beforeEach(() => {
    sent.length = 0;
    out = '';
    err = '';
    stdin.text = '';
    dir = tempDir();
    vi.stubEnv('PLAT_CONFIG_DIR', dir);
    vi.stubEnv('GITHUB_ACTIONS', '');
    saveCredentials({
      apiUrl: 'https://api.test',
      token: 't',
      github: 'bob',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const body = typeof init?.body === 'string' ? init.body : 'null';
      sent.push({ method: init?.method ?? 'GET', url: u, body: JSON.parse(body) });
      const name = decodeURIComponent(u.pathname.split('/')[5] ?? '');
      return Response.json(
        { invoked: name, stage: u.searchParams.get('stage'), trace: TRACE, bytes: 87 },
        { status: 202 },
      );
    });
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      err += String(chunk);
      return true;
    });
    stdinIsTty(true);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setJsonMode(false);
    process.exitCode = undefined;
    if (tty) Object.defineProperty(process.stdin, 'isTTY', tty);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  });
  const run = (...args: string[]) =>
    createProgram().parseAsync(['node', 'plat', 'jobs', 'invoke', ...args, '--api-url', 'https://api.test']);

  it('sends the payload to the stage and says how to follow the run', async () => {
    await run(
      'import',
      '--app',
      'orbit',
      '--stage',
      'prod',
      '--payload',
      '{"store":"exports","key":"a.json"}',
    );
    expect(sent).toEqual([
      {
        method: 'POST',
        url: new URL('https://api.test/v1/apps/orbit/jobs/import/invoke?stage=prod'),
        body: { payload: { store: 'exports', key: 'a.json' } },
      },
    ]);
    expect(stripVTControlCharacters(out).split('\n')).toEqual([
      '✓ invoked import on prod',
      `  trace   ${TRACE}`,
      `  follow  plat logs --app orbit --stage prod --trace ${TRACE} --follow`,
      `          plat traces ${TRACE} --app orbit --stage prod`,
      '  a name the worker has no handler for fails there: plat errors --app orbit --stage prod',
      '',
    ]);
  });

  it('reads the payload from a file, stdin or nothing, and answers JSON with --json', async () => {
    const file = join(dir, 'payload.json');
    writeFileSync(file, '[1, 2]');
    await run('update-webhooks', '--app', 'orbit', '--payload-file', file, '--json');
    expect(JSON.parse(out)).toEqual({
      app: 'orbit',
      job: 'update-webhooks',
      stage: 'prod',
      trace: TRACE,
      bytes: 87,
    });
    stdin.text = '{"piped":true}';
    await run('import', '--app', 'orbit', '--payload-file', '-');
    stdinIsTty(false);
    await run('import', '--app', 'orbit', '--stage', 'pr-3');
    stdin.text = '';
    await run('import', '--app', 'orbit');
    stdinIsTty(true);
    await run('import', '--app', 'orbit');
    expect(sent.map((s) => [s.url.pathname, s.url.searchParams.get('stage'), s.body])).toEqual([
      ['/v1/apps/orbit/jobs/update-webhooks/invoke', 'prod', { payload: [1, 2] }],
      ['/v1/apps/orbit/jobs/import/invoke', 'prod', { payload: { piped: true } }],
      ['/v1/apps/orbit/jobs/import/invoke', 'pr-3', { payload: { piped: true } }],
      // Nothing piped, or a terminal: no payload, as `Jobs.invoke(name, undefined)`.
      ['/v1/apps/orbit/jobs/import/invoke', 'prod', {}],
      ['/v1/apps/orbit/jobs/import/invoke', 'prod', {}],
    ]);
  });

  it('refuses what the worker could never take before sending anything', async () => {
    for (const [args, message] of [
      [['import', '--payload', '{nope'], '--payload is not JSON'],
      [['import', '--payload', '1', '--payload-file', 'x'], 'pass --payload or --payload-file, not both'],
      [['import', '--payload', ''], '--payload is empty'],
      [['bad/name'], '"bad/name" isn\'t an invoke handler\'s name'],
      [['import', '--payload', JSON.stringify('x'.repeat(250 * 1024))], 'a job is at most 240 KB'],
    ] as const) {
      err = '';
      process.exitCode = undefined;
      await run(...args, '--app', 'orbit');
      expect(process.exitCode, message).toBe(2);
      expect(stripVTControlCharacters(err)).toContain(message);
    }
    expect(sent).toEqual([]);
  });
});
