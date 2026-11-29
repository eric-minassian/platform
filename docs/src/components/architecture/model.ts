/**
 * The system map's data: the platform at three zoom levels, as docs/DESIGN.md
 * describes it. You and the platform; the platform's parts; one stage's
 * resources, named by core's `names` for the design's example app. Every part
 * names the repo paths it lives in; scripts/generate/architecture.ts checks
 * each one exists (a gap otherwise) and writes their GitHub links and recent
 * commits to src/generated/architecture.json.
 */
import { PLATFORM_DEFAULTS } from '@ericminassian/platform-core/constants';
import { IAM_APP_PATH, names, platformNames, stageHost } from '@ericminassian/platform-core/naming';
import type { BlockId, ConceptSlug, DesignSlug } from '../site-links.ts';

/** The app and stage level three shows: DESIGN.md's example. */
export const SAMPLE = { app: 'todo', stage: 'prod' } as const;
const { app, stage } = SAMPLE;

export type LevelId = 'world' | 'platform' | 'stage';

/** A grid cell, from 1. */
export interface Cell {
  readonly col: number;
  readonly row: number;
  readonly colSpan?: number;
  readonly rowSpan?: number;
}

export interface MapNode {
  readonly id: string;
  readonly title: string;
  /** The AWS service or package, under the title. */
  readonly sub: string;
  /** What it is, in two or three sentences. `code` spans in backticks. */
  readonly summary: string;
  /** Repo paths (files or directories) it lives in. */
  readonly code: readonly string[];
  readonly concepts: readonly ConceptSlug[];
  readonly blocks: readonly BlockId[];
  readonly design: readonly DesignSlug[];
  readonly reference?: readonly { readonly label: string; readonly href: string }[];
  /** The level selecting it opens. */
  readonly opens?: LevelId;
  /** A stage resource's names, label and value; the tile shows the first. */
  readonly names?: ReadonlyArray<readonly [label: string, value: string]>;
  /** Not part of the platform: drawn with a dashed border. */
  readonly outside?: boolean;
  /** Where it sits on a map level: wide (a container ≥ 36rem) and narrow. */
  readonly at?: { readonly wide: Cell; readonly narrow: Cell };
}

export interface Wire {
  readonly from: string;
  readonly to: string;
  /** A word or two on the line. */
  readonly label?: string;
}

export interface Group {
  readonly title: string;
  readonly nodes: readonly string[];
}

export interface Level {
  readonly id: LevelId;
  /** Its name in the breadcrumb. */
  readonly crumb: string;
  /** The part whose selection opens it; its card is the level's own. */
  readonly parent?: string;
  readonly grid?: {
    readonly wide: readonly [cols: number, rows: number];
    readonly narrow: readonly [cols: number, rows: number];
  };
  readonly nodes: readonly MapNode[];
  readonly wires: readonly Wire[];
  /** Level three: parts in labeled groups instead of a map. */
  readonly groups?: readonly Group[];
}

const at = (wide: Cell, narrow: Cell) => ({ wide, narrow });
const domain = PLATFORM_DEFAULTS.domain;
const base = names.base(app, stage);

// ---------------------------------------------------------------------------
// One: you and the platform.

