import { assert, it as effect } from '@effect/vitest';
import {
  type AppRecord,
  type Experiment,
  type ExperimentResults,
  type FlagState,
  type FlagSummary,
  FlagsDocument,
  type ListedExperiment,
  type ResolvedManifest,
} from '@ericminassian/platform-core';
import { BadRequest } from '@ericminassian/platform-core/platform-api';
import { captureTelemetry, resetPlatform, useTestBindings } from '@ericminassian/platform/testing';
import { Effect, Schema } from 'effect';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { flagSummary } from '../src/api/flags.ts';
import { compare, DECIDE_MIN_UNITS, experimentResults, normalCdf } from '../src/experiments.ts';
import {
  flagsDocument,
  flagsDuring,
  startExperiment,
  stopExperiment,
  syncFlags,
  updateFlag,
  withVariants,
} from '../src/flags.ts';
import type { DeploymentItem, ExperimentItem, FlagItem } from '../src/records.ts';
import { api, memoryStore, type TestServices, testServices } from './support.ts';

const NOW = Date.parse('2026-11-28T12:00:00.000Z');

const state = (over: Partial<FlagState> = {}): FlagState => ({
  enabled: false,
  rollout: 0,
  salt: 's0',
  ...over,
});
const item = (name: string, over: Partial<FlagState> = {}, stage = 'prod'): FlagItem => ({
  app: 'shop',
  stage,
  name,
  state: state(over),
  updatedAt: '2026-11-01T00:00:00.000Z',
  updatedBy: 'bob',
});

