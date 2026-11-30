/**
 * The demo API's orgs: who manages which app. Orgs, their members and which
 * org each app is in change in memory, decided by the real API's rules
 * (authz.ts: owners manage an org, an org keeps an owner, only an admin adds
 * an admin, an org with apps can't be deleted, orgs you can't see are not
 * found), so the console's org pages and app moves behave as they will on AWS.
 */
import {
  LOG_RETENTION_DAYS,
  type OrgMember,
  type OrgRecord,
  type OrgRole,
  type PlatformConfig,
} from '@ericminassian/platform-core';
import {
  type ApiError,
  Conflict,
  Forbidden,
  type MemberPrincipal,
  NotFound,
  PlatformApi,
} from '@ericminassian/platform-core/platform-api';
import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import {
  canAccessApp,
  canCreateOrg,
  canDeleteOrg,
  canManageOrg,
  canMoveApp,
  canRemoveOrgMember,
  canSeeOrg,
  canSetOrgMember,
  check,
} from '../authz.ts';
import { APPS, T0 } from './data.ts';

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** `platform.config.ts` as the demo has it: what the rules read (its members) and the admin page shows. */
export const DEMO_PLATFORM: PlatformConfig = {
  domain: 'example.com',
  region: 'us-east-1',
  zone: 'example.com',
  consoleHost: 'console.example.com',
  edgeHost: 'edge.example.com',
  loginHost: 'login.example.com',
  github: { owner: 'example', repo: 'platform', ownerId: 1, repoId: 1 },
  members: [
    { github: 'demo', role: 'admin' },
    { github: 'jo-marsh', role: 'member' },
    { github: 'rin-okada', role: 'member' },
    { github: 'sam-ferris', role: 'member' },
  ],
  reservedAppNames: [],
  previewTtlDays: 7,
  limits: {
    appsPerMember: 20,
    stagesPerApp: 5,
    emailsPerDay: 2000,
    edgeRequestsPerMinute: 600,
    edgeFloorAt: 3000,
  },
  telemetry: { logRetentionDays: LOG_RETENTION_DAYS },
};

const ADMIN: MemberPrincipal = { kind: 'member', github: 'demo', role: 'admin' };

/** Who the demo is signed in as: its admin, unless a test signs in as someone else (`signInAs`). */
let caller: MemberPrincipal = ADMIN;

export const currentCaller = (): MemberPrincipal => caller;

/** Signs the demo in as another platform member, until `resetOrgs`. For the console's tests. */
export function signInAs(github: string): void {
  const member = DEMO_PLATFORM.members.find((m) => m.github === github);
  if (!member) throw new Error(`${github} isn't one of the demo's members`);
  caller = { kind: 'member', ...member };
}

const member = (github: string, role: OrgRole, addedAt: number, addedBy: string): OrgMember => ({
  github,
  role,
  addedAt: iso(addedAt),
  addedBy,
});

type Org = Omit<OrgRecord, 'apps'>;

/**
 * The orgs as the demo starts: the admin's personal org with most apps
 * (where they moved when orgs arrived), one they share with others, and one
 * they're not in (admins see every org).
 */
const initialOrgs = (): Org[] => [
  {
    name: 'demo',
    members: [member('demo', 'owner', T0 - 60 * DAY, 'platform')],
    createdBy: 'platform',
    createdAt: iso(T0 - 60 * DAY),
  },
  {
    name: 'design-lab',
    description: 'Prototypes before they get an app of their own',
    members: [
      member('sam-ferris', 'owner', T0 - 9 * DAY, 'sam-ferris'),
      member('jo-marsh', 'member', T0 - 8 * DAY, 'sam-ferris'),
    ],
    createdBy: 'sam-ferris',
    createdAt: iso(T0 - 9 * DAY),
  },
  {
    name: 'kestrel',
    description: 'Notes, shared with the writing group',
    github: 'example',
    members: [
      member('rin-okada', 'owner', T0 - 40 * DAY, 'rin-okada'),
      member('demo', 'owner', T0 - 40 * DAY, 'rin-okada'),
      member('sam-ferris', 'member', T0 - 21 * DAY, 'rin-okada'),
    ],
    createdBy: 'rin-okada',
    createdAt: iso(T0 - 40 * DAY),
  },
];

const orgs = new Map<string, Org>();
/** Each app's org, by app name. */
const appOrgs = new Map<string, string>();

/** Orgs, their members and the apps' orgs as the demo starts, signed in as its admin again. */
export function resetOrgs(): void {
  orgs.clear();
  for (const o of initialOrgs()) orgs.set(o.name, o);
  appOrgs.clear();
  for (const a of APPS) appOrgs.set(a.record.name, a.record.org);
  caller = ADMIN;
}
resetOrgs();

