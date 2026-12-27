/**
 * Every 5 minutes: fail deployments and destroys whose job died.
 *
 * The job runs in the worker, so a Lambda timeout, out-of-memory kill or a
 * lost async invoke leaves nothing to mark the deployment finished. The stage
 * would then show `deploying` (or `destroying`) forever and the CLI would poll
 * until it gave up. A job can't outlive the worker's 15-minute limit, so
 * anything still `queued`/`running` well past that is dead.
 *
 * An app being deleted whose last stage is gone goes too, where the job that
 * destroyed that stage didn't get to it (removal.ts).
 */
import type { DeploymentStatus } from '@ericminassian/platform-core';
import { Clock, Context, Effect, Layer } from 'effect';
import type { DeploymentSummary, StageItem } from '../records.ts';
import { Removal } from '../removal.ts';
import { Deployments } from '../repos/deployments.ts';
import { Stages } from '../repos/stages.ts';

/** Worker timeout (15 min) plus slack for queueing and clock skew. */
export const STUCK_AFTER_MS = 20 * 60_000;

const IN_FLIGHT: ReadonlySet<DeploymentStatus> = new Set(['queued', 'running']);

function startedAt(d: DeploymentSummary): number {
  return Date.parse(d.startedAt ?? d.createdAt);
}

/** In-flight deployments of `stage` that started before the cutoff (pure). */
export function stuckDeployments(
  deployments: ReadonlyArray<DeploymentSummary>,
  stage: string,
  now: number,
): DeploymentSummary[] {
  const cutoff = now - STUCK_AFTER_MS;
  return deployments.filter((d) => d.stage === stage && IN_FLIGHT.has(d.status) && startedAt(d) < cutoff);
}

/** Stages left in `status` since before the cutoff (pure). */
export function suspectStages(
  stages: ReadonlyArray<StageItem>,
  now: number,
  status: 'deploying' | 'destroying' = 'deploying',
): StageItem[] {
  const cutoff = now - STUCK_AFTER_MS;
  return stages.filter((s) => s.status === status && Date.parse(s.updatedAt) < cutoff);
}

export class Watchdog extends Context.Service<
  Watchdog,
  {
    /**
     * Fails stuck deployments and frees their stages, and those of stuck destroys, then removes the
     * apps whose deletion that left unfinished; answers `app/stage/id` of each failed deployment.
     */
    readonly run: Effect.Effect<{ readonly failed: ReadonlyArray<string> }>;
  }
>()('@ericminassian/platform-control-plane/Watchdog') {
  static readonly layer: Layer.Layer<Watchdog, never, Deployments | Removal | Stages> = Layer.effect(
    Watchdog,
    Effect.gen(function* () {
      const deploymentRepo = yield* Deployments;
      const removal = yield* Removal;
      const stageRepo = yield* Stages;

      const run = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const failed: string[] = [];
        const stages = yield* stageRepo.listAll;
        for (const stage of suspectStages(stages, now)) {
          const deployments = yield* deploymentRepo.list(stage.app, 50, stage.stage);
          // A newer deployment that is still within its time budget owns the stage.
          const fresh = deployments.some(
            (d) => d.stage === stage.stage && IN_FLIGHT.has(d.status) && startedAt(d) >= now - STUCK_AFTER_MS,
          );
          if (fresh) continue;
          for (const d of stuckDeployments(deployments, stage.stage, now)) {
            const marked = yield* deploymentRepo.update(
              d.app,
              d.id,
              {
                status: 'failed',
                finishedAt: new Date(now).toISOString(),
                error:
                  'the deploy job stopped without finishing (worker timeout or crash); redeploy to retry',
              },
              d.status,
            );
            if (marked) failed.push(`${d.app}/${d.stage}/${d.id}`);
          }
          yield* stageRepo.update(stage.app, stage.stage, {
            status: stage.currentDeployment ? 'active' : 'failed',
          });
          yield* Effect.logWarning('recovered a stuck stage').pipe(
            Effect.annotateLogs({ app: stage.app, stage: stage.stage }),
          );
        }
        for (const stage of suspectStages(stages, now, 'destroying')) {
          yield* stageRepo.update(stage.app, stage.stage, {
            status: 'failed',
            destroyError: 'the destroy job stopped without finishing (worker timeout or crash)',
          });
          yield* Effect.logWarning('recovered a stuck destroy').pipe(
            Effect.annotateLogs({ app: stage.app, stage: stage.stage }),
          );
        }
        yield* removal.finishAll;
        return { failed };
      }).pipe(Effect.withSpan('Watchdog.run'));

      return Watchdog.of({ run });
    }),
  );
}
