/**
 * Feature flags and experiments (`plat.config.ts` `flags`). Flags and their
 * variants are declared in code; who gets what is runtime state per stage,
 * set in the console or with `plat flags`, so turning a flag on needs no
 * deploy.
 *
 *   control plane  owns the rules; writes the stage's `FlagsDocument` to the telemetry table
 *                  (`telemetryKeys.flags`) on every change and every deploy (declared flags only)
 *   SDK            reads it (cached `FLAGS_CACHE_MS`) and evaluates on the server and worker
 *   ingest         reads it and answers every browser view with its session's values
 *   both           write an `exposure` line the first time a request or view reads a flag
 *
 * Evaluation is deterministic: a unit (the signed-in user's hash, else the
 * session, else a key the worker passes) hashes into a bucket per flag and
 * salt, so every hop agrees without talking to each other. Anonymous
 * visitors are bucketed per session: nothing is stored on their device.
 */
import { Schema } from 'effect';
import { fnv1a } from './fingerprint.ts';

/** Flag names: 1-40 chars of a-z, 0-9 and single hyphens. */
export const FLAG_NAME_PATTERN = /^[a-z](?:[a-z0-9]|-(?!-)){0,38}[a-z0-9]$|^[a-z]$/;
export const FLAG_NAME_MESSAGE = 'must be 1-40 chars of a-z, 0-9 and single hyphens, starting with a letter';
/** Variant names: 1-20 chars of a-z, 0-9 and hyphens. */
export const VARIANT_PATTERN = /^[a-z][a-z0-9-]{0,19}$/;
export const VARIANT_MESSAGE = 'must be 1-20 chars of a-z, 0-9 and hyphens, starting with a letter';
export const MAX_VARIANTS = 10;
/** Declared flags per app. */
export const MAX_FLAGS = 100;
/** Users one flag pins at most. */
export const MAX_FLAG_USERS = 100;

/** How long the SDK and the ingest keep a stage's rules before reading them again. */
export const FLAGS_CACHE_MS = 30_000;

/** A boolean flag's variants, internally: its value is `variant === 'true'`. */
export const BOOLEAN_VARIANTS = ['false', 'true'] as const;

/** What an experiment counts as a conversion: a declared `track()` event, or a view of a page (route). */
export const ExperimentGoal = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('event'), name: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('page'), route: Schema.String }),
]);
export type ExperimentGoal = typeof ExperimentGoal.Type;

const Percent = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

/** One flag's rules on one stage. */
export const FlagState = Schema.Struct({
  /** Declared variants, first is the default; absent for a boolean flag. */
  variants: Schema.optional(Schema.Array(Schema.String)),
  /** Off: every unit gets the default (`false`, or the first variant). */
  enabled: Schema.Boolean,
  /** Share of units, 0–100, that get `serve` (or a `split` variant); the rest get the default. */
  rollout: Percent,
  /** The variant units in the rollout get when there's no split: `true` (boolean) or the second variant by default. */
  serve: Schema.optional(Schema.String),
  /** Weights by variant for units in the rollout (an experiment's split); they needn't sum to 100. */
  split: Schema.optional(Schema.Record(Schema.String, Schema.Finite)),
  /** Fixed variants for some users, by email (lowercase) or user hash (`fingerprint([sub])`). */
  users: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** Bucketing salt: a new one reshuffles who gets what (a new experiment). */
  salt: Schema.String,
  /** The running experiment, if any. */
  experiment: Schema.optional(
    Schema.Struct({ id: Schema.String, goal: ExperimentGoal, startedAt: Schema.Finite }),
  ),
});
export type FlagState = typeof FlagState.Type;

/** A stage's flags, as the control plane writes them for the SDK and the ingest. */
export const FlagsDocument = Schema.Struct({
  v: Schema.Literal(1),
  updatedAt: Schema.Finite,
  flags: Schema.Record(Schema.String, FlagState),
});
export type FlagsDocument = typeof FlagsDocument.Type;

/** Who a flag is evaluated for. */
export interface FlagUnit {
  /** The signed-in user's hash (`fingerprint([sub])`). */
  user?: string | undefined;
  /** The signed-in user's email, for `users` overrides. */
  email?: string | undefined;
  /** The browser session (`SESSION_HEADER`, or the ingest's own). */
  sid?: string | undefined;
  /** Anything else stable the caller chooses (a worker job's user or account id). */
  key?: string | undefined;
}

