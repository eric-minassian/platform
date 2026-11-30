import { stripVTControlCharacters } from 'node:util';
import type {
  AppRecord,
  AppSummary,
  MeResponse,
  OrgRecord,
  PlatformMember,
} from '@ericminassian/platform-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveCredentials } from '../src/credentials.ts';
import { createProgram } from '../src/main.ts';
import { setJsonMode } from '../src/util/output.ts';
import { tempDir } from './helpers.ts';

const AT = '2026-11-30T10:00:00.000Z';

const ACME: OrgRecord = {
  name: 'acme',
  description: 'the shop team',
  github: 'acme-inc',
  members: [
    { github: 'bob', role: 'owner', addedAt: AT, addedBy: 'bob' },
    { github: 'carol', role: 'member', addedAt: '2026-11-30T11:00:00.000Z', addedBy: 'bob' },
  ],
  apps: ['shop', 'storefront'],
  createdBy: 'bob',
  createdAt: AT,
};
const BOB: OrgRecord = {
  name: 'bob',
  members: [{ github: 'bob', role: 'owner', addedAt: AT, addedBy: 'platform' }],
  apps: ['notes'],
  createdBy: 'bob',
  createdAt: AT,
};
const MEMBERS: PlatformMember[] = [
  { github: 'bob', role: 'member' },
  { github: 'carol', role: 'member' },
  { github: 'eric', role: 'admin' },
];

const appRecord = (org: string, owners: string[]): AppRecord => ({
  name: 'shop',
  repo: 'acme-inc/shop',
  org,
  owners,
  createdBy: 'bob',
  createdAt: AT,
});
const summary = (app: AppRecord): AppSummary => ({ app, stages: [], health: null });

interface Sent {
  method: string;
  path: string;
  body: unknown;
}

