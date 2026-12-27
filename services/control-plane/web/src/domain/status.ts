/** How a status reads: its tone (what kind of news it is) and its words. */
import { type AppRecord, type AppSummary, stageProtected } from '@ericminassian/platform-core';
import type { Tone } from './format.ts';

export function statusTone(status: string): Tone {
  if (['succeeded', 'active', 'ok', 'up', 'resolved', 'live'].includes(status)) return 'ok';
  if (['failed', 'error', 'open', 'alarm', 'down'].includes(status)) return 'bad';
  if (['running', 'queued', 'deploying', 'destroying', 'awaiting_upload', 'pending'].includes(status))
    return 'info';
  if (['rolled_back', 'ignored', 'no_data'].includes(status)) return 'warn';
  return 'muted';
}

/** Whether the app's access closes `stage` to everyone it doesn't let in. */
export const isProtected = (app: Pick<AppRecord, 'access'> | undefined, stage: string): boolean =>
  stageProtected(app?.access?.protect, stage);

/** Whether nothing of the app was ever deployed, on any stage. */
export const neverDeployed = (summary: Pick<AppSummary, 'stages'>): boolean =>
  summary.stages.every((stage) => stage.currentDeployment === undefined);

/**
 * Apps by org, orgs by name, when they're in more than one; otherwise one group without a name.
 * Always at least one group, for "All apps".
 */
export function groupByOrg<A extends { readonly app: { readonly org: string } }>(
  apps: readonly A[],
): Array<{ readonly org: string | undefined; readonly apps: readonly A[] }> {
  const orgs = [...new Set(apps.map((a) => a.app.org))].toSorted((a, b) => a.localeCompare(b));
  if (orgs.length <= 1) return [{ org: undefined, apps }];
  return orgs.map((org) => ({ org, apps: apps.filter((a) => a.app.org === org) }));
}
