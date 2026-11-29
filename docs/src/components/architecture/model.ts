/**
 * The architecture map's data: the platform's parts, how they connect, and
 * six flows through them, as docs/DESIGN.md describes them. Every part names
 * the repo paths it lives in; scripts/generate/architecture.ts checks each
 * one exists (a gap otherwise) and writes their GitHub links and recent
 * commits to src/generated/architecture.json.
 *
 * Positions are hand-placed (centers, in px): straight edges run between
 * parts without crossing another, and the three that drop into telemetry run
 * down the lanes left between auth, data and email.
 */
import type { BlockId, DesignSlug } from '../site-links.ts';

export const NODE_IDS = [
  'browser',
  'router',
  'static',
  'realtime',
  'ingest',
  'server',
  'worker',
  'auth',
  'data',
  'email',
  'telemetry',
  'github',
  'cli',
  'controlPlane',
  'engine',
] as const;
export type NodeId = (typeof NODE_IDS)[number];

export interface ArchNode {
  readonly id: NodeId;
  readonly title: string;
  /** The AWS service or package, under the title. */
  readonly sub: string;
  readonly x: number;
  readonly y: number;
  /** Wider than the rest: edges from above drop straight into it. */
  readonly width?: number;
  /** What it is, in two or three sentences. `code` spans in backticks. */
  readonly summary: string;
  /** Repo paths (files or directories) the part lives in. */
  readonly code: readonly string[];
  /** `plat.config.ts` fields that shape it. */
  readonly config: readonly string[];
  /** `platform.config.ts` fields that shape it. */
  readonly platformConfig?: readonly string[];
  readonly blocks: readonly BlockId[];
  readonly design: readonly DesignSlug[];
  /** Reference pages beyond the building blocks. */
  readonly reference?: readonly { readonly label: string; readonly href: string }[];
}

export const NODE_WIDTH = 160;
export const NODE_HEIGHT = 52;

const COL = 200;
const ROW = 104;