describe('plat orgs, members and apps in orgs', () => {
  const sent: Sent[] = [];
  /** Answers for `METHOD /path` in place of the fake API's own. */
  let refusals: Record<string, { status: number; code: string; message: string }> = {};
  let me: MeResponse = { github: 'bob', role: 'member' };
  let out = '';
  let err = '';
  const tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');

  /** The control plane's org and app routes, enough to answer each command once. */
  function answer(method: string, path: string, body: Record<string, unknown> | null): Response {
    const refused = refusals[`${method} ${path}`];
    if (refused) return Response.json({ error: { code: refused.code, message: refused.message } }, refused);
    const route = `${method} ${path.replace(/^\/v1/, '')}`;
    if (route === 'GET /me') return Response.json(me);
    if (route === 'GET /members') return Response.json(MEMBERS);
    if (route === 'GET /orgs') return Response.json([ACME, BOB]);
    if (route === 'GET /orgs/acme') return Response.json(ACME);
    if (route === 'POST /orgs')
      return Response.json(
        {
          ...body,
          members: [{ github: me.github, role: 'owner', addedAt: AT, addedBy: me.github }],
          apps: [],
        },
        { status: 201 },
      );
    const member = /^PUT \/orgs\/acme\/members\/([^/]+)$/.exec(route);
    if (member) {
      const github = decodeURIComponent(member[1]!);
      const others = ACME.members.filter((m) => m.github !== github);
      return Response.json({
        ...ACME,
        members: [...others, { github, role: body?.role, addedAt: AT, addedBy: me.github }],
      });
    }
    if (route === 'PATCH /orgs/acme') {
      if (body && 'description' in body) {
        const { description: _d, ...rest } = ACME;
        return Response.json(body.description ? { ...rest, description: body.description } : rest);
      }
      const { github: linked, ...rest } = ACME;
      return Response.json(body?.github === null ? rest : { ...rest, github: body?.github });
    }
    if (method === 'DELETE') return new Response(null, { status: 204 });
    if (route === 'POST /apps') {
      const org = typeof body?.org === 'string' ? body.org : me.github;
      return Response.json(appRecord(org, [me.github]), { status: 201 });
    }
    if (route === 'PATCH /apps/shop') return Response.json(appRecord(String(body?.org), ['bob', 'carol']));
    if (route === 'GET /apps') return Response.json([summary(appRecord('acme', ['bob', 'carol']))]);
    if (route === 'GET /apps/shop') return Response.json(summary(appRecord('acme', ['bob', 'carol'])));
    return Response.json({ error: { code: 'not_found', message: `no route ${route}` } }, { status: 404 });
  }

  beforeEach(() => {
    sent.length = 0;
    refusals = {};
    me = { github: 'bob', role: 'member' };
    out = '';
    err = '';
    vi.stubEnv('PLAT_CONFIG_DIR', tempDir());
    vi.stubEnv('GITHUB_ACTIONS', '');
    saveCredentials({
      apiUrl: 'https://api.test',
      token: 't',
      github: 'bob',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      sent.push({ method, path: u.pathname, body });
      return answer(method, u.pathname, body);
    });
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      err += String(chunk);
      return true;
    });
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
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

  const run = async (...args: string[]) => {
    out = '';
    err = '';
    process.exitCode = undefined;
    sent.length = 0;
    await createProgram().parseAsync(['node', 'plat', ...args, '--api-url', 'https://api.test']);
  };
  /** Output lines without colors or the table's padding. */
  const lines = (text: string) =>
    stripVTControlCharacters(text)
      .trimEnd()
      .split('\n')
      .map((l) => l.trimEnd());
  const calls = () =>
    sent.map((s) => (s.body === null ? `${s.method} ${s.path}` : [`${s.method} ${s.path}`, s.body]));

  it('lists your orgs with your role in each, and an admin every org', async () => {
    await run('orgs', 'list');
    expect(lines(out)).toEqual([
      'org   role   members  apps  github',
      'acme  owner  2        2     acme-inc',
      'bob   owner  1        1     -',
    ]);
    me = { github: 'eric', role: 'admin' };
    await run('orgs', 'list');
    expect(lines(out).slice(1)).toEqual([
      'acme  admin  2        2     acme-inc',
      'bob   admin  1        1     -',
    ]);
    await run('orgs', 'list', '--json');
    expect(JSON.parse(out)).toEqual([ACME, BOB]);
  });

  it('creates an org once its name is valid, and says what to do next', async () => {
    await run('orgs', 'create', 'Acme Co');
    expect(process.exitCode).toBe(2);
    expect(stripVTControlCharacters(err)).toContain('org "Acme Co" must be 1-39 chars of a-z');
    expect(sent).toEqual([]);

    await run('orgs', 'create', 'acme', '--description', 'the shop team');
    expect(calls()).toEqual([['POST /v1/orgs', { name: 'acme', description: 'the shop team' }]]);
    expect(lines(out)).toEqual([
      '✓ created acme; you are its owner',
      '',
      '  next:',
      '    add members     plat orgs add acme <github>   (plat members lists who can be added)',
      '    move an app     plat apps move <app> --org acme',
      '    register one    plat apps create <app> --repo <owner/name> --org acme',
    ]);

    refusals['POST /v1/orgs'] = {
      status: 403,
      code: 'reserved',
      message: "carol is the name of carol's personal org",
    };
    await run('orgs', 'create', 'carol');
    expect(process.exitCode).toBe(3);
    expect(lines(err)).toEqual(["✗ carol is the name of carol's personal org", '  pick another name']);
  });

  it("shows an org's description, GitHub account, members and apps", async () => {
    await run('orgs', 'show', 'acme');
    expect(lines(out)).toEqual([
      'acme  the shop team',
      'created: 2026-11-30 10:00:00Z by bob',
      "GitHub account: acme-inc (CI may deploy the org's apps from its repositories)",
      '',
      'member  role    added',
      'bob     owner   2026-11-30 10:00:00Z by bob',
      'carol   member  2026-11-30 11:00:00Z by bob',
      '',
      'apps: shop, storefront',
    ]);
    await run('orgs', 'show', 'acme', '--json');
    expect(JSON.parse(out)).toEqual(ACME);
  });

  it('adds members (as members unless --role says owner) and changes the roles of members only', async () => {
    await run('orgs', 'add', 'acme', 'erin', '--role', 'owner');
    expect(lines(out)).toEqual(['✓ erin is an owner of acme']);
    expect(calls()).toEqual([['PUT /v1/orgs/acme/members/erin', { role: 'owner' }]]);

    await run('orgs', 'add', 'acme', 'dave');
    expect(lines(out)).toEqual(['✓ dave is a member of acme']);
    expect(calls()).toEqual([['PUT /v1/orgs/acme/members/dave', { role: 'member' }]]);

    await run('orgs', 'role', 'acme', 'carol', 'owner');
    expect(calls()).toEqual(['GET /v1/orgs/acme', ['PUT /v1/orgs/acme/members/carol', { role: 'owner' }]]);
    expect(lines(out)).toEqual(['✓ carol is an owner of acme']);

    await run('orgs', 'role', 'acme', 'dave', 'owner');
    expect(process.exitCode).toBe(4);
    expect(calls()).toEqual(['GET /v1/orgs/acme']);
    expect(lines(err)).toEqual([
      '✗ dave is not a member of acme',
      '  plat orgs add acme dave --role owner adds them',
    ]);

    for (const args of [
      ['add', 'acme', 'dave', '--role', 'admin'],
      ['role', 'acme', 'carol', 'boss'],
      ['add', 'acme', 'not a login'],
      ['add', 'Acme', 'dave'],
    ]) {
      await run('orgs', ...args);
      expect(process.exitCode, args.join(' ')).toBe(2);
      expect(sent, args.join(' ')).toEqual([]);
    }
  });

  it('removes a member, and leaves an org as the signed-in member', async () => {
    await run('orgs', 'remove', 'acme', 'carol');
    expect(calls()).toEqual(['DELETE /v1/orgs/acme/members/carol']);
    expect(lines(out)).toEqual(['✓ removed carol from acme; they no longer manage its apps']);

    await run('orgs', 'leave', 'acme', '--json');
    expect(calls()).toEqual(['GET /v1/me', 'DELETE /v1/orgs/acme/members/bob']);
    expect(JSON.parse(out)).toEqual({ org: 'acme', github: 'bob', left: true });
  });

  it('links a GitHub account, saying what that allows, and unlinks it', async () => {
    await run('orgs', 'link', 'acme', 'acme-inc');
    expect(calls()).toEqual([['PATCH /v1/orgs/acme', { github: 'acme-inc' }]]);
    expect(lines(out)).toEqual([
      '✓ linked acme to the GitHub account acme-inc',
      "  CI may deploy acme's apps from repositories acme-inc owns, as from members' own;",
      "  whoever can push to such a repository's main can deploy its app's prod",
    ]);

    await run('orgs', 'unlink', 'acme');
    expect(calls()).toEqual([['PATCH /v1/orgs/acme', { github: null }]]);
    expect(lines(out)).toEqual([
      "✓ unlinked acme's GitHub account; CI deploys its apps only from members' own repositories",
    ]);

    await run('orgs', 'link', 'acme', 'acme--inc');
    expect(process.exitCode).toBe(2);
    expect(sent).toEqual([]);
  });

  it("sets and clears an org's description", async () => {
    await run('orgs', 'describe', 'acme', 'The shop and its tools');
    expect(calls()).toEqual([['PATCH /v1/orgs/acme', { description: 'The shop and its tools' }]]);
    expect(lines(out)).toEqual(['✓ acme: The shop and its tools']);

    await run('orgs', 'describe', 'acme', '');
    expect(calls()).toEqual([['PATCH /v1/orgs/acme', { description: '' }]]);
    expect(lines(out)).toEqual(["✓ cleared acme's description"]);
  });

  it('deletes an org only once confirmed', async () => {
    await run('orgs', 'delete', 'acme');
    expect(process.exitCode).toBe(2);
    expect(lines(err)).toEqual(['✗ confirmation needed', '  pass --yes']);
    expect(sent).toEqual([]);

    await run('orgs', 'delete', 'acme', '--yes');
    expect(calls()).toEqual(['DELETE /v1/orgs/acme']);
    expect(lines(out)).toEqual(['✓ deleted acme']);
  });

  it('points refusals at the command that resolves them', async () => {
    const refusalsOf = async (
      args: string[],
      route: string,
      refusal: { status: number; code: string; message: string },
    ) => {
      refusals = { [route]: refusal };
      await run(...args);
      return { exitCode: process.exitCode, err: lines(err) };
    };
    expect(
      await refusalsOf(['orgs', 'leave', 'acme'], 'DELETE /v1/orgs/acme/members/bob', {
        status: 409,
        code: 'last_owner',
        message: 'acme needs an owner: make someone else one first',
      }),
    ).toEqual({
      exitCode: 1,
      err: [
        '✗ acme needs an owner: make someone else one first',
        '  plat orgs role acme <github> owner makes another member an owner',
      ],
    });
    expect(
      await refusalsOf(['orgs', 'delete', 'acme', '--yes'], 'DELETE /v1/orgs/acme', {
        status: 409,
        code: 'has_apps',
        message: 'move or delete its apps first: shop, storefront',
      }),
    ).toEqual({
      exitCode: 1,
      err: [
        '✗ move or delete its apps first: shop, storefront',
        '  plat apps move <app> --org <org> moves an app to another org',
      ],
    });
    expect(
      await refusalsOf(['orgs', 'add', 'acme', 'mallory'], 'PUT /v1/orgs/acme/members/mallory', {
        status: 400,
        code: 'bad_request',
        message: 'mallory is not a platform member',
      }),
    ).toEqual({
      exitCode: 1,
      err: ['✗ mallory is not a platform member', '  plat members lists who can be added'],
    });
    expect(
      await refusalsOf(['orgs', 'link', 'acme', 'acme-inc'], 'PATCH /v1/orgs/acme', {
        status: 403,
        code: 'owners_only',
        message: 'only owners of acme can change it',
      }),
    ).toEqual({
      exitCode: 3,
      err: [
        '✗ only owners of acme can change it',
        "  only acme's owners and platform admins can; plat orgs show acme lists its owners",
      ],
    });
    expect(
      await refusalsOf(['orgs', 'show', 'acme'], 'GET /v1/orgs/acme', {
        status: 404,
        code: 'not_found',
        message: 'no org acme',
      }),
    ).toEqual({ exitCode: 4, err: ['✗ no org acme', '  plat orgs list shows the orgs you belong to'] });

    refusals = { 'GET /v1/orgs/acme': { status: 404, code: 'not_found', message: 'no org acme' } };
    await run('orgs', 'show', 'acme', '--json');
    expect(JSON.parse(out)).toEqual({
      error: { message: 'no org acme', hint: 'plat orgs list shows the orgs you belong to', exitCode: 4 },
    });
  });

  it('lists the platform members who can be added to an org', async () => {
    await run('members');
    expect(lines(out)).toEqual(['github  role', 'bob     member', 'carol   member', 'eric    admin']);
    await run('members', '--json');
    expect(JSON.parse(out)).toEqual(MEMBERS);
  });

  it('registers an app in the org named, or in your personal org', async () => {
    await run('apps', 'create', 'shop', '--repo', 'acme-inc/shop', '--org', 'acme');
    expect(calls()).toEqual([['POST /v1/apps', { name: 'shop', repo: 'acme-inc/shop', org: 'acme' }]]);
    expect(lines(out)[0]).toBe('✓ registered shop (deploys from acme-inc/shop) in the org acme');

    await run('apps', 'create', 'shop', '--repo', 'acme-inc/shop');
    expect(calls()).toEqual([['POST /v1/apps', { name: 'shop', repo: 'acme-inc/shop' }]]);
    expect(lines(out)[0]).toBe('✓ registered shop (deploys from acme-inc/shop) in your personal org bob');

    await run('apps', 'create', 'shop', '--repo', 'acme-inc/shop', '--org', 'Acme');
    expect(process.exitCode).toBe(2);
    expect(sent).toEqual([]);

    refusals['POST /v1/apps'] = { status: 403, code: 'not_in_org', message: 'bob is not a member of other' };
    await run('apps', 'create', 'shop', '--repo', 'acme-inc/shop', '--org', 'other');
    expect(lines(err)).toEqual([
      '✗ bob is not a member of other',
      '  plat orgs list shows the orgs you belong to',
    ]);
  });

  it('moves an app to another org once confirmed', async () => {
    await run('apps', 'move', 'shop', '--org', 'acme');
    expect(process.exitCode).toBe(2);
    expect(sent).toEqual([]);

    await run('apps', 'move', 'shop', '--org', 'acme', '--yes');
    expect(calls()).toEqual([['PATCH /v1/apps/shop', { org: 'acme' }]]);
    expect(lines(out)).toEqual(['✓ moved shop to acme; its members manage it now']);

    await run('apps', 'move', 'shop', '--org', 'acme', '--yes', '--json');
    expect(JSON.parse(out)).toEqual(appRecord('acme', ['bob', 'carol']));

    refusals['PATCH /v1/apps/shop'] = {
      status: 403,
      code: 'owners_only',
      message: 'only owners of bob can move its apps out',
    };
    await run('apps', 'move', 'shop', '--org', 'acme', '--yes');
    expect(lines(err)).toEqual([
      '✗ only owners of bob can move its apps out',
      '  plat apps show shop names its org, and plat orgs show <org> its owners',
    ]);
  });

  it("shows each app's org in the list, and the org's members on the app", async () => {
    await run('apps', 'list');
    expect(lines(out)[0]).toMatch(/^app\s+org\s+repo\s/);
    expect(lines(out)[1]).toMatch(/^shop\s+acme\s+acme-inc\/shop\s/);
    await run('apps', 'show', 'shop');
    expect(lines(out)[1]).toBe(
      'repo: acme-inc/shop   org: acme (bob, carol)   created: 2026-11-30 10:00:00Z',
    );
    expect(out).not.toContain('owners:');
  });
});
