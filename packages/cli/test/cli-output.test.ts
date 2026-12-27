/**
 * What agents parse: each command's `--json` document byte for byte, and how
 * failures are reported (message, hint, exit code), human and JSON.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';
import {
  type AppSummary,
  type DeploymentRecord,
  type ErrorGroup,
  type FlagsResponse,
  PLATFORM_DEFAULTS,
  type StageRecord,
} from '@ericminassian/platform-core';
import { Command } from 'commander';
import { Effect } from 'effect';
import { action, configureProgram, withCommon } from '../src/commands/common.ts';
import type { TestIo } from '../src/runtime/stdio.ts';
import { type Answer, fakeFetch, fakePlat, lines, login, refusal, tempDir, testRuntime } from './helpers.ts';

const AT = '2026-12-01T10:00:00.000Z';

const stage: StageRecord = {
  app: 'shop',
  stage: 'prod',
  host: 'shop.example.com',
  url: 'https://shop.example.com',
  status: 'active',
  preview: false,
  currentDeployment: 'd1',
  compute: 'request',
  createdAt: AT,
  updatedAt: AT,
};
const deployment: DeploymentRecord = {
  id: 'd1',
  app: 'shop',
  stage: 'prod',
  status: 'succeeded',
  actor: 'bob',
  commit: 'abc1234',
  url: 'https://shop.example.com',
  events: [{ ts: 1, level: 'info', msg: 'deployed', resource: 'stage shop--prod' }],
  createdAt: AT,
  finishedAt: AT,
};
const summary: AppSummary = {
  app: { name: 'shop', repo: 'acme/shop', org: 'acme', owners: ['bob'], createdBy: 'bob', createdAt: AT },
  stages: [stage],
  health: { up: true, reqPerMin: 3, errorRate: 0, p95: 120 },
  costMonthToDateUsd: 1.25,
};
const group: ErrorGroup = {
  fingerprint: '0a1b2c3d',
  stage: 'prod',
  name: 'TypeError',
  message: 'x is undefined',
  source: 'http',
  count: 2,
  firstSeen: AT,
  lastSeen: AT,
  status: 'open',
  sample: { route: '/api/items', trace: 't1' },
};
const flags: FlagsResponse = {
  stage: 'prod',
  flags: [
    {
      name: 'pricing',
      variants: ['control', 'cheap'],
      declared: true,
      state: { variants: ['control', 'cheap'], enabled: true, rollout: 50, salt: 's' },
      exposures: { control: 10, cheap: 12 },
    },
  ],
};

/** The API as these tests have it; anything else is a 404 in its error body. */
const api: Answer = ({ method, url }) => {
  const route = `${method} ${url.pathname}`;
  if (route === 'GET /v1/apps') return Response.json([summary]);
  if (route === 'GET /v1/apps/shop/stages') return Response.json([stage]);
  if (route === 'GET /v1/deployments/d1') return Response.json(deployment);
  if (route === 'GET /v1/apps/shop/errors') return Response.json([group]);
  if (route === 'GET /v1/apps/shop/flags') return Response.json(flags);
  return refusal(404, 'not_found', `no route ${route}`);
};