const WORLD: Level = {
  id: 'world',
  crumb: 'You and the platform',
  grid: { wide: [3, 2], narrow: [2, 3] },
  nodes: [
    {
      id: 'you',
      title: 'You, or an agent',
      sub: 'plat CLI',
      summary:
        'You write the app and its `plat.config.ts`, and drive the platform with `plat`: `init`, `dev`, `test`, `deploy`, `logs`, `metrics` and every view the console has, each with `--json`. Members are GitHub accounts listed in `platform.config.ts`.',
      code: ['packages/cli/src/main.ts', 'platform.config.ts'],
      concepts: ['anatomy', 'access'],
      blocks: [],
      design: ['goals-and-constraints', 'identity'],
      reference: [{ label: 'CLI reference', href: '/reference/cli/' }],
      outside: true,
      at: at({ col: 1, row: 1 }, { col: 1, row: 1 }),
    },
    {
      id: 'repo',
      title: 'App repo',
      sub: 'GitHub',
      summary:
        "The app's code and its `plat.config.ts`: no infrastructure code and no AWS credentials. Its short workflow calls the platform's reusable `app.yml`, so a pull request deploys a preview and main deploys prod.",
      code: ['templates/app/plat.config.ts', 'templates/app/.github/workflows/platform.yml'],
      concepts: ['anatomy', 'deploy'],
      blocks: ['deploys'],
      design: ['app-contract', 'deploy-flow'],
      outside: true,
      at: at({ col: 1, row: 2 }, { col: 2, row: 1 }),
    },
    {
      id: 'platform',
      title: 'The platform',
      sub: 'one AWS account',
      summary:
        'One AWS account: an edge that serves every app, a control plane that provisions with direct AWS API calls, and a set of resources for each stage of each app, all named after `<app>--<stage>`. An idle app costs about nothing.',
      code: ['foundation/src/stack.ts', 'services/control-plane/src', 'packages/engine/src/stage.ts'],
      concepts: ['cost'],
      blocks: [],
      design: ['architecture', 'cost-model'],
      opens: 'platform',
      at: at({ col: 2, row: 1, rowSpan: 2 }, { col: 1, row: 2, colSpan: 2 }),
    },
    {
      id: 'users',
      title: 'Your users',
      sub: 'browsers',
      summary: `Browsers reach \`https://<app>.${domain}\`, and previews at \`<app>--pr-<n>.${domain}\`. One account works across every app with auth, and pages call the app's API, subscribe to its channels and report analytics through \`@ericminassian/platform/client\`.`,
      code: ['packages/sdk/src/client.ts', 'packages/sdk/src/realtime-client.ts'],
      concepts: ['request'],
      blocks: ['web', 'auth'],
      design: ['routing', 'identity'],
      outside: true,
      at: at({ col: 3, row: 1, rowSpan: 2 }, { col: 1, row: 3, colSpan: 2 }),
    },
  ],
  wires: [
    { from: 'you', to: 'repo', label: 'push' },
    { from: 'you', to: 'platform', label: 'plat' },
    { from: 'repo', to: 'platform', label: 'deploy' },
    { from: 'users', to: 'platform', label: 'HTTPS' },
  ],
};

// ---------------------------------------------------------------------------
// Two: the platform's parts.

