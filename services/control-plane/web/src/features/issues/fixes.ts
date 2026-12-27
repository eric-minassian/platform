/**
 * What can be done about an issue from its page: only what the platform can do
 * itself. A flag or a deployment is offered when it changed within two hours of
 * the issue beginning and still stands as it was changed; the first of them is the
 * page's main action when nothing else changed closer to it.
 */
import {
  type DeploymentRecord,
  type FlagSummary,
  type IssueDetail,
  type IssueSuspect,
  parseNodeId,
} from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import { absurd } from 'effect';
import { beforeOf } from '#domain/deployments';
import { type Here, jobHref, logsHref } from '../../links.ts';
import type { IconName } from '../../ui/Icon.ts';

export type Fix =
  /** Turn off a flag that was turned on, or given to more, before it began. */
  | { readonly kind: 'flag'; readonly flag: FlagSummary; readonly suspect: Changed }
  /** Go back to what was live before the deployment it began after, which is live still. */
  | { readonly kind: 'rollback'; readonly to: DeploymentRecord; readonly suspect: Deployed }
  | { readonly kind: 'secret'; readonly name: string }
  | { readonly kind: 'redrive' }
  | { readonly kind: 'discard' };

type Deployed = Extract<IssueSuspect, { kind: 'deploy' }>;
type Changed = Extract<IssueSuspect, { kind: 'change' }>;

/** Longer before than this, putting a change back is a guess rather than a fix. */
const NEAR_MINUTES = 120;

const nearOf = ({ suspects }: IssueDetail) => suspects.filter((suspect) => suspect.minutes <= NEAR_MINUTES);

/** The flag a change turned on, or gave to more; undefined for any other change. */
const raisedBy = (
  { event }: Changed,
  flags: ReadonlyArray<FlagSummary> | undefined,
): FlagSummary | undefined => {
  if (event.kind !== 'flag.update' || event.target === undefined) return undefined;
  const change = (path: string) => event.changes?.find((each) => each.path === path);
  const rollout = change('rollout');
  const raised =
    change('enabled')?.after === true ||
    (typeof rollout?.after === 'number' &&
      typeof rollout.before === 'number' &&
      rollout.after > rollout.before);
  return raised ? flags?.find((each) => each.name === event.target) : undefined;
};

export const fixesOf = (options: {
  readonly detail: IssueDetail;
  readonly flags: ReadonlyArray<FlagSummary> | undefined;
  readonly deployments: ReadonlyArray<DeploymentRecord> | undefined;
  /** What the stage serves now. */
  readonly live: DeploymentRecord | undefined;
}): ReadonlyArray<Fix> => {
  const { detail, flags, deployments = [], live } = options;
  const { issue } = detail;
  if (issue.status === 'resolved') return [];
  if (issue.kind === 'secret') return [{ kind: 'secret', name: issue.title }];
  const changed = nearOf(detail).flatMap((suspect): ReadonlyArray<Fix> => {
    if (suspect.kind === 'change') {
      const flag = raisedBy(suspect, flags);
      // An experiment ends on its own page, where its results are.
      return flag === undefined || !flag.state.enabled || flag.state.experiment !== undefined
        ? []
        : [{ kind: 'flag', flag, suspect }];
    }
    const to = suspect.deployment.id === live?.id ? beforeOf(deployments, live) : undefined;
    return to === undefined ? [] : [{ kind: 'rollback', to, suspect }];
  });
  // A message the platform didn't write can't be run again, only discarded.
  const letters = (detail.deadLetters ?? []).filter((letter) => letter.kind !== 'unknown');
  return issue.kind === 'dead'
    ? [
        ...(letters.length > 0 ? [{ kind: 'redrive' as const }] : []),
        { kind: 'discard' as const },
        ...changed,
      ]
    : changed;
};

/** The page's main action: the fix, unless something else changed closer to when it began. */
export const primaryOf = (detail: IssueDetail, fixes: ReadonlyArray<Fix>): Fix | undefined => {
  const [first] = fixes;
  if (first === undefined || first.kind === 'discard') return undefined;
  if (first.kind === 'secret' || first.kind === 'redrive') return first;
  return first.suspect === detail.suspects[0] ? first : undefined;
};

/**
 * What a rule or a check is about, open: where the work starts when the platform can't put it right itself.
 */
export const openingOf = (
  app: AppName,
  here: Here,
  { issue, rule }: IssueDetail,
): { readonly href: string; readonly text: string; readonly icon: IconName } | undefined => {
  if (issue.kind === 'down')
    return { href: logsHref(app, here, { f: { levels: ['error'] } }), text: 'Open logs', icon: 'logs' };
  const node = parseNodeId(issue.where ?? '');
  if (rule === undefined || node === undefined) return undefined;
  const { status, outcome } = rule.query.filter ?? {};
  switch (node.kind) {
    case 'route':
      return {
        href: logsHref(app, here, {
          f: {
            ...(node.name === '' ? {} : { routes: [node.name] }),
            ...(status === undefined ? {} : { status }),
          },
        }),
        text: 'Open requests',
        icon: 'logs',
      };
    case 'queue':
    case 'cron':
    case 'event':
    case 'invoke':
      return {
        href: jobHref(app, here, node.kind, node.name, outcome === 'error' ? { outcome: 'failed' } : {}),
        text: 'Open runs',
        icon: 'list-checks',
      };
    case 'channel':
    case 'collection':
    case 'email':
    case 'host':
    case 'store':
      return undefined;
    default:
      return absurd<never>(node.kind);
  }
};

/** A change made before it began that has been put back since. */
export type Undone =
  | { readonly kind: 'flag'; readonly flag: FlagSummary }
  | { readonly kind: 'rollback'; readonly live: DeploymentRecord; readonly was: DeploymentRecord };

export const undoneOf = (
  options: Omit<Parameters<typeof fixesOf>[0], 'deployments'>,
): ReadonlyArray<Undone> => {
  const { detail, flags, live } = options;
  if (detail.issue.status === 'resolved') return [];
  return nearOf(detail).flatMap((suspect): ReadonlyArray<Undone> => {
    if (suspect.kind === 'deploy')
      return live !== undefined && live.createdAt < suspect.deployment.createdAt
        ? [{ kind: 'rollback', live, was: suspect.deployment }]
        : [];
    const flag = raisedBy(suspect, flags);
    return flag === undefined || flag.state.enabled ? [] : [{ kind: 'flag', flag }];
  });
};
