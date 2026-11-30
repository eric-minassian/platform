import { definePlatformConfig, type PlatformConfig } from '@ericminassian/platform-core';
import { describe, expect, it } from 'vitest';
import {
  actorOf,
  type AppRef,
  type CiPrincipal,
  canAccessApp,
  canAdoptAppName,
  canCreateApp,
  canCreateAppIn,
  canCreateOrg,
  canDeclareAccountRoutes,
  canDeleteOrg,
  canManageOrg,
  canMoveApp,
  canRemoveOrgMember,
  canSeeOrg,
  canSetOrgMember,
  checkCiStageAccess,
  checkStageAccess,
  ciPrincipalFromClaims,
  type Decision,
  memberFor,
  type OrgRef,
} from '../src/authz.ts';

const config: PlatformConfig = definePlatformConfig({
  domain: 'example.com',
  region: 'us-east-1',
  zone: 'platform.example.com',
  consoleHost: 'platform.example.com',
  edgeHost: 'edge.platform.example.com',
  loginHost: 'login.platform.example.com',
  github: { owner: 'owner', repo: 'platform', ownerId: 1, repoId: 2 },
  members: [
    { github: 'Admin', role: 'admin' },
    { github: 'dev', role: 'member' },
    { github: 'Pat', role: 'member' },
  ],
  reservedAppNames: [],
  previewTtlDays: 7,
  limits: { appsPerMember: 2, stagesPerApp: 5, emailsPerDay: 2000 },
  telemetry: { logRetentionDays: { prod: 30, other: 7 } },
});

const member = (github: string, role: 'owner' | 'member' = 'owner') => ({
  github,
  role,
  addedAt: '2026-01-01T00:00:00Z',
  addedBy: github,
});

/** dev's personal org, holding todo. */
const org: OrgRef = { name: 'dev', members: [member('dev')], apps: ['todo'] };
const app: AppRef = { name: 'todo', repo: 'dev/todo', org: 'dev' };

const admin = memberFor(config, 'admin')!;
const dev = memberFor(config, 'dev')!;
const pat = memberFor(config, 'pat')!;
const stranger = { kind: 'member', github: 'other', role: 'member' } as const;

const ci = (over: Partial<CiPrincipal> = {}): CiPrincipal => ({
  kind: 'ci',
  repository: 'dev/todo',
  repositoryOwner: 'dev',
  ref: 'refs/heads/main',
  eventName: 'push',
  ...over,
});

/** Why access was denied; undefined when it was allowed. */
const reasonOf = (d: Decision) => (d.ok ? undefined : d.reason);
const codeOf = (d: Decision) => (d.ok ? undefined : d.code);

describe('members', () => {
  it('resolves members case-insensitively', () => {
    expect(memberFor(config, 'admin')).toEqual({ kind: 'member', github: 'Admin', role: 'admin' });
    expect(memberFor(config, 'stranger')).toBeNull();
  });

  it("lets the app's org's members and admins access apps", () => {
    expect(canAccessApp(dev, org)).toBe(true);
    expect(canAccessApp({ ...dev, github: 'DEV' }, org)).toBe(true);
    expect(canAccessApp(admin, org)).toBe(true);
    expect(canAccessApp(stranger, org)).toBe(false);
    // An app whose org is gone: admins alone.
    expect(canAccessApp(dev, undefined)).toBe(false);
    expect(canAccessApp(admin, undefined)).toBe(true);
  });

  it('enforces the per-member app limit except for admins', () => {
    expect(canCreateApp(dev, 1, config).ok).toBe(true);
    expect(canCreateApp(dev, 2, config).ok).toBe(false);
    expect(canCreateApp(admin, 99, config).ok).toBe(true);
  });

  it('lets only admins adopt a name', () => {
    expect(canAdoptAppName(admin).ok).toBe(true);
    expect(canAdoptAppName(dev)).toEqual({ ok: false, reason: 'only platform admins can adopt a name' });
  });
});

