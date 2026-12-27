/** The stage's deployments as marks on its charts: where each went live, and what it was. */
import { type DeploymentRecord, wentLive } from '@ericminassian/platform-core';
import { type Served, servedOf, switchedWords } from './deployments.ts';
import { shortId } from './format.ts';

/** A moment marked on a time chart. */
export interface DeploymentMark {
  readonly ts: number;
  /** Its id, as every list names it. */
  readonly label: string;
  readonly detail: string;
}

const markOf = ({ deployment: d, at, switched }: Served): DeploymentMark => {
  const label = shortId(d.id);
  const message = d.message === undefined || d.message === '' ? '' : ` · ${d.message.split('\n')[0]}`;
  const what =
    switched !== undefined
      ? `${switchedWords(switched, d.id)}${message}`
      : d.computeSwitchOf
        ? `Switched to ${d.compute === 'request' ? 'request' : 'instance'} mode`
        : `Deployed ${label}${message}`;
  return { ts: at, label, detail: what };
};

/** A deployment that went live as a chart marker: when it did, and what it was. */
export function deploymentMarker(d: DeploymentRecord): DeploymentMark | undefined {
  if (!wentLive(d)) return undefined;
  const at = Date.parse(d.finishedAt ?? d.createdAt);
  return Number.isFinite(at) ? markOf({ deployment: d, at }) : undefined;
}

/** Each deploy and each rollback, oldest first. */
export const markersOf = (deployments: ReadonlyArray<DeploymentRecord>): ReadonlyArray<DeploymentMark> =>
  servedOf(deployments).map(markOf);

/** When a deployment went live. */
export interface WentLive {
  readonly id: string;
  readonly ts: number;
}

/** What a stage serves and what it served before that, each since when; undefined while it has had one. */
export function lastTwo(
  deployments: ReadonlyArray<DeploymentRecord>,
): { readonly live: WentLive; readonly before: WentLive } | undefined {
  const [live, before] = servedOf(deployments)
    .map(({ deployment, at }) => ({ id: deployment.id, ts: at }))
    .toReversed();
  return live === undefined || before === undefined ? undefined : { live, before };
}

export type DeployPair = NonNullable<ReturnType<typeof lastTwo>>;
