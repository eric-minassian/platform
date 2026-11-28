/**
 * Feature flags' rules per stage and experiments on them (`FlagsApi`).
 * Members change flags of the apps they manage, as they do alert rules; a
 * change reaches servers and browsers within `FLAGS_CACHE_MS`. The rules'
 * transitions are flags.ts's, the results' statistics experiments.ts's.
 */
import {
  BOOLEAN_VARIANTS,
  type Experiment,
  FLAG_NAME_PATTERN,
  type FlagSummary,
  newId,
} from '@ericminassian/platform-core';
import { BadRequest, Conflict, NotFound, PlatformApi } from '@ericminassian/platform-core/platform-api';
import { Clock, DateTime, Effect, Option } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { Analytics } from '../analytics/service.ts';
import { experimentResults } from '../experiments.ts';
import {
  type DeclaredFlags,
  defaultRules,
  Flags,
  newSalt,
  startExperiment,
  stopExperiment,
  updateFlag,
} from '../flags.ts';
import type { ExperimentItem, FlagItem } from '../records.ts';
import { Store } from '../store.ts';
import { Access, stageParam } from './access.ts';

/** How far back a flag's exposures are counted on its row. */
const EXPOSURES_MS = 24 * 3_600_000;

/** A flag as the API lists it (pure): its rules, or the defaults of a declared flag nobody set yet. */
export function flagSummary(
  name: string,
  rule: FlagItem | undefined,
  declared: DeclaredFlags,
  exposures: Readonly<Record<string, number>> | undefined,
): FlagSummary {
  const variants = declared[name]?.variants ?? rule?.state.variants;
  return {
    name,
    ...(variants ? { variants: [...variants] } : {}),
    declared: name in declared,
    state: rule?.state ?? defaultRules(declared[name]?.variants),
    ...(rule ? { updatedAt: rule.updatedAt, updatedBy: rule.updatedBy } : {}),
    exposures: { ...exposures },
  };
}

const publicExperiment = ({ app: _, ...experiment }: ExperimentItem): Experiment => experiment;

const isBoolean = (variants: ReadonlyArray<string>) =>
  variants.length === BOOLEAN_VARIANTS.length && variants.every((v, i) => v === BOOLEAN_VARIANTS[i]);

const changedMeanwhile = (name: string) =>
  new Conflict({ code: 'changed', message: `flag ${name} changed meanwhile; read it again and retry` });

