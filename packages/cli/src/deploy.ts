import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import {
  type ArtifactFile,
  DEPLOYMENT_COOKIE,
  DEPLOYMENT_HEADER,
  DEPLOYMENT_HEADER_ENV,
  type DeploymentEventEntry,
  type DeploymentRecord,
  type DeploymentStatus,
  type PresignedPost,
} from '@ericminassian/platform-core';
import { Effect, Schedule } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import pc from 'picocolors';
import { Api, isTransient } from './api.ts';
import { buildApp } from './build.ts';
import {
  browserTestsIgnorePin,
  type EdgeCheck,
  type EdgeChecks,
  edgeChecksFor,
  startEdgeCheck,
} from './edge.ts';
import {
  appendStepSummary,
  deriveStage,
  exportEnv,
  gitInfo,
  isGitHubActions,
  maskValue,
  setOutput,
} from './github.ts';
import { appSdkVersion, loadProject } from './project.ts';
import { Env } from './runtime/env.ts';
import { appName, stageName } from './runtime/project.ts';
import { attempt, attemptPromise, CliError, EXIT, Output } from './util/output.ts';

export const TERMINAL_STATUSES: readonly DeploymentStatus[] = ['succeeded', 'failed', 'rolled_back'];

/** How long the token the edge check opens a protected stage with lasts: past any edge wait. */
const EDGE_ACCESS_SECONDS = 15 * 60;

export interface DeployOptions {
  cwd: string;
  stage?: string;
  wait: boolean;
  timeoutMs?: number;
  pollMs?: number;
  /**
   * How long to wait, once the platform reports the deployment live, for this machine's nearest
   * edge to serve it.
   */
  edgeTimeoutMs?: number;
  /**
   * The steps after this one send the deployment's pin (`PLATFORM_DEPLOYMENT_HEADER`): return once
   * requests carrying it are served the deployment, rather than the public route. Unless the app's
   * browser tests don't send it, or the deployment has none.
   */
  pin?: boolean;
}

export interface DeployResult {
  deployment: DeploymentRecord;
  url?: string;
  /** The pin later CI steps send, when `plat deploy` returned on it rather than the public route. */
  pin?: string;
}