describe('--json documents', () => {
  const plat = fakePlat(api);
  const json = async (...args: string[]) => {
    await plat.run(...args, '--json', '--api-url', 'https://api.test');
    expect(plat.exitCode, args.join(' ')).toBeUndefined();
    return plat.io.out;
  };

  it('plat apps list', async () => {
    expect(await json('apps', 'list')).toBe(`[
  {
    "app": {
      "name": "shop",
      "repo": "acme/shop",
      "org": "acme",
      "owners": [
        "bob"
      ],
      "createdBy": "bob",
      "createdAt": "${AT}"
    },
    "stages": [
      {
        "app": "shop",
        "stage": "prod",
        "host": "shop.example.com",
        "url": "https://shop.example.com",
        "status": "active",
        "preview": false,
        "currentDeployment": "d1",
        "compute": "request",
        "createdAt": "${AT}",
        "updatedAt": "${AT}"
      }
    ],
    "health": {
      "up": true,
      "reqPerMin": 3,
      "errorRate": 0,
      "p95": 120
    },
    "costMonthToDateUsd": 1.25
  }
]
`);
  });

  it('plat stages, and plat pin reading a deployment', async () => {
    expect(await json('stages', '--app', 'shop')).toBe(`[
  {
    "app": "shop",
    "stage": "prod",
    "host": "shop.example.com",
    "url": "https://shop.example.com",
    "status": "active",
    "preview": false,
    "currentDeployment": "d1",
    "compute": "request",
    "createdAt": "${AT}",
    "updatedAt": "${AT}"
  }
]
`);
    expect(await json('pin', 'd1')).toBe(`{
  "deployment": "d1",
  "pinned": false
}
`);
  });

  it('plat errors, all and one group', async () => {
    const one = `{
  "fingerprint": "0a1b2c3d",
  "stage": "prod",
  "name": "TypeError",
  "message": "x is undefined",
  "source": "http",
  "count": 2,
  "firstSeen": "${AT}",
  "lastSeen": "${AT}",
  "status": "open",
  "sample": {
    "route": "/api/items",
    "trace": "t1"
  }
}`;
    expect(await json('errors', '--app', 'shop')).toBe(`[\n${one.replace(/^/gm, '  ')}\n]\n`);
    expect(await json('errors', '0a1b2c3d', '--app', 'shop')).toBe(`${one}\n`);
  });

  it('plat flags', async () => {
    expect(await json('flags', '--app', 'shop')).toBe(`{
  "stage": "prod",
  "flags": [
    {
      "name": "pricing",
      "variants": [
        "control",
        "cheap"
      ],
      "declared": true,
      "state": {
        "variants": [
          "control",
          "cheap"
        ],
        "enabled": true,
        "rollout": 50,
        "salt": "s"
      },
      "exposures": {
        "control": 10,
        "cheap": 12
      }
    }
  ]
}
`);
  });

  it('plat secrets list, which says on stderr what is declared and not set', async () => {
    const secrets = [{ name: 'STRIPE_KEY', scope: 'stage', stage: 'prod', updatedAt: AT }];
    const answer = (more: object) => () =>
      Response.json({ secrets, declared: ['STRIPE_KEY', 'MAIL_KEY'], missing: ['MAIL_KEY'], ...more });
    const args = ['secrets', 'list', '--app', 'shop', '--stage', 'prod', '--api-url', 'https://api.test'];

    const plain = fakePlat(answer({}));
    await plain.run(...args, '--json');
    expect(JSON.parse(plain.io.out)).toEqual(secrets);
    expect(lines(plain.io.err)).toEqual(['! MAIL_KEY is declared but not set']);

    const described = fakePlat(
      answer({ descriptions: { STRIPE_KEY: 'Charges cards', MAIL_KEY: 'Sends the digest' } }),
    );
    await described.run(...args);
    expect(lines(described.io.out)[0]).toMatch(/^name +scope +stage +updated +what for$/);
    expect(lines(described.io.out)[1]).toMatch(/^STRIPE_KEY +stage +prod .*Charges cards$/);
    expect(lines(described.io.err)).toEqual(['! MAIL_KEY is declared but not set (Sends the digest)']);
  });

  it('a refusal, with its exit code', async () => {
    await plat.run('stages', '--app', 'gone', '--json', '--api-url', 'https://api.test');
    expect(plat.exitCode).toBe(4);
    expect(plat.io.out).toBe(`{
  "error": {
    "message": "no route GET /v1/apps/gone/stages",
    "hint": "check the app/stage name with \`plat apps list\` / \`plat stages\`",
    "exitCode": 4
  }
}
`);
    expect(plat.io.err).toBe('');
  });

  it('plat deploy', async () => {
    const root = tempDir();
    writeFileSync(
      join(root, 'plat.config.ts'),
      "export default { name: 'shop', web: { static: 'public' } };",
    );
    mkdirSync(join(root, 'public'));
    const index = '<!doctype html><title>shop</title>';
    writeFileSync(join(root, 'public', 'index.html'), index);
    const post = (key: string) => ({ url: 'https://uploads.s3.example.com', fields: { key } });
    const created = { ...deployment, status: 'awaiting_upload' as const, events: [], url: undefined };
    const deploy = fakePlat(
      ({ method, url }) => {
        if (url.host === 'uploads.s3.example.com') return new Response(null, { status: 204 });
        if (url.host === 'shop.example.com')
          return url.pathname === '/index.html'
            ? new Response(index, { headers: { 'content-type': 'text/html' } })
            : Response.json({ ok: true, app: 'shop', stage: 'prod', revision: 'd1' });
        const route = `${method} ${url.pathname}`;
        if (route === 'POST /v1/apps/shop/deployments')
          return Response.json(
            { deployment: created, uploads: { 'manifest.json': post('m'), 'static.zip': post('s') } },
            { status: 201 },
          );
        if (route === 'POST /v1/deployments/d1/start')
          return Response.json({ ...created, status: 'queued' }, { status: 202 });
        if (route === 'GET /v1/deployments/d1') return Response.json(deployment);
        return refusal(404, 'not_found', route);
      },
      { cwd: root },
    );
    await deploy.run('deploy', '--stage', 'prod', '--json', '--api-url', 'https://api.test');
    expect(deploy.exitCode).toBeUndefined();
    expect(deploy.io.out).toBe(`{
  "deployment": {
    "id": "d1",
    "app": "shop",
    "stage": "prod",
    "status": "succeeded",
    "actor": "bob",
    "commit": "abc1234",
    "url": "https://shop.example.com",
    "events": [
      {
        "ts": 1,
        "level": "info",
        "msg": "deployed",
        "resource": "stage shop--prod"
      }
    ],
    "createdAt": "${AT}",
    "finishedAt": "${AT}"
  },
  "url": "https://shop.example.com"
}
`);
    expect(deploy.sent.map((s) => `${s.method} ${s.url.origin}${s.url.pathname}`)).toEqual(
      expect.arrayContaining([
        'POST https://api.test/v1/apps/shop/deployments',
        'POST https://uploads.s3.example.com/',
        'POST https://api.test/v1/deployments/d1/start',
        'GET https://api.test/v1/deployments/d1',
        'GET https://shop.example.com/__platform/health',
        'GET https://shop.example.com/index.html',
      ]),
    );
    const { body } = deploy.sent.find((s) => s.url.pathname === '/v1/apps/shop/deployments')!;
    expect(body).toMatchObject({
      stage: 'prod',
      files: ['static.zip'],
      build: [{ name: 'static', ms: expect.any(Number) as unknown }],
    });
    // The presigned uploads go to S3 without the platform token.
    for (const upload of deploy.sent.filter((s) => s.url.host !== 'api.test'))
      expect(upload.headers.get('authorization')).toBeNull();
    expect(lines(deploy.io.err)).toEqual(
      expect.arrayContaining([
        '› creating deployment of shop to prod',
        '› uploading static.zip, manifest.json',
        '› starting deployment',
        '  00:00:00 deployed (stage shop--prod)',
        '› waiting for https://shop.example.com to serve d1 to this machine',
        '✓ deployed shop to prod: https://shop.example.com',
      ]),
    );
  });
});