describe('orgs', () => {
  const shared: OrgRef = {
    name: 'shared',
    members: [member('dev'), member('Pat', 'member')],
    apps: ['todo', 'notes'],
  };

  it('shows an org to its members and admins, and lets owners and admins manage it', () => {
    expect([canSeeOrg(dev, shared), canSeeOrg(pat, shared), canSeeOrg(admin, shared)]).toEqual([
      true,
      true,
      true,
    ]);
    expect(canSeeOrg(stranger, shared)).toBe(false);
    expect([canManageOrg(dev, shared), canManageOrg(pat, shared), canManageOrg(admin, shared)]).toEqual([
      true,
      false,
      true,
    ]);
  });

  it("keeps a member's personal org's name theirs", () => {
    expect(canCreateOrg(dev, 'dev', config).ok).toBe(true);
    expect(canCreateOrg(dev, 'acme', config).ok).toBe(true);
    expect(canCreateOrg(dev, 'pat', config)).toEqual({
      ok: false,
      reason: "pat is the name of Pat's personal org",
      code: 'reserved',
    });
    expect(canCreateOrg(admin, 'pat', config).ok).toBe(true);
    expect(codeOf(canCreateOrg(dev, 'Not A Name', config))).toBe('invalid_name');
  });

  it('lets owners add platform members and change roles, keeping an owner', () => {
    expect(canSetOrgMember(dev, shared, 'pat', 'owner', config).ok).toBe(true);
    expect(codeOf(canSetOrgMember(pat, shared, 'pat', 'owner', config))).toBe('owners_only');
    expect(codeOf(canSetOrgMember(dev, shared, 'mallory', 'member', config))).toBe('not_a_platform_member');
    // The one owner can't step down until someone else is one.
    expect(codeOf(canSetOrgMember(dev, shared, 'dev', 'member', config))).toBe('last_owner');
    const two = { ...shared, members: [member('dev'), member('Pat')] };
    expect(canSetOrgMember(dev, two, 'dev', 'member', config).ok).toBe(true);
  });

  it('lets only admins add a platform admin, so a member can’t have auth.account', () => {
    expect(reasonOf(canSetOrgMember(dev, shared, 'ADMIN', 'member', config))).toBe(
      'only platform admins can add a platform admin (Admin) to an org',
    );
    expect(canSetOrgMember(admin, shared, 'admin', 'member', config).ok).toBe(true);
    // One already there can have their role changed by an owner.
    const withAdmin = { ...shared, members: [...shared.members, member('Admin', 'member')] };
    expect(canSetOrgMember(dev, withAdmin, 'admin', 'owner', config).ok).toBe(true);
  });

  it('lets owners remove members and anyone leave, keeping an owner', () => {
    expect(canRemoveOrgMember(dev, shared, 'pat').ok).toBe(true);
    expect(canRemoveOrgMember(pat, shared, 'PAT').ok).toBe(true);
    expect(codeOf(canRemoveOrgMember(pat, shared, 'dev'))).toBe('owners_only');
    expect(codeOf(canRemoveOrgMember(dev, shared, 'dev'))).toBe('last_owner');
    expect(codeOf(canRemoveOrgMember(dev, shared, 'nobody'))).toBe('not_an_org_member');
  });

  it('deletes an org only once it has no apps', () => {
    expect(reasonOf(canDeleteOrg(dev, shared))).toBe('move or delete its apps first: todo, notes');
    expect(canDeleteOrg(dev, { ...shared, apps: [] }).ok).toBe(true);
    expect(codeOf(canDeleteOrg(pat, { ...shared, apps: [] }))).toBe('owners_only');
  });

  it('registers apps in orgs their members belong to', () => {
    expect(canCreateAppIn(pat, shared).ok).toBe(true);
    expect(codeOf(canCreateAppIn(stranger, shared))).toBe('not_in_org');
    expect(canCreateAppIn(admin, shared).ok).toBe(true);
  });

  it("moves an app out only for an owner of its org, into one they're in", () => {
    expect(canMoveApp(dev, org, shared).ok).toBe(true);
    // Pat belongs to both, but doesn't own the one it leaves.
    expect(codeOf(canMoveApp(pat, shared, { ...org, members: [member('dev'), member('Pat')] }))).toBe(
      'owners_only',
    );
    expect(codeOf(canMoveApp(dev, org, { name: 'acme', members: [member('Pat')] }))).toBe('not_in_org');
    expect(canMoveApp(admin, org, { name: 'acme', members: [member('Pat')] }).ok).toBe(true);
  });
});

describe('account routes', () => {
  it('deploy only for apps of an org a platform admin is in', () => {
    expect(
      canDeclareAccountRoutes(app, { ...org, members: [member('dev'), member('admin', 'member')] }, config)
        .ok,
    ).toBe(true);
    expect(reasonOf(canDeclareAccountRoutes(app, org, config))).toBe(
      'auth.account needs todo to belong to an org a platform admin is in: its sign-ins hold tokens that can change how a user signs in on every app (org: dev, members dev)',
    );
    expect(canDeclareAccountRoutes(app, undefined, config).ok).toBe(false);
  });
});