describe('flag rules', () => {
  it('gives declared flags without rules new ones, off, and brings changed variants up to date', () => {
    let n = 0;
    const plan = syncFlags(
      [
        item('pricing', {
          variants: ['a', 'b'],
          enabled: true,
          rollout: 40,
          serve: 'b',
          users: { 'x@y.z': 'b', 'p@q.r': 'a' },
        }),
        item('same', { enabled: true, rollout: 100 }),
        item('gone'),
      ],
      { pricing: { variants: ['a', 'c'] }, same: {}, fresh: { variants: ['x', 'y'] } },
      { app: 'shop', stage: 'prod', now: 'now', by: 'deploy', salt: () => `salt${n++}` },
    );
    assert.deepStrictEqual(plan.create, [
      {
        app: 'shop',
        stage: 'prod',
        name: 'fresh',
        state: { variants: ['x', 'y'], enabled: false, rollout: 0, salt: 'salt0' },
        updatedAt: 'now',
        updatedBy: 'deploy',
      },
    ]);
    // `b` is gone: the flag serves its default to the rollout and drops overrides naming it.
    assert.deepStrictEqual(
      plan.update.map((u) => u.state),
      [{ variants: ['a', 'c'], enabled: true, rollout: 40, salt: 's0', users: { 'p@q.r': 'a' } }],
    );
  });

  it('covers both deployments while one replaces another, the live one’s variants first', () => {
    assert.deepStrictEqual(
      flagsDuring(
        { pricing: {}, gone: {} },
        { pricing: { variants: ['a', 'b'] }, fresh: { variants: ['x', 'y'] } },
      ),
      { pricing: {}, fresh: { variants: ['x', 'y'] }, gone: {} },
    );
  });

  it('turns a flag with variants into an on/off one when its declaration does', () => {
    assert.deepStrictEqual(
      withVariants(state({ variants: ['a', 'b'], serve: 'b', split: { a: 1, b: 1 } }), undefined),
      state(),
    );
  });

  it('writes the declared flags’ rules into the stage’s document, and keeps undeclared ones out', () => {
    const doc = flagsDocument([item('on', { enabled: true }), item('gone')], { on: {} }, NOW);
    assert.deepStrictEqual(Schema.decodeSync(FlagsDocument)(doc), {
      v: 1,
      updatedAt: NOW,
      flags: { on: state({ enabled: true }) },
    });
  });

  it('changes what a change names, checks variants and users, and pins users by lowercase email or hash', () => {
    const next = updateFlag(state({ variants: ['control', 'cheap'] }), {
      enabled: true,
      rollout: 25,
      serve: 'cheap',
      users: { 'Ada@Example.com ': 'control', '0a1b2c3d': 'cheap' },
    });
    assert.deepStrictEqual(next, {
      variants: ['control', 'cheap'],
      enabled: true,
      rollout: 25,
      serve: 'cheap',
      salt: 's0',
      users: { 'ada@example.com': 'control', '0a1b2c3d': 'cheap' },
    });
    assert.deepStrictEqual(updateFlag(state({ users: { 'a@b.c': 'true' } }), { users: {} }), state());
    assert.match(
      (updateFlag(state(), { serve: 'maybe' }) as { error: string }).error,
      /serve must be one of false, true/,
    );
    assert.match(
      (updateFlag(state(), { users: { bob: 'true' } }) as { error: string }).error,
      /neither an email nor a user hash/,
    );
    assert.match(
      (updateFlag(state(), { users: { 'a@b.c': 'yes' } }) as { error: string }).error,
      /must get one of/,
    );
  });

  it('leaves to a running experiment whether the flag is on, its rollout and what it serves', () => {
    const running = state({
      variants: ['a', 'b'],
      enabled: true,
      rollout: 100,
      split: { a: 50, b: 50 },
      experiment: { id: 'x1', goal: { kind: 'event', name: 'signup' }, startedAt: NOW },
    });
    assert.match(
      (updateFlag(running, { rollout: 50, enabled: true }) as { error: string }).error,
      /experiment x1 is running on this flag and sets its rollout; stop it first/,
    );
    // Overrides, and values it already has, are fine.
    assert.notProperty(updateFlag(running, { enabled: true, users: { 'q@a.com': 'b' } }), 'error');
  });

  it('starts an experiment: a new salt, the flag on, an equal split unless weights are given', () => {
    const o = {
      id: 'x1',
      flag: 'pricing',
      stage: 'prod',
      now: NOW,
      by: 'bob',
      salt: 'fresh',
      events: ['signup'],
    };
    const started = startExperiment(
      state({ variants: ['a', 'b', 'c'], serve: 'b' }),
      { goal: { kind: 'event', name: 'signup' } },
      o,
    );
    assert.ok(!('error' in started));
    assert.deepStrictEqual(started.state, {
      variants: ['a', 'b', 'c'],
      enabled: true,
      rollout: 100,
      split: { a: 33.33, b: 33.33, c: 33.33 },
      salt: 'fresh',
      experiment: { id: 'x1', goal: { kind: 'event', name: 'signup' }, startedAt: NOW },
    });
    assert.deepStrictEqual(
      [started.experiment.status, started.experiment.startedAt, started.experiment.variants],
      ['running', new Date(NOW).toISOString(), ['a', 'b', 'c']],
    );
    const err = (req: Parameters<typeof startExperiment>[1], s = state()) =>
      (startExperiment(s, req, o) as { error?: string }).error;
    assert.match(
      err({ goal: { kind: 'event', name: 'nope' } }) ?? '',
      /declares in analytics.events \(signup\)/,
    );
    assert.match(err({ goal: { kind: 'page', route: 'home' } }) ?? '', /must be a page path/);
    assert.match(
      err({ goal: { kind: 'page', route: '/' }, split: { true: 1 } }) ?? '',
      /at least two variants/,
    );
    assert.match(
      err({ goal: { kind: 'page', route: '/' }, split: { maybe: 1, true: 1 } }) ?? '',
      /isn't one of false, true/,
    );
    assert.match(err({ goal: { kind: 'page', route: '/' } }, started.state) ?? '', /already running/);
  });

  it('stops an experiment by shipping a variant to everyone, or turning the flag off', () => {
    const o = { id: 'x1', flag: 'f', stage: 'prod', now: NOW, by: 'bob', salt: 'fresh', events: [] };
    const started = startExperiment(state(), { goal: { kind: 'page', route: '/done' }, rollout: 50 }, o);
    assert.ok(!('error' in started));
    const shipped = stopExperiment(started.state, started.experiment, {
      ship: 'true',
      now: NOW + 1,
      by: 'ada',
    });
    assert.ok(!('error' in shipped));
    assert.deepStrictEqual(shipped.state, { enabled: true, rollout: 100, serve: 'true', salt: 'fresh' });
    assert.deepStrictEqual(
      [shipped.experiment.status, shipped.experiment.shipped, shipped.experiment.stoppedBy],
      ['stopped', 'true', 'ada'],
    );
    const off = stopExperiment(started.state, started.experiment, { now: NOW + 1, by: 'ada' });
    assert.ok(!('error' in off));
    assert.deepStrictEqual(off.state, { enabled: false, rollout: 50, salt: 'fresh' });
    assert.match(
      (stopExperiment(off.state, shipped.experiment, { now: NOW, by: 'ada' }) as { error: string }).error,
      /already stopped/,
    );
    assert.match(
      (
        stopExperiment(started.state, started.experiment, { ship: 'x', now: NOW, by: 'ada' }) as {
          error: string;
        }
      ).error,
      /ship must be/,
    );
  });
});

