/**
 * What each stage's live deployment declares for analytics (its events and
 * flags), which the telemetry processor checks `track` and `exposure` lines
 * against. Kept a minute per stage, about one batch: a deploy that declares a
 * new event gets its rows a minute later at most.
 */
import { BOOLEAN_VARIANTS, type ResolvedManifest, type TelemetryEvent } from '@ericminassian/platform-core';
import { Cache, Context, Effect, Layer, Option } from 'effect';
import { Deployments } from '../repos/deployments.ts';
import { Stages } from '../repos/stages.ts';
import type { AnalyticsLookup, StageAnalytics } from './aggregate.ts';

/** A manifest's analytics declarations (pure); undefined without `analytics`. */
export function stageAnalyticsOf(manifest: ResolvedManifest | undefined): StageAnalytics | undefined {
  if (!manifest?.analytics) return undefined;
  return {
    events: new Set(manifest.analytics.events),
    flags: new Map(Object.entries(manifest.flags).map(([name, f]) => [name, f.variants ?? BOOLEAN_VARIANTS])),
  };
}

/** The stages of a batch whose lines are checked against declarations (`track`, `exposure`). */
export function checkedStages(
  events: ReadonlyArray<TelemetryEvent>,
): ReadonlyArray<readonly [string, string]> {
  const seen = new Map<string, readonly [string, string]>();
  for (const e of events)
    if (e.t === 'track' || e.t === 'exposure') seen.set(`${e.app}/${e.stage}`, [e.app, e.stage]);
  return [...seen.values()];
}

export class DeclaredAnalytics extends Context.Service<
  DeclaredAnalytics,
  {
    /** The declarations of every stage in the batch that has lines to check. */
    lookup(events: ReadonlyArray<TelemetryEvent>): Effect.Effect<AnalyticsLookup>;
  }
>()('@ericminassian/platform-control-plane/DeclaredAnalytics') {
  static readonly layer: Layer.Layer<DeclaredAnalytics, never, Deployments | Stages> = Layer.effect(
    DeclaredAnalytics,
    Effect.gen(function* () {
      const deploymentRepo = yield* Deployments;
      const stageRepo = yield* Stages;
      const cache = yield* Cache.make({
        capacity: 2_000,
        timeToLive: '1 minute',
        lookup: (key: string) =>
          Effect.gen(function* () {
            const [app = '', stage = ''] = key.split('/');
            const current = Option.flatMapNullishOr(
              yield* stageRepo.get(app, stage),
              (s) => s.currentDeployment,
            );
            if (Option.isNone(current)) return undefined;
            const deployment = yield* deploymentRepo.getWithManifest(app, current.value);
            return stageAnalyticsOf(
              Option.getOrUndefined(Option.flatMapNullishOr(deployment, (d) => d.manifest)),
            );
          }),
      });

      const lookup = Effect.fn('DeclaredAnalytics.lookup')(function* (events: ReadonlyArray<TelemetryEvent>) {
        const stages = checkedStages(events);
        const found = yield* Effect.forEach(
          stages,
          ([app, stage]) =>
            Effect.map(Cache.get(cache, `${app}/${stage}`), (a) => [`${app}/${stage}`, a] as const),
          { concurrency: 8 },
        );
        const byStage = new Map(found);
        return ((app, stage) => byStage.get(`${app}/${stage}`)) satisfies AnalyticsLookup;
      });

      return DeclaredAnalytics.of({ lookup });
    }),
  );
}
