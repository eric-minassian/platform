import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from '@effect/vitest';
import type {
  AccessToken,
  AppAccess,
  AppRecord,
  AppSummary,
  PlatformMember,
  StageRecord,
} from '@ericminassian/platform-core';
import { fakePlat, lines } from './helpers.ts';

const AT = '2026-12-01T10:00:00.000Z';

const MEMBERS: PlatformMember[] = [
  { github: 'bob', role: 'member' },
  { github: 'carol', role: 'member' },
  { github: 'Dave', role: 'member' },
  { github: 'eric', role: 'admin' },
];

const stage = (name: string): StageRecord => ({
  app: 'shop',
  stage: name,
  host: `shop--${name}.example.com`,
  url: `https://shop--${name}.example.com`,
  status: 'active',
  preview: name !== 'prod',
  createdAt: AT,
  updatedAt: AT,
});

const TOKEN: AccessToken = {
  app: 'shop',
  stage: 'prod',
  url: 'https://shop--prod.example.com',
  cookie: '__Host-plat-access=1764590400.c2lnbmF0dXJl',
  value: '1764590400.c2lnbmF0dXJl',
  expiresAt: '2025-12-01T12:00:00.000Z',
};

const appRecord = (access?: AppAccess): AppRecord => ({
  name: 'shop',
  repo: 'acme-inc/shop',
  org: 'acme',
  owners: ['bob', 'carol'],
  createdBy: 'bob',
  createdAt: AT,
  ...(access ? { access } : {}),
});