describe('experiment statistics', () => {
  it('computes the normal CDF', () => {
    assert.closeTo(normalCdf(0), 0.5, 1e-7);
    assert.closeTo(normalCdf(1.959964), 0.975, 1e-6);
    assert.closeTo(normalCdf(-1), 0.158655, 1e-6);
  });

  it('compares a variant with the control: rate, lift, the difference’s interval and its chance to beat it', () => {
    const r = compare({ exposed: 1_000, converted: 120 }, { exposed: 1_000, converted: 100 });
    assert.strictEqual(r.rate, 0.12);
    assert.closeTo(r.lift!, 0.2, 1e-9);
    const se = Math.sqrt((0.12 * 0.88 + 0.1 * 0.9) / 1_000);
    assert.closeTo(r.interval!.low, 0.02 - 1.959964 * se, 1e-5);
    assert.closeTo(r.interval!.high, 0.02 + 1.959964 * se, 1e-5);
    assert.closeTo(r.chanceToBeatControl!, normalCdf(0.02 / se), 1e-3);
    // A control that never converts has no lift; no spread at all is certain either way.
    assert.strictEqual(compare({ exposed: 10, converted: 1 }, { exposed: 10, converted: 0 }).lift, null);
    assert.strictEqual(
      compare({ exposed: 10, converted: 0 }, { exposed: 10, converted: 0 }).chanceToBeatControl,
      0.5,
    );
    assert.strictEqual(compare({ exposed: 0, converted: 0 }, { exposed: 10, converted: 0 }).interval, null);
  });

  const experiment: Experiment = {
    id: 'x1',
    flag: 'pricing',
    stage: 'prod',
    goal: { kind: 'event', name: 'signup' },
    variants: ['control', 'cheap'],
    split: { control: 50, cheap: 50 },
    rollout: 100,
    startedAt: new Date(NOW).toISOString(),
    startedBy: 'bob',
    status: 'running',
  };

  it('calls an experiment once a variant is clearly better or worse, with enough units in each', () => {
    const clear = experimentResults(experiment, {
      control: { exposed: 2_000, converted: 200 },
      cheap: { exposed: 2_000, converted: 300 },
    });
    assert.strictEqual(clear.control, 'control');
    assert.deepStrictEqual(
      clear.variants.map((v) => v.variant),
      ['control', 'cheap'],
    );
    assert.isNull(clear.variants[0]?.chanceToBeatControl);
    assert.isTrue(clear.decided);
    const few = experimentResults(experiment, {
      control: { exposed: DECIDE_MIN_UNITS - 1, converted: 0 },
      cheap: { exposed: 500, converted: 400 },
    });
    assert.isFalse(few.decided);
    const close = experimentResults(experiment, {
      control: { exposed: 1_000, converted: 100 },
      cheap: { exposed: 1_000, converted: 104 },
    });
    assert.isFalse(close.decided);
    // A variant nobody was exposed to yet is listed with zeros.
    assert.deepStrictEqual(experimentResults(experiment, {}).variants[1]?.exposed, 0);
  });
});