describe('plat login, whoami and logout', () => {
  it('exchanges a GitHub token without a platform one, stores the login and uses it', async () => {
    const plat = fakePlat(({ url }) =>
      url.pathname === '/v1/auth/cli'
        ? Response.json({
            token: 'p-token',
            github: 'bob',
            role: 'member',
            expiresAt: '2999-01-01T00:00:00Z',
          })
        : Response.json({ github: 'bob', role: 'member' }),
    );
    plat.credentials.current = undefined;
    await plat.run('login', '--github-token', 'gh-token', '--json', '--api-url', 'https://api.test');
    expect(plat.exitCode).toBeUndefined();
    expect(plat.sent.map((s) => [s.method, s.url.href, s.headers.get('authorization'), s.body])).toEqual([
      ['POST', 'https://api.test/v1/auth/cli', null, { githubToken: 'gh-token' }],
    ]);
    expect(plat.credentials.current).toEqual({
      apiUrl: 'https://api.test',
      token: 'p-token',
      github: 'bob',
      expiresAt: '2999-01-01T00:00:00Z',
    });
    expect(plat.io.out).toBe(`{
  "github": "bob",
  "role": "member",
  "expiresAt": "2999-01-01T00:00:00Z",
  "apiUrl": "https://api.test"
}
`);

    await plat.run('whoami', '--json', '--api-url', 'https://api.test');
    expect(plat.sent[0]?.headers.get('authorization')).toBe('Bearer p-token');
    expect(plat.io.out).toBe(`{
  "github": "bob",
  "role": "member",
  "expiresAt": "2999-01-01T00:00:00Z"
}
`);
    await plat.run('whoami', '--api-url', 'https://api.test');
    expect(lines(plat.io.out)).toEqual(['bob (member)']);

    await plat.run('logout');
    expect(plat.io.out).toBe('logged out\n');
    expect(plat.credentials.current).toBeUndefined();
    await plat.run('logout', '--json');
    expect(JSON.parse(plat.io.out)).toEqual({ loggedOut: false, path: '<memory>' });
  });
});