describe('CI deploy rules', () => {
  it('allows prod only from main via push or workflow_dispatch', () => {
    expect(checkCiStageAccess(ci(), app, org, 'prod', config).ok).toBe(true);
    expect(checkCiStageAccess(ci({ eventName: 'workflow_dispatch' }), app, org, 'prod', config).ok).toBe(
      true,
    );
    expect(checkCiStageAccess(ci({ ref: 'refs/heads/feature' }), app, org, 'prod', config)).toMatchObject({
      ok: false,
    });
    expect(checkCiStageAccess(ci({ eventName: 'pull_request' }), app, org, 'prod', config)).toMatchObject({
      ok: false,
    });
  });

  it('allows pr-N only from that pull request', () => {
    const pr = ci({ eventName: 'pull_request', ref: 'refs/pull/12/merge' });
    expect(checkCiStageAccess(pr, app, org, 'pr-12', config).ok).toBe(true);
    expect(checkCiStageAccess(pr, app, org, 'pr-13', config)).toMatchObject({ ok: false });
    expect(checkCiStageAccess(ci(), app, org, 'pr-12', config)).toMatchObject({ ok: false });
  });

  it("lets a merged PR's closed run destroy its preview, but not deploy one", () => {
    // A merged PR's `closed` event runs with the base branch as its ref.
    const closed = ci({ eventName: 'pull_request', ref: 'refs/heads/main' });
    expect(checkCiStageAccess(closed, app, org, 'pr-12', config, 'destroy').ok).toBe(true);
    expect(reasonOf(checkCiStageAccess(closed, app, org, 'pr-12', config, 'deploy'))).toMatch(
      /refs\/pull\/12\/merge/,
    );
    expect(checkCiStageAccess(closed, app, org, 'prod', config, 'destroy')).toMatchObject({ ok: false });
    expect(checkCiStageAccess(closed, app, org, 'staging', config, 'destroy')).toMatchObject({ ok: false });
    // Still bound to the app's repo, and to pull_request events.
    expect(
      checkCiStageAccess({ ...closed, repository: 'dev/other' }, app, org, 'pr-12', config, 'destroy'),
    ).toMatchObject({ ok: false });
    expect(checkCiStageAccess(ci(), app, org, 'pr-12', config, 'destroy')).toMatchObject({ ok: false });
    // An open PR's run tears down its own preview the usual way.
    const open = ci({ eventName: 'pull_request', ref: 'refs/pull/12/merge' });
    expect(checkCiStageAccess(open, app, org, 'pr-12', config, 'destroy').ok).toBe(true);
    expect(checkStageAccess(closed, app, org, 'pr-12', config, 'destroy').ok).toBe(true);
  });

  it('rejects other repos, non-member owners and custom stages', () => {
    expect(checkCiStageAccess(ci({ repository: 'dev/other' }), app, org, 'prod', config)).toMatchObject({
      ok: false,
    });
    expect(checkCiStageAccess(ci({ repositoryOwner: 'mallory' }), app, org, 'prod', config)).toMatchObject({
      ok: false,
    });
    expect(reasonOf(checkCiStageAccess(ci(), app, org, 'staging', config))).toMatch(/member token/);
    expect(checkCiStageAccess(ci(), app, org, 'BAD', config)).toMatchObject({ ok: false });
  });

  it("accepts repos owned by the GitHub account the app's org links", () => {
    const acme = { ...app, repo: 'acme-inc/todo' };
    const token = ci({ repository: 'acme-inc/todo', repositoryOwner: 'acme-inc' });
    expect(reasonOf(checkCiStageAccess(token, acme, org, 'prod', config))).toBe(
      "repository owner acme-inc is neither a platform member nor the GitHub account todo's org links",
    );
    expect(checkCiStageAccess(token, acme, { ...org, github: 'Acme-Inc' }, 'prod', config).ok).toBe(true);
    // Still the app's own repo only, and the same branch and event rules.
    expect(
      checkCiStageAccess(
        { ...token, repository: 'acme-inc/other' },
        acme,
        { ...org, github: 'acme-inc' },
        'prod',
        config,
      ),
    ).toMatchObject({ ok: false });
    expect(
      checkCiStageAccess(
        { ...token, ref: 'refs/heads/dev' },
        acme,
        { ...org, github: 'acme-inc' },
        'prod',
        config,
      ),
    ).toMatchObject({ ok: false });
  });

  it('lets members deploy any stage of their apps', () => {
    expect(checkStageAccess(memberFor(config, 'dev')!, app, org, 'staging', config).ok).toBe(true);
    expect(
      checkStageAccess({ kind: 'member', github: 'x', role: 'member' }, app, org, 'prod', config).ok,
    ).toBe(false);
  });

  it('parses OIDC claims', () => {
    expect(ciPrincipalFromClaims({ repository: 'a/b' })).toBeNull();
    const p = ciPrincipalFromClaims({
      repository: 'dev/todo',
      repository_owner: 'dev',
      ref: 'refs/heads/main',
      event_name: 'push',
      actor: 'dev',
    });
    expect(p).toMatchObject({ kind: 'ci', repository: 'dev/todo', actor: 'dev' });
    expect(actorOf(p!)).toBe('ci:dev/todo@dev');
    expect(p?.repositoryVisibility).toBeUndefined();
  });

  it('keeps the repository’s visibility when the token states a known one', () => {
    const claims = {
      repository: 'dev/todo',
      repository_owner: 'dev',
      ref: 'refs/heads/main',
      event_name: 'push',
    };
    expect(ciPrincipalFromClaims({ ...claims, repository_visibility: 'public' })?.repositoryVisibility).toBe(
      'public',
    );
    expect(
      ciPrincipalFromClaims({ ...claims, repository_visibility: 'secret' })?.repositoryVisibility,
    ).toBeUndefined();
  });
});
