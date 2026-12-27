/**
 * What a stage serves of a flag, in the few words the pages use for it, and what a change to it
 * comes to: the change without what's served already, its lines in a review, and that review's
 * title. A flag that's off serves its default to everyone, pinned users too.
 */
import { type FlagState, flagVariants, type UpdateFlagRequest } from '@ericminassian/platform-core';
import { splitWords } from '#domain/compare';
import type { DiffLine } from '../../ui/Diff.ts';

export const defaultOf = (f: Pick<FlagState, 'variants'>): string => flagVariants(f)[0]!;

/** What a unit in the rollout gets without a split: `serve`, else `true` or the second variant. */
export const servedOf = (s: FlagState): string => {
  const variants = flagVariants(s);
  return s.serve !== undefined && variants.includes(s.serve) ? s.serve : (variants[1] ?? variants[0]!);
};

/** A variant as people say it: an on/off flag's two are `on` and `off`. */
export const variantLabel = (f: Pick<FlagState, 'variants'>, variant: string): string =>
  f.variants !== undefined ? variant : variant === 'true' ? 'on' : 'off';

/** An on/off flag gives someone `on`; a variant flag gives them something else than its default. */
export const isOn = (s: FlagState): boolean =>
  s.enabled && (s.variants !== undefined || servedOf(s) !== defaultOf(s));

/** `50/50 list and cards`, what a running experiment serves. */
export const splitText = (s: FlagState): string =>
  splitWords(s.split ?? Object.fromEntries(flagVariants(s).map((variant) => [variant, 1])), (variant) =>
    variantLabel(s, variant),
  );

/** A share of users: `25%`, `12.5%`. */
export const share = (rollout: number): string => `${Math.round(rollout * 10) / 10}%`;

/** What it serves, as a part of a sentence: `off`, `on for 25%`, `on for everyone`, `cards for 50%`. */
export const says = (s: FlagState): string => {
  if (s.experiment !== undefined) return `in an experiment, ${splitText(s)}`;
  if (!isOn(s)) return s.variants === undefined ? 'off' : defaultOf(s);
  const served = servedOf(s);
  if (s.variants === undefined)
    return s.rollout >= 100 ? 'on for everyone' : `on for ${s.rollout <= 0 ? 'nobody' : share(s.rollout)}`;
  if (served === defaultOf(s) || s.rollout <= 0) return defaultOf(s);
  return s.rollout >= 100 ? served : `${served} for ${share(s.rollout)}`;
};

/** The state after `change`. */
export const changed = (s: FlagState, change: UpdateFlagRequest): FlagState => {
  const { enabled = s.enabled, rollout = s.rollout, serve = s.serve, users = s.users } = change;
  return {
    ...s,
    enabled,
    rollout,
    ...(serve === undefined ? {} : { serve }),
    ...(users === undefined ? {} : { users }),
  };
};

const pinsOf = (s: FlagState) => s.users ?? {};
const samePins = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
};

/**
 * The part of `change` that isn't served yet; undefined when it all is. A flag it leaves off keeps
 * its rollout and variant as they were: they say nothing while it's off, and would surprise whoever
 * turns it on again.
 */
export const left = (s: FlagState, change: UpdateFlagRequest): UpdateFlagRequest | undefined => {
  const next = changed(s, change);
  const rules = next.enabled || next.enabled === s.enabled;
  const some: UpdateFlagRequest = {
    ...(next.enabled === s.enabled ? {} : { enabled: next.enabled }),
    ...(rules && next.rollout !== s.rollout ? { rollout: next.rollout } : {}),
    ...(rules && servedOf(next) !== servedOf(s) ? { serve: servedOf(next) } : {}),
    ...(samePins(pinsOf(s), pinsOf(next)) ? {} : { users: pinsOf(next) }),
  };
  return Object.keys(some).length === 0 ? undefined : some;
};

/** What puts a change back: what each of the fields it set was. */
export const undoing = (s: FlagState, change: UpdateFlagRequest): UpdateFlagRequest => ({
  ...(change.enabled === undefined ? {} : { enabled: s.enabled }),
  ...(change.rollout === undefined ? {} : { rollout: s.rollout }),
  ...(change.serve === undefined ? {} : { serve: servedOf(s) }),
  ...(change.users === undefined ? {} : { users: pinsOf(s) }),
});

