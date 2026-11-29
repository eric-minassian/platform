/**
 * Feature flags' rules per stage (`plat.config.ts` `flags`) and experiments
 * on them. The rules are items of the state table (records.ts: who changed
 * them and when); what the SDK and the analytics ingest read is the stage's
 * `FlagsDocument` in the telemetry table (`telemetryKeys.flags`), rebuilt
 * from the rules on every change, after every deploy and after a rollback.
 * The document holds the flags the live deployment declares; rules of a flag
 * it no longer declares are kept, out of the document, until they're removed,
 * so declaring it again brings them back.
 *
 * The transitions are pure (tested); `Flags` does the I/O.
 */
import { DeleteCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import {
  ANALYTICS_EVENT_PATTERN,
  BOOLEAN_VARIANTS,
  type Experiment,
  type ExperimentGoal,
  FLAGS_SK,
  type FlagsDocument,
  type FlagState,
  newFlagState,
  type ResolvedManifest,
  type StartExperimentRequest,
  telemetryKeys,
  type UpdateFlagRequest,
} from '@ericminassian/platform-core';
import { Context, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { Aws, AwsError, tryAws } from './aws.ts';
import { Settings } from './config.ts';
import type { FlagItem } from './records.ts';
import { Store } from './store.ts';

/** Declared flags, as a resolved manifest has them. */
export type DeclaredFlags = ResolvedManifest['flags'];

/** A flag's variants: its declared ones, or `false`, `true`. */
export const variantsOf = (state: Pick<FlagState, 'variants'>): ReadonlyArray<string> =>
  state.variants ?? BOOLEAN_VARIANTS;

/** Overrides a flag keeps at most. */
export const MAX_FLAG_USERS = 100;

/** A user hash as `req` lines carry it (`fingerprint([sub])`). */
const USER_HASH = /^[0-9a-f]{8}$/;
/** Enough of an email to pin a user by: one `@`, no spaces, no quotes. */
const EMAIL = /^[^\s@"\\]{1,64}@[^\s@"\\]{1,190}$/;

/** A random bucketing salt: a new one reshuffles who gets what. */
export function newSalt(): string {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

const sameVariants = (a: ReadonlyArray<string> | undefined, b: ReadonlyArray<string> | undefined) =>
  (a ?? []).length === (b ?? []).length && (a ?? []).every((v, i) => v === b?.[i]);

const without = <T extends object, K extends keyof T>(o: T, ...keys: K[]): Omit<T, K> => {
  const out = { ...o };
  for (const k of keys) delete out[k];
  return out;
};

/**
 * A flag's rules after its declared variants changed (pure): the served
 * variant, a split's weights and overrides naming variants it no longer has
 * are dropped.
 */
export function withVariants(state: FlagState, variants: ReadonlyArray<string> | undefined): FlagState {
  const next: FlagState = variants ? { ...state, variants: [...variants] } : without(state, 'variants');
  const known = new Set(variantsOf(next));
  const split = next.split && Object.fromEntries(Object.entries(next.split).filter(([v]) => known.has(v)));
  const users = next.users && Object.fromEntries(Object.entries(next.users).filter(([, v]) => known.has(v)));
  return {
    ...without(next, 'serve', 'split', 'users'),
    ...(next.serve && known.has(next.serve) ? { serve: next.serve } : {}),
    ...(split && Object.keys(split).length ? { split } : {}),
    ...(users && Object.keys(users).length ? { users } : {}),
  };
}

/**
 * What a deploy does to a stage's rules (pure): a declared flag without
 * rules gets new ones (off), and one whose variants changed is updated.
 * Rules of flags the deployment doesn't declare stay as they are.
 */
export function syncFlags(
  rules: ReadonlyArray<FlagItem>,
  declared: DeclaredFlags,
  o: {
    readonly app: string;
    readonly stage: string;
    readonly now: string;
    readonly by: string;
    readonly salt: () => string;
  },
): { readonly create: FlagItem[]; readonly update: FlagItem[] } {
  const byName = new Map(rules.map((r) => [r.name, r]));
  const create: FlagItem[] = [];
  const update: FlagItem[] = [];
  for (const [name, decl] of Object.entries(declared)) {
    const rule = byName.get(name);
    if (!rule) {
      create.push({
        app: o.app,
        stage: o.stage,
        name,
        state: newFlagState(decl.variants, o.salt()),
        updatedAt: o.now,
        updatedBy: o.by,
      });
    } else if (!sameVariants(rule.state.variants, decl.variants)) {
      update.push({
        ...rule,
        state: withVariants(rule.state, decl.variants),
        updatedAt: o.now,
        updatedBy: o.by,
      });
    }
  }
  return { create, update };
}

/**
 * The flags a stage's document holds while one deployment replaces another
 * (pure): both deployments' flags, so the new code finds its new flags (a
 * missing one reads as off, the wrong type for a flag with variants) and the
 * code still serving keeps the ones it is dropping. A flag both declare keeps
 * the live deployment's variants until the new one is live.
 */
export function flagsDuring(live: DeclaredFlags, next: DeclaredFlags): DeclaredFlags {
  return { ...next, ...live };
}

/** The stage's document (pure): the rules of the flags `declared` names. */
export function flagsDocument(
  rules: ReadonlyArray<FlagItem>,
  declared: DeclaredFlags,
  updatedAt: number,
): FlagsDocument {
  return {
    v: 1,
    updatedAt,
    flags: Object.fromEntries(rules.filter((r) => r.name in declared).map((r) => [r.name, r.state])),
  };
}

/** Rules a flag has before anyone set them: what a declared flag without rules is shown with. */
export const defaultRules = (variants: ReadonlyArray<string> | undefined): FlagState =>
  newFlagState(variants, '');

/**
 * A change to a flag's rules (pure): the new rules, or why it can't be made.
 * A running experiment owns whether the flag is on, its rollout and what it
 * serves; overrides can still change.
 */
export function updateFlag(
  state: FlagState,
  change: UpdateFlagRequest,
): FlagState | { readonly error: string } {
  const variants = variantsOf(state);
  if (state.experiment) {
    const owned = (['enabled', 'rollout', 'serve'] as const).filter(
      (k) => change[k] !== undefined && change[k] !== state[k],
    );
    if (owned.length)
      return {
        error: `experiment ${state.experiment.id} is running on this flag and sets its ${owned.join(', ')}; stop it first`,
      };
  }
  if (change.serve !== undefined && !variants.includes(change.serve))
    return { error: `serve must be one of ${variants.join(', ')}` };
  let users: Record<string, string> | undefined;
  if (change.users !== undefined) {
    const entries = Object.entries(change.users);
    if (entries.length > MAX_FLAG_USERS) return { error: `a flag pins at most ${MAX_FLAG_USERS} users` };
    users = {};
    for (const [key, variant] of entries) {
      const who = key.trim().toLowerCase();
      if (!USER_HASH.test(who) && !EMAIL.test(who))
        return { error: `${JSON.stringify(key)} is neither an email nor a user hash` };
      if (!variants.includes(variant))
        return { error: `${key} must get one of ${variants.join(', ')}, not ${JSON.stringify(variant)}` };
      users[who] = variant;
    }
  }
  const next: FlagState = {
    ...state,
    ...(change.enabled !== undefined ? { enabled: change.enabled } : {}),
    ...(change.rollout !== undefined ? { rollout: change.rollout } : {}),
    ...(change.serve !== undefined ? { serve: change.serve } : {}),
  };
  if (users === undefined) return next;
  return Object.keys(users).length ? { ...next, users } : without(next, 'users');
}

/** Why a goal can't be measured on the stage, or undefined. */
export function checkGoal(goal: ExperimentGoal, events: ReadonlyArray<string>): string | undefined {
  if (goal.kind === 'event') {
    if (!ANALYTICS_EVENT_PATTERN.test(goal.name) || !events.includes(goal.name))
      return `the goal must be an event the live deployment declares in analytics.events${events.length ? ` (${events.join(', ')})` : ''}`;
    return undefined;
  }
  return checkRoute(goal.route);
}

/** Why a page route can't be queried, or undefined. */
export function checkRoute(route: string): string | undefined {
  return !route.startsWith('/') || route.length > 300 || /["\\\p{Cc}\u2028\u2029]/u.test(route)
    ? `route ${JSON.stringify(route)} must be a page path like /board or /items/:id`
    : undefined;
}

/**
 * Starting an experiment on a flag (pure): a new salt reshuffles units, the
 * flag turns on, and units in the rollout are split by weight (equal by
 * default). Answers the new rules and the experiment, or why it can't start.
 */
export function startExperiment(
  state: FlagState,
  request: StartExperimentRequest,
  o: {
    readonly id: string;
    readonly flag: string;
    readonly stage: string;
    readonly now: number;
    readonly by: string;
    readonly salt: string;
    readonly events: ReadonlyArray<string>;
  },
): { readonly state: FlagState; readonly experiment: Experiment } | { readonly error: string } {
  if (state.experiment) return { error: `experiment ${state.experiment.id} is already running on this flag` };
  const goalProblem = checkGoal(request.goal, o.events);
  if (goalProblem) return { error: goalProblem };
  const variants = variantsOf(state);
  const equal = Math.round((100 / variants.length) * 100) / 100;
  const split = request.split ?? Object.fromEntries(variants.map((v) => [v, equal]));
  for (const [variant, weight] of Object.entries(split)) {
    if (!variants.includes(variant))
      return { error: `the split names ${variant}, which isn't one of ${variants.join(', ')}` };
    if (!Number.isFinite(weight) || weight < 0) return { error: 'split weights are numbers of at least 0' };
  }
  if (Object.values(split).filter((w) => w > 0).length < 2)
    return { error: 'an experiment splits units between at least two variants' };
  const rollout = request.rollout ?? 100;
  const startedAt = new Date(o.now).toISOString();
  return {
    state: {
      ...without(state, 'serve'),
      enabled: true,
      rollout,
      split,
      salt: o.salt,
      experiment: { id: o.id, goal: request.goal, startedAt: o.now },
    },
    experiment: {
      id: o.id,
      flag: o.flag,
      stage: o.stage,
      goal: request.goal,
      variants: [...variants],
      split,
      rollout,
      startedAt,
      startedBy: o.by,
      status: 'running',
    },
  };
}

/**
 * Stopping a flag's experiment (pure): `ship` serves that variant to every
 * unit; without it the flag turns off. The split goes; the salt stays.
 */
export function stopExperiment(
  state: FlagState,
  experiment: Experiment,
  o: { readonly ship?: string | undefined; readonly now: number; readonly by: string },
): { readonly state: FlagState; readonly experiment: Experiment } | { readonly error: string } {
  if (experiment.status !== 'running') return { error: `experiment ${experiment.id} has already stopped` };
  const variants = variantsOf(state);
  if (o.ship !== undefined && !variants.includes(o.ship))
    return { error: `ship must be one of ${variants.join(', ')}` };
  const rest = without(state, 'experiment', 'split');
  const stopped: Experiment = {
    ...experiment,
    status: 'stopped',
    stoppedAt: new Date(o.now).toISOString(),
    stoppedBy: o.by,
    ...(o.ship !== undefined ? { shipped: o.ship } : {}),
  };
  // Only the flag's own experiment moves its rules (one stopped some other way has left them).
  if (state.experiment?.id !== experiment.id) return { state, experiment: stopped };
  return {
    state:
      o.ship !== undefined
        ? { ...rest, enabled: true, rollout: 100, serve: o.ship }
        : { ...rest, enabled: false },
    experiment: stopped,
  };
}

/** Someone changed a flag's rules between this read and this write. */
export class FlagChanged extends Schema.TaggedError<FlagChanged, { readonly brand: unique symbol }>()(
  'FlagChanged',
  {},
) {}

export class Flags extends Context.Service<
  Flags,
  {
    /** The flags the stage's live deployment declares (empty without one). */
    declared(app: string, stage: string): Effect.Effect<DeclaredFlags>;
    /**
     * Writes a flag's rules if they are as `previous` read them (none: no
     * rules yet), then the stage's document. Fails with `FlagChanged` when
     * someone else wrote them first.
     */
    save(next: FlagItem, previous: FlagItem | undefined): Effect.Effect<void, FlagChanged>;
    /** Deletes a flag's rules and rebuilds the document. */
    remove(app: string, stage: string, name: string): Effect.Effect<void>;
    /**
     * After a deploy or a rollback: rules for newly declared flags, variants
     * brought up to date, and the document rebuilt for `declared`. Answers
     * the flags that got new rules.
     */
    sync(
      app: string,
      stage: string,
      declared: DeclaredFlags,
      by: string,
    ): Effect.Effect<ReadonlyArray<string>>;
    /** Deletes a stage's rules, experiments and document (a destroyed stage). */
    removeStage(app: string, stage: string): Effect.Effect<void>;
  }
>()('@ericminassian/platform-control-plane/Flags') {
  static readonly layer: Layer.Layer<Flags, never, Aws | Settings | Store> = Layer.effect(
    Flags,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const settings = yield* Settings;
      const store = yield* Store;

      const declared = Effect.fn('Flags.declared')(function* (app: string, stage: string) {
        const current = Option.flatMapNullishOr(
          yield* store.getStage(app, stage),
          (s) => s.currentDeployment,
        );
        if (Option.isNone(current)) return {};
        const deployment = yield* store.getAppDeployment(app, current.value);
        return Option.getOrUndefined(deployment)?.manifest?.flags ?? {};
      });

      /**
       * Writes the document from the rules as read now. The time is taken
       * before the read and the write applies only over an older document,
       * so of two changes racing, the one that read later wins.
       */
      const writeDocument = Effect.fnUntraced(function* (app: string, stage: string, flags: DeclaredFlags) {
        const { telemetryTable } = yield* settings.runtime;
        const at = DateTime.toEpochMillis(yield* DateTime.now);
        const doc = flagsDocument(yield* store.listFlags(app, stage), flags, at);
        yield* tryAws(() =>
          aws.ddb().send(
            new PutCommand({
              TableName: telemetryTable,
              Item: {
                pk: telemetryKeys.flags(app, stage),
                sk: FLAGS_SK,
                doc: JSON.stringify(doc),
                updatedAt: at,
              },
              ConditionExpression: 'attribute_not_exists(pk) OR #u < :u',
              ExpressionAttributeNames: { '#u': 'updatedAt' },
              ExpressionAttributeValues: { ':u': at },
            }),
          ),
        ).pipe(Effect.catchIf(AwsError.is('ConditionalCheckFailedException'), () => Effect.void));
      }, Effect.orDie);

      const save = Effect.fn('Flags.save')(function* (next: FlagItem, previous: FlagItem | undefined) {
        if (!(yield* store.putFlag(next, previous?.updatedAt))) return yield* new FlagChanged();
        return yield* writeDocument(next.app, next.stage, yield* declared(next.app, next.stage));
      });

      const remove = Effect.fn('Flags.remove')(function* (app: string, stage: string, name: string) {
        yield* store.deleteFlag(app, stage, name);
        yield* writeDocument(app, stage, yield* declared(app, stage));
      });

      const sync = Effect.fn('Flags.sync')(function* (
        app: string,
        stage: string,
        flags: DeclaredFlags,
        by: string,
      ) {
        const rules = yield* store.listFlags(app, stage);
        // An app without flags, then or now, has no document to write.
        if (rules.length === 0 && Object.keys(flags).length === 0) return [];
        const now = DateTime.formatIso(yield* DateTime.now);
        const plan = syncFlags(rules, flags, { app, stage, now, by, salt: newSalt });
        const before = new Map(rules.map((r) => [r.name, r.updatedAt]));
        // A flag someone changed meanwhile keeps their change; the document is rebuilt from what's stored.
        yield* Effect.forEach(
          [...plan.create, ...plan.update],
          (item) => store.putFlag(item, before.get(item.name)),
          { concurrency: 8, discard: true },
        );
        yield* writeDocument(app, stage, flags);
        return plan.create.map((f) => f.name);
      });

      const removeStage = Effect.fn('Flags.removeStage')(function* (app: string, stage: string) {
        const [rules, experiments] = yield* Effect.all(
          [store.listFlags(app, stage), store.listExperiments(app, stage)],
          { concurrency: 2 },
        );
        yield* Effect.forEach(rules, (r) => store.deleteFlag(app, stage, r.name), {
          concurrency: 8,
          discard: true,
        });
        yield* Effect.forEach(experiments, (x) => store.deleteExperiment(app, stage, x.id), {
          concurrency: 8,
          discard: true,
        });
        const { telemetryTable } = yield* settings.runtime;
        yield* tryAws(() =>
          aws.ddb().send(
            new DeleteCommand({
              TableName: telemetryTable,
              Key: { pk: telemetryKeys.flags(app, stage), sk: FLAGS_SK },
            }),
          ),
        ).pipe(Effect.orDie);
      });

      return Flags.of({ declared, save, remove, sync, removeStage });
    }),
  );
}
