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
  type FlagState,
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
import { Activity } from '../repos/activity.ts';
import { StageFlags } from '../repos/stage-flags.ts';
import { Access, stageOf } from './access.ts';
import { flagEvent } from './changes.ts';

/** How far back a flag's exposures are counted on its row. */
const HOUR_MS = 3_600_000;
const EXPOSURES_MS = 24 * HOUR_MS;

/** A flag's exposures by variant, an hour at a time from `from`. */
export interface Exposed {
  readonly from: number;
  readonly counts: Readonly<Record<string, ReadonlyArray<number>>>;
}

/** A flag as the API lists it (pure): its rules, or the defaults of a declared flag nobody set yet. */
export function flagSummary(
  name: string,
  rule: FlagItem | undefined,
  declared: DeclaredFlags,
  exposed: Exposed | undefined,
): FlagSummary {
  const variants = declared[name]?.variants ?? rule?.state.variants;
  const description = declared[name]?.description;
  return {
    name,
    ...(description ? { description } : {}),
    ...(variants ? { variants: [...variants] } : {}),
    declared: name in declared,
    state: rule?.state ?? defaultRules(declared[name]?.variants),
    ...(rule ? { updatedAt: rule.updatedAt, updatedBy: rule.updatedBy } : {}),
    exposures: Object.fromEntries(
      Object.entries(exposed?.counts ?? {}).map(([variant, counts]) => [
        variant,
        counts.reduce((n, each) => n + each, 0),
      ]),
    ),
    ...(exposed === undefined
      ? {}
      : {
          exposureHours: {
            from: new Date(exposed.from).toISOString(),
            counts: Object.fromEntries(Object.entries(exposed.counts).map(([v, counts]) => [v, [...counts]])),
          },
        }),
  };
}

const publicExperiment = ({ app: _, ...experiment }: ExperimentItem): Experiment => experiment;

const isBoolean = (variants: ReadonlyArray<string>) =>
  variants.length === BOOLEAN_VARIANTS.length && variants.every((v, i) => v === BOOLEAN_VARIANTS[i]);

/** What starting or stopping an experiment changed in its flag's rules, its own part aside. */
const rulesChanged = (flag: string, before: FlagState, after: FlagState) =>
  flagEvent(flag, before, after).changes?.filter((c) => c.path !== 'experiment');

const changedMeanwhile = (name: string) =>
  new Conflict({ code: 'changed', message: `flag ${name} changed meanwhile; read it again and retry` });