describe('failures', () => {
  const failing = (response: () => Response | never) => fakePlat(() => response());
  const report = async (plat: ReturnType<typeof fakePlat>, ...args: string[]) => {
    await plat.run(...args, '--api-url', 'https://api.test');
    return { exitCode: plat.exitCode, err: lines(plat.io.err) };
  };

  it('points each refusal at what resolves it, with its exit code and the API’s message', async () => {
    expect(
      await report(
        failing(() => refusal(401, 'unauthenticated', 'token expired')),
        'apps',
        'list',
      ),
    ).toEqual({
      exitCode: 3,
      err: ['✗ token expired', '  run `plat login` (or check the CI workflow has `id-token: write`)'],
    });
    expect(
      await report(
        failing(() => refusal(403, 'forbidden', 'not your app')),
        'apps',
        'show',
        'shop',
      ),
    ).toEqual({
      exitCode: 3,
      err: ['✗ not your app', '  you are not allowed to do this; ask a platform admin'],
    });
    expect(
      await report(
        failing(() => refusal(404, 'not_found', 'app shop not found')),
        'apps',
        'show',
        'shop',
      ),
    ).toEqual({
      exitCode: 4,
      err: ['✗ app shop not found', '  check the app/stage name with `plat apps list` / `plat stages`'],
    });
    expect(
      await report(
        failing(() => refusal(409, 'has_stages', 'destroy stages first: prod')),
        'apps',
        'delete',
        'shop',
        '--yes',
      ),
    ).toEqual({ exitCode: 1, err: ['✗ destroy stages first: prod'] });
  });

  it('reports a failing API by its message, or by the call, and an unreachable one by where it looked', async () => {
    expect(
      await report(
        failing(() => Response.json({ error: { message: 'internal error' } }, { status: 500 })),
        'apps',
        'list',
      ),
    ).toEqual({ exitCode: 1, err: ['✗ internal error'] });
    expect(
      await report(
        failing(() => new Response('<html>Bad gateway</html>', { status: 502 })),
        'apps',
        'list',
      ),
    ).toEqual({ exitCode: 1, err: ['✗ GET /v1/apps failed (HTTP 502)'] });
    // A refusal without the API's error body (a proxy's) keeps its status's exit code and hint.
    expect(
      await report(
        failing(() => new Response('Not Found', { status: 404 })),
        'apps',
        'show',
        'shop',
      ),
    ).toEqual({
      exitCode: 4,
      err: [
        '✗ GET /v1/apps/shop failed (HTTP 404)',
        '  check the app/stage name with `plat apps list` / `plat stages`',
      ],
    });
    expect(
      await report(
        failing(() => {
          throw new TypeError('fetch failed');
        }),
        'apps',
        'list',
      ),
    ).toEqual({
      exitCode: 1,
      err: [
        "✗ can't reach the platform API at https://api.test: fetch failed",
        '  set PLATFORM_API_URL if the API lives elsewhere',
      ],
    });
  });

  it('signs in with the stored login, which must be current and for this API', async () => {
    const plat = fakePlat(() => Response.json([]));
    await plat.run('apps', 'list', '--api-url', 'https://api.test');
    expect(plat.sent[0]?.headers.get('authorization')).toBe('Bearer t');
    // No trace context: the CLI exports no spans.
    expect(plat.sent[0]?.headers.get('traceparent')).toBeNull();

    plat.credentials.current = undefined;
    expect(await report(plat, 'apps', 'list')).toEqual({
      exitCode: 3,
      err: ['✗ not logged in', '  run `plat login`'],
    });
    plat.credentials.current = { ...login(), expiresAt: '2000-01-01T00:00:00Z' };
    expect(await report(plat, 'apps', 'list')).toEqual({
      exitCode: 3,
      err: ['✗ your platform login has expired', '  run `plat login`'],
    });
    plat.credentials.current = { ...login(), apiUrl: 'https://other.test/' };
    expect(await report(plat, 'apps', 'list')).toEqual({
      exitCode: 3,
      err: ['✗ stored login is for https://other.test/, not https://api.test', '  run `plat login` again'],
    });
    expect(plat.sent).toEqual([]);
  });

  it('signs in with the workflow’s OIDC token in GitHub Actions', async () => {
    const plat = fakePlat(
      ({ url }) => (url.host === 'oidc.test' ? Response.json({ value: 'oidc-token' }) : Response.json([])),
      {
        env: {
          GITHUB_ACTIONS: 'true',
          ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.test/token?x=1',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req',
        },
      },
    );
    await plat.run('apps', 'list', '--api-url', 'https://api.test');
    expect(plat.exitCode).toBeUndefined();
    expect(plat.sent.map((s) => [s.url.href, s.headers.get('authorization')])).toEqual([
      [
        `https://oidc.test/token?x=1&audience=${encodeURIComponent(PLATFORM_DEFAULTS.oidcAudience)}`,
        'bearer req',
      ],
      ['https://api.test/v1/apps', 'Bearer oidc-token'],
    ]);
  });

  it('prints a bug with its stack, and exits 1', async () => {
    const run = async (json: boolean) => {
      const io: TestIo = { out: '', err: '' };
      let exitCode: number | undefined;
      const program = new Command('plat');
      configureProgram(program, {
        runtime: testRuntime({ io, fetch: fakeFetch(api), credentials: { current: login() } }),
        cwd: process.cwd(),
        exit: (code) => {
          exitCode = code;
        },
      });
      withCommon(program.command('boom')).action(
        action(() => Effect.sync(() => (undefined as unknown as { x: number }).x)),
      );
      await program.parseAsync(['node', 'plat', 'boom', ...(json ? ['--json'] : [])]);
      return { io, exitCode };
    };
    const human = await run(false);
    expect(human.exitCode).toBe(1);
    expect(human.io.err).toMatch(/^TypeError: Cannot read properties of undefined \(reading 'x'\)\n\s+at /);
    expect(human.io.out).toBe('');
    const json = await run(true);
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.io.out)).toEqual({
      error: { message: "Cannot read properties of undefined (reading 'x')", exitCode: 1 },
    });
    expect(json.io.err).toMatch(/^TypeError: /);
  });
});

