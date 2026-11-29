/**
 * One deploy, from `git push` to the route switch and the health check, in
 * the order the code runs it. Each step names where it happens: a repo path
 * and, optionally, text on the line it starts at. scripts/generate/architecture.ts
 * finds that line (a gap if the text is gone) and writes the GitHub links to
 * src/generated/architecture.json, so a moved function fails the docs build
 * instead of leaving a stale link.
 */

export interface CodeRef {
  readonly path: string;
  /** Text on the line the link points at; the first line containing it. */
  readonly find?: string;
}

export const PHASES = {
  workflow: 'GitHub Actions',
  cli: 'plat deploy',
  api: 'Control plane API',
  deployer: 'Deployer',
  engine: 'Engine',
  edge: 'Edge',
} as const;
export type Phase = keyof typeof PHASES;

export interface LifecycleStep {
  readonly id: string;
  readonly phase: Phase;
  readonly title: string;
  /** One or two sentences; `code` spans in backticks. */
  readonly text: string;
  readonly code: readonly CodeRef[];
}

export const LIFECYCLE: readonly LifecycleStep[] = [
  {
    id: 'push',
    phase: 'workflow',
    title: 'Push',
    text: "A push to a pull request or to main runs the app repo's short workflow, which calls this repo's reusable `app.yml`. App repos hold no AWS credentials, and a pipeline change reaches every app.",
    code: [
      { path: 'templates/app/.github/workflows/platform.yml' },
      { path: '.github/workflows/app.yml', find: 'workflow_call:' },
    ],
  },
  {
    id: 'check',
    phase: 'workflow',
    title: 'Check',
    text: 'The `check` job installs, typechecks, lints and runs the unit tests, then `plat test` against the AWS Emulator when the repo has integration tests. A deploy job starts only once it passes.',
    code: [{ path: '.github/workflows/app.yml', find: '  check:' }],
  },
  {
    id: 'stage',
    phase: 'workflow',
    title: 'Pick the stage',
    text: '`deploy-preview` (a pull request) or `deploy-production` (main) runs `pnpm exec plat deploy`, which derives the stage from the event: `pr-<n>`, or `prod` on the default branch.',
    code: [
      { path: '.github/workflows/app.yml', find: '  deploy-preview:' },
      { path: 'packages/cli/src/github.ts', find: 'export function deriveStage' },
    ],
  },
  {
    id: 'build',
    phase: 'cli',
    title: 'Build',
    text: "`buildApp` bundles the server with the SDK's `serve` (one bundle for both compute modes), bundles the worker, runs `web.build` and zips the static files, next to `manifest.json`.",
    code: [
      { path: 'packages/cli/src/deploy.ts', find: 'export async function deploy(' },
      { path: 'packages/cli/src/build.ts', find: 'export async function buildApp' },
    ],
  },
  {
    id: 'oidc',
    phase: 'cli',
    title: 'Sign in with OIDC',
    text: "In GitHub Actions the CLI asks for the job's OIDC token, with the platform's API as its audience, and sends it as the bearer token. The API verifies it against GitHub's keys and reads the repo, ref and owner from its claims.",
    code: [
      { path: 'packages/cli/src/github.ts', find: 'export async function fetchOidcToken' },
      { path: 'services/control-plane/src/auth.ts', find: 'const verifyGithubOidc' },
      { path: 'services/control-plane/src/authz.ts', find: 'export function checkCiStageAccess' },
    ],
  },
  {
    id: 'create',
    phase: 'api',
    title: 'Create the deployment',
    text: "`POST /v1/apps/:app/deployments` checks that the repo is the app's and that prod comes only from main, validates the manifest, refuses an SDK older than `MIN_SDK_VERSION`, records the deployment as `awaiting_upload` and answers with presigned upload forms.",
    code: [
      { path: 'services/control-plane/src/api/deployments.ts', find: 'create: ({ params, payload })' },
      { path: 'services/control-plane/src/artifacts.ts', find: "Effect.fn('Artifacts.uploadForms')" },
    ],
  },
  {
    id: 'upload',
    phase: 'cli',
    title: 'Upload',
    text: '`server.zip`, `worker.zip`, `static.zip` and `manifest.json` go straight to the artifacts bucket through the presigned POSTs; nothing passes through the API.',
    code: [{ path: 'packages/cli/src/deploy.ts', find: 'export async function uploadPresignedPost' }],
  },
  {
    id: 'start',
    phase: 'api',
    title: 'Start',
    text: '`POST /v1/deployments/:id/start` checks that the manifest arrived, moves the deployment to `queued`, marks the stage deploying and sends a `deploy` job to the `stages` queue. The CLI then follows its events.',
    code: [
      { path: 'services/control-plane/src/api/deployments.ts', find: 'start: ({ params })' },
      { path: 'packages/cli/src/deploy.ts', find: 'export async function waitForDeployment' },
    ],
  },
  {
    id: 'deployer',
    phase: 'deployer',
    title: 'Run the deployer',
    text: "The `stages` queue's own function (1 GB, 15 minutes, one attempt) claims the deployment, reads its manifest, picks the server's compute mode with `webComputeFor`, writes the flags document for the old and new code, and calls the engine.",
    code: [
      { path: 'services/control-plane/src/worker.ts', find: 'stages: (message)' },
      { path: 'services/control-plane/src/deploy.ts', find: 'const deployStage = Effect.fnUntraced' },
      { path: 'packages/core/src/web-compute.ts', find: 'export function webComputeFor' },
    ],
  },
  {
    id: 'ensure',
    phase: 'engine',
    title: 'Ensure the stage',
    text: "`deployStage` reconciles the stage with its manifest through idempotent drivers: log groups, table, dead-letter queue, bus, role, Cognito client, stage key, channel namespace and SES tenant, then the worker's functions, async configs and triggers.",
    code: [
      { path: 'packages/engine/src/stage.ts', find: 'export async function deployStage' },
      { path: 'packages/engine/src/drivers' },
    ],
  },
  {
    id: 'publish',
    phase: 'engine',
    title: 'Publish files and server',
    text: "Static files go under a new prefix for this deployment. The server build goes onto whichever endpoint (a Web Function revision) or alias (a function version and its URL) the live route doesn't use, so the deployment that's live keeps serving.",
    code: [
      { path: 'packages/engine/src/stage.ts', find: '// 10. Static files' },
      {
        path: 'packages/engine/src/drivers/web-function.ts',
        find: 'export async function endpointForRevision',
      },
      {
        path: 'packages/engine/src/drivers/request-function.ts',
        find: 'export async function aliasForVersion',
      },
    ],
  },
  {
    id: 'route',
    phase: 'engine',
    title: 'Switch the route',
    text: 'One KeyValueStore write gives the host a route record naming the new deployment, its static prefix and its server, so files and server switch together at each edge. Every step before it leaves the live deployment untouched; afterwards, older builds no route uses are cleaned up.',
    code: [
      { path: 'packages/engine/src/stage.ts', find: '// 12. Route flip' },
      { path: 'packages/engine/src/drivers/kvs.ts', find: 'export async function putRoute' },
    ],
  },
  {
    id: 'health',
    phase: 'edge',
    title: 'Health check',
    text: "The deployer polls `/__platform/health` through the edge until it reports the new deployment as `revision` (up to 180 s), then records it succeeded. `plat deploy` repeats the check from the runner's nearest edge before CI comments the URL.",
    code: [
      { path: 'services/control-plane/src/edge.ts', find: 'export const waitForEdge' },
      { path: 'packages/cli/src/edge.ts', find: 'export async function confirmServedHere' },
      { path: '.github/workflows/app.yml', find: 'Comment the preview URL' },
    ],
  },
];
