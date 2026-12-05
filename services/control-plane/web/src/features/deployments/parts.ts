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
import { StatusChip } from '../../ui/parts.ts';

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

export const COMPUTE_LABEL = { request: 'Request mode', instance: 'Instance mode' } as const;

/** The member who started a deployment: its actor, or who ran the workflow (`ci:<repo>@<login>`). */
export const deployerOf = (actor: string): string | undefined => {
  if (actor === 'platform') return undefined;
  if (!actor.startsWith('ci:')) return actor;
  const login = actor.split('@')[1];
  return login === '' ? undefined : login;
};

/** Who deployed, in full: "eric", "eric via CI (example/atlas)", "CI (example/atlas)", "Platform". */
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
 * Who deployed, as a face: the member's photo, else in the photo's box the word "CI" or the
 * platform's mark, plain rather than squeezed into a circle. Decorative.
 */
export const ActorMark = <M>(h: Html.H<M>, actor: string, key: string) => {
  const login = deployerOf(actor);
  return login === undefined
    ? h.span
        .class('actor-mark')
        .attrs({ 'aria-hidden': 'true', title: actorLabel(actor) })
        .children(actor === 'platform' ? Icon(h, 'mark') : 'CI')
    : MemberAvatar(h, login, { key: `actor:${key}`, title: actorLabel(actor) });
};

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

/** The deployment's state as a chip, with its build time beside it. */
export const DeploymentState = <M>(
  h: Html.H<M>,
  d: DeploymentRecord,
  options: { readonly buildTime?: boolean } = {},
) => {
  const took = options.buildTime === false ? undefined : tookOf(d);
  return h.span
    .class('inline-flex flex-wrap items-center gap-x-2 whitespace-nowrap')
    .children(
      StatusChip(h, inProgress.has(d.status) ? 'loading' : deploymentTone(d), STATUS_LABEL[d.status]),
      took === undefined ? null : h.span.class('t-secondary tabular').children(`built in ${took}`),
    );
};

/** Where a deployment came from, in a word: its pull request (`#41`) or its branch. `chip` outlines it. */
export const RefMark = <M>(
  h: Html.H<M>,
  d: DeploymentRecord | undefined,
  options: { readonly chip?: boolean | undefined } = {},
) => {
  const pr = d?.ref?.match(/^refs\/pull\/(\d+)\//)?.[1];
  const branch = d?.ref?.replace(/^refs\/heads\//, '');
  if (pr === undefined && branch === undefined) return null;
  return h.span
    .class('ref-mark')
    .attrs({
      'data-chip': options.chip ? '' : undefined,
      title: pr === undefined ? branch : `Pull request #${pr}`,
    })
    .children(
      Icon(h, pr === undefined ? 'git-branch' : 'git-pull-request', 's'),
      h.span.class('truncate').children(pr === undefined ? branch : `#${pr}`),
    );
};

/** Where a deployment came from: its branch or pull request, and its commit (and message). */
export const DeploymentSource = <M>(
  h: Html.H<M>,
  d: DeploymentRecord,
  options: { readonly repo?: string | undefined; readonly message?: boolean | undefined } = {},
) => {
  const pr = d.ref?.match(/^refs\/pull\/(\d+)\//)?.[1];
  const branch = d.ref?.replace(/^refs\/heads\//, '');
  return h.span.class('flex min-w-0 items-center gap-x-3').children(
    pr !== undefined
      ? h.span
          .class('inline-flex shrink-0 items-center gap-1.5')
          .children(Icon(h, 'git-pull-request', 's'), `#${pr}`)
      : branch !== undefined
        ? h.span
            .class('inline-flex min-w-0 shrink-0 items-center gap-1.5')
            .children(Icon(h, 'git-branch', 's'), h.span.class('max-w-40 truncate').children(branch))
        : null,
    d.commit === undefined
      ? null
      : h.span.class('inline-flex min-w-0 items-center gap-1.5').children(
          Icon(h, 'git-commit', 's'),
          options.repo === undefined
            ? h.span.class('mono shrink-0').children(d.commit.slice(0, 7))
            : h.a
                .class('link mono shrink-0')
                .attrs({
                  href: `https://github.com/${options.repo}/commit/${d.commit}`,
                  target: '_blank',
                  rel: 'noreferrer',
                })
                .children(d.commit.slice(0, 7)),
          options.message === false || d.message === undefined
            ? null
            : h.span
                .class('t-secondary min-w-0 truncate')
                .attr('title', d.message)
                .children(d.message.split('\n')[0] ?? ''),
        ),
  );
};