describe('plat logs --follow', () => {
  const line = (message: string, level = 'info') => ({ ts: AT, stream: 'web', level, message });
  const sse = (...frames: string[]) =>
    new Response(frames.join(''), { headers: { 'content-type': 'text/event-stream' } });
  const tail = (...frames: string[]) => ({ plat: fakePlat(() => sse(...frames)) });

  it('prints each line as it comes, skipping keep-alives, as JSON with --json', async () => {
    const frames = [
      `event: line\ndata: ${JSON.stringify(line('one'))}\n\n`,
      ': keep-alive\n\n',
      `event: line\ndata: ${JSON.stringify(line('runtime', 'system'))}\n\n`,
      `event: line\ndata: ${JSON.stringify(line('two'))}\n\n`,
    ];
    const { plat } = tail(...frames);
    await plat.run('logs', '--follow', '--app', 'shop', '--filter', 'err', '--api-url', 'https://api.test');
    expect(plat.exitCode).toBeUndefined();
    expect(plat.sent[0]?.url.href).toBe('https://api.test/v1/apps/shop/logs/tail?stage=prod&q=err');
    expect(lines(plat.io.out)).toEqual([
      '2026-12-01 10:00:00Z web     one',
      '2026-12-01 10:00:00Z web     two',
    ]);
    await plat.run('logs', '-f', '--app', 'shop', '--json', '--api-url', 'https://api.test');
    expect(plat.io.out).toBe(`${JSON.stringify(line('one'))}\n${JSON.stringify(line('two'))}\n`);
  });

  it('ends with the reason the tail stopped', async () => {
    const { plat } = tail(
      `event: line\ndata: ${JSON.stringify(line('one'))}\n\n`,
      'event: error\ndata: the log group was deleted\n\n',
    );
    await plat.run('logs', '--follow', '--app', 'shop', '--api-url', 'https://api.test');
    expect(plat.exitCode).toBe(1);
    expect(lines(plat.io.out)).toEqual(['2026-12-01 10:00:00Z web     one']);
    expect(lines(plat.io.err)).toEqual(['✗ the log group was deleted']);
  });
});