const recordOf = (org: Org): OrgRecord => ({
  ...org,
  apps: [...appOrgs]
    .filter(([, o]) => o === org.name)
    .map(([app]) => app)
    .toSorted(),
});

/** The org an app is in now. */
export const orgOfApp = (app: string): string => appOrgs.get(app) ?? 'demo';

/** Who manages an app: its org's members (`AppRecord.owners`). */
export const ownersOfApp = (app: string): string[] =>
  orgs.get(orgOfApp(app))?.members.map((m) => m.github) ?? [];

/** Whether the caller sees an app: an admin every one, a member those of their orgs. */
export const canSeeApp = (app: string): boolean => canAccessApp(caller, orgs.get(orgOfApp(app)));

/** An org the caller can see, as its record: one they can't is as good as missing. */
const visible = (name: string): Effect.Effect<OrgRecord, ApiError> => {
  const org = orgs.get(name);
  return org && canSeeOrg(caller, org)
    ? Effect.succeed(recordOf(org))
    : Effect.fail(NotFound.of(`org ${name}`));
};

/**
 * Moves an app to another org (`PATCH /v1/apps/:app {org}`): an owner of its
 * org (or an admin) who belongs to the other one (or is an admin).
 */
export const moveApp = (app: string, to: string): Effect.Effect<void, ApiError> =>
  Effect.gen(function* () {
    const target = yield* visible(to);
    const from = recordOf(orgs.get(orgOfApp(app))!);
    if (from.name === to) return;
    yield* check(canMoveApp(caller, from, target));
    appOrgs.set(app, to);
  });

export const OrgsDemo = HttpApiBuilder.group(PlatformApi, 'orgs', (h) =>
  Effect.succeed(
    h.handleAll({
      members: () => Effect.succeed(DEMO_PLATFORM.members.map(({ github, role }) => ({ github, role }))),
      list: () =>
        Effect.sync(() =>
          [...orgs.values()]
            .filter((o) => canSeeOrg(caller, o))
            .map(recordOf)
            .toSorted((a, b) => a.name.localeCompare(b.name)),
        ),
      create: ({ payload }) =>
        Effect.gen(function* () {
          yield* check(canCreateOrg(caller, payload.name, DEMO_PLATFORM));
          if (orgs.has(payload.name))
            return yield* new Conflict({ code: 'exists', message: `org ${payload.name} already exists` });
          const description = payload.description?.trim();
          const org: Org = {
            name: payload.name,
            ...(description ? { description } : {}),
            members: [member(caller.github, 'owner', Date.now(), caller.github)],
            createdBy: caller.github,
            createdAt: iso(Date.now()),
          };
          orgs.set(org.name, org);
          return recordOf(org);
        }),
      get: ({ params }) => visible(params.org),
      update: ({ params, payload }) =>
        Effect.gen(function* () {
          const org = yield* visible(params.org);
          if (!canManageOrg(caller, org))
            return yield* new Forbidden({
              code: 'owners_only',
              message: `only owners of ${org.name} can change it`,
            });
          const { apps: _apps, description: _description, github: _github, ...rest } = org;
          const description =
            payload.description === undefined ? org.description : payload.description.trim() || undefined;
          const github = payload.github === undefined ? org.github : (payload.github ?? undefined);
          const next: Org = {
            ...rest,
            ...(description ? { description } : {}),
            ...(github ? { github } : {}),
          };
          orgs.set(org.name, next);
          return recordOf(next);
        }),
      remove: ({ params }) =>
        Effect.gen(function* () {
          const org = yield* visible(params.org);
          yield* check(canDeleteOrg(caller, org));
          orgs.delete(org.name);
        }),
      setMember: ({ params, payload }) =>
        Effect.gen(function* () {
          const org = yield* visible(params.org);
          yield* check(canSetOrgMember(caller, org, params.github, payload.role, DEMO_PLATFORM));
          const existing = org.members.find((m) => m.github === params.github);
          const { apps: _apps, ...rest } = org;
          const next: Org = {
            ...rest,
            members: existing
              ? org.members.map((m) => (m === existing ? { ...m, role: payload.role } : m))
              : [...org.members, member(params.github, payload.role, Date.now(), caller.github)],
          };
          orgs.set(org.name, next);
          return recordOf(next);
        }),
      removeMember: ({ params }) =>
        Effect.gen(function* () {
          const org = yield* visible(params.org);
          yield* check(canRemoveOrgMember(caller, org, params.github));
          const { apps: _apps, ...rest } = org;
          orgs.set(org.name, { ...rest, members: org.members.filter((m) => m.github !== params.github) });
        }),
    }),
  ),
);
