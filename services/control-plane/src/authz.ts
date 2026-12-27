/**
 * Authorization rules. Pure functions only (unit tested): who may see an app,
 * create apps, manage orgs, and which CI runs may deploy which stage.
 *
 * An app's org decides who manages it: every member of the org does, and its
 * owners also manage the org. Platform admins act as owners of every org.
 */
import {
  type AppAccess,
  emailAllowed,
  findMember,
  isPreviewStage,
  OPEN_ACCESS,
  type OrgRecord,
  type OrgRole,
  type PlatformConfig,
  personalOrgName,
  PROD_STAGE,
  platformNames,
  RepoVisibility,
  validateOrgName,
  validateStageName,
} from '@ericminassian/platform-core';
import {
  BadRequest,
  type CiPrincipal,
  Conflict,
  Forbidden,
  type MemberPrincipal,
  NotFound,
  type Principal,
} from '@ericminassian/platform-core/platform-api';
import { Effect, Schema } from 'effect';

export type { CiPrincipal, MemberPrincipal, Principal } from '@ericminassian/platform-core/platform-api';

/** Claims we read from a GitHub Actions OIDC token. */
export const GithubOidcClaims = Schema.Struct({
  repository: Schema.optional(Schema.String),
  repository_owner: Schema.optional(Schema.String),
  ref: Schema.optional(Schema.String),
  event_name: Schema.optional(Schema.String),
  sha: Schema.optional(Schema.String),
  actor: Schema.optional(Schema.String),
  run_id: Schema.optional(Schema.String),
  repository_visibility: Schema.optional(Schema.String),
});
export type GithubOidcClaims = typeof GithubOidcClaims.Type;

/**
 * Why an org rule refused, for the API's answer: someone without the right
 * (`owners_only`, `admins_only`, `reserved`, `not_in_org`), a GitHub login
 * that isn't a platform member (`not_a_platform_member`), or a change that
 * would leave the org without an owner (`last_owner`) or its apps without it
 * (`has_apps`).
 */
export type RefusalCode =
  | 'owners_only'
  | 'admins_only'
  | 'reserved'
  | 'not_in_org'
  | 'not_a_platform_member'
  | 'not_an_org_member'
  | 'last_owner'
  | 'has_apps'
  | 'invalid_name';

export type Decision = { ok: true } | { ok: false; reason: string; code?: RefusalCode };

const isRepoVisibility = Schema.is(RepoVisibility);

/** What a stage-scoped request does; CI runs may tear down more than they may deploy. */
export type StageAction = 'deploy' | 'destroy';

const allow: Decision = { ok: true };
const deny = (reason: string, code?: RefusalCode): Decision =>
  code ? { ok: false, reason, code } : { ok: false, reason };

/** The API's answer to a refusal. */
export function refusal(d: Extract<Decision, { ok: false }>): BadRequest | NotFound | Conflict | Forbidden {
  const { code, reason: message } = d;
  if (code === 'invalid_name' || code === 'not_a_platform_member') return new BadRequest({ code, message });
  if (code === 'not_an_org_member') return new NotFound({ code, message });
  if (code === 'last_owner' || code === 'has_apps') return new Conflict({ code, message });
  return new Forbidden({ code: code ?? 'forbidden', message });
}

/** Fails with the API's answer when `d` refuses. */
export const check = (d: Decision): Effect.Effect<void, BadRequest | NotFound | Conflict | Forbidden> =>
  d.ok ? Effect.void : Effect.fail(refusal(d));

export function ciPrincipalFromClaims(claims: GithubOidcClaims): CiPrincipal | null {
  if (!claims.repository || !claims.repository_owner || !claims.ref || !claims.event_name) return null;
  return {
    kind: 'ci',
    repository: claims.repository,
    repositoryOwner: claims.repository_owner,
    ref: claims.ref,
    eventName: claims.event_name,
    ...(claims.sha ? { sha: claims.sha } : {}),
    ...(claims.actor ? { actor: claims.actor } : {}),
    ...(claims.run_id ? { runId: claims.run_id } : {}),
    ...(isRepoVisibility(claims.repository_visibility)
      ? { repositoryVisibility: claims.repository_visibility }
      : {}),
  };
}