export const deploy = Effect.fn('deploy')(function* (opts: DeployOptions) {
  const out = yield* Output;
  const api = yield* Api;
  const env = yield* Env;
  const project = yield* attemptPromise(() => loadProject(opts.cwd));
  const stage = yield* attempt(() => deriveStage(opts.stage, env));
  const app = yield* appName(project.manifest.name);

  const { files, steps } = yield* attemptPromise(() => buildApp({ cwd: project.root, project }));
  // The API always issues an upload for manifest.json; `files` lists the optional bundles.
  const fileNames = (Object.keys(files) as ArtifactFile[]).filter((f) => f !== 'manifest.json');
  const git = gitInfo(project.root, env);

  yield* out.step(`creating deployment of ${pc.bold(app)} to ${pc.bold(stage)}`);
  const sdk = appSdkVersion(project.root);
  const created = yield* api.deployments.create({
    params: { app },
    // An older control plane ignores what it doesn't know (`build`, the manifest's `schemas`).
    payload: {
      stage,
      manifest: project.raw,
      files: fileNames,
      build: steps,
      ...(sdk ? { sdk } : {}),
      ...git,
    },
  });
  const id = created.deployment.id;
  const edge = edgeChecksFor({
    root: project.root,
    manifest: project.manifest,
    stage,
    deploymentId: id,
    hasStatic: !!files['static.zip'],
  });

  const uploads = yield* Effect.forEach(Object.keys(files) as ArtifactFile[], (name) => {
    const post = created.uploads[name];
    return post
      ? Effect.succeed({ name, post })
      : Effect.fail(new CliError(`the API did not return an upload URL for ${name}`));
  });
  yield* out.step(`uploading ${uploads.map((u) => u.name).join(', ')}`);
  // The first failed upload stops the others: the deployment can't start without every file.
  yield* Effect.forEach(uploads, ({ name, post }) => uploadPresignedPost(post, files[name]!, name), {
    concurrency: 'unbounded',
    discard: true,
  });

  yield* out.step('starting deployment');
  const deployment = yield* api.deployments.start({ params: { id } });
  if (!opts.wait) {
    yield* out.info(
      `deployment ${id} is ${deployment.status}; follow with \`plat deployments --stage ${stage}\``,
    );
    return { deployment, ...(deployment.url ? { url: deployment.url } : {}) } satisfies DeployResult;
  }

  const followed = yield* followDeployment(id, {
    stage,
    checks: edge,
    // Only when the caller says what comes next sends the pin: a person opening the URL, a PR
    // comment or another job doesn't.
    sendsPin: opts.pin === true && !browserTestsIgnorePin(project.root),
    timeoutMs: opts.timeoutMs ?? 15 * 60_000,
    pollMs: opts.pollMs ?? 1_000,
    ...(opts.edgeTimeoutMs !== undefined ? { edgeTimeoutMs: opts.edgeTimeoutMs } : {}),
  });
  const { url, pin: pinned } = followed;
  const elsewhere = followed.deployment.servedElsewhere;
  yield* out.success(`deployed ${app} to ${stage}${url ? `: ${pc.underline(url)}` : ''}`);
  if (url && elsewhere !== undefined) {
    yield* out.info(
      pc.yellow(
        `  ${new URL(url).host} is still answered elsewhere (${elsewhere}): the platform serves this deployment once the name points at its edge`,
      ),
    );
  } else if (pinned) {
    yield* out.info(
      `  ${pc.dim(`requests with its pin get ${id} (${DEPLOYMENT_HEADER}, or the ${DEPLOYMENT_COOKIE} cookie); the public route switches as each edge picks it up`)}`,
    );
    if (!isGitHubActions(env)) yield* out.info(`  ${DEPLOYMENT_HEADER}: ${pinned}`);
  } else if (opts.pin && followed.deployment.pin) {
    yield* out.info(
      `  ${pc.dim(`waited for the public route: the browser tests don't send the pin (storageState: deploymentState() from @ericminassian/platform/e2e)`)}`,
    );
  }
  if (isGitHubActions(env)) {
    if (url) yield* setOutput('url', url);
    yield* setOutput('deployment', id);
    // Whether the platform's edge answers `url` at all (not while an adopted app's name is answered
    // elsewhere): CI's smoke check runs only then.
    yield* setOutput('served', String(elsewhere === undefined));
    if (pinned) {
      // A pin opens a protected stage (core access.ts), and a public repo's logs are anyone's: it's
      // masked, which also keeps it out of the job's outputs, so a later job fetches its own
      // (`plat pin`). `pinned` says there is one.
      yield* maskValue(pinned);
      yield* setOutput('pinned', 'true');
      yield* setOutput('deployment-header', pinned);
      yield* exportEnv(DEPLOYMENT_HEADER_ENV, pinned);
    }
    yield* appendStepSummary(
      `### Deployed \`${app}\` → \`${stage}\`\n\n${url ? `**URL:** ${url}\n\n` : ''}Deployment \`${id}\`${git.commit ? ` at \`${git.commit.slice(0, 7)}\`` : ''}`,
    );
  }
  return followed;
});

/**
 * Follows a started deployment to its end, and until this machine is served
 * it: by its pin when it has one and `sendsPin` (what runs next sends it),
 * else by the public route. The deployer records the URL, and the pin, as the
 * route is written: edges pick it up from then on, so the check runs while the
 * deployer finishes. Fails unless both succeed. No check while its host is
 * answered elsewhere (an adopted app's prod before its DNS moves), which the
 * deployer records with the URL: that edge isn't the platform's.
 */
export const followDeployment = Effect.fn('followDeployment')(function* (
  id: string,
  opts: {
    stage: string;
    checks: EdgeChecks;
    sendsPin: boolean;
    timeoutMs: number;
    pollMs: number;
    edgeTimeoutMs?: number;
    /** For the edge checks. */
    edgeIntervalMs?: number;
  },
) {
  let check: EdgeCheck | undefined;
  let pin: string | undefined;
  // In this scope: a check still running when the deployment fails stops with it.
  const startCheck = (d: DeploymentRecord) =>
    Effect.gen(function* () {
      if (check || !d.url || d.servedElsewhere !== undefined) return;
      pin = opts.sendsPin ? d.pin : undefined;
      const api = yield* Api;
      check = yield* startEdgeCheck(d.url, id, opts.checks, {
        ...(pin ? { pin } : {}),
        ...(opts.edgeIntervalMs ? { intervalMs: opts.edgeIntervalMs } : {}),
        // A protected stage's gate answers the check's page requests; whoever may deploy it may open it.
        access: Effect.gen(function* () {
          const token = yield* api.stages.createAccessToken({
            params: { app: yield* appName(d.app) },
            query: { stage: yield* stageName(d.stage) },
            payload: { seconds: EDGE_ACCESS_SECONDS },
          });
          return token.cookie;
        }),
      });
    });
  const deployment = yield* waitForDeployment(id, {
    timeoutMs: opts.timeoutMs,
    pollMs: opts.pollMs,
    onEvent: printEvent,
    onUrl: (_url, d) => startCheck(d),
  });
  if (deployment.status !== 'succeeded') {
    return yield* new CliError(
      `deployment ${id} ${deployment.status}${deployment.error ? `: ${deployment.error}` : ''}`,
      {
        hint: `see \`plat logs --stage ${opts.stage}\` and the events above`,
        exitCode: EXIT.deployFailed,
      },
    );
  }
  const url = deployment.url;
  const elsewhere = deployment.servedElsewhere !== undefined;
  if (url && !elsewhere) {
    yield* startCheck(deployment);
    if (check) yield* check.confirm(opts.edgeTimeoutMs);
  }
  return {
    deployment,
    ...(url ? { url } : {}),
    ...(pin && !elsewhere ? { pin } : {}),
  } satisfies DeployResult;
}, Effect.scoped);

