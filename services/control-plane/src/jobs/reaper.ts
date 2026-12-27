/** Daily: destroys preview stages nobody has deployed to for `previewTtlDays`. */
import { isPreviewStage } from '@ericminassian/platform-core';
import { Clock, Context, Effect, Layer } from 'effect';
import { Settings } from '../config.ts';
import type { StageItem } from '../records.ts';
import { Removal } from '../removal.ts';
import { Stages } from '../repos/stages.ts';

/** Live preview stages last updated before the TTL (pure). */
export function stalePreviews(stages: ReadonlyArray<StageItem>, ttlDays: number, now: number): StageItem[] {
  const cutoff = now - ttlDays * 86_400_000;
  return stages.filter(
    (s) =>
      isPreviewStage(s.stage) &&
      (s.status === 'active' || s.status === 'failed') &&
      Date.parse(s.updatedAt) < cutoff,
  );
}

export class Reaper extends Context.Service<
  Reaper,
  {
    /** Queues a destroy for each stale preview; answers `app/stage` of each. */
    readonly run: Effect.Effect<{ readonly destroyed: ReadonlyArray<string> }>;
  }
>()('@ericminassian/platform-control-plane/Reaper') {
  static readonly layer: Layer.Layer<Reaper, never, Removal | Settings | Stages> = Layer.effect(
    Reaper,
    Effect.gen(function* () {
      const removal = yield* Removal;
      const settings = yield* Settings;
      const stageRepo = yield* Stages;

      const run = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const { previewTtlDays } = settings.platform;
        const stale = stalePreviews(yield* stageRepo.listAll, previewTtlDays, now);
        for (const s of stale) {
          yield* Effect.logInfo('reaping stale preview').pipe(
            Effect.annotateLogs({ app: s.app, stage: s.stage, updatedAt: s.updatedAt }),
          );
          yield* removal.destroyStage(s.app, s.stage, {
            actor: 'platform',
            note: `No deploy for ${previewTtlDays} days`,
          });
        }
        return { destroyed: stale.map((s) => `${s.app}/${s.stage}`) };
      }).pipe(Effect.withSpan('Reaper.run'));

      return Reaper.of({ run });
    }),
  );
}