/** Turning it on or off. One rolled out to nobody goes to everyone, or on would do nothing. */
export const switched = (s: FlagState, on: boolean): UpdateFlagRequest =>
  on
    ? {
        enabled: true,
        ...(s.rollout <= 0 ? { rollout: 100 } : {}),
        ...(s.variants === undefined && servedOf(s) === defaultOf(s) ? { serve: 'true' } : {}),
      }
    : { enabled: false };

/** Serving one variant: its default by turning it off, another by turning it on. */
export const serving = (s: FlagState, variant: string): UpdateFlagRequest =>
  variant === defaultOf(s) ? { enabled: false } : { ...switched(s, true), serve: variant };

/** The variant most get, which a flag's one control in a list shows. */
export const valueOf = (s: FlagState): string => (isOn(s) && s.rollout > 0 ? servedOf(s) : defaultOf(s));

/** Someone pinned, and to what where it isn't what the flag is for: `demo@example.com`, `… (off)`. */
const pinText = (f: Pick<FlagState, 'variants'>, who: string, variant: string): string =>
  f.variants === undefined && variant === 'true' ? who : `${who} (${variantLabel(f, variant)})`;

export interface Difference {
  readonly field: 'rollout' | 'value' | 'pinned';
  /** Undefined for someone who wasn't pinned. */
  readonly was: string | undefined;
  /** Undefined for someone who no longer is. */
  readonly now: string | undefined;
}

/** What `change` changes, a line for each: an on/off flag's rollout, a variant flag's value, each pin. */
export const differences = (s: FlagState, change: UpdateFlagRequest): ReadonlyArray<Difference> => {
  const next = changed(s, change);
  const value = (state: FlagState) =>
    state.variants !== undefined ? says(state) : isOn(state) ? share(state.rollout) : 'off';
  const [was, now] = [value(s), value(next)];
  return [
    ...(was === now ? [] : [{ field: s.variants === undefined ? 'rollout' : 'value', was, now } as const]),
    ...[...new Set([...Object.keys(pinsOf(s)), ...Object.keys(pinsOf(next))])]
      .map((who) => {
        const pin = (state: FlagState) => {
          const variant = pinsOf(state)[who];
          return variant === undefined ? undefined : pinText(s, who, variant);
        };
        return { field: 'pinned', was: pin(s), now: pin(next) } as const;
      })
      .filter((pin) => pin.was !== pin.now),
  ];
};

/** The same, as the lines of a review. */
export const diffLines = (s: FlagState, change: UpdateFlagRequest): ReadonlyArray<DiffLine> =>
  differences(s, change).flatMap(({ field, was, now }) => [
    ...(was === undefined ? [] : [{ kind: 'removed', field, value: was } as const]),
    ...(now === undefined ? [] : [{ kind: 'added', field, value: now } as const]),
  ]);

/** What a change does, as a review's title: `Roll new-ranking out to 50%`. */
export const titleOf = (name: string, s: FlagState, change: UpdateFlagRequest): string => {
  const next = changed(s, change);
  if (says(s) === says(next)) return `Change who is pinned to ${name}`;
  if (s.variants !== undefined) return `Set ${name} to ${says(next)}`;
  if (!isOn(next)) return `Turn off ${name}`;
  const to = next.rollout >= 100 ? 'everyone' : share(next.rollout);
  if (!isOn(s)) return `Turn on ${name} for ${to}`;
  return next.rollout > s.rollout ? `Roll ${name} out to ${to}` : `Pull ${name} back to ${to}`;
};

/** What it did, once done: `new-ranking is on for 50% on prod`. */
export const doneText = (name: string, stage: string, s: FlagState, change: UpdateFlagRequest): string => {
  const next = changed(s, change);
  return says(s) === says(next)
    ? `Changed who is pinned to ${name} on ${stage}`
    : `${name} is ${says(next)} on ${stage}`;
};
