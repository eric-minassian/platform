/**
 * Pick who is asking and see what they may do, decided by the platform's own
 * rules run in the browser: the control plane's `authz.ts` for members and CI
 * runs, and the engine's `stageRolePolicy` and `boundaryPolicy` (the IAM
 * documents a stage's role gets) for the stage's own code. App users' rows
 * cite the SDK's token check, which needs Cognito's keys to run.
 */
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@ericminassian/platform-control-plane/ui/select.tsx';
import {
  type AppRecord,
  names,
  type PlatformConfig,
  parseManifest,
  platformNames,
} from '@ericminassian/platform-core';
import { useId, useState } from 'react';
import {
  boundaryPolicy,
  channelNamespaceArn,
  stageRolePolicy,
} from '../../../../packages/engine/src/policy.ts';
import type { PolicyDocument, PolicyStatement } from '../../../../packages/engine/src/util.ts';
import platformConfig from '../../../../platform.config.ts';
import {
  canAccessApp,
  canCreateApp,
  type CiPrincipal,
  checkStageAccess,
  ciPrincipalFromClaims,
  type Decision,
  type MemberPrincipal,
} from '../../../../services/control-plane/src/authz.ts';
import { Control, Controls, Figure, Ticked, Verdict } from './readout.tsx';

// ---------------------------------------------------------------- the example

const APP = 'todo';
const REPO = 'ada/todo';
/** The platform's own config, with example members in place of its real ones. */
const CONFIG: PlatformConfig = {
  ...platformConfig,
  members: [
    { github: 'ada', role: 'member' },
    { github: 'grace', role: 'member' },
    { github: 'linus', role: 'admin' },
  ],
};
const TODO: AppRecord = {
  name: APP,
  repo: REPO,
  owners: ['ada'],
  createdBy: 'ada',
  createdAt: '2026-11-02T17:40:00.000Z',
};

const ci = (claims: Parameters<typeof ciPrincipalFromClaims>[0]) => ciPrincipalFromClaims(claims)!;

type Actor =
  | {
      readonly id: string;
      readonly label: string;
      readonly kind: 'member';
      readonly principal: MemberPrincipal;
    }
  | { readonly id: string; readonly label: string; readonly kind: 'ci'; readonly principal: CiPrincipal }
  | { readonly id: string; readonly label: string; readonly kind: 'user' | 'role' };

const ACTORS: readonly Actor[] = [
  {
    id: 'ada',
    label: 'ada, who owns todo',
    kind: 'member',
    principal: { kind: 'member', github: 'ada', role: 'member' },
  },
  {
    id: 'grace',
    label: "grace, who doesn't",
    kind: 'member',
    principal: { kind: 'member', github: 'grace', role: 'member' },
  },
  {
    id: 'linus',
    label: 'linus, a platform admin',
    kind: 'member',
    principal: { kind: 'member', github: 'linus', role: 'admin' },
  },
  {
    id: 'ci-main',
    label: 'A push to main of ada/todo',
    kind: 'ci',
    principal: ci({ repository: REPO, repository_owner: 'ada', ref: 'refs/heads/main', event_name: 'push' }),
  },
  {
    id: 'ci-pr',
    label: 'Pull request #12 of ada/todo',
    kind: 'ci',
    principal: ci({
      repository: REPO,
      repository_owner: 'ada',
      ref: 'refs/pull/12/merge',
      event_name: 'pull_request',
    }),
  },
  {
    id: 'ci-other',
    label: 'A push to main of grace/todo-copy',
    kind: 'ci',
    principal: ci({
      repository: 'grace/todo-copy',
      repository_owner: 'grace',
      ref: 'refs/heads/main',
      event_name: 'push',
    }),
  },
  { id: 'user', label: 'Someone signed in to todo', kind: 'user' },
  { id: 'role', label: `${names.role(APP, 'pr-12')}'s code`, kind: 'role' },
];

