/** Which of a stage's deployments were live, which one is, and which one it would go back to. */
import {
  type AppSummary,
  type DeploymentRecord,
  PROD_STAGE,
  type StageRecord,
  type StageSwitch,
  wentLive,
} from '@ericminassian/platform-core';
import { StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { shortId } from './format.ts';

/** Apps in the order of their names, `app-2` before `app-10`. */
export const byName = (a: AppSummary, b: AppSummary): number =>
  a.app.name.localeCompare(b.app.name, undefined, { numeric: true });

/** The branch it came from, or its pull request (`#41`). */
export const refName = (d: DeploymentRecord): string | undefined => {
  const pr = d.ref?.match(/^refs\/pull\/(\d+)\//)?.[1];
  return pr === undefined ? d.ref?.replace(/^refs\/heads\//, '') : `#${pr}`;
};

/** The deployment a stage serves; undefined while either read is out, or before its first. */
export const liveOf = (
  summary: AppSummary | undefined,
  deployments: ReadonlyArray<DeploymentRecord> | undefined,
  stage: string,
): DeploymentRecord | undefined => {
  const id = summary?.stages.find((record) => record.stage === stage)?.currentDeployment;
  return id === undefined ? undefined : deployments?.find((deployment) => deployment.id === id);
};

/**
 * The deployment a stage runs, as `GetDeployment` takes it: undefined until its app's summary is read,
 * and where none is live.
 */
export const liveOn = (
  summary: AsyncResult.AsyncResult<AppSummary, unknown>,
  stage: string,
): { readonly id: string } | undefined => {
  if (!AsyncResult.isSuccess(summary)) return undefined;
  const id = summary.value.stages.find((s) => s.stage === stage)?.currentDeployment;
  return id === undefined ? undefined : { id };
};

/** The last one on its stage that was live before `deployment`: what an instant rollback goes back to. */
export const beforeOf = (
  deployments: ReadonlyArray<DeploymentRecord>,
  deployment: DeploymentRecord,
): DeploymentRecord | undefined =>
  deployments
    .filter(
      (each) =>
        each.stage === deployment.stage &&
        each.id !== deployment.id &&
        each.status === 'succeeded' &&
        each.createdAt < deployment.createdAt,
    )
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))[0];

/**
 * Whether serving `d` moves its stage on to a later build than `live`'s, rather than back to an earlier one.
 */
export const isForward = (d: DeploymentRecord, live: DeploymentRecord | undefined): boolean =>
  live !== undefined && d.createdAt > live.createdAt;

/**
 * Where a stage that was rolled back rolls forward to: the one the live deployment replaced, or the
 * newest rolled back when that isn't known. Undefined unless a later deployment was live before.
 */
export const forwardOf = (
  deployments: ReadonlyArray<DeploymentRecord>,
  live: DeploymentRecord,
): DeploymentRecord | undefined => {
  const later = deployments
    .filter((each) => each.stage === live.stage && isForward(each, live) && wentLive(each))
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
  const back = later.find((each) => each.status === 'rolled_back');
  const from = live.switchedTo?.at(-1)?.from;
  return back && (later.find((each) => each.id === from) ?? back);
};

/** A time a stage started to serve a deployment: once deployed, or when it was `switched` to it again. */
export interface Served {
  readonly deployment: DeploymentRecord;
  readonly at: number;
  readonly switched?: Switched;
}

export interface Switched extends StageSwitch {
  /** On to a later deployment than the one it replaced, rather than back. */
  readonly forward: boolean;
}

/** The times a deployment's stage was switched to it after its own deploy, the latest last. */
export const switchesOf = (d: DeploymentRecord): ReadonlyArray<Switched> =>
  // Ids sort by when they were made.
  (d.switchedTo ?? []).map((each) => ({ ...each, forward: each.from < d.id }));

/** Each time these stages started to serve another deployment, oldest first. */
export const servedOf = (deployments: ReadonlyArray<DeploymentRecord>): ReadonlyArray<Served> =>
  deployments
    .filter(wentLive)
    .flatMap((deployment): ReadonlyArray<Served> => [
      { deployment, at: Date.parse(deployment.finishedAt ?? deployment.createdAt) },
      ...switchesOf(deployment).map((switched) => ({ deployment, at: Date.parse(switched.at), switched })),
    ])
    .filter(({ at }) => Number.isFinite(at))
    .toSorted((a, b) => a.at - b.at);

/** "Rolled back to 8c9jqmph", or forward. */
export const switchedWords = (switched: Switched, to: string): string =>
  `Rolled ${switched.forward ? 'forward' : 'back'} to ${shortId(to)}`;

/**
 * Where a stage is served: prod's own hosts in `platform.config.ts` first, else the platform's name for it.
 */
export const hostsOf = (
  summary: Pick<AppSummary, 'hosts'> | undefined,
  record: Pick<StageRecord, 'stage' | 'host'>,
): ReadonlyArray<string> => {
  const own = record.stage === PROD_STAGE ? summary?.hosts : undefined;
  return own === undefined || own.length === 0 ? [record.host] : own;
};

/** The stages an app has now, prod first: one destroyed stays on its record a while. */
export const stagesUp = (
  summary: Pick<AppSummary, 'stages'> | undefined,
): ReadonlyArray<AppSummary['stages'][number]> =>
  (summary?.stages ?? [])
    .filter((stage) => stage.status !== 'destroyed')
    .toSorted((a, b) => Number(b.stage === PROD_STAGE) - Number(a.stage === PROD_STAGE));

/** What a stage's destroy came to while the stage is still there: that it's under way, or that it failed. */
export const destroyOf = (
  record: Pick<StageRecord, 'status' | 'destroyError'>,
): { readonly tone: 'info' | 'bad'; readonly text: string } | undefined => {
  if (record.status === 'destroying') return { tone: 'info', text: 'Being destroyed' };
  return record.destroyError === undefined || record.status === 'destroyed'
    ? undefined
    : { tone: 'bad', text: 'Couldn’t be destroyed' };
};

/**
 * An app being deleted: the stages the platform isn't destroying, which keep it. Those that couldn't be
 * say why (`destroyError`). None while it's under way; undefined for an app nobody deleted.
 */
export const deletionOf = (
  summary: Pick<AppSummary, 'app' | 'stages'> | undefined,
): { readonly stuck: ReadonlyArray<StageRecord> } | undefined =>
  summary?.app.deleting === undefined
    ? undefined
    : { stuck: stagesUp(summary).filter((stage) => stage.status !== 'destroying') };

/** Where prod answers, or will once the app deploys; undefined only from an API older than the console. */
export const prodHostOf = (summary: Pick<AppSummary, 'hosts' | 'prodHost' | 'stages'>): string | undefined =>
  summary.hosts?.[0] ?? summary.stages.find((s) => s.stage === PROD_STAGE)?.host ?? summary.prodHost;

/** Where Visit goes; undefined for a stage that serves nothing. */
export const visitOf = (summary: AppSummary, stage: string): string | undefined => {
  const record = summary.stages.find((each) => each.stage === stage);
  if (record === undefined || record.status === 'destroyed') return undefined;
  const [host] = hostsOf(summary, record);
  return host === record.host ? record.url : `https://${host}`;
};

/** A stage's deployment after the live one, when it's still going or failed: what the live one hides. */
export const pendingOf = (
  deployments: ReadonlyArray<DeploymentRecord>,
  stage: string,
  live: DeploymentRecord | undefined,
): DeploymentRecord | undefined => {
  const newest = deployments
    .filter((d) => d.stage === stage)
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  return newest === undefined ||
    newest.id === live?.id ||
    (live !== undefined && newest.createdAt < live.createdAt) ||
    wentLive(newest)
    ? undefined
    : newest;
};

export const COMPUTE_LABEL = { request: 'Request mode', instance: 'Instance mode' } as const;

/** What it's called where it's the subject: its message's first line. */
export const deploymentTitle = (d: DeploymentRecord): string =>
  d.computeSwitchOf !== undefined && d.compute !== undefined
    ? `Switched to ${COMPUTE_LABEL[d.compute].toLowerCase()}`
    : d.message?.split('\n')[0] || `Deployment to ${d.stage}`;

/** What a comparison is called: "Compare pr-41 with prod", or by their ids on one stage. */
export const comparisonName = (head: DeploymentRecord, base: DeploymentRecord): string =>
  head.stage === base.stage
    ? `Compare ${shortId(head.id)} with ${shortId(base.id)}`
    : `Compare ${head.stage} with ${base.stage}`;

/** Whether text names a stage: a rule, a query and an address each say theirs as text. */
export const isStageName = Schema.is(StageName);