/** What the rules read of an app: its name, the repo CI deploys it from, and its org's name. */
export type AppRef = { readonly name: string; readonly repo: string; readonly org: string };
/** What the rules read of an org. */
export type OrgRef = Pick<OrgRecord, 'name' | 'members' | 'apps'> & { readonly github?: string | undefined };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** `github`'s role in `org`, if they're one of its members. */
export function orgRole(org: Pick<OrgRef, 'members'>, github: string): OrgRole | undefined {
  return org.members.find((m) => same(m.github, github))?.role;
}

/** Members see the orgs they belong to; admins see every org. */
export function canSeeOrg(p: MemberPrincipal, org: Pick<OrgRef, 'members'>): boolean {
  return p.role === 'admin' || orgRole(org, p.github) !== undefined;
}

/** Owners manage their org (its members, GitHub account, apps leaving, deletion); admins manage every org. */
export function canManageOrg(p: MemberPrincipal, org: Pick<OrgRef, 'members'>): boolean {
  return p.role === 'admin' || orgRole(org, p.github) === 'owner';
}

/**
 * Members manage the apps of the orgs they belong to; admins manage every
 * app. `org` is the app's org, if it could be read.
 */
export function canAccessApp(p: MemberPrincipal, org: Pick<OrgRef, 'members'> | undefined): boolean {
  return p.role === 'admin' || (org !== undefined && orgRole(org, p.github) !== undefined);
}

/**
 * Any member may make an org, under a free name. A member's personal org's
 * name (`personalOrgName`) is theirs alone (admins aside), so nobody takes
 * the org their apps go to by default.
 */
export function canCreateOrg(
  p: MemberPrincipal,
  name: string,
  config: Pick<PlatformConfig, 'members'>,
): Decision {
  const err = validateOrgName(name);
  if (err) return deny(err, 'invalid_name');
  if (p.role === 'admin') return allow;
  const holder = config.members.find((m) => personalOrgName(m.github) === name);
  return holder && !same(holder.github, p.github)
    ? deny(`${name} is the name of ${holder.github}'s personal org`, 'reserved')
    : allow;
}

/** Whether an org whose members have these roles has an owner. */
const keepsAnOwner = (roles: ReadonlyArray<OrgRole>) => roles.includes('owner');

/**
 * Adding `github` to an org with `role`, or changing their role to it: its
 * owners may, for platform members only. Only an admin adds a platform admin
 * (`canDeclareAccountRoutes` relies on an org's admins being put there by
 * one), and the org keeps an owner.
 */
export function canSetOrgMember(
  p: MemberPrincipal,
  org: OrgRef,
  github: string,
  role: OrgRole,
  config: Pick<PlatformConfig, 'members'>,
): Decision {
  if (!canManageOrg(p, org)) return deny(`only owners of ${org.name} can change its members`, 'owners_only');
  const member = config.members.find((m) => same(m.github, github));
  if (!member) return deny(`${github} is not a platform member`, 'not_a_platform_member');
  const current = orgRole(org, github);
  if (current === undefined && member.role === 'admin' && p.role !== 'admin') {
    return deny(`only platform admins can add a platform admin (${member.github}) to an org`, 'admins_only');
  }
  const next = [...org.members.filter((m) => !same(m.github, github)).map((m) => m.role), role];
  return keepsAnOwner(next)
    ? allow
    : deny(`${org.name} needs an owner: make someone else one first`, 'last_owner');
}

/** Taking `github` out of an org: its owners may, and anyone may leave; the org keeps an owner. */
export function canRemoveOrgMember(p: MemberPrincipal, org: OrgRef, github: string): Decision {
  if (!canManageOrg(p, org) && !same(p.github, github)) {
    return deny(`only owners of ${org.name} can remove its members`, 'owners_only');
  }
  if (orgRole(org, github) === undefined)
    return deny(`${github} is not a member of ${org.name}`, 'not_an_org_member');
  return keepsAnOwner(org.members.filter((m) => !same(m.github, github)).map((m) => m.role))
    ? allow
    : deny(`${org.name} needs an owner: make someone else one first`, 'last_owner');
}

/** Its owners may delete an org once no app belongs to it. */
export function canDeleteOrg(p: MemberPrincipal, org: OrgRef): Decision {
  if (!canManageOrg(p, org)) return deny(`only owners of ${org.name} can delete it`, 'owners_only');
  return org.apps.length === 0
    ? allow
    : deny(`move or delete its apps first: ${org.apps.join(', ')}`, 'has_apps');
}

