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
import pc from 'picocolors';
import type { ApiClient } from './api.ts';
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
import { CliError, EXIT, info, step, success } from './util/output.ts';

export const TERMINAL_STATUSES: readonly DeploymentStatus[] = ['succeeded', 'failed', 'rolled_back'];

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

export async function deploy(api: ApiClient, opts: DeployOptions): Promise<DeployResult> {
  const project = await loadProject(opts.cwd);
  const stage = deriveStage(opts.stage);
  const app = project.manifest.name;

  const { files } = await buildApp({ cwd: project.root, project });
  // The API always issues an upload for manifest.json; `files` lists the optional bundles.
  const fileNames = (Object.keys(files) as ArtifactFile[]).filter((f) => f !== 'manifest.json');
  const git = gitInfo(project.root);

  step(`creating deployment of ${pc.bold(app)} to ${pc.bold(stage)}`);
  const sdk = appSdkVersion(project.root);
  const created = await api.createDeployment(app, {
    stage,
    manifest: project.raw,
    files: fileNames,
    ...(sdk ? { sdk } : {}),
    ...git,
  });
  const id = created.deployment.id;
  const edge = edgeChecksFor({
    root: project.root,
    manifest: project.manifest,
    stage,
    deploymentId: id,
    hasStatic: !!files['static.zip'],
  });

  const uploads = (Object.keys(files) as ArtifactFile[]).map((name) => {
    const post = created.uploads[name];
    if (!post) throw new CliError(`the API did not return an upload URL for ${name}`);
    return { name, post };
  });
  step(`uploading ${uploads.map((u) => u.name).join(', ')}`);
  const uploaded = await Promise.allSettled(
    uploads.map(({ name, post }) => uploadPresignedPost(post, files[name]!, name)),
  );
  const failed = uploaded.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;

  step('starting deployment');
  const deployment = await api.startDeployment(id);
  if (!opts.wait) {
    info(`deployment ${id} is ${deployment.status}; follow with \`plat deployments --stage ${stage}\``);
    return { deployment, url: deployment.url };
  }

  const followed = await followDeployment(api, id, {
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
  success(`deployed ${app} to ${stage}${url ? `: ${pc.underline(url)}` : ''}`);
  if (url && elsewhere !== undefined) {
    info(
      pc.yellow(
        `  ${new URL(url).host} is still answered elsewhere (${elsewhere}): the platform serves this deployment once the name points at its edge`,
      ),
    );
  } else if (pinned) {
    info(
      `  ${pc.dim(`requests with its pin get ${id} (${DEPLOYMENT_HEADER}, or the ${DEPLOYMENT_COOKIE} cookie); the public route switches as each edge picks it up`)}`,
    );
    if (!isGitHubActions()) info(`  ${DEPLOYMENT_HEADER}: ${pinned}`);
  } else if (opts.pin && followed.deployment.pin) {
    info(
      `  ${pc.dim(`waited for the public route: the browser tests don't send the pin (storageState: deploymentState() from @ericminassian/platform/e2e)`)}`,
    );
  }
  if (isGitHubActions()) {
    if (url) setOutput('url', url);
    setOutput('deployment', id);
    // Whether the platform's edge answers `url` at all (not while an adopted app's name is answered
    // elsewhere): CI's smoke check runs only then.
    setOutput('served', String(elsewhere === undefined));
    if (pinned) {
      // A pin opens a protected stage (core access.ts), and a public repo's logs are anyone's: it's
      // masked, which also keeps it out of the job's outputs, so a later job fetches its own
      // (`plat pin`). `pinned` says there is one.
      maskValue(pinned);
      setOutput('pinned', 'true');
      setOutput('deployment-header', pinned);
      exportEnv(DEPLOYMENT_HEADER_ENV, pinned);
    }
    appendStepSummary(
      `### Deployed \`${app}\` → \`${stage}\`\n\n${url ? `**URL:** ${url}\n\n` : ''}Deployment \`${id}\`${git.commit ? ` at \`${git.commit.slice(0, 7)}\`` : ''}`,
    );
  }
  return followed;
}

/**
 * Follows a started deployment to its end, and until this machine is served
 * it: by its pin when it has one and `sendsPin` (what runs next sends it),
 * else by the public route. The deployer records the URL, and the pin, as the
 * route is written: edges pick it up from then on, so the check runs while the
 * deployer finishes. Throws unless both succeed. No check while its host is
 * answered elsewhere (an adopted app's prod before its DNS moves), which the
 * deployer records with the URL: that edge isn't the platform's.
 */
export async function followDeployment(
  api: ApiClient,
  id: string,
  opts: {
    stage: string;
    checks: EdgeChecks;
    sendsPin: boolean;
    timeoutMs: number;
    pollMs: number;
    edgeTimeoutMs?: number;
    /** For the edge checks. */
    fetch?: typeof fetch;
    edgeIntervalMs?: number;
  },
): Promise<DeployResult> {
  let check: EdgeCheck | undefined;
  let pin: string | undefined;
  const startCheck = (d: DeploymentRecord) => {
    if (check || !d.url || d.servedElsewhere !== undefined) return;
    pin = opts.sendsPin ? d.pin : undefined;
    check = startEdgeCheck(d.url, id, opts.checks, {
      ...(pin ? { pin } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.edgeIntervalMs ? { intervalMs: opts.edgeIntervalMs } : {}),
    });
  };
  let deployment: DeploymentRecord;
  try {
    deployment = await waitForDeployment(api, id, {
      timeoutMs: opts.timeoutMs,
      pollMs: opts.pollMs,
      onEvent: printEvent,
      onUrl: (_url, d) => startCheck(d),
    });
  } catch (e) {
    check?.stop();
    throw e;
  }
  if (deployment.status !== 'succeeded') {
    check?.stop();
    throw new CliError(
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
    startCheck(deployment);
    await check?.confirm(opts.edgeTimeoutMs);
  } else {
    check?.stop();
  }
  return { deployment, ...(url ? { url } : {}), ...(pin && !elsewhere ? { pin } : {}) };
}

/** Builds the multipart body for an S3 presigned POST (policy fields first, file last). */
export function presignedPostForm(post: PresignedPost, data: Uint8Array, filename: string): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(post.fields)) form.append(k, v);
  form.append('file', new Blob([new Uint8Array(data)]), filename);
  return form;
}

export async function uploadPresignedPost(post: PresignedPost, path: string, name: string): Promise<void> {
  const data = readFileSync(path);
  const res = await fetch(post.url, { method: 'POST', body: presignedPostForm(post, data, basename(name)) });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new CliError(`upload of ${name} failed (HTTP ${res.status})`, {
      hint: text.slice(0, 300) || undefined,
    });
  }
}

/**
 * Polls the deployment until it finishes, streaming its events. `onUrl` is
 * called once, when its record first has a URL (the deployer sets it, and
 * the pin if there is one, as the route is written).
 */
export async function waitForDeployment(
  api: ApiClient,
  id: string,
  opts: {
    timeoutMs: number;
    pollMs: number;
    onEvent?: (e: DeploymentEventEntry) => void;
    onUrl?: (url: string, deployment: DeploymentRecord) => void;
  },
): Promise<DeploymentRecord> {
  const deadline = Date.now() + opts.timeoutMs;
  let seen = 0;
  let url: string | undefined;
  for (;;) {
    const d = await api.getDeployment(id);
    const events = d.events ?? [];
    for (const e of events.slice(seen)) opts.onEvent?.(e);
    seen = Math.max(seen, events.length);
    if (d.url && !url) {
      url = d.url;
      opts.onUrl?.(url, d);
    }
    if (TERMINAL_STATUSES.includes(d.status)) return d;
    if (Date.now() > deadline) {
      throw new CliError(`timed out waiting for deployment ${id} (status ${d.status})`, {
        exitCode: EXIT.deployFailed,
      });
    }
    await new Promise((r) => setTimeout(r, opts.pollMs));
  }
}

function printEvent(e: DeploymentEventEntry): void {
  const color = e.level === 'error' ? pc.red : e.level === 'warn' ? pc.yellow : pc.dim;
  info(
    `  ${color(new Date(e.ts).toISOString().slice(11, 19))} ${e.msg}${e.resource ? pc.dim(` (${e.resource})`) : ''}`,
  );
}
