import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type {
  ArtifactFile,
  DeploymentEventEntry,
  DeploymentRecord,
  DeploymentStatus,
  PresignedPost,
} from '@ericminassian/platform-core';
import pc from 'picocolors';
import type { ApiClient } from './api.ts';
import { buildApp } from './build.ts';
import { type EdgeCheck, edgeChecksFor, startEdgeCheck } from './edge.ts';
import { appendStepSummary, deriveStage, gitInfo, isGitHubActions, setOutput } from './github.ts';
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
}

export interface DeployResult {
  deployment: DeploymentRecord;
  url?: string;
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
  let deployment = await api.startDeployment(id);
  if (!opts.wait) {
    info(`deployment ${id} is ${deployment.status}; follow with \`plat deployments --stage ${stage}\``);
    return { deployment, url: deployment.url };
  }

  // The deployer records the deployment's URL as soon as its route is written: edges pick it up
  // from then on, so this machine checks while the deployer checks the edge nearest it.
  let check: EdgeCheck | undefined;
  const startCheck = (url: string) => {
    check ??= startEdgeCheck(url, id, edge);
  };
  try {
    deployment = await waitForDeployment(api, id, {
      timeoutMs: opts.timeoutMs ?? 15 * 60_000,
      pollMs: opts.pollMs ?? 1_000,
      onEvent: printEvent,
      onUrl: startCheck,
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
        hint: `see \`plat logs --stage ${stage}\` and the events above`,
        exitCode: EXIT.deployFailed,
      },
    );
  }
  const url = deployment.url;
  if (url) {
    startCheck(url);
    await check?.confirm(opts.edgeTimeoutMs);
  } else {
    check?.stop();
  }
  success(`deployed ${app} to ${stage}${url ? `: ${pc.underline(url)}` : ''}`);
  if (isGitHubActions()) {
    if (url) setOutput('url', url);
    setOutput('deployment', id);
    appendStepSummary(
      `### Deployed \`${app}\` → \`${stage}\`\n\n${url ? `**URL:** ${url}\n\n` : ''}Deployment \`${id}\`${git.commit ? ` at \`${git.commit.slice(0, 7)}\`` : ''}`,
    );
  }
  return { deployment, url };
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
 * called once, when its record first has a URL (the deployer sets it as the
 * route is written).
 */
export async function waitForDeployment(
  api: ApiClient,
  id: string,
  opts: {
    timeoutMs: number;
    pollMs: number;
    onEvent?: (e: DeploymentEventEntry) => void;
    onUrl?: (url: string) => void;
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
      opts.onUrl?.(url);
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
