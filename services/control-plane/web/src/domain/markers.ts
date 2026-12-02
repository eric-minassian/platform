/** The stage's deployments as marks on its charts: where each went live, and what it was. */
import type { DeploymentRecord } from '@ericminassian/platform-core';
import { shortId } from './format.ts';

/** A moment marked on a time chart. */
export interface DeploymentMark {
  readonly ts: number;
  readonly label: string;
  readonly detail: string;
}

/** A succeeded deployment as a chart marker: when it went live, and what it was. */
export function deploymentMarker(d: DeploymentRecord): DeploymentMark | undefined {
  if (d.status !== 'succeeded' && d.status !== 'rolled_back') return undefined;
  const at = Date.parse(d.finishedAt ?? d.createdAt);
  if (!Number.isFinite(at)) return undefined;
  const label = d.commit ? d.commit.slice(0, 7) : shortId(d.id);
  const what = d.computeSwitchOf
    ? `Switched to ${d.compute === 'request' ? 'request' : 'instance'} mode`
    : `Deployed ${label}${d.message ? ` · ${d.message.split('\n')[0]}` : ''}`;
  return { ts: at, label, detail: what };
}

export const markersOf = (deployments: ReadonlyArray<DeploymentRecord>): ReadonlyArray<DeploymentMark> =>
  deployments.flatMap((d) => deploymentMarker(d) ?? []).toSorted((a, b) => a.ts - b.ts);