/** Registering an app in an org: its members may. */
export function canCreateAppIn(p: MemberPrincipal, org: Pick<OrgRef, 'name' | 'members'>): Decision {
  return canAccessApp(p, org) ? allow : deny(`${p.github} is not a member of ${org.name}`, 'not_in_org');
}

/**
 * Moving an app from one org to another takes it away from the first org's
 * members, so it needs an owner of that one, who belongs to the other.
 */
export function canMoveApp(
  p: MemberPrincipal,
  from: Pick<OrgRef, 'name' | 'members'>,
  to: Pick<OrgRef, 'name' | 'members'>,
): Decision {
  if (!canManageOrg(p, from)) return deny(`only owners of ${from.name} can move its apps out`, 'owners_only');
  return canAccessApp(p, to) ? allow : deny(`${p.github} is not a member of ${to.name}`, 'not_in_org');
}

/** Is this principal (still) a member? Membership is re-checked on every request. */
export function memberFor(config: PlatformConfig, github: string): MemberPrincipal | null {
  const m = findMember(config, github);
  return m ? { kind: 'member', github: m.github, role: m.role } : null;
}

export function canCreateApp(
  p: MemberPrincipal,
  appsCreatedByMember: number,
  config: PlatformConfig,
): Decision {
  if (p.role !== 'admin' && appsCreatedByMember >= config.limits.appsPerMember) {
    return deny(`limit of ${config.limits.appsPerMember} apps per member reached`);
  }
  return allow;
}

/** What the API might do to an app that the vault refuses (`vaultUnchanged`). */
export type VaultChange = 'deploy' | 'roll back' | 'destroy' | 'delete' | 'move' | 'protect';

/**
 * The vault (`platformNames.vaultApp`) hands every `e2ee` app's users their
 * keys, so its code comes only from the platform's own deploy (foundation),
 * never through the API: nobody who can reach it (an admin, a CI run of its
 * repo) may deploy it, roll it back to an older build, destroy its stage,
 * delete it, move it to another org, or protect it (every app's users must
 * reach it). `apps.create` refuses the name as reserved. Only `Forbidden`,
 * which every endpoint it guards declares.
 */
export function vaultUnchanged(app: string, change: VaultChange): Effect.Effect<void, Forbidden> {
  if (app !== platformNames.vaultApp) return Effect.void;
  return Effect.fail(
    new Forbidden({
      code: 'platform_owned',
      message:
        change === 'protect'
          ? `${app} is the platform's vault, where every e2ee app's users get their keys: it stays open`
          : `${app} is the platform's vault: only the platform's own deploy changes it, so the API can't ${change} it`,
    }),
  );
}

/**
 * The control plane's jobs deploy, roll back and destroy any app's stage, and check nothing: the API
 * did before it sent them. So nobody writes one by hand, whoever manages the control plane's app.
 */
export function ownJobsOnly(app: string): Effect.Effect<void, Forbidden> {
  if (app !== platformNames.controlPlaneApp) return Effect.void;
  return Effect.fail(
    new Forbidden({
      code: 'platform_owned',
      message: `${app}'s jobs act on every app: only the platform sends them`,
    }),
  );
}

/**
 * Adopting a name (`CreateAppRequest.adopt`) takes one that `reservedAppNames`
 * holds or the root zone answers elsewhere, which only admins may: a member
 * could otherwise claim a name that serves something else.
 */
export function canAdoptAppName(p: MemberPrincipal): Decision {
  return p.role === 'admin' ? allow : deny('only platform admins can adopt a name');
}

/**
 * Whether someone may open an app's protected stages: a platform member
 * signed in with GitHub who manages the app (its org's members, admins) or
 * whom its access names, or anyone signed in to the shared user pool with a
 * verified address its access names.
 */
export function canOpenStage(
  who: { readonly member?: MemberPrincipal | undefined; readonly email?: string | undefined },
  app: { readonly access?: Pick<AppAccess, 'members' | 'emails'> | undefined },
  org: Pick<OrgRef, 'members'> | undefined,
): boolean {
  const { member, email } = who;
  const access = app.access ?? OPEN_ACCESS;
  if (member && (canAccessApp(member, org) || access.members.some((m) => same(m, member.github))))
    return true;
  return email !== undefined && emailAllowed(access.emails, email);
}

/** Whether a platform admin is among `org`'s members. */
export function ownedByAdmin(org: Pick<OrgRef, 'members'>, config: PlatformConfig): boolean {
  return org.members.some((m) => findMember(config, m.github)?.role === 'admin');
}