export const NODES: readonly ArchNode[] = [
  {
    id: 'browser',
    title: 'Browser',
    sub: 'pages · client · agent',
    x: 2 * COL,
    y: 0,
    summary:
      "Pages on `<app>.ericminassian.com`, and `<app>--<stage>.ericminassian.com` for previews. App code in the browser imports `@ericminassian/platform/client`: the generated `HttpApi` client, `RealtimeClient`, `track()`, `flag()` and `storageUrl()`. With `analytics`, the platform's agent reports page views, Web Vitals, errors and failed calls.",
    code: ['packages/sdk/src/client.ts', 'packages/sdk/src/realtime-client.ts', 'packages/sdk/src/agent'],
    config: ['analytics', 'realtime'],
    blocks: ['web', 'analytics'],
    design: ['app-contract', 'browser-analytics'],
  },
  {
    id: 'router',
    title: 'Edge router',
    sub: 'CloudFront · KVS · function',
    x: 2 * COL,
    y: ROW,
    summary:
      'One CloudFront distribution serves every app on `*.ericminassian.com` with one wildcard certificate. A viewer-request function looks the host up in a KeyValueStore and runs `decide()` on its route record, the same file `plat dev` runs, to send the request to static files, the server, AppSync, a public store or the analytics ingest. A new app or preview is one KeyValueStore entry; a rollback points it back.',
    code: [
      'packages/core/src/router/decide.js',
      'packages/core/src/cloudfront-function.ts',
      'packages/core/src/router.ts',
      'packages/engine/src/drivers/kvs.ts',
      'packages/cli/src/dev/router.ts',
      'foundation/src/stack.ts',
    ],
    config: ['web.serverRoutes', 'web.spa'],
    platformConfig: ['hosts', 'limits'],
    blocks: ['web', 'rate-limits'],
    design: ['routing', 'dns', 'rate-limits'],
  },
  {
    id: 'static',
    title: 'Static files',
    sub: 'S3 sites bucket',
    x: COL,
    y: ROW,
    summary:
      "Each deployment's static build is unpacked under its own prefix in the shared sites bucket, `<app>/<stage>/<deployment>/`, which only the router distribution reads. Earlier prefixes stay while a route may still point at them, so edges on the previous route keep serving and a rollback is a route write. A file the build doesn't have gets the build's `404.html` from the not-found origin.",
    code: [
      'packages/engine/src/drivers/s3.ts',
      'packages/engine/src/static.ts',
      'foundation/src/not-found.ts',
    ],
    config: ['web.static', 'web.build', 'web.spa'],
    blocks: ['web'],
    design: ['routing', 'deploy-flow'],
  },
  {
    id: 'realtime',
    title: 'Realtime',
    sub: 'AppSync Events',
    x: 3 * COL,
    y: ROW,
    summary:
      "One AppSync Event API for the platform, with a channel namespace for each stage that declares `realtime`. Browsers subscribe over a WebSocket on the app's own host, which the router passes through; only the server and worker publish, as the stage's role. `signed-in` namespaces accept the SDK's 15-minute tokens through the platform's Lambda authorizer.",
    code: [
      'packages/core/src/realtime.ts',
      'packages/sdk/src/runtime/realtime.ts',
      'packages/sdk/src/realtime-client.ts',
      'packages/engine/src/drivers/appsync.ts',
      'foundation/src/realtime-authorizer.ts',
    ],
    config: ['realtime'],
    blocks: ['realtime'],
    design: ['realtime'],
  },
  {
    id: 'ingest',
    title: 'Analytics ingest',
    sub: 'platform-analytics',
    x: COL,
    y: 2 * ROW,
    summary:
      "One request-mode function for every app, reached only through the router with its secret, so static sites need no server and beacons never wake an app's. It drops bots, counts visitors without cookies, keeps sessions, answers the first view with the page's flags, maps browser stacks with the deployment's source maps and writes lines to the stage's `browser` log group.",
    code: [
      'packages/engine/src/analytics/ingest.ts',
      'packages/core/src/analytics.ts',
      'foundation/src/analytics.ts',
    ],
    config: ['analytics', 'flags'],
    blocks: ['analytics', 'flags'],
    design: ['browser-analytics', 'flags'],
  },
  {
    id: 'server',
    title: 'Server',
    sub: 'Lambda · Web Function',
    x: 2 * COL,
    y: 2 * ROW,
    summary:
      "The app's `toFetchHandler(layer)`, bundled with the SDK's `serve`, which adds the `/__platform/*` routes, auth and telemetry around it. One bundle runs in either compute mode: `request`, a Lambda function invoked per request and billed by the millisecond, or `instance`, a Web Function whose environments serve many requests at once. Previews run request mode; a daily chooser moves a busy prod stage when the other mode costs less.",
    code: [
      'packages/sdk/src/runtime/server.ts',
      'packages/sdk/src/runtime/lambda-http.ts',
      'packages/core/src/web-compute.ts',
      'packages/engine/src/drivers/web-function.ts',
      'packages/engine/src/drivers/request-function.ts',
      'services/control-plane/src/jobs/compute.ts',
    ],
    config: ['web.server', 'web.compute', 'web.memoryMb', 'web.concurrency', 'web.timeoutSeconds', 'env'],
    blocks: ['web', 'secrets'],
    design: ['compute', 'app-contract'],
  },
  {
    id: 'worker',
    title: 'Worker',
    sub: 'queues · events · crons',
    x: 3 * COL,
    y: 2 * ROW,
    summary:
      "One bundle per stage, `defineWorker({ layer, queues, events, crons })`, handles every job; a handler that sets its own memory, timeout or concurrency runs the same bundle in a function of its own. Jobs are pushed, never polled: a queue send is an async invoke, events arrive from the stage's EventBridge bus and crons from its Scheduler group. The SDK retries a failed run with one-shot schedules and dead-letters the last.",
    code: [
      'packages/sdk/src/worker.ts',
      'packages/sdk/src/runtime/worker.ts',
      'packages/sdk/src/runtime/jobs.ts',
      'packages/core/src/jobs.ts',
      'packages/engine/src/drivers/lambda.ts',
      'packages/engine/src/drivers/scheduler.ts',
      'packages/engine/src/drivers/events.ts',
    ],
    config: ['worker', 'queues', 'events', 'crons'],
    blocks: ['jobs'],
    design: ['jobs'],
  },
  {
    id: 'auth',
    title: 'Auth',
    sub: 'Cognito user pool',
    x: 1.5 * COL,
    y: 3 * ROW,
    summary:
      "One Cognito user pool for every app's users, with managed login at `login.platform.ericminassian.com`, so one account works across apps. Each stage gets its own app client, restyled on every deploy. The SDK serves `/__platform/auth/{login,callback,logout,me}` with PKCE and keeps the session in HttpOnly cookies on the app's own host.",
    code: [
      'packages/core/src/auth.ts',
      'packages/sdk/src/runtime/auth',
      'packages/engine/src/drivers/cognito.ts',
      'packages/engine/src/login-branding.ts',
    ],
    config: ['auth'],
    blocks: ['auth'],
    design: ['identity'],
  },
  {
    id: 'data',
    title: 'Data',
    sub: 'DynamoDB table · storage',
    x: 2.5 * COL,
    y: 3 * ROW,
    summary:
      "One DynamoDB table per stage holds every collection: `Db.collection()` maps documents onto its keys, three pinned index slots and TTL, so a new collection needs no deploy. Files live in named stores under the stage's prefix of one shared bucket; a public store is served by the edge at `/__platform/storage/<store>/<key>`, with no server in the path.",
    code: [
      'packages/sdk/src/db.ts',
      'packages/sdk/src/runtime/db.ts',
      'packages/sdk/src/runtime/storage.ts',
      'packages/core/src/storage.ts',
      'packages/engine/src/drivers/dynamodb.ts',
    ],
    config: ['db', 'storage'],
    blocks: ['database', 'storage', 'rate-limits'],
    design: ['app-contract', 'storage', 'rate-limits'],
  },
  {
    id: 'email',
    title: 'Email',
    sub: 'SES · a tenant per stage',
    x: 3.5 * COL,
    y: 3 * ROW,
    summary:
      'Transactional mail through SES, from `<app>@mail.platform.ericminassian.com` (`<app>--<stage>@…` on previews). Each stage is an SES tenant with its own suppression list, metrics and reputation pause, and its role can send only as itself. The SDK counts recipients against `email.dailyLimit` with one conditional write per send.',
    code: [
      'packages/core/src/email.ts',
      'packages/sdk/src/runtime/email.ts',
      'packages/engine/src/drivers/ses.ts',
      'services/control-plane/src/email.ts',
    ],
    config: ['email'],
    platformConfig: ['limits'],
    blocks: ['email'],
    design: ['email'],
  },
  {
    id: 'telemetry',
    title: 'Telemetry',
    sub: 'CloudWatch Logs → processor',
    x: 2.25 * COL,
    y: 4 * ROW,
    width: 660,
    summary:
      "The SDK writes compact JSON lines to stdout, and Lambda keeps them in the stage's log groups. One account-level subscription filter hands the counted kinds to the processor in the control plane's worker, which writes minute, hour and day rollups and error groups to `platform-telemetry`. Nothing per app in CloudWatch metrics, alarms or dashboards.",
    code: [
      'packages/core/src/telemetry.ts',
      'packages/sdk/src/runtime/telemetry.ts',
      'packages/engine/src/drivers/logs.ts',
      'services/control-plane/src/telemetry/aggregate.ts',
      'services/control-plane/src/telemetry/write.ts',
      'services/control-plane/src/telemetry/query.ts',
    ],
    config: [],
    platformConfig: ['telemetry'],
    blocks: ['observability'],
    design: ['observability'],
  },
  {
    id: 'github',
    title: 'GitHub Actions',
    sub: 'reusable app.yml',
    x: 0,
    y: 0,
    summary:
      "App repos hold no AWS credentials: their workflow calls this repo's reusable `app.yml`, so a pipeline change reaches every app. A pull request deploys a `pr-<n>` preview and comments its URL, main deploys `prod`, and a closed pull request destroys its preview. `plat` signs in with the job's OIDC token, which the API binds to the repo and stage.",
    code: [
      '.github/workflows/app.yml',
      'templates/app/.github/workflows/platform.yml',
      'packages/cli/src/github.ts',
    ],
    config: [],
    blocks: [],
    design: ['deploy-flow', 'isolation-and-security'],
  },
  {
    id: 'cli',
    title: 'plat CLI',
    sub: '@ericminassian/plat',
    x: 0,
    y: ROW,
    summary:
      'The interface for agents and people: `plat init`, `dev`, `test`, `build`, `deploy`, and every view the console has, each with `--json`. `plat dev` runs an app against the AWS Emulator with the same engine and the same `decide()` as AWS; `plat deploy` builds, uploads and follows a deployment until the nearest edge serves it.',
    code: [
      'packages/cli/src/main.ts',
      'packages/cli/src/build.ts',
      'packages/cli/src/deploy.ts',
      'packages/cli/src/api.ts',
      'packages/cli/src/dev',
    ],
    config: [],
    blocks: [],
    design: ['local-development', 'deploy-flow'],
    reference: [{ label: 'CLI reference', href: '/reference/cli/' }],
  },
  {
    id: 'controlPlane',
    title: 'Control plane',
    sub: 'API · console · deployer',
    x: 0,
    y: 3 * ROW,
    summary:
      "The platform's own app at `platform.ericminassian.com`, deployed like any other and the only thing that provisions. Its server is the `/v1` API and the console; its worker runs deploys and destroys (on the `stages` queue), the telemetry processor, alert rules, the uptime pinger, the compute chooser, cost and the preview reaper.",
    code: [
      'services/control-plane/src/server.ts',
      'services/control-plane/src/api',
      'services/control-plane/src/deploy.ts',
      'services/control-plane/src/worker.ts',
      'services/control-plane/web/src',
      'services/control-plane/plat.config.ts',
    ],
    config: [],
    platformConfig: ['members', 'limits', 'previewTtlDays'],
    blocks: ['observability'],
    design: ['architecture', 'deploy-flow', 'identity'],
    reference: [{ label: 'HTTP API', href: '/reference/api/' }],
  },
  {
    id: 'engine',
    title: 'Engine',
    sub: 'ensure drivers',
    x: 0,
    y: 4 * ROW,
    summary:
      'Idempotent "ensure" drivers over the AWS SDK that deploy, roll back and destroy a stage with direct API calls, no CloudFormation. Every resource is named from `<app>--<stage>` and tagged, so the engine rediscovers what it owns from names, with no state file. The same engine provisions the AWS Emulator under `plat dev`.',
    code: [
      'packages/engine/src/stage.ts',
      'packages/engine/src/drivers',
      'packages/engine/src/policy.ts',
      'packages/core/src/naming.ts',
    ],
    config: [],
    blocks: [],
    design: ['naming', 'deploy-flow', 'isolation-and-security'],
  },
];