const GROUPS = [
  { label: 'Members', kinds: ['member'] },
  { label: 'CI runs', kinds: ['ci'] },
  { label: 'Everyone else', kinds: ['user', 'role'] },
] as const;

const HOW: Record<Actor['kind'], string> = {
  member:
    'A GitHub account in `members` of platform.config.ts. Signs in to the console with GitHub, or `plat login` swaps the local `gh` token for a platform token.',
  ci: "A GitHub Actions run. It shows the platform the run's OIDC token, so no secret is stored anywhere; the token names the repo, the ref and the event.",
  user: 'Signs in through the one shared user pool, so the same account works on every app. Each stage has its own app client.',
  role: 'What the stage’s server and worker run as: an IAM role under `/platform/apps/`, scoped to that stage, with the platform’s permissions boundary.',
};

// ---------------------------------------------------------------- the checks

interface Check {
  readonly action: string;
  readonly decision: Decision;
  /** The rule that decided, named as in the code. */
  readonly rule: string;
  /** What the request was, in IAM terms. */
  readonly detail?: string;
}

/** A member that can't see the app gets a 404 from the API (`Access.stageApp`), as if it didn't exist. */
const hidden = (d: Decision, p: MemberPrincipal): Decision =>
  !d.ok && !canAccessApp(p, TODO)
    ? { ok: false, reason: `${d.reason}; the API answers 404, as if ${APP} didn't exist` }
    : d;

const MEMBERS_ONLY: Decision = {
  ok: false,
  reason: 'these endpoints take a member’s token, never a CI run’s',
};

function apiChecks(actor: Extract<Actor, { kind: 'member' | 'ci' }>): Check[] {
  const p = actor.principal;
  const stage = (s: string, action: 'deploy' | 'destroy' = 'deploy'): Check => {
    const d = checkStageAccess(p, TODO, s, CONFIG, action);
    return {
      action: `${action === 'deploy' ? 'Deploy' : 'Destroy'} ${s}`,
      decision: p.kind === 'member' ? hidden(d, p) : d,
      rule: '`checkStageAccess`',
    };
  };
  return [
    stage('prod'),
    stage('pr-12'),
    stage('pr-13'),
    stage('staging'),
    stage('pr-12', 'destroy'),
    {
      action: 'Read its logs, metrics and traces',
      decision:
        p.kind === 'member'
          ? canAccessApp(p, TODO)
            ? { ok: true }
            : {
                ok: false,
                reason: `${p.github} doesn't own ${APP}; the API answers 404, as if it didn't exist`,
              }
          : MEMBERS_ONLY,
      rule: p.kind === 'member' ? '`canAccessApp`' : '`Access.member`',
    },
    {
      action: 'Create an app',
      decision: p.kind === 'member' ? canCreateApp(p, 3, CONFIG) : MEMBERS_ONLY,
      rule: p.kind === 'member' ? '`canCreateApp`' : '`Access.member`',
    },
  ];
}

const USER_CHECKS: readonly Check[] = [
  {
    action: 'Sign in to todo, and with the same account to any other app',
    decision: { ok: true },
    rule: 'the shared user pool',
  },
  {
    action: 'Use a session from pr-12 on prod',
    decision: {
      ok: false,
      reason:
        'the SDK accepts only tokens issued to its own stage’s app client (their `aud` and `client_id`), and the session cookie lives on the stage’s own host',
    },
    rule: 'the SDK’s token check',
  },
  {
    action: 'Deploy, or read logs',
    decision: { ok: false, reason: 'the platform API takes tokens from members and CI runs only' },
    rule: 'the API’s authentication',
  },
];

// IAM, evaluated the way the engine's own tests do: an Allow whose action and resource patterns
// match (`*` any run, `?` one character, actions case-insensitive). Statements with conditions are
// left out; none of the checks below needs one.
const ACCOUNT = '123456789012';
const REGION = platformConfig.region;
const REALTIME_API = 'example-api';
const STORAGE = platformNames.storageBucket(ACCOUNT, REGION);
const ROLE_STAGE = 'pr-12';

