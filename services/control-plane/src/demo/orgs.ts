/**
 * The demo's platform config, its orgs as it starts, and who it is signed in
 * as. Orgs change in its state table, by the real API's handlers and rules.
 */
import {
  LOG_RETENTION_DAYS,
  type OrgMember,
  type OrgRecord,
  type OrgRole,
  type PlatformConfig,
} from '@ericminassian/platform-core';
import type { MemberPrincipal } from '@ericminassian/platform-core/platform-api';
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
  // Prod of an app with hosts of its own is visited at them.
  hosts: Object.fromEntries(
    APPS.flatMap((a) => (a.hosts ?? []).map((host) => [host, { app: a.record.name }])),
  ),
};

const ADMIN: MemberPrincipal = { kind: 'member', github: 'demo', role: 'admin' };

/** Who the demo is signed in as: its admin, unless a test signs in as someone else (`signInAs`). */
let caller: MemberPrincipal = ADMIN;

export const currentCaller = (): MemberPrincipal => caller;

/** Signed in as the demo's admin again. */
export function resetCaller(): void {
  caller = ADMIN;
}

/** Signs the demo in as another platform member, until `resetCaller`. For the console's tests. */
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
export const initialOrgs = (): Org[] => [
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
