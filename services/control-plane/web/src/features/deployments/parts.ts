/**
 * What the Deployments list, a deployment's page and the Overview share: how
 * a deployment's state, source, branch and author read.
 */
import type { DeploymentRecord, DeploymentStatus, StageRecord } from '@ericminassian/platform-core';
import type { Html } from 'effect/ui/html';
import { fmtSpan, shortId, type Tone } from '#domain/format';
import { statusTone } from '#domain/status';
import { Icon } from '../../ui/Icon.ts';
import { MemberAvatar } from '../../ui/members.ts';
import { Status } from '../../ui/parts.ts';

export const inProgress: ReadonlySet<DeploymentStatus> = new Set(['queued', 'running', 'awaiting_upload']);

export const STATUS_LABEL: Record<DeploymentStatus, string> = {
  awaiting_upload: 'Uploading',
  queued: 'Queued',
  running: 'Building',
  succeeded: 'Ready',
  failed: 'Error',
  rolled_back: 'Rolled back',
};

export const STAGE_LABEL: Record<StageRecord['status'], string> = {
  active: 'Live',
  deploying: 'Deploying',
  failed: 'Failed',
  destroying: 'Destroying',
  destroyed: 'Destroyed',
};

/** Prod first, then the others, newest first; destroyed ones last. */
export const stagesInOrder = (stages: ReadonlyArray<StageRecord>): ReadonlyArray<StageRecord> =>
  stages.toSorted(
    (a, b) =>
      Number(a.stage !== 'prod') - Number(b.stage !== 'prod') ||
      Number(a.status === 'destroyed') - Number(b.status === 'destroyed') ||
      b.createdAt.localeCompare(a.createdAt),
  );

/** The member who started a deployment: its actor, or who ran the workflow (`ci:<repo>@<login>`). */
export const deployerOf = (actor: string): string | undefined => {
  if (actor === 'platform') return undefined;
  if (!actor.startsWith('ci:')) return actor;
  const login = actor.split('@')[1];
  return login === '' ? undefined : login;
};

/** Who deployed, in full: "demo", "demo via CI (example/atlas)", "CI (example/atlas)", "Platform". */
export const actorLabel = (actor: string) => {
  if (actor === 'platform') return 'Platform';
  if (!actor.startsWith('ci:')) return actor;
  const repo = actor.slice(3).split('@')[0];
  const login = deployerOf(actor);
  return login === undefined ? `CI (${repo})` : `${login} via CI (${repo})`;
};

/** Who deployed, in a word: the member, else "CI" or "Platform". */
export const actorShort = (actor: string) => deployerOf(actor) ?? (actor === 'platform' ? 'Platform' : 'CI');

/**
 * Who did it, as a face: the member's photo, a branch in the photo's disc for a workflow, or the
 * platform's mark, plain rather than squeezed into a circle. Decorative.
 */
export const ActorMark = <M>(h: Html.H<M>, actor: string, key: string) => {
  const login = deployerOf(actor);
  const title = actorLabel(actor);
  if (login !== undefined) return MemberAvatar(h, login, { key: `actor:${key}`, title });
  return actor === 'platform'
    ? h.span.class('actor-mark').attrs({ 'aria-hidden': 'true', title }).children(Icon(h, 'mark'))
    : h.span
        .class('member-avatar')
        .attrs({ 'aria-hidden': 'true', title })
        .children(Icon(h, 'git-branch', 's'));
};

/** Who did it: their mark and name ("demo", "CI", "Platform"). */
export const ActorName = <M>(h: Html.H<M>, actor: string, key: string) =>
  h.span
    .class('actor-name')
    .attr('title', actorLabel(actor))
    .children(ActorMark(h, actor, key), h.span.class('truncate').children(actorShort(actor)));

/** Its state as a dot and a word, in a list and its page's facts. */
export const DeploymentStatusMark = <M>(h: Html.H<M>, d: DeploymentRecord) =>
  inProgress.has(d.status)
    ? Status(h, 'info', STATUS_LABEL[d.status], { live: true })
    : Status(h, deploymentTone(d), STATUS_LABEL[d.status], { muted: d.status === 'rolled_back' });

/** A deployment by the id every list shows (not its commit, which several deployments can share). */
export const deploymentName = (d: DeploymentRecord) => shortId(d.id);

/** How long its build took ("1m 20s"), or nothing while it's still going or untimed. */
export const tookOf = (d: DeploymentRecord): string | undefined => {
  if (inProgress.has(d.status) || !d.startedAt || !d.finishedAt) return undefined;
  const ms = Date.parse(d.finishedAt) - Date.parse(d.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? fmtSpan(ms) : undefined;
};

export const deploymentTone = (d: DeploymentRecord): Tone =>
  d.status === 'succeeded' ? 'ok' : statusTone(d.status);

/** Where a deployment came from, in a word: its pull request (`#41`) or its branch. */
export const RefMark = <M>(h: Html.H<M>, d: DeploymentRecord | undefined) => {
  const pr = d?.ref?.match(/^refs\/pull\/(\d+)\//)?.[1];
  const branch = d?.ref?.replace(/^refs\/heads\//, '');
  if (pr === undefined && branch === undefined) return null;
  return h.span
    .class('ref-mark')
    .attr('title', pr === undefined ? branch : `Pull request #${pr}`)
    .children(
      Icon(h, pr === undefined ? 'git-branch' : 'git-pull-request', 's'),
      h.span.class('truncate').children(pr === undefined ? branch : `#${pr}`),
    );
};