const ROLE_POLICY = stageRolePolicy({
  app: APP,
  stage: ROLE_STAGE,
  region: REGION,
  accountId: ACCOUNT,
  manifest: parseManifest({
    name: APP,
    db: true,
    queues: { emails: {} },
    storage: { uploads: {} },
    secrets: ['STRIPE_KEY'],
    realtime: { channels: { 'boards/*': {} } },
  }),
  platform: {
    storageBucket: STORAGE,
    telemetryTable: platformNames.telemetryTable,
    realtime: { apiId: REALTIME_API, httpDomain: 'example', realtimeDomain: 'example' },
  },
});
const BOUNDARY = boundaryPolicy({
  region: REGION,
  accountId: ACCOUNT,
  storageBucket: STORAGE,
  realtimeApiId: REALTIME_API,
});

const matches = (pattern: string, value: string, flags = '') =>
  new RegExp(
    `^${pattern
      .replaceAll(/[.+^${}()|[\]\\]/g, String.raw`\$&`)
      .replaceAll('*', '.*')
      .replaceAll('?', '.')}$`,
    flags,
  ).test(value);

const granting = (doc: PolicyDocument, action: string, resource: string): PolicyStatement | undefined =>
  doc.Statement.find(
    (s) =>
      s.Effect === 'Allow' &&
      !s.Condition &&
      [s.Action].flat().some((a) => a !== undefined && matches(a, action, 'i')) &&
      [s.Resource ?? []].flat().some((r) => matches(r, resource)),
  );

const arn = {
  table: (stage: string) => `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/${names.table(APP, stage)}`,
  object: (stage: string, key: string) =>
    `arn:aws:s3:::${STORAGE}/${names.storagePrefix(APP, stage, 'uploads')}${key}`,
  secret: (app: string, stage: string) =>
    `arn:aws:ssm:${REGION}:${ACCOUNT}:parameter${names.secretsPath(app, stage)}STRIPE_KEY`,
  worker: (stage: string) =>
    `arn:aws:lambda:${REGION}:${ACCOUNT}:function:${names.workerFunction(APP, stage)}`,
  logGroup: () => `arn:aws:logs:${REGION}:${ACCOUNT}:log-group:${names.logGroup(APP, ROLE_STAGE, 'web')}`,
  namespace: () =>
    channelNamespaceArn(REGION, ACCOUNT, REALTIME_API, names.realtimeNamespace(APP, ROLE_STAGE)),
};

function iam(action: string, what: string, iamAction: string, resource: string, note?: string): Check {
  const own = granting(ROLE_POLICY, iamAction, resource);
  const bound = granting(BOUNDARY, iamAction, resource);
  const decision: Decision =
    own && bound
      ? { ok: true }
      : {
          ok: false,
          reason: own
            ? `the boundary doesn't allow it`
            : `nothing in the role's policy grants it${bound ? ', though the boundary would' : ''}${note ? `: ${note}` : ''}`,
        };
  return {
    action,
    decision,
    rule:
      own && bound
        ? `its \`${own.Sid}\` statement, inside the boundary’s \`${bound.Sid}\``
        : '`stageRolePolicy` and `boundaryPolicy`',
    detail: `${iamAction} on ${what}`,
  };
}

