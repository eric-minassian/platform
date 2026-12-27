import { assert, describe, it } from '@effect/vitest';
import { Effect, Layer, Option } from 'effect';
import { TestClock } from 'effect/testing';
import { WorkerJobs } from '../src/jobs/call.ts';
import type { StageJob } from '../src/jobs/stage-job.ts';
import { Watchdog } from '../src/jobs/watchdog.ts';
import type { StageItem } from '../src/records.ts';
import { Removal } from '../src/removal.ts';
import { Activity } from '../src/repos/activity.ts';
import { Apps } from '../src/repos/apps.ts';
import { Boards } from '../src/repos/boards.ts';
import { Orgs } from '../src/repos/orgs.ts';
import { Stages } from '../src/repos/stages.ts';
import { memoryState, prodStage, shop as seed } from './support.ts';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
/** As the state has it: in its owner's personal org. */
const shop = { ...seed, org: 'bob' };
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const deleting = { at: ago(30), by: 'bob' };

const preview = (stage: string, over: Partial<StageItem> = {}) =>
  prodStage({ stage, host: `shop--${stage}.example.com`, preview: true, ...over });

const setup = (stages: ReadonlyArray<StageItem>, app = seed) => {
  const jobs: StageJob[] = [];
  const layer = Watchdog.layer.pipe(
    Layer.provideMerge(Removal.layer),
    Layer.provide(Layer.mock(WorkerJobs, { start: (job) => Effect.sync(() => void jobs.push(job)) })),
    Layer.provideMerge(memoryState({ apps: [app], stages })),
  );
  return { jobs, layer };
};

const theApp = Apps.use((apps) => Effect.map(apps.get('shop'), Option.getOrUndefined));
const statuses = Stages.use((stages) =>
  Effect.map(stages.list('shop'), (all) => all.map((s) => [s.stage, s.status, s.destroyError])),
);

describe('deleting an app', () => {
  it.effect(
    'destroys the stages that aren’t being destroyed yet, and keeps the app until they’re gone',
    () => {
      const { jobs, layer } = setup([
        prodStage(),
        preview('pr-1', { status: 'destroying' }),
        preview('pr-2', { status: 'failed', destroyError: 'access denied' }),
        preview('pr-3', { status: 'destroyed' }),
      ]);
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const removal = yield* Removal;
        assert.strictEqual(yield* removal.deleteApp(shop, 'bob'), 'deleting');
        assert.deepStrictEqual(jobs, [
          { kind: 'destroy', app: 'shop', stage: 'pr-2' },
          { kind: 'destroy', app: 'shop', stage: 'prod' },
        ]);
        assert.deepStrictEqual((yield* theApp)?.deleting, { at: ago(0), by: 'bob' });
        assert.deepStrictEqual(yield* statuses, [
          ['pr-1', 'destroying', undefined],
          ['pr-2', 'destroying', undefined],
          ['pr-3', 'destroyed', undefined],
          ['prod', 'destroying', undefined],
        ]);
        const { events } = yield* Activity.use((a) => a.list('shop', { limit: 10 }));
        assert.sameDeepMembers(
          events.map((e) => [e.kind, e.stage, e.actor, e.note]),
          [
            ['stage.destroy', 'prod', 'bob', 'The app is being deleted'],
            ['stage.destroy', 'pr-2', 'bob', 'The app is being deleted'],
          ],
        );

        // Asked again, it leaves those under way alone and tries the one that failed once more.
        const stages = yield* Stages;
        yield* stages.update('shop', 'prod', { status: 'failed', destroyError: 'throttled' });
        jobs.length = 0;
        assert.strictEqual(yield* removal.deleteApp(shop, 'ada'), 'deleting');
        assert.deepStrictEqual(jobs, [{ kind: 'destroy', app: 'shop', stage: 'prod' }]);
        assert.isFalse(yield* removal.finish('shop'));
        for (const stage of ['prod', 'pr-1', 'pr-2'])
          yield* stages.update('shop', stage, { status: 'destroyed' });
        assert.isTrue(yield* removal.finish('shop'));
        assert.isUndefined(yield* theApp);
        // Two last stages can end at once, and an app registered since isn't the one deleted.
        assert.isFalse(yield* removal.finish('shop'));
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect('waits for a deploy to end, and marks nothing until then', () => {
    const { jobs, layer } = setup([prodStage({ status: 'deploying' }), preview('pr-1')]);
    return Effect.gen(function* () {
      const refused = yield* Effect.flip(Removal.use((r) => r.deleteApp(shop, 'bob')));
      assert.deepStrictEqual(
        [refused.code, refused.message],
        ['has_stages', 'prod is being deployed: delete shop once that has finished'],
      );
      assert.isEmpty(jobs);
      assert.isUndefined((yield* theApp)?.deleting);
    }).pipe(Effect.provide(layer));
  });

  it.effect('takes what’s kept beside the app along, and not an app registered under its name since', () => {
    const { layer } = setup([preview('pr-3', { status: 'destroyed' })]);
    return Effect.gen(function* () {
      const boards = yield* Boards;
      yield* boards.put('shop', { charts: [], updatedBy: 'bob', updatedAt: ago(1) }, undefined);
      assert.strictEqual(yield* Removal.use((r) => r.deleteApp(shop, 'bob')), 'deleted');
      assert.isTrue(Option.isNone(yield* boards.get('shop')));

      const apps = yield* Apps;
      const again = { ...shop, createdAt: ago(0) };
      yield* apps.create(again);
      yield* apps.delete(shop);
      assert.strictEqual((yield* theApp)?.createdAt, again.createdAt);
      assert.include(Option.getOrThrow(yield* Orgs.use((o) => o.get(shop.org))).apps, 'shop');
    }).pipe(Effect.provide(layer));
  });
});

describe('the watchdog', () => {
  it.effect('frees a stage whose destroy died, and says so', () => {
    const { layer } = setup(
      [
        prodStage({ status: 'destroying', updatedAt: ago(25) }),
        preview('pr-1', { status: 'destroying', updatedAt: ago(10) }),
      ],
      { ...seed, deleting },
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      yield* Watchdog.use((w) => w.run);
      assert.deepStrictEqual(yield* statuses, [
        ['pr-1', 'destroying', undefined],
        ['prod', 'failed', 'the destroy job stopped without finishing (worker timeout or crash)'],
      ]);
      assert.isDefined(yield* theApp);
    }).pipe(Effect.provide(layer));
  });

  it.effect('removes an app being deleted whose last stage went without it', () => {
    const { layer } = setup([prodStage({ status: 'destroyed' })], { ...seed, deleting });
    return Effect.gen(function* () {
      yield* Watchdog.use((w) => w.run);
      assert.isUndefined(yield* theApp);
    }).pipe(Effect.provide(layer));
  });

  it.effect('leaves an app without stages that nobody deletes', () => {
    const { layer } = setup([prodStage({ status: 'destroyed' })]);
    return Effect.gen(function* () {
      yield* Watchdog.use((w) => w.run);
      assert.isDefined(yield* theApp);
    }).pipe(Effect.provide(layer));
  });
});
