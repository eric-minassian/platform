/**
 * Two deployments compared: the commits one has served that the other hasn't, and what a flag says
 * on each of their stages. Ahead and behind are told from what the platform deployed, not from git.
 */
import { type DeploymentRecord, type FlagState, wentLive } from '@ericminassian/platform-core';
import { fmtNum } from './format.ts';

export interface CommitApart {
  readonly side: 'ahead' | 'behind';
  readonly deployment: DeploymentRecord;
}

/**
 * The commits `x`'s stage served up to `x` that `y`'s hasn't, newest first. Prod's are only those
 * since `y`: a preview is made from what prod had by then.
 */
const onlyOn = (
  all: ReadonlyArray<DeploymentRecord>,
  x: DeploymentRecord,
  y: DeploymentRecord,
): ReadonlyArray<DeploymentRecord> => {
  const since = x.stage === y.stage || x.stage === 'prod';
  const there = new Set(
    [y, ...all.filter((d) => d.stage === y.stage && wentLive(d) && d.createdAt <= y.createdAt)].map(
      (d) => d.commit,
    ),
  );
  const seen = new Set<string>();
  return [x, ...all]
    .filter(
      (d) =>
        d.stage === x.stage &&
        wentLive(d) &&
        d.createdAt <= x.createdAt &&
        (!since || d.createdAt > y.createdAt),
    )
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
    .filter(({ commit }) => {
      if (commit === undefined || there.has(commit) || seen.has(commit)) return false;
      seen.add(commit);
      return true;
    });
};

/** What `head` is ahead by of `base`, then what it's behind by. */
export const commitsApart = (
  all: ReadonlyArray<DeploymentRecord>,
  head: DeploymentRecord,
  base: DeploymentRecord,
): ReadonlyArray<CommitApart> => [
  ...onlyOn(all, head, base).map((deployment) => ({ side: 'ahead' as const, deployment })),
  ...onlyOn(all, base, head).map((deployment) => ({ side: 'behind' as const, deployment })),
];

/** A split's shares and the variants they go to: `50/50`, `list`, `cards`. */
export const splitOf = (
  split: Readonly<Record<string, number>>,
): { readonly shares: string; readonly variants: ReadonlyArray<string> } => {
  const weighted = Object.entries(split).filter(([, weight]) => weight > 0);
  const total = weighted.reduce((sum, [, weight]) => sum + weight, 0);
  return {
    shares: weighted.map(([, weight]) => Math.round((weight / total) * 100)).join('/'),
    variants: weighted.map(([variant]) => variant),
  };
};

/** `50/50 list and cards`: a split wherever it's told, its variants as `label` says them. */
export const splitWords = (
  split: Readonly<Record<string, number>>,
  label: (variant: string) => string = (variant) => variant,
): string => {
  const { shares, variants } = splitOf(split);
  return `${shares} ${variants.map(label).join(' and ')}`;
};

/** A flag's state on a stage in a cell: "off", "25%", "on", "cards", "50% cards", or its split. */
export const flagValue = (state: FlagState | undefined): string => {
  if (state === undefined) return 'Not declared';
  if (!state.enabled || state.rollout <= 0) return state.variants === undefined ? 'off' : state.variants[0]!;
  const share = `${fmtNum(state.rollout)}%`;
  if (state.split !== undefined && Object.values(state.split).some((weight) => weight > 0))
    return `${splitWords(state.split)}${state.rollout < 100 ? ` for ${share}` : ''}`;
  if (state.variants === undefined && (state.serve ?? 'true') === 'true')
    return state.rollout < 100 ? share : 'on';
  const serves = state.serve ?? state.variants?.[1] ?? state.variants?.[0] ?? 'true';
  return state.rollout < 100 ? `${share} ${serves}` : serves;
};

/** Who a flag pins to a value, by stage: two states can read the same and still differ in them. */
const pinned = (state: FlagState | undefined) =>
  JSON.stringify(Object.entries(state?.users ?? {}).toSorted(([a], [b]) => a.localeCompare(b)));

export const sameFlag = (a: FlagState | undefined, b: FlagState | undefined): boolean =>
  flagValue(a) === flagValue(b) && pinned(a) === pinned(b);

/** "2 pinned", where it pins anyone. */
export const pinnedCount = (state: FlagState | undefined): number => Object.keys(state?.users ?? {}).length;
