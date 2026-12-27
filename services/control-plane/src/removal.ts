/**
 * Taking stages and apps down. A stage is destroyed by the worker, which can take minutes and can
 * fail. An app with stages is marked as being deleted, and goes when the last of them has: whoever
 * destroys that one removes it, so nobody has to stay and wait. A stage that couldn't be destroyed
 * keeps the app, still marked, until it's asked to be deleted again.
 */
import { Conflict } from '@ericminassian/platform-core/platform-api';
import { Context, DateTime, Effect, Layer, Option } from 'effect';
import { WorkerJobs } from './jobs/call.ts';
import type { AppItem } from './records.ts';
import { Activity } from './repos/activity.ts';
import { AlertRules } from './repos/alert-rules.ts';
import { Apps } from './repos/apps.ts';
import { Boards } from './repos/boards.ts';
import { Mutes } from './repos/mutes.ts';
import { Stages } from './repos/stages.ts';

export class Removal extends Context.Service<
  Removal,
  {
    /** Has the worker destroy a stage, and records who asked, and why when they didn't themselves. */
    destroyStage(
      app: string,
      stage: string,
      asked: { readonly actor: string; readonly note?: string },
    ): Effect.Effect<void>;
    /**
     * Deletes an app: at once when it has no stage, or else after its stages, which it has the worker
     * destroy. Asked again, it destroys those that are left. Refused while a stage is being deployed,
     * whose deploy would go on making what the destroy deletes.
     */
    deleteApp(app: AppItem, by: string): Effect.Effect<'deleted' | 'deleting', Conflict>;
    /** Removes an app being deleted that has no stage left; answers whether it did. */
    finish(app: string): Effect.Effect<boolean>;
    /** Finishes every deletion that something stopped short of its end; answers the apps removed. */
    readonly finishAll: Effect.Effect<ReadonlyArray<string>>;
  }
>()('@ericminassian/platform-control-plane/Removal') {
  static readonly layer: Layer.Layer<
    Removal,
    never,
    Activity | AlertRules | Apps | Boards | Mutes | Stages | WorkerJobs
  > = Layer.effect(
    Removal,
    Effect.gen(function* () {
      const activity = yield* Activity;
      const alerts = yield* AlertRules;
      const appRepo = yield* Apps;
      const boards = yield* Boards;
      const jobs = yield* WorkerJobs;
      const mutes = yield* Mutes;
      const stageRepo = yield* Stages;

      const destroyStage = Effect.fn('Removal.destroyStage')(function* (
        app: string,
        stage: string,
        asked: { readonly actor: string; readonly note?: string },
      ) {
        yield* stageRepo.update(app, stage, { status: 'destroying', destroyError: undefined });
        yield* jobs.start({ kind: 'destroy', app, stage });
        yield* activity.record(app, { stage, kind: 'stage.destroy', ...asked });
      });

      // Consistent: what's missed here is a stage whose app is gone.
      const stagesLeft = (app: string) =>
        Effect.map(stageRepo.list(app, true), (stages) => stages.filter((s) => s.status !== 'destroyed'));

      /**
       * What's kept beside the app goes first: one registered again under the name starts without any
       * of it, and removing it again is harmless where orphans aren't. Its activity stays, and is read
       * only from when the app was registered.
       */
      const forget = Effect.fnUntraced(function* (app: AppItem) {
        yield* Effect.all([alerts.removeAll(app.name), mutes.removeAll(app.name), boards.remove(app.name)], {
          concurrency: 'unbounded',
          discard: true,
        });
        yield* appRepo.delete(app);
      });

      const finish = Effect.fn('Removal.finish')(function* (name: string) {
        const app = Option.getOrUndefined(yield* appRepo.get(name, true));
        if (!app?.deleting || (yield* stagesLeft(name)).length > 0) return false;
        yield* forget(app);
        yield* Effect.logInfo('deleted an app after its last stage').pipe(
          Effect.annotateLogs({ app: name, by: app.deleting.by }),
        );
        return true;
      });

      const deleteApp = Effect.fn('Removal.deleteApp')(function* (app: AppItem, by: string) {
        const busy = (yield* stagesLeft(app.name)).filter((s) => s.status === 'deploying');
        if (busy.length)
          return yield* new Conflict({
            code: 'has_stages',
            message: `${busy.map((s) => s.stage).join(', ')} ${busy.length === 1 ? 'is' : 'are'} being deployed: delete ${app.name} once that has finished`,
          });
        yield* appRepo.update(app.name, {
          deleting: { at: DateTime.formatIso(yield* DateTime.now), by },
        });
        // Read after the mark, from when no deploy starts.
        const left = yield* stagesLeft(app.name);
        yield* Effect.forEach(
          left.filter((s) => s.status !== 'destroying'),
          (s) => destroyStage(app.name, s.stage, { actor: by, note: 'The app is being deleted' }),
          { concurrency: 4, discard: true },
        );
        if (left.length) return 'deleting';
        yield* forget(app);
        return 'deleted';
      });

      const finishAll = Effect.gen(function* () {
        const marked = (yield* appRepo.list).filter((app) => app.deleting);
        const done = yield* Effect.filter(marked, (app) => finish(app.name), { concurrency: 1 });
        return done.map((app) => app.name);
      }).pipe(Effect.withSpan('Removal.finishAll'));

      return Removal.of({ destroyStage, deleteApp, finish, finishAll });
    }),
  );
}