/**
 * `auth.account` only for apps of an org a platform admin belongs to: the
 * pool is shared, so the tokens its sign-ins hold (30-day sessions, native
 * apps', previews') can turn off a user's two-step sign-in, remove their
 * passkeys or delete their account on every app. Only an admin puts an admin
 * in an org (`canSetOrgMember`).
 */
export function canDeclareAccountRoutes(
  app: Pick<AppRef, 'name'>,
  org: Pick<OrgRef, 'name' | 'members'> | undefined,
  config: PlatformConfig,
): Decision {
  return org && ownedByAdmin(org, config)
    ? allow
    : deny(
        `auth.account needs ${app.name} to belong to an org a platform admin is in: its sign-ins hold tokens that can change how a user signs in on every app (org: ${org ? `${org.name}, members ${org.members.map((m) => m.github).join(', ') || 'none'}` : 'none'})`,
      );
}

/**
 * Which CI runs may deploy (or destroy) which stage:
 *  - the token must come from the app's registered repo, owned by a member
 *    or by the GitHub account the app's org links (`OrgRecord.github`);
 *  - `prod` only from `main` (push or workflow_dispatch);
 *  - `pr-N` only from the `pull_request` event for PR N, except that a merged
 *    PR's `closed` run may destroy previews (see below);
 *  - any other stage needs a member token (`plat deploy --stage <name>`).
 */
export function checkCiStageAccess(
  ci: CiPrincipal,
  app: AppRef,
  org: Pick<OrgRef, 'name' | 'github'> | undefined,
  stage: string,
  config: PlatformConfig,
  action: StageAction = 'deploy',
): Decision {
  const stageErr = validateStageName(stage);
  if (stageErr) return deny(stageErr);
  if (!same(ci.repository, app.repo)) {
    return deny(`token is for ${ci.repository}, but ${app.name} deploys from ${app.repo}`);
  }
  const linked = org?.github !== undefined && same(org.github, ci.repositoryOwner);
  if (!linked && !findMember(config, ci.repositoryOwner)) {
    return deny(
      `repository owner ${ci.repositoryOwner} is neither a platform member nor the GitHub account ${app.name}'s org links`,
    );
  }
  if (stage === PROD_STAGE) {
    if (ci.ref !== 'refs/heads/main') return deny(`prod deploys only from refs/heads/main (got ${ci.ref})`);
    if (ci.eventName !== 'push' && ci.eventName !== 'workflow_dispatch') {
      return deny(`prod deploys only from push or workflow_dispatch (got ${ci.eventName})`);
    }
    return allow;
  }
  if (isPreviewStage(stage)) {
    const pr = stage.slice('pr-'.length);
    if (ci.eventName !== 'pull_request') return deny(`${stage} deploys only from pull_request events`);
    if (ci.ref === `refs/pull/${pr}/merge`) return allow;
    // When a PR is merged, its `closed` run gets the base branch as its ref
    // (the merge ref is gone), so the token can't name the PR. Only a merged
    // PR's `closed` event yields a pull_request token with a branch ref, and
    // its workflow is the code already on that branch, so it may tear
    // previews down. It may never deploy one.
    if (action === 'destroy' && ci.ref.startsWith('refs/heads/')) return allow;
    return deny(`${stage} deploys only from refs/pull/${pr}/merge (got ${ci.ref})`);
  }
  return deny(`stage ${stage} can only be deployed with a member token`);
}

/** Member token deploys: any stage of an app the member can access. */
export function checkMemberStageAccess(
  p: MemberPrincipal,
  app: Pick<AppRef, 'name'>,
  org: Pick<OrgRef, 'members'> | undefined,
  stage: string,
): Decision {
  const stageErr = validateStageName(stage);
  if (stageErr) return deny(stageErr);
  return canAccessApp(p, org) ? allow : deny(`${p.github} cannot manage ${app.name}`);
}

export function checkStageAccess(
  p: Principal,
  app: AppRef,
  org: OrgRef | undefined,
  stage: string,
  config: PlatformConfig,
  action: StageAction = 'deploy',
): Decision {
  return p.kind === 'member'
    ? checkMemberStageAccess(p, app, org, stage)
    : checkCiStageAccess(p, app, org, stage, config, action);
}

/** Display name stored as a deployment's actor. */
export function actorOf(p: Principal): string {
  return p.kind === 'member' ? p.github : `ci:${p.repository}${p.actor ? `@${p.actor}` : ''}`;
}