export const FlagsLive = HttpApiBuilder.group(
  PlatformApi,
  'flags',
  Effect.fn(function* (handlers) {
    const access = yield* Access;
    const analytics = yield* Analytics;
    const flags = yield* Flags;
    const store = yield* Store;

    /** The app (the caller manages it) and validated stage. */
    const scope = Effect.fnUntraced(function* (app: string, stage: string | undefined) {
      const found = yield* access.memberApp(app);
      return { app: found.app.name, stage: yield* stageParam(stage), member: found.member };
    });

    const flagName = (name: string) =>
      FLAG_NAME_PATTERN.test(name)
        ? Effect.succeed(name)
        : Effect.fail(BadRequest.of(`no flag is named ${name}`));

    const exposuresOf = Effect.fnUntraced(function* (app: string, stage: string) {
      const now = yield* Clock.currentTimeMillis;
      return yield* analytics.exposures(app, stage, now - EXPOSURES_MS, now);
    });

    /** A flag's rules and declaration; not found when it has neither. */
    const found = Effect.fnUntraced(function* (app: string, stage: string, name: string) {
      const [rule, declared] = yield* Effect.all(
        [store.getFlag(app, stage, yield* flagName(name)), flags.declared(app, stage)],
        { concurrency: 2 },
      );
      if (Option.isNone(rule) && !(name in declared)) return yield* NotFound.of(`flag ${name}`);
      return { rule: Option.getOrUndefined(rule), declared };
    });

    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

    const experimentOf = Effect.fnUntraced(function* (app: string, stage: string, id: string) {
      const x = yield* store.getExperiment(app, stage, id);
      if (Option.isNone(x)) return yield* NotFound.of(`experiment ${id}`);
      return x.value;
    });

    /** Exposures and conversions per variant from its start to its stop, or to now while it runs. */
    const resultsOf = Effect.fnUntraced(function* (app: string, stage: string, x: ExperimentItem) {
      const now = yield* Clock.currentTimeMillis;
      const from = Date.parse(x.startedAt);
      const to = x.stoppedAt ? Date.parse(x.stoppedAt) : now;
      const counts = yield* analytics.experimentCounts(app, stage, x, from, Math.max(from + 1, to));
      return experimentResults(publicExperiment(x), counts);
    });

    return handlers.handleAll({
      list: ({ params, query }) =>
        Effect.gen(function* () {
          const { app, stage } = yield* scope(params.app, query.stage);
          const [rules, declared, exposures] = yield* Effect.all(
            [store.listFlags(app, stage), flags.declared(app, stage), exposuresOf(app, stage)],
            { concurrency: 'unbounded' },
          );
          const byName = new Map(rules.map((r) => [r.name, r]));
          const names = [...new Set([...Object.keys(declared), ...byName.keys()])].toSorted();
          return {
            stage,
            flags: names.map((name) => flagSummary(name, byName.get(name), declared, exposures.get(name))),
          };
        }),

      update: ({ params, query, payload }) =>
        Effect.gen(function* () {
          const { app, stage, member } = yield* scope(params.app, query.stage);
          const { rule, declared } = yield* found(app, stage, params.flag);
          const current = rule?.state ?? {
            ...defaultRules(declared[params.flag]?.variants),
            salt: newSalt(),
          };
          const next = updateFlag(current, payload);
          if ('error' in next)
            return yield* current.experiment
              ? new Conflict({ code: 'experiment_running', message: next.error })
              : BadRequest.of(next.error);
          const item: FlagItem = {
            app,
            stage,
            name: params.flag,
            state: next,
            updatedAt: yield* nowIso,
            updatedBy: member.github,
          };
          yield* flags
            .save(item, rule)
            .pipe(Effect.catchTag('FlagChanged', () => changedMeanwhile(params.flag)));
          const exposures = yield* exposuresOf(app, stage);
          return flagSummary(params.flag, item, declared, exposures.get(params.flag));
        }),

      remove: ({ params, query }) =>
        Effect.gen(function* () {
          const { app, stage, member } = yield* scope(params.app, query.stage);
          const { rule, declared } = yield* found(app, stage, params.flag);
          if (params.flag in declared)
            return yield* new Conflict({
              code: 'declared',
              message: `the live deployment declares ${params.flag}: remove it from plat.config.ts and deploy first`,
            });
          if (!rule) return yield* NotFound.of(`flag ${params.flag}`);
          // An experiment on a flag that's gone has nothing left to measure.
          const running = rule.state.experiment;
          if (running) {
            const x = yield* store.getExperiment(app, stage, running.id);
            if (Option.isSome(x) && x.value.status === 'running') {
              const stopped = stopExperiment(rule.state, x.value, {
                now: yield* Clock.currentTimeMillis,
                by: member.github,
              });
              if (!('error' in stopped)) yield* store.putExperiment({ ...x.value, ...stopped.experiment });
            }
          }
          return yield* flags.remove(app, stage, params.flag);
        }),

      experiments: ({ params, query }) =>
        Effect.gen(function* () {
          const { app, stage } = yield* scope(params.app, query.stage);
          // A running one's results come with the list, so its flag's page shows them without a second
          // read. One whose results fail is listed without them: its page reads them alone, with Retry.
          const experiments = yield* Effect.forEach(
            yield* store.listExperiments(app, stage),
            (x) =>
              x.status === 'running'
                ? resultsOf(app, stage, x).pipe(
                    Effect.map(({ experiment, ...results }) => ({ ...experiment, results })),
                    Effect.orElseSucceed(() => publicExperiment(x)),
                  )
                : Effect.succeed(publicExperiment(x)),
            { concurrency: 'unbounded' },
          );
          return { experiments };
        }),

      startExperiment: ({ params, query, payload }) =>
        Effect.gen(function* () {
          const { app, stage, member } = yield* scope(params.app, query.stage);
          const { rule, declared } = yield* found(app, stage, params.flag);
          if (!(params.flag in declared))
            return yield* new Conflict({
              code: 'undeclared',
              message: `the live deployment doesn't declare ${params.flag}, so nothing would be served`,
            });
          const manifest = Option.getOrUndefined(yield* access.liveManifest(app, stage));
          const current = rule?.state ?? defaultRules(declared[params.flag]?.variants);
          const started = startExperiment(current, payload, {
            id: newId('x'),
            flag: params.flag,
            stage,
            now: yield* Clock.currentTimeMillis,
            by: member.github,
            salt: newSalt(),
            events: manifest?.analytics?.events ?? [],
          });
          if ('error' in started)
            return yield* current.experiment
              ? new Conflict({ code: 'experiment_running', message: started.error })
              : BadRequest.of(started.error);
          const item: FlagItem = {
            app,
            stage,
            name: params.flag,
            state: started.state,
            updatedAt: yield* nowIso,
            updatedBy: member.github,
          };
          yield* flags
            .save(item, rule)
            .pipe(Effect.catchTag('FlagChanged', () => changedMeanwhile(params.flag)));
          yield* store.putExperiment({ app, ...started.experiment });
          return started.experiment;
        }),

      stopExperiment: ({ params, query, payload }) =>
        Effect.gen(function* () {
          const { app, stage, member } = yield* scope(params.app, query.stage);
          const x = yield* experimentOf(app, stage, params.id);
          const rule = Option.getOrUndefined(yield* store.getFlag(app, stage, x.flag));
          // A flag whose rules were deleted still stops its experiment, with the variants it ran.
          const state = rule?.state ?? defaultRules(isBoolean(x.variants) ? undefined : x.variants);
          const stopped = stopExperiment(state, x, {
            ship: payload.ship,
            now: yield* Clock.currentTimeMillis,
            by: member.github,
          });
          if ('error' in stopped)
            return yield* x.status === 'running'
              ? BadRequest.of(stopped.error)
              : new Conflict({ code: 'stopped', message: stopped.error });
          if (rule && rule.state.experiment?.id === x.id) {
            yield* flags
              .save(
                { ...rule, state: stopped.state, updatedAt: yield* nowIso, updatedBy: member.github },
                rule,
              )
              .pipe(Effect.catchTag('FlagChanged', () => changedMeanwhile(x.flag)));
          }
          yield* store.putExperiment({ app, ...stopped.experiment });
          return stopped.experiment;
        }),

      experiment: ({ params, query }) =>
        Effect.gen(function* () {
          const { app, stage } = yield* scope(params.app, query.stage);
          return yield* resultsOf(app, stage, yield* experimentOf(app, stage, params.id));
        }),
    });
  }),
);