// ------------------------------------------------------------------ the API

beforeEach(() => {
  useTestBindings({ app: 'platform', stage: 'prod' });
  telemetry = captureTelemetry();
});
let telemetry: ReturnType<typeof captureTelemetry>;
afterEach(() => {
  telemetry.stop();
  resetPlatform();
});

const shop: AppRecord = {
  name: 'shop',
  repo: 'bob/shop',
  owners: ['bob'],
  createdBy: 'bob',
  createdAt: '2026-11-01T00:00:00Z',
};
const json = <A = Record<string, unknown>>(res: Response) => Effect.promise(() => res.json() as Promise<A>);

const live: DeploymentItem = {
  id: 'd1',
  app: 'shop',
  stage: 'prod',
  status: 'succeeded',
  actor: 'bob',
  events: [],
  createdAt: '2026-11-01T00:00:00.000Z',
  manifest: {
    name: 'shop',
    listed: true,
    web: { server: 'src/server.ts' },
    auth: { enabled: false, required: false },
    db: false,
    queues: {},
    events: [],
    eventOptions: {},
    crons: {},
    storage: [],
    storageOptions: {},
    secrets: [],
    env: {},
    analytics: { events: ['signup'], replay: 0 },
    flags: { 'new-board': {}, pricing: { variants: ['control', 'cheap'] } },
  } as unknown as ResolvedManifest,
};

const setup = (
  seed: { flags?: FlagItem[]; experiments?: ExperimentItem[] } = {},
  options: TestServices = {},
) =>
  Effect.gen(function* () {
    const writes: Array<Record<string, unknown>> = [];
    const store = memoryStore({
      apps: [shop, { ...shop, name: 'other', owners: ['ada'] }],
      stages: [
        {
          app: 'shop',
          stage: 'prod',
          host: 'shop.example.com',
          url: 'https://shop.example.com',
          status: 'active',
          preview: false,
          currentDeployment: 'd1',
          createdAt: '2026-11-01T00:00:00Z',
          updatedAt: '2026-11-01T00:00:00Z',
        },
      ],
      deployments: [live],
      flags: seed.flags ?? [],
      experiments: seed.experiments ?? [],
    });
    const request = yield* api(testServices({ store, telemetryWrites: writes, ...options }));
    const signIn = Effect.fnUntraced(function* (github: string) {
      const res = yield* request('/v1/auth/cli', { method: 'POST', json: { githubToken: github } });
      return { authorization: `Bearer ${(yield* json<{ token: string }>(res)).token}` };
    });
    const flags = () =>
      Effect.flatMap(request('/v1/apps/shop/flags', { headers: bob }), (res) =>
        Effect.map(json<{ flags: FlagSummary[] }>(res), (r) => r.flags),
      );
    const document = () => {
      const doc = writes.findLast((w) => w.pk === 'flags#shop#prod')?.doc;
      return typeof doc === 'string' ? Schema.decodeUnknownSync(FlagsDocument)(JSON.parse(doc)) : undefined;
    };
    const bob = yield* signIn('bob');
    return { request, bob, flags, document };
  });