/** Undirected: a flow step says which way it goes. */
export const EDGES: ReadonlyArray<readonly [NodeId, NodeId]> = [
  ['browser', 'router'],
  ['router', 'static'],
  ['router', 'realtime'],
  ['router', 'ingest'],
  ['router', 'server'],
  ['server', 'realtime'],
  ['server', 'worker'],
  ['worker', 'realtime'],
  ['server', 'auth'],
  ['server', 'data'],
  ['worker', 'data'],
  ['worker', 'email'],
  ['ingest', 'telemetry'],
  ['server', 'telemetry'],
  ['worker', 'telemetry'],
  ['telemetry', 'controlPlane'],
  ['github', 'cli'],
  ['cli', 'controlPlane'],
  ['controlPlane', 'engine'],
];

export const edgeId = (a: NodeId, b: NodeId) => [a, b].toSorted().join('~');

export interface FlowStep {
  readonly text: string;
  /** The parts this step involves. */
  readonly nodes: readonly NodeId[];
  /** Edges it runs along, each from → to. */
  readonly edges: ReadonlyArray<readonly [NodeId, NodeId]>;
}

export interface Flow {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly steps: readonly FlowStep[];
}

export const FLOWS: readonly Flow[] = [
  {
    id: 'page-view',
    title: 'Page view',
    summary: 'A browser loads `https://todo.ericminassian.com/`, an app with a static build and `analytics`.',
    steps: [
      {
        text: 'The browser reaches the one CloudFront distribution for every app. The router function looks up `todo.ericminassian.com` in the KeyValueStore and runs `decide()` on the route record it finds.',
        nodes: ['browser', 'router'],
        edges: [['browser', 'router']],
      },
      {
        text: "`/` isn't a server route and names no file, so with `spa` the router rewrites it to `/todo/prod/<deployment>/index.html` in the sites bucket. Keys carry the deployment id: hashed assets are cached for good, and `index.html` revalidates.",
        nodes: ['router', 'static'],
        edges: [['router', 'static']],
      },
      {
        text: "The page comes back through the edge with the analytics agent's tag, which the deploy added to every HTML file. A file the build doesn't have would get its `404.html` from the not-found origin instead.",
        nodes: ['static', 'router', 'browser'],
        edges: [
          ['static', 'router'],
          ['router', 'browser'],
        ],
      },
      {
        text: "The agent posts a view beacon to `/__platform/page`. The router passes it to the shared ingest's function URL with the ingest's secret, and the app and stage from the route record, never from the browser.",
        nodes: ['browser', 'router', 'ingest'],
        edges: [
          ['browser', 'router'],
          ['router', 'ingest'],
        ],
      },
      {
        text: "The ingest drops bots, hashes the visitor with the day's salt, continues or starts the session, answers with the page's flags, and writes the view to the stage's `browser` log group.",
        nodes: ['ingest', 'telemetry'],
        edges: [['ingest', 'telemetry']],
      },
      {
        text: "The router's access log counts the same view for the stage, by status and content type, up to an hour later: what the public directory and the console's edge series read, agent or not.",
        nodes: ['router', 'telemetry'],
        edges: [],
      },
    ],
  },
  {
    id: 'api-request',
    title: 'API request',
    summary: 'A signed-in browser calls `POST /api/todos` on an app with a server.',
    steps: [
      {
        text: "`/api/` is one of the route's server routes (`web.serverRoutes`), so `decide()` answers `server`.",
        nodes: ['browser', 'router'],
        edges: [['browser', 'router']],
      },
      {
        text: "In request mode the router sends the request to the stage's function URL with the origin secret in `x-platform-origin`; in instance mode, to a Web Function endpoint, signed with OAC. A copy of that header from the browser is deleted first.",
        nodes: ['router', 'server'],
        edges: [['router', 'server']],
      },
      {
        text: "The SDK's wrapper refuses a request without the origin secret before any app code runs, then reads the session from its HttpOnly cookie: a Cognito token it verifies against the user pool's keys, refreshed when it expires.",
        nodes: ['server', 'auth'],
        edges: [['server', 'auth']],
      },
      {
        text: "The `HttpApi` handler writes the todo through `Db`, which maps collections onto the stage's one DynamoDB table; `db.transact` writes several all or none.",
        nodes: ['server', 'data'],
        edges: [['server', 'data']],
      },
      {
        text: 'The wrapper writes one `req` line: route pattern, status, latency, country and cold start, with the trace. Its spans are written only if the request failed, took a second or more, or its trace is one in 20.',
        nodes: ['server', 'telemetry'],
        edges: [['server', 'telemetry']],
      },
      {
        text: "The response streams back through the edge, which caches it only as its headers say, keyed by the rewritten URI and the app's host.",
        nodes: ['server', 'router', 'browser'],
        edges: [
          ['server', 'router'],
          ['router', 'browser'],
        ],
      },
    ],
  },
  {
    id: 'realtime',
    title: 'Realtime',
    summary: 'A browser subscribes to `boards/b1` on a `signed-in` stage, and the server publishes to it.',
    steps: [
      {
        text: "`RealtimeClient` asks `GET /__platform/realtime`. The router answers it from the route store: AppSync's host, the stage's namespace and who may subscribe.",
        nodes: ['browser', 'router'],
        edges: [['browser', 'router']],
      },
      {
        text: 'On a `signed-in` stage it fetches a subscribe token from `/__platform/realtime/token`: the SDK signs `pt1.<claims>.<HMAC>` with app, stage, user and a 15-minute expiry, keyed from the stage key.',
        nodes: ['browser', 'router', 'server'],
        edges: [
          ['browser', 'router'],
          ['router', 'server'],
        ],
      },
      {
        text: "It opens a WebSocket on the app's own host. The router knows the handshake by `Sec-WebSocket-Key` and passes it to AppSync's realtime endpoint: no DNS, certificate or CORS of its own.",
        nodes: ['browser', 'router', 'realtime'],
        edges: [
          ['browser', 'router'],
          ['router', 'realtime'],
        ],
      },
      {
        text: "AppSync asks the platform's Lambda authorizer, which checks the token with the stage key and keeps `user/<id>/…` channels to that user.",
        nodes: ['realtime'],
        edges: [],
      },
      {
        text: "The server, or the worker, calls `Realtime.publish()`: a SigV4 POST to AppSync's `/event` as the stage's role, which may publish only to its own namespace. Browsers never publish.",
        nodes: ['server', 'worker', 'realtime'],
        edges: [
          ['server', 'realtime'],
          ['worker', 'realtime'],
        ],
      },
      {
        text: "AppSync fans the event out to every subscriber's socket. Events aren't stored: a browser that reconnects reads again what it shows.",
        nodes: ['realtime', 'router', 'browser'],
        edges: [
          ['realtime', 'router'],
          ['router', 'browser'],
        ],
      },
    ],
  },
  {
    id: 'job',
    title: 'Job',
    summary: 'The server queues an email; the worker sends it, retrying on failure.',
    steps: [
      {
        text: "`Queues.send('emails', body)` is an async `lambda:Invoke` on the function the queue's handler runs in. A delayed send is a one-shot Scheduler schedule instead, and events and crons arrive from the stage's bus and schedule group.",
        nodes: ['server', 'worker'],
        edges: [['server', 'worker']],
      },
      {
        text: "The worker's wrapper turns the invocation into the platform's one job payload and runs the handler on the app's layer, with the body type `queue<EmailJob>()` declared.",
        nodes: ['worker'],
        edges: [],
      },
      {
        text: "The handler calls `Email.send`. The SDK counts the recipients against the stage's daily limit with one conditional write, then sends through SES as the stage's tenant, from `todo@mail.platform.ericminassian.com`.",
        nodes: ['worker', 'email'],
        edges: [['worker', 'email']],
      },
      {
        text: "If the handler fails with attempts left, the wrapper schedules the next run 1, 2, 4 … minutes later (at most an hour) and the invocation succeeds, so Lambda doesn't retry it as well. Lambda's own retries are left for crashes and timeouts.",
        nodes: ['worker'],
        edges: [],
      },
      {
        text: "The last failure goes to the stage's dead-letter queue, which nothing polls. The console's Jobs page lists it, with redrive and discard.",
        nodes: ['worker'],
        edges: [],
      },
      {
        text: 'Every run writes a `job` line, so the console, `plat metrics` and alert rules see runs, failures and durations.',
        nodes: ['worker', 'telemetry'],
        edges: [['worker', 'telemetry']],
      },
    ],
  },
  {
    id: 'deploy',
    title: 'Deploy',
    summary: 'A push to main deploys `prod`.',
    steps: [
      {
        text: "The app's workflow calls the platform's reusable `app.yml`, which runs the checks and then `plat deploy`. The stage comes from the event: `pr-<n>` for a pull request, `prod` for main.",
        nodes: ['github', 'cli'],
        edges: [['github', 'cli']],
      },
      {
        text: "`plat deploy` builds the bundles and the manifest, then creates a deployment with the job's GitHub OIDC token. The API checks the token's repo and ref against the app, validates the manifest and answers with presigned uploads.",
        nodes: ['cli', 'controlPlane'],
        edges: [['cli', 'controlPlane']],
      },
      {
        text: 'The CLI uploads the artifacts straight to S3 through those forms and starts the deployment, which queues a `deploy` job.',
        nodes: ['cli', 'controlPlane'],
        edges: [['cli', 'controlPlane']],
      },
      {
        text: "The deployer, on the control plane's `stages` queue, picks the server's compute mode, writes the stage's flags for the old and the new code, and runs the engine's `deployStage`.",
        nodes: ['controlPlane', 'engine'],
        edges: [['controlPlane', 'engine']],
      },
      {
        text: "Idempotent ensure drivers bring the stage in line with its manifest: log groups, table, dead-letter queue, bus, role, Cognito client, channel namespace and SES tenant, then the worker's functions and their triggers.",
        nodes: ['engine', 'auth', 'data', 'email', 'realtime', 'worker'],
        edges: [],
      },
      {
        text: "Static files go under a new prefix, and the server build onto the endpoint or alias the live route doesn't use, so the deployment that's live keeps serving.",
        nodes: ['engine', 'static', 'server'],
        edges: [],
      },
      {
        text: 'One KeyValueStore write points the host at the new files and server together. A failure before it leaves the live deployment untouched.',
        nodes: ['engine', 'router'],
        edges: [],
      },
      {
        text: '`/__platform/health` reports which deployment answers. The deployer waits until the edge serves the new one, then `plat deploy` waits for the edge nearest the runner, and CI comments the URL.',
        nodes: ['router', 'controlPlane', 'cli'],
        edges: [['controlPlane', 'cli']],
      },
    ],
  },
  {
    id: 'telemetry',
    title: 'Telemetry',
    summary: "How a request's lines reach the console and `plat`.",
    steps: [
      {
        text: "The SDK writes JSON lines to stdout (`req`, `err`, `job`, `span`, `log`, `metric`, `limit` and `env`), each with its trace, and Lambda keeps them in the stage's log groups.",
        nodes: ['server', 'worker', 'telemetry'],
        edges: [
          ['server', 'telemetry'],
          ['worker', 'telemetry'],
        ],
      },
      {
        text: "The analytics ingest writes browser lines to the stage's `browser` group the same way; the router's access log goes to `/platform/edge`.",
        nodes: ['ingest', 'telemetry'],
        edges: [['ingest', 'telemetry']],
      },
      {
        text: 'One account-level subscription filter forwards `req`, `err`, `job`, `metric`, `limit` and `env` lines to the processor. `span` and `log` lines stay in CloudWatch Logs for log search and traces.',
        nodes: ['telemetry'],
        edges: [],
      },
      {
        text: 'The processor adds them into minute, hour and day rollups in `platform-telemetry` (fixed-bucket latency histograms, so `ADD` works) and Sentry-style error groups; a new group alerts and can open a GitHub issue.',
        nodes: ['telemetry'],
        edges: [],
      },
      {
        text: "The API reads series from the rollups, and logs and traces from Logs Insights over the stage's own log groups only. Alert rules are evaluated from the rollups every minute.",
        nodes: ['telemetry', 'controlPlane'],
        edges: [['telemetry', 'controlPlane']],
      },
      {
        text: 'The console and `plat logs|metrics|errors|traces --json` read the same API, so an agent sees what a person does.',
        nodes: ['controlPlane', 'cli'],
        edges: [['controlPlane', 'cli']],
      },
    ],
  },
];

/** What scripts/generate/architecture.ts writes to src/generated/architecture.json. */
export interface ArchitectureData {
  /** The commit the site was built from; every GitHub link points at it. */
  readonly commit: string;
  readonly nodes: Readonly<Record<NodeId, NodeData>>;
  /** DeployLifecycle's code references, by step id, in order. */
  readonly lifecycle: Readonly<Record<string, readonly CodeLink[]>>;
  /** From platform.config.ts, for the names explorer. */
  readonly platform: {
    readonly domain: string;
    readonly zone: string;
    readonly region: string;
    readonly reservedAppNames: readonly string[];
    /** `hosts` beyond `<app>.<domain>`: an alias's app, or a redirect's target. */
    readonly hosts: Readonly<Record<string, { readonly app: string } | { readonly redirect: string }>>;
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
