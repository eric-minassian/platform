/** What a deployment changed in `plat.config.ts` (`ManifestChange`), in words: a chip, a line of a diff. */
import type { ManifestChange } from '@ericminassian/platform-core';

/** `flag new-ranking`, `cron digest`, or a setting by its path (`web.timeoutSeconds`). */
export const changeName = (change: ManifestChange): string =>
  change.what === 'setting' ? change.name : `${change.what} ${change.name}`;

export const CHANGE_SIGN = { added: '+', removed: '−', changed: '~' } as const;
export const CHANGE_WORD = { added: 'Added', removed: 'Removed', changed: 'Changed' } as const;

const afterOf = (change: ManifestChange): string =>
  change.after ?? (change.what === 'env' && change.change === 'changed' ? 'a new value' : 'declared');

/** What it was and what it is: "15s → 30s", "0 7 * * *", or nothing when its name says it all. */
export const changeValue = (change: ManifestChange): string | undefined =>
  change.change === 'changed'
    ? change.before === undefined
      ? afterOf(change)
      : `${change.before} → ${afterOf(change)}`
    : change.change === 'added'
      ? change.after
      : change.before;

/** Each change as the line it takes away and the line it adds. */
export const changeLines = (changes: ReadonlyArray<ManifestChange>) =>
  changes.flatMap((change) => {
    const field = changeName(change);
    return [
      ...(change.change === 'added'
        ? []
        : [{ kind: 'removed' as const, field, value: change.before ?? 'declared' }]),
      ...(change.change === 'removed' ? [] : [{ kind: 'added' as const, field, value: afterOf(change) }]),
    ];
  });