/** Builds the multipart body for an S3 presigned POST (policy fields first, file last). */
export function presignedPostForm(post: PresignedPost, data: Uint8Array, filename: string): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(post.fields)) form.append(k, v);
  form.append('file', new Blob([new Uint8Array(data)]), filename);
  return form;
}

/** POSTs the file at `path` with the presigned form; the status S3 answered. */
export const uploadPresignedPost = Effect.fn('uploadPresignedPost')(function* (
  post: PresignedPost,
  path: string,
  name: string,
) {
  const data = readFileSync(path);
  const res = yield* HttpClient.execute(
    HttpClientRequest.post(post.url).pipe(
      HttpClientRequest.bodyFormData(presignedPostForm(post, data, basename(name))),
    ),
  ).pipe(Effect.mapError((e) => new CliError(`upload of ${name} failed: ${causeMessage(e)}`)));
  if (res.status >= 200 && res.status < 300) return res.status;
  const text = yield* res.text.pipe(Effect.orElseSucceed(() => ''));
  return yield* new CliError(`upload of ${name} failed (HTTP ${res.status})`, {
    hint: text.slice(0, 300) || undefined,
  });
});

/** The fetch error under a transport failure, else the failure's own message. */
const causeMessage = (error: Error): string =>
  error.cause instanceof Error ? error.cause.message : error.message;

/** Asking again for the deployment after a network failure or a 5xx: soon, then every 10 s at most. */
const RETRY_TRANSIENT = Schedule.min([Schedule.exponential('500 millis'), Schedule.spaced('10 seconds')]);

/**
 * Polls the deployment until it finishes, streaming its events. `onUrl` runs
 * once, when its record first has a URL (the deployer sets it, and the pin if
 * there is one, as the route is written). A poll the API fails (unreachable,
 * a 5xx) is asked again until `timeoutMs`: the deployment goes on meanwhile.
 */
export const waitForDeployment = Effect.fn('waitForDeployment')(function* <R = never>(
  id: string,
  opts: {
    timeoutMs: number;
    pollMs: number;
    onEvent?: (e: DeploymentEventEntry) => Effect.Effect<void, never, R>;
    onUrl?: (url: string, deployment: DeploymentRecord) => Effect.Effect<void, never, R>;
  },
) {
  const api = yield* Api;
  let seen = 0;
  let url: string | undefined;
  let status: DeploymentStatus | undefined;
  const poll = Effect.gen(function* () {
    const d = yield* api.deployments
      .get({ params: { id } })
      .pipe(Effect.retry({ while: isTransient, schedule: RETRY_TRANSIENT }));
    status = d.status;
    const events = d.events;
    for (const e of events.slice(seen)) if (opts.onEvent) yield* opts.onEvent(e);
    seen = Math.max(seen, events.length);
    if (d.url && !url) {
      url = d.url;
      if (opts.onUrl) yield* opts.onUrl(url, d);
    }
    return d;
  });
  return yield* poll.pipe(
    Effect.repeat({
      until: (d) => TERMINAL_STATUSES.includes(d.status),
      schedule: Schedule.spaced(opts.pollMs),
    }),
    Effect.timeoutOrElse({
      duration: opts.timeoutMs,
      orElse: () =>
        Effect.fail(
          new CliError(`timed out waiting for deployment ${id} (status ${status ?? 'unknown'})`, {
            exitCode: EXIT.deployFailed,
          }),
        ),
    }),
  );
});

const printEvent = (e: DeploymentEventEntry): Effect.Effect<void, never, Output> => {
  const color = e.level === 'error' ? pc.red : e.level === 'warn' ? pc.yellow : pc.dim;
  return Output.use((out) =>
    out.info(
      `  ${color(new Date(e.ts).toISOString().slice(11, 19))} ${e.msg}${e.resource ? pc.dim(` (${e.resource})`) : ''}`,
    ),
  );
};