describe('flags API', () => {
  effect.effect(
    'lists declared flags (with their defaults until someone sets them) and kept rules, with exposures',
    () =>
      Effect.gen(function* () {
        const { request, bob } = yield* setup(
          { flags: [item('retired', { enabled: true, rollout: 10 })] },
          {
            analytics: { exposures: () => Effect.succeed(new Map([['pricing', { control: 4, cheap: 3 }]])) },
          },
        );
        const res = yield* json<{ stage: string; flags: FlagSummary[] }>(
          yield* request('/v1/apps/shop/flags', { headers: bob }),
        );
        assert.deepStrictEqual(
          res.flags.map((f) => [f.name, f.declared, f.variants, f.state.enabled, f.exposures, f.updatedBy]),
          [
            ['new-board', true, undefined, false, {}, undefined],
            ['pricing', true, ['control', 'cheap'], false, { control: 4, cheap: 3 }, undefined],
            ['retired', false, undefined, true, {}, 'bob'],
          ],
        );
      }),
  );

  effect.effect('changes a flag’s rules, records who did, and writes the stage’s document', () =>
    Effect.gen(function* () {
      const { request, bob, flags, document } = yield* setup({ flags: [item('retired', { enabled: true })] });
      const res = yield* request('/v1/apps/shop/flags/pricing', {
        method: 'PATCH',
        headers: bob,
        json: { enabled: true, rollout: 20, serve: 'cheap' },
      });
      assert.strictEqual(res.status, 200);
      const summary = yield* json<FlagSummary>(res);
      assert.deepStrictEqual(
        [summary.state.rollout, summary.state.serve, summary.updatedBy],
        [20, 'cheap', 'bob'],
      );
      assert.match(summary.state.salt, /^[0-9a-f]{16}$/);
      const stored = (yield* flags()).find((f) => f.name === 'pricing');
      assert.deepStrictEqual([stored?.updatedBy, stored?.state.serve], ['bob', 'cheap']);
      // The document has the declared flags with rules; the undeclared one isn't served.
      assert.deepStrictEqual(Object.keys(document()?.flags ?? {}), ['pricing']);

      const bad = yield* request('/v1/apps/shop/flags/pricing', {
        method: 'PATCH',
        headers: bob,
        json: { serve: 'free' },
      });
      assert.strictEqual(bad.status, 400);
      const unknown = yield* request('/v1/apps/shop/flags/nope', {
        method: 'PATCH',
        headers: bob,
        json: { enabled: true },
      });
      assert.strictEqual(unknown.status, 404);
      const other = yield* request('/v1/apps/other/flags/x', {
        method: 'PATCH',
        headers: bob,
        json: { enabled: true },
      });
      assert.strictEqual(other.status, 404);
    }),
  );

  effect.effect('deletes the rules of a flag the deployment no longer declares, never a declared one', () =>
    Effect.gen(function* () {
      const { request, bob, flags } = yield* setup({
        flags: [item('retired'), item('pricing', { variants: ['control', 'cheap'] })],
      });
      const declared = yield* request('/v1/apps/shop/flags/pricing', { method: 'DELETE', headers: bob });
      assert.strictEqual(declared.status, 409);
      assert.isTrue((yield* request('/v1/apps/shop/flags/retired', { method: 'DELETE', headers: bob })).ok);
      assert.deepStrictEqual(
        (yield* flags()).map((f) => f.name),
        ['new-board', 'pricing'],
      );
      assert.strictEqual(
        (yield* request('/v1/apps/shop/flags/retired', { method: 'DELETE', headers: bob })).status,
        404,
      );
    }),
  );

  effect.effect(
    'runs an experiment: starts it, refuses what it owns, stops it shipping a variant, and keeps it',
    () =>
      Effect.gen(function* () {
        const counted: unknown[] = [];
        const { request, bob, document } = yield* setup(
          {},
          {
            analytics: {
              experimentCounts: (_app, _stage, x, from) =>
                Effect.sync(() => {
                  counted.push([x.flag, x.variants, from]);
                  return { control: { exposed: 500, converted: 50 }, cheap: { exposed: 500, converted: 80 } };
                }),
            },
          },
        );
        const started = yield* request('/v1/apps/shop/flags/pricing/experiment', {
          method: 'POST',
          headers: bob,
          json: { goal: { kind: 'event', name: 'signup' } },
        });
        assert.strictEqual(started.status, 200);
        const x = yield* json<Experiment>(started);
        assert.deepStrictEqual(
          [x.status, x.split, x.startedBy],
          ['running', { control: 50, cheap: 50 }, 'bob'],
        );
        assert.deepStrictEqual(document()?.flags.pricing?.experiment?.id, x.id);

        const owned = yield* request('/v1/apps/shop/flags/pricing', {
          method: 'PATCH',
          headers: bob,
          json: { rollout: 10 },
        });
        assert.strictEqual(owned.status, 409);
        const again = yield* request('/v1/apps/shop/flags/pricing/experiment', {
          method: 'POST',
          headers: bob,
          json: { goal: { kind: 'page', route: '/' } },
        });
        assert.strictEqual(again.status, 409);

        const results = yield* json<ExperimentResults>(
          yield* request(`/v1/apps/shop/experiments/${x.id}`, { headers: bob }),
        );
        assert.deepStrictEqual(
          results.variants.map((v) => [v.variant, v.rate]),
          [
            ['control', 0.1],
            ['cheap', 0.16],
          ],
        );
        assert.deepStrictEqual(counted, [['pricing', ['control', 'cheap'], Date.parse(x.startedAt)]]);
        // While it runs, its results come with the list.
        const running = yield* json<{ experiments: ListedExperiment[] }>(
          yield* request('/v1/apps/shop/experiments', { headers: bob }),
        );
        assert.deepStrictEqual(
          running.experiments.map((e) => [e.id, e.results?.control, e.results?.variants.map((v) => v.rate)]),
          [[x.id, 'control', [0.1, 0.16]]],
        );

        const stopped = yield* request(`/v1/apps/shop/experiments/${x.id}/stop`, {
          method: 'POST',
          headers: bob,
          json: { ship: 'cheap' },
        });
        assert.strictEqual(stopped.status, 200);
        assert.deepStrictEqual(
          [
            (yield* json<Experiment>(stopped)).shipped,
            document()?.flags.pricing?.serve,
            document()?.flags.pricing?.rollout,
          ],
          ['cheap', 'cheap', 100],
        );
        const list = yield* json<{ experiments: ListedExperiment[] }>(
          yield* request('/v1/apps/shop/experiments', { headers: bob }),
        );
        // A stopped one's results are read when it's opened.
        assert.deepStrictEqual(
          list.experiments.map((e) => [e.id, e.status, 'results' in e]),
          [[x.id, 'stopped', false]],
        );
        const twice = yield* request(`/v1/apps/shop/experiments/${x.id}/stop`, {
          method: 'POST',
          headers: bob,
          json: {},
        });
        assert.strictEqual(twice.status, 409);
      }),
  );

  effect.effect('lists a running experiment whose results fail without them', () =>
    Effect.gen(function* () {
      const { request, bob } = yield* setup(
        {},
        { analytics: { experimentCounts: () => Effect.fail(BadRequest.of('the query took too long')) } },
      );
      const started = yield* request('/v1/apps/shop/flags/pricing/experiment', {
        method: 'POST',
        headers: bob,
        json: { goal: { kind: 'event', name: 'signup' } },
      });
      const x = yield* json<Experiment>(started);
      const res = yield* request('/v1/apps/shop/experiments', { headers: bob });
      assert.strictEqual(res.status, 200);
      const list = yield* json<{ experiments: ListedExperiment[] }>(res);
      assert.deepStrictEqual(
        list.experiments.map((e) => [e.id, e.status, 'results' in e]),
        [[x.id, 'running', false]],
      );
    }),
  );

  effect.effect('refuses an experiment on a flag the live deployment doesn’t declare', () =>
    Effect.gen(function* () {
      const { request, bob } = yield* setup({ flags: [item('retired')] });
      const res = yield* request('/v1/apps/shop/flags/retired/experiment', {
        method: 'POST',
        headers: bob,
        json: { goal: { kind: 'page', route: '/' } },
      });
      assert.strictEqual(res.status, 409);
    }),
  );
});

describe('flag summaries', () => {
  it('shows a declared flag nobody set yet with its defaults', () => {
    assert.deepStrictEqual(
      flagSummary('pricing', undefined, { pricing: { variants: ['a', 'b'] } }, undefined),
      {
        name: 'pricing',
        variants: ['a', 'b'],
        declared: true,
        state: { variants: ['a', 'b'], enabled: false, rollout: 0, salt: '' },
        exposures: {},
      },
    );
  });
});