describe('plat access', () => {
  /** The app's access as the fake API holds it; absent until set, as for an app before any change. */
  let access: AppAccess | undefined;
  let refusals: Record<string, { status: number; code: string; message: string }> = {};

  function answer(method: string, path: string, body: Record<string, unknown> | null): Response {
    const refused = refusals[`${method} ${path}`];
    if (refused) return Response.json({ error: { code: refused.code, message: refused.message } }, refused);
    const route = `${method} ${path.replace(/^\/v1/, '')}`;
    if (route === 'GET /members') return Response.json(MEMBERS);
    if (route === 'GET /apps/shop') {
      const summary: AppSummary = {
        app: appRecord(access),
        stages: [stage('prod'), stage('pr-3'), stage('pr-7')],
        health: null,
      };
      return Response.json(summary);
    }
    if (route === 'PUT /apps/shop/access') {
      access = body as unknown as AppAccess;
      return Response.json(access);
    }
    if (route === 'POST /apps/shop/access/tokens') return Response.json(TOKEN, { status: 201 });
    if (route === 'POST /apps/shop/access/rotate') return new Response(null, { status: 204 });
    return Response.json({ error: { code: 'not_found', message: `no route ${route}` } }, { status: 404 });
  }

  const plat = fakePlat(({ method, url, body }) =>
    answer(method, url.pathname, body as Record<string, unknown> | null),
  );
  beforeEach(() => {
    access = undefined;
    refusals = {};
  });

  const run = (...args: string[]) => {
    const app = args[0] === 'access' ? ['--app', 'shop'] : [];
    return plat.run(...args, ...app, '--api-url', 'https://api.test');
  };
  const out = () => plat.io.out;
  const err = () => plat.io.err;
  const sent = () => plat.sent;
  const calls = () =>
    plat.sent.map((s) =>
      s.body === null ? `${s.method} ${s.url.pathname}` : [`${s.method} ${s.url.pathname}`, s.body],
    );
  const SIGNED_OUT = [
    "  this signs everyone out of shop's protected stages until they sign in again;",
    '  visitors sign in at the console: platform members with GitHub, anyone else with email',
  ];

  it('shows an app without an access policy as open to anyone', async () => {
    await run('access');
    expect(calls()).toEqual(['GET /v1/apps/shop']);
    expect(lines(out())).toEqual([
      'shop  every stage is open to anyone',
      '',
      'plat access protect previews|all protects its previews or every stage',
    ]);
    await run('access', 'show', '--json');
    expect(JSON.parse(out())).toEqual({
      app: 'shop',
      org: 'acme',
      protect: 'none',
      members: [],
      emails: [],
      orgMembers: ['bob', 'carol'],
      protectedStages: [],
    });
  });

  it('shows which live stages are protected and who gets in', async () => {
    access = { protect: 'previews', members: ['Dave'], emails: ['ann@example.org', '@example.com'] };
    await run('access');
    expect(lines(out())).toEqual([
      'shop  every stage but prod is protected',
      'protected now: pr-3, pr-7',
      "always admitted: acme's members (bob, carol) and platform admins",
      'members: Dave',
      'emails: ann@example.org, @example.com',
      '',
      'visitors sign in at the console: platform members with GitHub, anyone else with email',
    ]);

    access = { protect: 'all', members: [], emails: [] };
    await run('access', 'show');
    expect(lines(out()).slice(0, 2)).toEqual([
      'shop  every stage is protected',
      'protected now: prod, pr-3, pr-7 (prod is left out of the public directory)',
    ]);
    expect(lines(out())).toContain('members: none');

    access = { protect: 'none', members: ['Dave'], emails: [] };
    await run('access');
    expect(lines(out())).toEqual([
      'shop  every stage is open to anyone',
      '',
      'admitted once a stage is protected:',
      'members: Dave',
      'emails: none',
      '',
      'plat access protect previews|all protects its previews or every stage',
    ]);
  });

  it('protects previews or every stage, keeping who is allowed, and opens them again', async () => {
    access = { protect: 'none', members: ['Dave'], emails: ['@example.com'] };
    await run('access', 'protect', 'previews');
    expect(calls()).toEqual([
      'GET /v1/apps/shop',
      ['PUT /v1/apps/shop/access', { protect: 'previews', members: ['Dave'], emails: ['@example.com'] }],
    ]);
    expect(lines(out())).toEqual([
      '✓ shop: every stage but prod is protected (pr-3, pr-7)',
      "  acme's members and platform admins get in, and whoever plat access allow adds",
      ...SIGNED_OUT,
    ]);

    await run('access', 'protect', 'all');
    expect(lines(out())).toEqual([
      '✓ shop: every stage is protected (prod, pr-3, pr-7)',
      "  acme's members and platform admins get in, and whoever plat access allow adds",
      '  prod is left out of the public directory',
      ...SIGNED_OUT,
    ]);

    await run('access', 'protect', 'none', '--json');
    expect(JSON.parse(out())).toEqual({ protect: 'none', members: ['Dave'], emails: ['@example.com'] });
    await run('access', 'protect', 'none');
    expect(lines(out())).toEqual(['✓ shop: every stage is open to anyone', '  nothing changed']);
    expect(calls()).toEqual(['GET /v1/apps/shop']);

    await run('access', 'protect', 'private');
    expect(plat.exitCode).toBe(2);
    expect(lines(err())[0]).toBe('✗ stages is one of none, previews, all, not "private"');
    expect(sent()).toEqual([]);
  });

  it('allows platform members by GitHub username and anyone else by address or domain', async () => {
    access = { protect: 'previews', members: ['carol'], emails: [] };
    await run('access', 'allow', 'dave', 'Ann@Example.org', '@example.com', 'CAROL');
    expect(calls()).toEqual([
      'GET /v1/apps/shop',
      'GET /v1/members',
      [
        'PUT /v1/apps/shop/access',
        {
          protect: 'previews',
          members: ['carol', 'Dave'],
          emails: ['ann@example.org', '@example.com'],
        },
      ],
    ]);
    expect(lines(out())).toEqual([
      '✓ shop admits Dave, ann@example.org, every address at @example.com, carol',
      ...SIGNED_OUT,
    ]);

    await run('access', 'allow', 'dave', 'ann@example.org');
    expect(calls()).toEqual(['GET /v1/apps/shop']);
    expect(lines(out())).toEqual(['✓ shop admits Dave, ann@example.org', '  nothing changed']);
  });

  it('says a list applies once a stage is protected', async () => {
    await run('access', 'allow', 'ann@example.org');
    expect(calls()).toEqual([
      'GET /v1/apps/shop',
      ['PUT /v1/apps/shop/access', { protect: 'none', members: [], emails: ['ann@example.org'] }],
    ]);
    expect(lines(out())).toEqual([
      '✓ shop admits ann@example.org once a stage is protected',
      '  plat access protect previews|all protects its previews or every stage',
    ]);
  });

  it('refuses entries that are neither a username nor an address before sending anything', async () => {
    for (const who of ['not a login', '@example', 'ann@@example.org', 'ann@example', 'bob_']) {
      await run('access', 'allow', who);
      expect(plat.exitCode, who).toBe(2);
      expect(sent(), who).toEqual([]);
    }
    expect(lines(err())[0]).toBe('✗ "bob_" isn\'t a GitHub username, an email address or an @domain');

    await run('access', 'allow', 'mallory');
    expect(plat.exitCode).toBe(4);
    expect(calls()).toEqual(['GET /v1/apps/shop', 'GET /v1/members']);
    expect(lines(err())).toEqual([
      '✗ mallory is not a platform member',
      '  plat members lists them; let anyone else in by email address',
    ]);
  });

  it('denies those on the list, saying who still gets in another way', async () => {
    access = {
      protect: 'all',
      members: ['Dave', 'carol'],
      emails: ['ann@example.com', '@example.com', 'zoe@example.org'],
    };
    await run('access', 'deny', 'dave', 'carol', 'ann@example.com');
    expect(calls()).toEqual([
      'GET /v1/apps/shop',
      [
        'PUT /v1/apps/shop/access',
        { protect: 'all', members: [], emails: ['@example.com', 'zoe@example.org'] },
      ],
    ]);
    expect(lines(out())).toEqual([
      '✓ shop no longer admits dave, carol, ann@example.com',
      '  carol still gets in as a member of acme',
      '  ann@example.com still gets in through @example.com',
      ...SIGNED_OUT,
    ]);

    await run('access', 'deny', '@example.com', '--json');
    expect(JSON.parse(out())).toEqual({ protect: 'all', members: [], emails: ['zoe@example.org'] });
  });

  it("refuses to deny who isn't on the list, pointing at what admits them", async () => {
    access = { protect: 'previews', members: [], emails: ['@example.com'] };
    const refusal = async (who: string) => {
      await run('access', 'deny', who);
      expect(calls(), who).toEqual(['GET /v1/apps/shop']);
      return { exitCode: plat.exitCode, err: lines(err()) };
    };
    expect(await refusal('bob')).toEqual({
      exitCode: 4,
      err: [
        '✗ bob is a member of acme, whose members always get in',
        '  plat orgs remove acme bob takes them out of the org',
      ],
    });
    expect(await refusal('ann@example.com')).toEqual({
      exitCode: 4,
      err: [
        '✗ ann@example.com gets in through @example.com, not by name',
        '  plat access deny @example.com takes the whole domain off',
      ],
    });
    expect(await refusal('dave')).toEqual({
      exitCode: 4,
      err: ["✗ dave isn't on shop's access list", "  plat access --app shop shows who's on it"],
    });
  });

  it("passes the API's refusals through", async () => {
    refusals['PUT /v1/apps/shop/access'] = {
      status: 400,
      code: 'bad_request',
      message: "the console's access can't be changed",
    };
    await run('access', 'protect', 'all');
    expect(plat.exitCode).toBe(1);
    expect(lines(err())[0]).toBe("✗ the console's access can't be changed");
  });

  it("mints a protected stage's cookie for scripts, for an hour unless told otherwise", async () => {
    access = { protect: 'all', members: [], emails: [] };
    const asked = () => sent().map((s) => [`${s.method} ${s.url.pathname}${s.url.search}`, s.body]);
    await run('access', 'token');
    expect(asked()).toEqual([['POST /v1/apps/shop/access/tokens?stage=prod', { seconds: 3600 }]]);
    // The cookie alone on stdout, for `curl -b "$(plat access token)"`.
    expect(out()).toBe(`${TOKEN.cookie}\n`);
    expect(lines(err())).toEqual([
      `✓ opens ${TOKEN.url} until ${TOKEN.expiresAt}; anyone holding it gets in until then, or until plat access rotate`,
    ]);

    await run('access', 'token', '--stage', 'pr-3', '--for', '7d', '--json');
    expect(asked()).toEqual([['POST /v1/apps/shop/access/tokens?stage=pr-3', { seconds: 604_800 }]]);
    expect(JSON.parse(out())).toEqual(TOKEN);

    for (const length of ['31d', '30s', 'soon']) {
      await run('access', 'token', '--for', length);
      expect(plat.exitCode, length).toBe(2);
      expect(sent(), length).toEqual([]);
    }
    expect(lines(err())[0]).toBe('✗ invalid duration "soon"');

    refusals['POST /v1/apps/shop/access/tokens'] = {
      status: 409,
      code: 'not_protected',
      message: "shop's prod is open to anyone: it needs no token",
    };
    await run('access', 'token');
    expect(plat.exitCode).toBe(1);
    expect(lines(err())).toEqual([
      "✗ shop's prod is open to anyone: it needs no token",
      '  anyone can open it without a cookie; plat access protect closes it',
    ]);
  });

  it('leaves the token, masked, for the job’s later steps in CI, and nothing for an open stage', async () => {
    const githubEnv = join(mkdtempSync(join(tmpdir(), 'plat-access-')), 'env');
    writeFileSync(githubEnv, '');
    const ci = fakePlat(
      ({ method, url, body }) => answer(method, url.pathname, body as Record<string, unknown> | null),
      {
        env: { GITHUB_ACTIONS: 'true', GITHUB_ENV: githubEnv },
      },
    );
    await ci.run(
      'access',
      'token',
      '--app',
      'shop',
      '--stage',
      'pr-3',
      '--export',
      '--api-url',
      'https://api.test',
    );
    expect(ci.exitCode).toBeUndefined();
    expect(ci.sent.map((s) => `${s.method} ${s.url.pathname}${s.url.search}`)).toEqual([
      'POST /v1/apps/shop/access/tokens?stage=pr-3',
    ]);
    // Masked before anything could print it, and never printed.
    expect(lines(ci.io.out)).toEqual([
      `::add-mask::${TOKEN.value}`,
      `✓ PLATFORM_ACCESS_TOKEN opens ${TOKEN.url} until ${TOKEN.expiresAt}`,
    ]);
    expect(readFileSync(githubEnv, 'utf8')).toBe(`PLATFORM_ACCESS_TOKEN=${TOKEN.value}\n`);

    refusals['POST /v1/apps/shop/access/tokens'] = {
      status: 409,
      code: 'not_protected',
      message: "shop's prod is open to anyone: it needs no token",
    };
    await ci.run('access', 'token', '--app', 'shop', '--export', '--api-url', 'https://api.test');
    expect(ci.exitCode).toBeUndefined();
    expect(lines(ci.io.out)).toEqual(["shop's prod is open to anyone: no token needed"]);
    expect(readFileSync(githubEnv, 'utf8')).toBe(`PLATFORM_ACCESS_TOKEN=${TOKEN.value}\n`);
  });

  it("rotates the keys of an app's protected stages, ending every cookie and token", async () => {
    await run('access', 'rotate');
    expect(calls()).toEqual(['GET /v1/apps/shop']);
    expect(lines(out())).toEqual(["shop: every stage is open to anyone, so there's no access to end"]);

    access = { protect: 'previews', members: [], emails: ['@example.com'] };
    await run('access', 'rotate');
    expect(calls()).toEqual(['GET /v1/apps/shop', 'POST /v1/apps/shop/access/rotate']);
    expect(lines(out())).toEqual([
      '✓ shop: every cookie and token for pr-3, pr-7 has ended',
      '  visitors sign in at the console: platform members with GitHub, anyone else with email',
    ]);
    await run('access', 'rotate', '--json');
    expect(JSON.parse(out())).toEqual({ app: 'shop', rotated: true, stages: ['pr-3', 'pr-7'] });
  });

  it('says on plat apps show when an app is not open to anyone', async () => {
    await run('apps', 'show', 'shop');
    expect(out()).not.toContain('access:');
    access = { protect: 'previews', members: [], emails: [] };
    await run('apps', 'show', 'shop');
    expect(lines(out())).toContain(
      'access: every stage but prod is protected (plat access --app shop shows who gets in)',
    );
  });
});
