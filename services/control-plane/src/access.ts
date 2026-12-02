/**
 * Who may open apps' stages, at the edge (core access.ts). A protected
 * stage's route carries an access key the router checks cookies against.
 *
 * The key is derived, not stored: from the platform's session key, the app,
 * the stage, the app's `accessEpoch` and a fingerprint of the platform's
 * members. So a new epoch (a changed policy, someone leaving the app's org,
 * a move to another org) or a change to `platform.config.ts` `members` gives
 * every protected stage a new key, which ends every cookie signed with the
 * old one, and whoever writes a route (a deploy, a rollback, `converge`)
 * writes the same key for the same app record.
 *
 * `converge` writes the keys an app's record calls for onto its live routes,
 * claiming each stage as a deploy does (`Stages.claimRoute`), so it never
 * writes over a route a deploy is changing; that deploy converges its stage
 * when it's done. The watchdog converges every app every five minutes, which
 * also catches what a race or a failed write left behind.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { type PlatformConfig, stageProtected } from '@ericminassian/platform-core';
import { Context, Effect, Layer, Option, Redacted } from 'effect';
import { Settings } from './config.ts';
import type { AppItem, StageItem } from './records.ts';
import { Apps } from './repos/apps.ts';
import { Stages } from './repos/stages.ts';
import { type DeployFailed, StageEngine } from './stage-engine.ts';

/** A fingerprint of the platform's members, in every access key: someone leaving ends their cookies. */
export function membersFingerprint(config: Pick<PlatformConfig, 'members'>): string {
  const logins = config.members.map((m) => m.github.toLowerCase()).toSorted();
  return createHmac('sha256', 'platform-members').update(logins.join(',')).digest('base64url').slice(0, 16);
}

/**
 * The access key a stage's route carries while its app protects it (pure);
 * null while it doesn't.
 */
export function accessKeyFor(
  secret: Uint8Array,
  app: Pick<AppItem, 'name' | 'access' | 'accessEpoch'>,
  stage: string,
  fingerprint: string,
): string | null {
  if (!stageProtected(app.access?.protect, stage)) return null;
  return createHmac('sha256', secret)
    .update(`access/${app.name}/${stage}/${app.accessEpoch ?? 0}/${fingerprint}`)
    .digest('base64url');
}

/** What converging an app did: stages whose route it changed, and those a deploy had. */
export interface Converged {
  readonly changed: ReadonlyArray<string>;
  readonly busy: ReadonlyArray<string>;
}

export class StageAccess extends Context.Service<
  StageAccess,
  {
    /** The key a deploy or rollback of the stage writes now. */
    keyFor(app: AppItem, stage: string): Effect.Effect<string | null>;
    /** Brings the app's live routes in line with its access. */
    converge(app: AppItem, stages?: ReadonlyArray<StageItem>): Effect.Effect<Converged, DeployFailed>;
    /**
     * Ends everyone's access to the app's protected stages (a new epoch), for
     * when someone lost theirs: left its org, or it moved. Nothing for an app
     * that protects none.
     */
    renew(app: string): Effect.Effect<void, DeployFailed>;
    /** Converges every app; the watchdog's. */
    readonly convergeAll: Effect.Effect<{ readonly changed: number; readonly failed: number }>;
  }
>()('@ericminassian/platform-control-plane/StageAccess') {
  static readonly layer: Layer.Layer<StageAccess, never, Settings | Apps | Stages | StageEngine> =
    Layer.effect(
      StageAccess,
      Effect.gen(function* () {
        const settings = yield* Settings;
        const appRepo = yield* Apps;
        const stageRepo = yield* Stages;
        const engine = yield* StageEngine;
        const fingerprint = membersFingerprint(settings.platform);

        const keyFor = (app: AppItem, stage: string) =>
          Effect.map(settings.sessionKey, (secret) =>
            accessKeyFor(Redacted.value(secret), app, stage, fingerprint),
          );

        /** `stages`: the app's, when the caller has read them already. */
        const converge = Effect.fn('StageAccess.converge')(function* (
          app: AppItem,
          stages?: ReadonlyArray<StageItem>,
        ) {
          const platform = yield* settings.runtime;
          const changed: string[] = [];
          const busy: string[] = [];
          for (const stage of stages ?? (yield* stageRepo.list(app.name))) {
            if (stage.status !== 'active' || !stage.route) continue;
            const want = yield* keyFor(app, stage.stage);
            if ((stage.route.g ?? null) === want) continue;
            // A deploy or rollback has the stage: it converges it when it's done.
            const token = `access:${randomUUID()}`;
            const claimed = yield* stageRepo.claimRoute(app.name, stage.stage, token);
            if (Option.isNone(claimed) || !claimed.value.route) {
              busy.push(stage.stage);
              continue;
            }
            const route = yield* engine
              .setStageAccess({
                app: app.name,
                stage: stage.stage,
                platform,
                accessKey: want,
                liveRoute: claimed.value.route,
              })
              .pipe(Effect.onError(() => stageRepo.releaseRoute(app.name, stage.stage, token)));
            yield* stageRepo.releaseRoute(app.name, stage.stage, token, route);
            changed.push(stage.stage);
          }
          return { changed, busy };
        });

        const renew = Effect.fn('StageAccess.renew')(function* (name: string) {
          const app = yield* appRepo.get(name);
          if (Option.isNone(app) || (app.value.access?.protect ?? 'none') === 'none') return;
          const next = yield* appRepo.update(name, { accessEpoch: (app.value.accessEpoch ?? 0) + 1 });
          yield* converge(next);
        });

        // Two reads when every route is as it should be.
        const convergeAll = Effect.gen(function* () {
          const [apps, stages] = yield* Effect.all([appRepo.list, stageRepo.listAll], {
            concurrency: 'unbounded',
          });
          let changed = 0;
          let failed = 0;
          for (const app of apps) {
            const done = yield* Effect.result(
              converge(
                app,
                stages.filter((s) => s.app === app.name),
              ),
            );
            if (done._tag === 'Success') changed += done.success.changed.length;
            else {
              failed++;
              yield* Effect.logWarning('could not bring an app’s access to its routes').pipe(
                Effect.annotateLogs({ app: app.name, error: done.failure.message }),
              );
            }
          }
          return { changed, failed };
        }).pipe(Effect.withSpan('StageAccess.convergeAll'));

        return StageAccess.of({ keyFor, converge, renew, convergeAll });
      }),
    );
}