const PLATFORM: Level = {
  id: 'platform',
  crumb: 'The platform',
  parent: 'platform',
  grid: { wide: [4, 2], narrow: [2, 4] },
  nodes: [
    {
      id: 'actions',
      title: 'GitHub Actions',
      sub: 'reusable app.yml',
      summary:
        "App repos call this repo's reusable `app.yml`, so a pipeline change reaches every app. A pull request deploys a `pr-<n>` preview and comments its URL, main deploys `prod`, and a closed pull request destroys its preview. `plat` signs in with the job's OIDC token, which the API binds to the repo and stage.",
      code: [
        '.github/workflows/app.yml',
        'templates/app/.github/workflows/platform.yml',
        'packages/cli/src/github.ts',
      ],
      concepts: ['deploy'],
      blocks: ['deploys'],
      design: ['deploy-flow', 'isolation-and-security'],
      at: at({ col: 1, row: 1 }, { col: 1, row: 1 }),
    },
    {
      id: 'cli',
      title: 'plat CLI',
      sub: '@ericminassian/plat',
      summary:
        '`plat dev` runs an app against the AWS Emulator with the same engine and the same `decide()` as AWS. `plat deploy` builds, uploads and follows a deployment until the nearest edge serves it, and the rest of the commands read what the console shows.',
      code: [
        'packages/cli/src/main.ts',
        'packages/cli/src/build.ts',
        'packages/cli/src/deploy.ts',
        'packages/cli/src/dev',
      ],
      concepts: ['deploy'],
      blocks: [],
      design: ['local-development', 'deploy-flow'],
      reference: [{ label: 'CLI reference', href: '/reference/cli/' }],
      at: at({ col: 2, row: 1 }, { col: 1, row: 2 }),
    },
    {
      id: 'controlPlane',
      title: 'Control plane',
      sub: 'API · console · deployer',
      summary: `The platform's own app at \`platform.${domain}\`, deployed like any other and the only thing that provisions. Its server is the \`/v1\` API and the console; its worker runs deploys through the engine's idempotent drivers (no CloudFormation, no state file), the telemetry processor, alert rules and the daily jobs.`,
      code: [
        'services/control-plane/src/server.ts',
        'services/control-plane/src/api',
        'services/control-plane/src/deploy.ts',
        'services/control-plane/src/worker.ts',
        'services/control-plane/web/src',
        'packages/engine/src/stage.ts',
        'packages/engine/src/drivers',
      ],
      concepts: ['deploy', 'access'],
      blocks: ['deploys', 'observability'],
      design: ['architecture', 'deploy-flow', 'identity'],
      reference: [{ label: 'HTTP API', href: '/reference/api/' }],
      at: at({ col: 3, row: 1 }, { col: 1, row: 3 }),
    },
    {
      id: 'telemetry',
      title: 'Telemetry',
      sub: 'Logs → processor',
      summary:
        "The SDK writes JSON lines to stdout and Lambda keeps them in the stage's log groups. One account-level subscription filter hands the counted kinds to the control plane's processor, which keeps minute, hour and day rollups and error groups in `platform-telemetry`. Nothing per app in CloudWatch metrics, alarms or dashboards.",
      code: [
        'packages/core/src/telemetry.ts',
        'packages/sdk/src/runtime/telemetry.ts',
        'services/control-plane/src/telemetry/aggregate.ts',
        'services/control-plane/src/telemetry/query.ts',
      ],
      concepts: ['observability'],
      blocks: ['observability'],
      design: ['observability'],
      at: at({ col: 4, row: 1 }, { col: 1, row: 4 }),
    },
    {
      id: 'browsers',
      title: 'Browsers',
      sub: 'pages · client · agent',
      summary:
        "Pages import `@ericminassian/platform/client`: the generated API client, `RealtimeClient`, `track()`, `flag()` and `storageUrl()`. With `analytics`, the platform's agent reports page views, Web Vitals, errors and failed calls. Every request goes to the edge.",
      code: ['packages/sdk/src/client.ts', 'packages/sdk/src/realtime-client.ts', 'packages/sdk/src/agent'],
      concepts: ['request'],
      blocks: ['web', 'analytics'],
      design: ['app-contract', 'browser-analytics'],
      outside: true,
      at: at({ col: 1, row: 2 }, { col: 2, row: 1 }),
    },
    {
      id: 'edge',
      title: 'Edge',
      sub: 'CloudFront · router',
      summary: `One CloudFront distribution serves \`*.${domain}\` with one wildcard certificate. A function looks the host up in a KeyValueStore and runs \`decide()\` on its route record: files from the deployment's prefix in the sites bucket, server routes to the stage's server, the realtime socket to AppSync. A new app or preview is one KeyValueStore entry.`,
      code: [
        'packages/core/src/router/decide.js',
        'packages/core/src/cloudfront-function.ts',
        'packages/engine/src/drivers/kvs.ts',
        'foundation/src/stack.ts',
        'foundation/src/not-found.ts',
      ],
      concepts: ['request'],
      blocks: ['web', 'rate-limits'],
      design: ['routing', 'dns', 'rate-limits'],
      at: at({ col: 2, row: 2 }, { col: 2, row: 2 }),
    },
    {
      id: 'stages',
      title: 'Stages',
      sub: 'prod and previews',
      summary:
        'Each app has `prod`, deployed from main, and a `pr-<n>` preview for every open pull request. A stage is its own server, worker, table, bus, schedules, role and log groups, plus its entries in the shared resources, all named after `<app>--<stage>` and tagged, so the engine finds them again by name.',
      code: ['packages/engine/src/stage.ts', 'packages/core/src/naming.ts'],
      concepts: ['anatomy'],
      blocks: [],
      design: ['naming', 'isolation-and-security'],
      reference: [{ label: 'Resource names', href: '/reference/names/' }],
      opens: 'stage',
      at: at({ col: 3, row: 2 }, { col: 2, row: 3 }),
    },
  ],
  wires: [
    { from: 'actions', to: 'cli' },
    { from: 'cli', to: 'controlPlane', label: 'deploy' },
    { from: 'controlPlane', to: 'stages', label: 'ensure' },
    { from: 'controlPlane', to: 'edge', label: 'route' },
    { from: 'browsers', to: 'edge' },
    { from: 'edge', to: 'stages' },
    { from: 'stages', to: 'telemetry', label: 'logs' },
    { from: 'telemetry', to: 'controlPlane' },
  ],
};