const ROLE_CHECKS: readonly Check[] = [
  iam('Write to its table', names.table(APP, ROLE_STAGE), 'dynamodb:PutItem', arn.table(ROLE_STAGE)),
  iam('Read prod’s table', names.table(APP, 'prod'), 'dynamodb:GetItem', arn.table('prod')),
  iam(
    'Put a file in its store',
    `${names.storagePrefix(APP, ROLE_STAGE, 'uploads')}photo.png`,
    's3:PutObject',
    arn.object(ROLE_STAGE, 'photo.png'),
  ),
  iam(
    'Read a file in prod’s store',
    `${names.storagePrefix(APP, 'prod', 'uploads')}photo.png`,
    's3:GetObject',
    arn.object('prod', 'photo.png'),
  ),
  iam(
    'Read its secrets',
    names.secretsPath(APP, ROLE_STAGE),
    'ssm:GetParameter',
    arn.secret(APP, ROLE_STAGE),
  ),
  iam(
    'Read another app’s secrets',
    names.secretsPath('atlas', 'prod'),
    'ssm:GetParameter',
    arn.secret('atlas', 'prod'),
  ),
  iam(
    'Invoke its worker',
    names.workerFunction(APP, ROLE_STAGE),
    'lambda:InvokeFunction',
    arn.worker(ROLE_STAGE),
  ),
  iam('Invoke prod’s worker', names.workerFunction(APP, 'prod'), 'lambda:InvokeFunction', arn.worker('prod')),
  iam(
    'Publish to its realtime channels',
    names.realtimeNamespace(APP, ROLE_STAGE),
    'appsync:EventPublish',
    arn.namespace(),
  ),
  iam(
    'Create its log groups',
    names.logGroup(APP, ROLE_STAGE, 'web'),
    'logs:CreateLogGroup',
    arn.logGroup(),
    'the engine creates them, so logs still in flight when a stage is destroyed can’t bring them back',
  ),
];

function checksFor(actor: Actor): readonly Check[] {
  if (actor.kind === 'member' || actor.kind === 'ci') return apiChecks(actor);
  return actor.kind === 'user' ? USER_CHECKS : ROLE_CHECKS;
}

// ---------------------------------------------------------------- the figure

export default function AccessCheck() {
  const id = useId();
  const [actorId, setActorId] = useState('ci-pr');
  const actor = ACTORS.find((a) => a.id === actorId)!;
  const checks = checksFor(actor);
  const allowed = checks.filter((c) => c.decision.ok).length;

  return (
    <Figure label="What each kind of caller may do">
      <Controls>
        <Control label="Who is asking" labelId={`${id}-who`} className="w-full sm:w-80">
          <Select
            items={ACTORS.map((a) => ({ value: a.id, label: a.label }))}
            value={actorId}
            onValueChange={(v) => v && setActorId(v)}
          >
            <SelectTrigger aria-labelledby={`${id}-who`} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {GROUPS.map((g) => (
                <SelectGroup key={g.label}>
                  <SelectGroupLabel>{g.label}</SelectGroupLabel>
                  {ACTORS.filter((a) => (g.kinds as readonly string[]).includes(a.kind)).map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              ))}
            </SelectContent>
          </Select>
        </Control>
      </Controls>
      <p className="border-b px-4 py-3 text-[13px] text-pretty text-muted-foreground">
        <Ticked text={HOW[actor.kind]} />
      </p>
      <p className="sr-only" aria-live="polite">
        {actor.label}: {allowed} of {checks.length} allowed.
      </p>
      <ul className="divide-y">
        {checks.map((c) => (
          <li key={c.action} className="grid grid-cols-[4.75rem_minmax(0,1fr)] gap-x-3 px-4 py-2.5">
            <Verdict ok={c.decision.ok} className="mt-px" />
            <div className="min-w-0">
              <p className="font-medium">{c.action}</p>
              {c.detail && (
                <p className="mt-0.5 font-mono text-[12px] text-muted-foreground [overflow-wrap:anywhere]">
                  {c.detail}
                </p>
              )}
              {!c.decision.ok && (
                <p className="mt-0.5 text-[13px] text-pretty text-muted-foreground">
                  <Ticked text={`${c.decision.reason}.`} />
                </p>
              )}
              <p className="mt-0.5 text-xs text-subtle">
                Decided by <Ticked text={c.rule} />
              </p>
            </div>
          </li>
        ))}
      </ul>
    </Figure>
  );
}