export const FlagsLive = HttpApiBuilder.group(
  PlatformApi,
  'flags',
  Effect.fn(function* (handlers) {
    const access = yield* Access;
    const activity = yield* Activity;
    const analytics = yield* Analytics;
    const flags = yield* Flags;
    const flagRepo = yield* StageFlags;

    /** The app (the caller manages it) and validated stage. */
    const scope = Effect.fnUntraced(function* (app: string, stage: string | undefined) {
      const found = yield* access.memberApp(app);
      return { app: found.app.name, stage: stageOf(stage), member: found.member };
    });

    const flagName = (name: string) =>
      FLAG_NAME_PATTERN.test(name)
        ? Effect.succeed(name)
        : Effect.fail(BadRequest.of(`no flag is named ${name}`));

    const exposuresOf = Effect.fnUntraced(function* (app: string, stage: string) {
      const now = yield* Clock.currentTimeMillis;
      const from = now - EXPOSURES_MS;
      const byFlag = yield* analytics.exposures(app, stage, from, now);
      return (flag: string): Exposed | undefined => {
        const counts = byFlag.get(flag);
        return counts === undefined ? undefined : { from: Math.floor(from / HOUR_MS) * HOUR_MS, counts };
      };
    });

    /** A flag's rules and declaration; not found when it has neither. */
    const found = Effect.fnUntraced(function* (app: string, stage: string, name: string) {
      const [rule, declared] = yield* Effect.all(
        [flagRepo.get(app, stage, yield* flagName(name)), flags.declared(app, stage)],
        { concurrency: 2 },
      );
      if (Option.isNone(rule) && !(name in declared)) return yield* NotFound.of(`flag ${name}`);
      return { rule: Option.getOrUndefined(rule), declared };
    });

    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

    const experimentOf = Effect.fnUntraced(function* (app: string, stage: string, id: string) {
      const x = yield* flagRepo.getExperiment(app, stage, id);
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
      list: Effect.fn('flags.list')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        const [rules, declared, exposures] = yield* Effect.all(
          [flagRepo.list(app, stage), flags.declared(app, stage), exposuresOf(app, stage)],
          { concurrency: 'unbounded' },
        );
        const byName = new Map(rules.map((r) => [r.name, r]));
        const names = [...new Set([...Object.keys(declared), ...byName.keys()])].toSorted();
        return {
          stage,
          flags: names.map((name) => flagSummary(name, byName.get(name), declared, exposures(name))),
        };
      }),

      update: Effect.fn('flags.update')(function* ({ params, query, payload }) {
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
        // One nobody had set was its declaration's defaults: that's what reverting goes back to.
        yield* activity.record(app, {
          stage,
          actor: member.github,
          ...flagEvent(params.flag, current, next),
        });
        const exposures = yield* exposuresOf(app, stage);
        return flagSummary(params.flag, item, declared, exposures(params.flag));
      }),

      remove: Effect.fn('flags.remove')(function* ({ params, query }) {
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
          const x = yield* flagRepo.getExperiment(app, stage, running.id);
          if (Option.isSome(x) && x.value.status === 'running') {
            const stopped = stopExperiment(rule.state, x.value, {
              now: yield* Clock.currentTimeMillis,
              by: member.github,
            });
            if (!('error' in stopped)) yield* flagRepo.putExperiment({ ...x.value, ...stopped.experiment });
          }
        }
        yield* flags.remove(app, stage, params.flag);
        // Its experiment is over: rules that came back would name one that isn't running.
        const { experiment: _over, ...rules } = rule.state;
        return yield* Effect.asVoid(
          activity.record(app, {
            stage,
            actor: member.github,
            ...flagEvent(params.flag, rules, undefined),
          }),
        );
      }),

      experiments: Effect.fn('flags.experiments')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        // A running one's results come with the list, so its flag's page shows them without a second
        // read. One whose results fail is listed without them: its page reads them alone, with Retry.
        const experiments = yield* Effect.forEach(
          yield* flagRepo.listExperiments(app, stage),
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

      startExperiment: Effect.fn('flags.startExperiment')(function* ({ params, query, payload }) {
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
        yield* flagRepo.putExperiment({ app, ...started.experiment });
        yield* activity.record(app, {
          stage,
          actor: member.github,
          kind: 'experiment.start',
          target: params.flag,
          changes: rulesChanged(params.flag, current, started.state),
        });
        return started.experiment;
      }),

      stopExperiment: Effect.fn('flags.stopExperiment')(function* ({ params, query, payload }) {
        const { app, stage, member } = yield* scope(params.app, query.stage);
        const x = yield* experimentOf(app, stage, params.id);
        const rule = Option.getOrUndefined(yield* flagRepo.get(app, stage, x.flag));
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
            .save({ ...rule, state: stopped.state, updatedAt: yield* nowIso, updatedBy: member.github }, rule)
            .pipe(Effect.catchTag('FlagChanged', () => changedMeanwhile(x.flag)));
        }
        yield* flagRepo.putExperiment({ app, ...stopped.experiment });
        yield* activity.record(app, {
          stage,
          actor: member.github,
          kind: 'experiment.stop',
          target: x.flag,
          changes: rulesChanged(x.flag, state, stopped.state),
          ...(payload.ship === undefined ? {} : { note: `Shipped ${payload.ship}` }),
        });
        return stopped.experiment;
      }),

      experiment: Effect.fn('flags.experiment')(function* ({ params, query }) {
        const { app, stage } = yield* scope(params.app, query.stage);
        return yield* resultsOf(app, stage, yield* experimentOf(app, stage, params.id));
      }),
    });
  }),
);