// ---------------------------------------------------------------------------
// Three: one stage's resources.

const logs = (c: 'web' | 'worker' | 'browser') => names.logGroup(app, stage, c);

const STAGE: Level = {
  id: 'stage',
  crumb: `Stage ${base}`,
  parent: 'stages',
  wires: [],
  groups: [
    { title: 'Serves requests', nodes: ['route', 'server'] },
    { title: 'Runs jobs', nodes: ['worker', 'bus', 'dead'] },
    { title: 'Keeps data', nodes: ['table', 'files', 'secrets'] },
    { title: 'Reaches users', nodes: ['client', 'channels', 'email'] },
    { title: 'Runs as, writes to', nodes: ['role', 'logs'] },
  ],
  nodes: [
    {
      id: 'route',
      title: 'Route and files',
      sub: 'KeyValueStore · S3',
      summary:
        "The stage's entry in the router's KeyValueStore: the live deployment, its static prefix, its server and what else the edge serves for it. Each deployment's files sit under a prefix of their own in the shared sites bucket, so a deploy or a rollback is one write of this record.",
      names: [
        ['Route', `${stageHost(app, stage, domain)} in ${platformNames.keyValueStore}`],
        ['Static files', `${names.sitePrefix(app, stage, '<deployment>')}/`],
      ],
      code: [
        'packages/core/src/router.ts',
        'packages/engine/src/drivers/kvs.ts',
        'packages/engine/src/static.ts',
      ],
      concepts: ['request', 'deploy'],
      blocks: ['web'],
      design: ['routing', 'deploy-flow'],
    },
    {
      id: 'server',
      title: 'Server',
      sub: 'Lambda',
      summary:
        "The app's `toFetchHandler(layer)`, bundled with the SDK's `serve`, which adds the `/__platform/*` routes, auth and telemetry. One bundle runs either way: a function invoked per request (previews, and prod at first), or a Web Function whose environments serve many requests, once a daily chooser finds that cheaper for prod.",
      names: [
        ['Request mode', names.requestFunction(app, stage)],
        ['Instance mode', names.webFunction(app, stage)],
        ['Aliases or endpoints', names.webEndpoints().join(', ')],
      ],
      code: [
        'packages/sdk/src/runtime/server.ts',
        'packages/sdk/src/runtime/lambda-http.ts',
        'packages/core/src/web-compute.ts',
        'packages/engine/src/drivers/request-function.ts',
        'packages/engine/src/drivers/web-function.ts',
      ],
      concepts: ['request', 'cost'],
      blocks: ['web'],
      design: ['compute'],
    },
    {
      id: 'worker',
      title: 'Worker',
      sub: 'Lambda',
      summary:
        'One bundle, `defineWorker({ layer, queues, events, crons })`, handles every job; a handler that sets its own memory, timeout or concurrency runs the same bundle in a function of its own. Jobs are pushed, never polled, so the worker costs nothing until one runs.',
      names: [
        ['Function', names.workerFunction(app, stage)],
        ['A handler of its own', names.handlerFunction(app, stage, 'cron', 'listen')],
      ],
      code: [
        'packages/sdk/src/worker.ts',
        'packages/sdk/src/runtime/worker.ts',
        'packages/engine/src/drivers/lambda.ts',
      ],
      concepts: ['jobs'],
      blocks: ['jobs'],
      design: ['jobs'],
    },
    {
      id: 'bus',
      title: 'Bus and schedules',
      sub: 'EventBridge · Scheduler',
      summary:
        "Events published with `Events.publish` go on the stage's bus, and a rule per declared type invokes the handler's function. The schedule group holds the crons and the one-shot schedules that run retries and delayed sends.",
      names: [
        ['Event bus', names.eventBus(app, stage)],
        ['Rule', names.eventRule(app, stage, 'todo.created')],
        ['Schedule group', names.scheduleGroup(app, stage)],
      ],
      code: [
        'packages/engine/src/drivers/events.ts',
        'packages/engine/src/drivers/scheduler.ts',
        'packages/core/src/jobs.ts',
      ],
      concepts: ['jobs'],
      blocks: ['jobs'],
      design: ['jobs'],
    },
    {
      id: 'dead',
      title: 'Dead letters',
      sub: 'SQS',
      summary:
        'Jobs that failed their last attempt, kept 14 days in a queue nothing polls. The SDK, Lambda, Scheduler and EventBridge all write to it; the console and `plat jobs` list, redrive and discard them.',
      names: [['Queue', names.deadLetters(app, stage)]],
      code: [
        'packages/core/src/jobs.ts',
        'packages/sdk/src/runtime/jobs.ts',
        'services/control-plane/src/jobs/queues.ts',
      ],
      concepts: ['jobs'],
      blocks: ['jobs'],
      design: ['jobs'],
    },
    {
      id: 'table',
      title: 'Table',
      sub: 'DynamoDB',
      summary:
        '`Db.collection()` maps every collection onto this one on-demand table: its keys, three pinned index slots and TTL. A new collection needs no deploy.',
      names: [['Table', names.table(app, stage)]],
      code: [
        'packages/sdk/src/db.ts',
        'packages/sdk/src/runtime/db.ts',
        'packages/engine/src/drivers/dynamodb.ts',
      ],
      concepts: ['data'],
      blocks: ['database'],
      design: ['app-contract'],
    },
    {
      id: 'files',
      title: 'File stores',
      sub: 'S3',
      summary:
        "Named stores under the stage's prefix of the shared storage bucket, reached through presigned URLs. A public store sits under `_public/`, the only prefix the edge may read, and is served at `/__platform/storage/<store>/<key>` with no server in the path.",
      names: [
        ['Store', names.storagePrefix(app, stage, 'uploads')],
        ['Public store', names.publicStoragePrefix(app, stage, 'exports')],
      ],
      code: [
        'packages/core/src/storage.ts',
        'packages/sdk/src/runtime/storage.ts',
        'packages/engine/src/drivers/s3.ts',
      ],
      concepts: ['data'],
      blocks: ['storage'],
      design: ['storage'],
    },
    {
      id: 'secrets',
      title: 'Secrets and stage key',
      sub: 'SSM SecureString',
      summary:
        "Secrets set with `plat secrets set`, and the stage key: a random secret the engine creates once, from which the SDK derives the keys that seal database cursors, sign realtime tokens and make the server's origin secret.",
      names: [
        ['Secrets', names.secretsPath(app, stage)],
        ['Stage key', names.stageKeyParameter(app, stage)],
      ],
      code: [
        'packages/engine/src/drivers/ssm.ts',
        'packages/sdk/src/runtime/secrets.ts',
        'services/control-plane/src/secrets.ts',
      ],
      concepts: ['access'],
      blocks: ['secrets'],
      design: ['app-contract', 'isolation-and-security'],
    },
    {
      id: 'client',
      title: 'Auth client',
      sub: 'Cognito',
      summary: `The stage's app client in the one user pool every app shares, so one account works across apps. Managed login is restyled for it on each deploy, and the SDK keeps the session in HttpOnly cookies on the app's own host.`,
      names: [['App client', `${names.userPoolClient(app, stage)} in ${platformNames.userPool}`]],
      code: [
        'packages/core/src/auth.ts',
        'packages/sdk/src/runtime/auth',
        'packages/engine/src/drivers/cognito.ts',
      ],
      concepts: ['access'],
      blocks: ['auth'],
      design: ['identity'],
    },
    {
      id: 'channels',
      title: 'Channels',
      sub: 'AppSync Events',
      summary:
        "The stage's namespace in the platform's one Event API. Browsers subscribe over a WebSocket on the app's own host; only the server and worker publish, as the stage's role.",
      names: [['Namespace', `${names.realtimeNamespace(app, stage)} in ${platformNames.realtimeApi}`]],
      code: [
        'packages/core/src/realtime.ts',
        'packages/sdk/src/runtime/realtime.ts',
        'packages/engine/src/drivers/appsync.ts',
      ],
      concepts: ['request'],
      blocks: ['realtime'],
      design: ['realtime'],
    },
    {
      id: 'email',
      title: 'Email',
      sub: 'SES tenant',
      summary:
        "Mail from the app's own address on the platform's mail domain. The stage is an SES tenant with its own suppression list and reputation, and its role may send only as itself.",
      names: [
        ['Tenant', names.emailTenant(app, stage)],
        ['Sender', `${app}@mail.platform.${domain}`],
      ],
      code: [
        'packages/core/src/email.ts',
        'packages/sdk/src/runtime/email.ts',
        'packages/engine/src/drivers/ses.ts',
      ],
      concepts: [],
      blocks: ['email'],
      design: ['email'],
    },
    {
      id: 'role',
      title: 'Role',
      sub: 'IAM',
      summary: `The server and worker run as it, under the \`${platformNames.boundaryPolicy}\` permissions boundary. It is scoped to this stage's own table, dead-letter queue, bus, stores, secrets, functions, channel namespace and sender, so one stage can't touch another's.`,
      names: [['Role', `${IAM_APP_PATH}${names.role(app, stage)}`]],
      code: ['packages/engine/src/policy.ts', 'packages/engine/src/drivers/iam.ts'],
      concepts: ['access'],
      blocks: [],
      design: ['isolation-and-security'],
    },
    {
      id: 'logs',
      title: 'Log groups',
      sub: 'CloudWatch Logs',
      summary:
        "Where the SDK's JSON lines land: every request, job, error and span from the server and worker, and the analytics ingest's browser lines. The telemetry processor reads them through one subscription for the whole account.",
      names: [
        ['Server', logs('web')],
        ['Worker', logs('worker')],
        ['Browser', logs('browser')],
      ],
      code: ['packages/engine/src/drivers/logs.ts', 'packages/sdk/src/runtime/telemetry.ts'],
      concepts: ['observability'],
      blocks: ['observability'],
      design: ['observability'],
    },
  ],
};