export interface FlagEvaluation {
  /** The variant: `'true'`/`'false'` for boolean flags. */
  variant: string;
  /** What app code sees: a boolean, or the variant. */
  value: boolean | string;
  reason: 'disabled' | 'override' | 'rollout' | 'split' | 'excluded' | 'no-unit' | 'unknown';
  /** What it was bucketed by: `user`, `session` or `key`. */
  unit?: 'user' | 'session' | 'key';
}

/** A flag's variants, the default first: its declared ones, or `false`, `true`. */
export const flagVariants = (s: Pick<FlagState, 'variants'>): ReadonlyArray<string> =>
  s.variants ?? BOOLEAN_VARIANTS;

/** Enough of an email to pin a user by: one `@`, no spaces, no quotes. */
const EMAIL = /^[^\s@"\\]{1,64}@[^\s@"\\]{1,190}$/;
/** A user hash as `req` lines carry it (`fingerprint([sub])`). */
const USER_HASH = /^[0-9a-f]{8}$/;

/** Whether a flag can pin `who`: the email someone signs in with, or their user hash. */
export const isFlagUser = (who: string): boolean => EMAIL.test(who) || USER_HASH.test(who);

const valueOf = (s: Pick<FlagState, 'variants'>, variant: string): boolean | string =>
  s.variants ? variant : variant === 'true';

/** A flag's default: off, or its first variant. */
export function flagDefault(s: Pick<FlagState, 'variants'>): FlagEvaluation {
  const variant = flagVariants(s)[0]!;
  return { variant, value: valueOf(s, variant), reason: 'disabled' };
}

/** A unit's bucket for one flag and salt, in [0, 100). */
export function flagBucket(flag: string, salt: string, unit: string, purpose = ''): number {
  return (fnv1a(`${flag}:${salt}:${purpose}:${unit}`) / 2 ** 32) * 100;
}

/** Evaluate one flag for one unit. */
export function evaluateFlag(flag: string, state: FlagState | undefined, unit: FlagUnit): FlagEvaluation {
  if (!state) return { ...flagDefault({}), reason: 'unknown' };
  const variants = flagVariants(state);
  const fallback = flagDefault(state);
  if (!state.enabled) return fallback;
  const override =
    (unit.email && state.users?.[unit.email.toLowerCase()]) || (unit.user && state.users?.[unit.user]);
  if (override && variants.includes(override))
    return { variant: override, value: valueOf(state, override), reason: 'override' };
  const [by, id] = unit.user
    ? (['user', unit.user] as const)
    : unit.key
      ? (['key', unit.key] as const)
      : unit.sid
        ? (['session', unit.sid] as const)
        : [undefined, undefined];
  if (!by) return { ...fallback, reason: 'no-unit' };
  if (flagBucket(flag, state.salt, id) >= state.rollout) return { ...fallback, reason: 'excluded', unit: by };
  const split = state.split && Object.entries(state.split).filter(([v, w]) => w > 0 && variants.includes(v));
  if (split?.length) {
    const total = split.reduce((a, [, w]) => a + w, 0);
    const at = (flagBucket(flag, state.salt, id, 'split') / 100) * total;
    let seen = 0;
    for (const [variant, weight] of split) {
      seen += weight;
      if (at < seen) return { variant, value: valueOf(state, variant), reason: 'split', unit: by };
    }
    const last = split[split.length - 1]![0];
    return { variant: last, value: valueOf(state, last), reason: 'split', unit: by };
  }
  const serve = state.serve && variants.includes(state.serve) ? state.serve : (variants[1] ?? variants[0]!);
  return { variant: serve, value: valueOf(state, serve), reason: 'rollout', unit: by };
}

/** Every flag in a document, evaluated for one unit: what the ingest answers a view with. */
export function evaluateFlags(
  doc: FlagsDocument | undefined,
  unit: FlagUnit,
): Record<string, boolean | string> {
  const out: Record<string, boolean | string> = {};
  for (const [name, state] of Object.entries(doc?.flags ?? {}))
    out[name] = evaluateFlag(name, state, unit).value;
  return out;
}

/** A new flag's rules: off, nobody in the rollout. */
export function newFlagState(variants: readonly string[] | undefined, salt: string): FlagState {
  return { ...(variants ? { variants: [...variants] } : {}), enabled: false, rollout: 0, salt };
}
