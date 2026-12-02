import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { beforeEach, describe, expect, it } from '@effect/vitest';
import { fakePlat, type Sent, tempDir } from './helpers.ts';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';

describe('plat jobs invoke', () => {
  const answer = ({ url }: Sent) => {
    const name = decodeURIComponent(url.pathname.split('/')[5] ?? '');
    return Response.json(
      { invoked: name, stage: url.searchParams.get('stage'), trace: TRACE, bytes: 87 },
      { status: 202 },
    );
  };
  let plat = fakePlat(answer);
  beforeEach(() => {
    plat = fakePlat(answer, { io: { isTTY: true } });
  });
  const run = (...args: string[]) => plat.run('jobs', 'invoke', ...args, '--api-url', 'https://api.test');
  /** Every request across several commands. */
  const all: Sent[] = [];
  const runAll = async (...args: string[]) => {
    await run(...args);
    all.push(...plat.sent);
  };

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
    expect(plat.sent.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      {
        method: 'POST',
        url: new URL('https://api.test/v1/apps/orbit/jobs/import/invoke?stage=prod'),
        body: { payload: { store: 'exports', key: 'a.json' } },
      },
    ]);
    expect(stripVTControlCharacters(plat.io.out).split('\n')).toEqual([
      '✓ invoked import on prod',
      `  trace   ${TRACE}`,
      `  follow  plat logs --app orbit --stage prod --trace ${TRACE} --follow`,
      `          plat traces ${TRACE} --app orbit --stage prod`,
      '  a name the worker has no handler for fails there: plat errors --app orbit --stage prod',
      '',
    ]);
  });

  it('reads the payload from a file, stdin or nothing, and answers JSON with --json', async () => {
    all.length = 0;
    const file = join(tempDir(), 'payload.json');
    writeFileSync(file, '[1, 2]');
    await runAll('update-webhooks', '--app', 'orbit', '--payload-file', file, '--json');
    expect(plat.io.out).toBe(
      `${JSON.stringify({ app: 'orbit', job: 'update-webhooks', stage: 'prod', trace: TRACE, bytes: 87 }, null, 2)}\n`,
    );
    plat.io.stdin = '{"piped":true}';
    await runAll('import', '--app', 'orbit', '--payload-file', '-');
    plat.io.isTTY = false;
    await runAll('import', '--app', 'orbit', '--stage', 'pr-3');
    plat.io.stdin = '';
    await runAll('import', '--app', 'orbit');
    plat.io.isTTY = true;
    await runAll('import', '--app', 'orbit');
    expect(all.map((s) => [s.url.pathname, s.url.searchParams.get('stage'), s.body])).toEqual([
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
      await run(...args, '--app', 'orbit');
      expect(plat.exitCode, message).toBe(2);
      expect(stripVTControlCharacters(plat.io.err)).toContain(message);
      expect(plat.sent, message).toEqual([]);
    }
  });
});