export const LEVELS: readonly Level[] = [WORLD, PLATFORM, STAGE];

export const ALL_NODES: readonly MapNode[] = LEVELS.flatMap((l) => l.nodes);

// ---------------------------------------------------------------------------
// What scripts/generate/architecture.ts writes to src/generated/architecture.json.

export interface ArchitectureData {
  /** The commit the site was built from; every GitHub link points at it. */
  readonly commit: string;
  /** Each map part's code links and recent commits, by id. */
  readonly nodes: Readonly<Record<string, NodeData>>;
  /** Code located at build for the stepped pieces, `<piece>:<step>` (architecture/refs.ts). */
  readonly refs: Readonly<Record<string, readonly CodeLink[]>>;
  /** From platform.config.ts. */
  readonly platform: {
    readonly domain: string;
    readonly zone: string;
    readonly region: string;
    readonly reservedAppNames: readonly string[];
    /** `hosts` beyond `<app>.<domain>`: an alias's app, or a redirect's target. */
    readonly hosts: Readonly<Record<string, { readonly app: string } | { readonly redirect: string }>>;
    /** Days a stage's log groups keep its lines. */
    readonly logRetentionDays: { readonly prod: number; readonly other: number };
    /** Days a stage's browser log group keeps analytics' lines. */
    readonly analyticsRetentionDays: { readonly prod: number; readonly other: number };
  };
}

export interface NodeData {
  readonly code: readonly CodeLink[];
  readonly commits: readonly CommitRow[];
}

export interface CodeLink {
  readonly path: string;
  readonly url: string;
  readonly line?: number;
}

export interface CommitRow {
  readonly date: string;
  readonly hash: string;
  /** Without its conventional-commit prefix (`feat(core): `). */
  readonly subject: string;
  readonly url: string;
}
