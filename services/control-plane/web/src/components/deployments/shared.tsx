/**
 * What the Deployments list, a deployment's page and the Overview share:
 * how a deployment's state, source and author read, following a running one
 * closely, and rolling a stage back.
 */
import { useAtom, useAtomRefresh } from '@effect/atom-react';
import type { DeploymentRecord, DeploymentStatus, StageRecord } from '@ericminassian/platform-core';
import type { Atom } from 'effect/reactivity';
import { GitBranch, GitCommitHorizontal, GitPullRequest, Undo2 } from 'lucide-react';
import { type ReactElement, type ReactNode, useEffect } from 'react';
import { ApiClient } from '../../client.ts';
import { appChanged, deploymentsChanged } from '../../data/atoms.ts';
import { fmtSpan, shortId } from '../../format.ts';
import { isAway, onReturn } from '../../lib/presence.ts';
import { cn } from '../../lib/utils.ts';
import { ConfirmAction } from '../actions/confirm-action.tsx';
import { report } from '../actions/report.ts';
import { StatusText, statusTone, type Tone } from '../page.tsx';
import { confirm } from '../ui/overlays.tsx';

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

export const actorLabel = (actor: string) =>
  actor === 'platform' ? 'Platform' : actor.startsWith('ci:') ? `CI ${actor.slice(3)}` : actor;

/** A deployment's name in lists: its commit, or its id when it has none. */
/** A deployment by the id every list shows (not its commit, which several deployments can share). */
export const deploymentName = (d: DeploymentRecord) => shortId(d.id);

/** How long its build took ("1m 20s"), or nothing while it's still going or untimed. */
export const tookOf = (d: DeploymentRecord): string | undefined => {
  if (inProgress.has(d.status) || !d.startedAt || !d.finishedAt) return undefined;
  const ms = Date.parse(d.finishedAt) - Date.parse(d.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? fmtSpan(ms) : undefined;
};

/** The deployment's state as a dot and a word, with its build time beside it. */
export function DeploymentState({
  d,
  className,
  buildTime = true,
  stack = false,
}: {
  d: DeploymentRecord;
  className?: string;
  /** Off where the build time has a place of its own beside the state. */
  buildTime?: boolean;
  /** In a narrow cell on a phone (under 26rem of page), the build time takes a line of its own. */
  stack?: boolean;
}) {
  const took = buildTime ? tookOf(d) : undefined;
  const tone: Tone = d.status === 'succeeded' ? 'ok' : statusTone(d.status);
  const stacked = '@max-[26rem]:flex-col @max-[26rem]:items-start @max-[26rem]:gap-0';
  return (
    <span className={cn('inline-flex items-center gap-2 whitespace-nowrap', stack && stacked, className)}>
      <StatusText tone={tone}>{STATUS_LABEL[d.status]}</StatusText>
      {took && (
        <span className="font-normal text-muted-foreground tabular">
          <span className={cn(stack && '@max-[26rem]:hidden')}>· </span>built in {took}
        </span>
      )}
    </span>
  );
}

/** Where a deployment came from: its branch or pull request, and its commit. */
export function DeploymentSource({
  d,
  repo,
  className,
  message = true,
  messageClassName,
}: {
  d: DeploymentRecord;
  repo?: string | undefined;
  className?: string;
  message?: boolean;
  /** E.g. hides the message where the caller gives it a line of its own. */
  messageClassName?: string;
}) {
  const pr = d.ref?.match(/^refs\/pull\/(\d+)\//)?.[1];
  const branch = d.ref?.replace(/^refs\/heads\//, '');
  return (
    <span className={cn('flex min-w-0 items-center gap-x-3 text-sm', className)}>
      {pr ? (
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <GitPullRequest aria-hidden className="size-3.5 text-subtle" />#{pr}
        </span>
      ) : branch ? (
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <GitBranch aria-hidden className="size-3.5 text-subtle" />
          <span className="max-w-40 truncate">{branch}</span>
        </span>
      ) : null}
      {d.commit && (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <GitCommitHorizontal aria-hidden className="size-3.5 shrink-0 text-subtle" />
          {repo ? (
            <a
              href={`https://github.com/${repo}/commit/${d.commit}`}
              target="_blank"
              rel="noreferrer"
              className="relative z-10 shrink-0 rounded-sm font-mono text-[13px] outline-hidden hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-solid"
            >
              {d.commit.slice(0, 7)}
            </a>
          ) : (
            <span className="shrink-0 font-mono text-[13px]">{d.commit.slice(0, 7)}</span>
          )}
          {message && d.message && (
            <span
              className={cn('min-w-0 truncate text-muted-foreground', messageClassName)}
              title={d.message}
            >
              {d.message.split('\n')[0]}
            </span>
          )}
        </span>
      )}
    </span>
  );
}

/** Refetches `atom` every `ms` while someone is looking (`isAway`); no polling without `ms`. */
export function usePoll(atom: Atom.Atom<unknown>, ms: number | undefined): void {
  const refresh = useAtomRefresh(atom);
  useEffect(() => {
    if (!ms) return undefined;
    const id = setInterval(() => {
      if (!isAway()) refresh();
    }, ms);
    const off = onReturn(refresh);
    return () => {
      clearInterval(id);
      off();
    };
  }, [refresh, ms]);
}

const rollbackAtom = ApiClient.mutation('stages', 'rollback');

/** Points a stage back at a deployment's build; resolves whether it worked, and says so. */
export function useRollback(app: string) {
  const [state, run] = useAtom(rollbackAtom, { mode: 'promiseExit' });
  const rollBack = (stage: string, d: DeploymentRecord): Promise<boolean> =>
    report(
      run({
        params: { app, stage },
        payload: { deploymentId: d.id },
        reactivityKeys: [...deploymentsChanged(app), ...appChanged(app)],
      }),
      `${stage} now runs ${deploymentName(d)}`,
    );
  return { busy: state.waiting, rollBack };
}

/** Asks before a rollback started from a menu, in the words of `RollbackButton`'s dialog. */
export function askRollback(stage: string, d: DeploymentRecord): Promise<boolean> {
  return confirm({
    title: `Roll ${stage} back to ${deploymentName(d)}?`,
    description: `${stage} goes back to serving this deployment's build${d.message ? ` (${d.message.split('\n')[0]})` : ''}, without a new build.`,
    confirmLabel: `Roll back to ${deploymentName(d)}`,
  });
}

export function RollbackButton({
  stage,
  deployment: d,
  busy,
  onRollback,
  trigger,
  label = 'Roll back',
}: {
  stage: string;
  deployment: DeploymentRecord;
  busy: boolean;
  onRollback: () => Promise<boolean>;
  trigger: ReactElement;
  label?: ReactNode;
}) {
  return (
    <ConfirmAction
      trigger={trigger}
      destructive={false}
      disabled={busy}
      title={`Roll ${stage} back to ${deploymentName(d)}?`}
      description={
        <>
          {stage} goes back to serving this deployment's build
          {d.message ? <> ({d.message.split('\n')[0]})</> : null}, without a new build.
        </>
      }
      confirmLabel={`Roll back to ${deploymentName(d)}`}
      onConfirm={onRollback}
    >
      <Undo2 />
      {label}
    </ConfirmAction>
  );
}
