import type { PublishCommandInput } from '@aws-sdk/client-sns';
import { assert, it as effect } from '@effect/vitest';
import {
  type AlertEvent,
  type AlertRule,
  type AlertRuleInput,
  alertWindow,
  type SeriesQuery,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import { AlertEvaluator, alertNotification, decideAlert, RECORD_EVERY_MS } from '../src/alerts/evaluator.ts';
import { AlertsTopic } from '../src/alerts/topic.ts';
import { resetsState } from '../src/api/alerts.ts';
import { type MemoryDynamo, memoryDynamo } from '../src/aws/memory.ts';
import type { StageItem } from '../src/records.ts';
import { AlertEventRow, AlertRules, toAlertEvent } from '../src/repos/alert-rules.ts';
import { Stages } from '../src/repos/stages.ts';
import { TelemetryQuery } from '../src/telemetry/query.ts';
import {
  decodeRows,
  type StateRepos,
  api,
  awsLayer,
  memoryState,
  runtime,
  settingsLayer,
  type TestServices,
  testServices,
  apiTest,
  refusal,
  type SeedApp,
} from './support.ts';

const NOW = Date.parse('2026-11-16T14:05:30.000Z');
const CONSOLE = 'https://platform.example.com';

const errorsQuery: SeriesQuery = { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } };

const rule = (over: Partial<AlertRule> = {}): AlertRule => ({
  id: 'a1',
  app: 'atlas',
  name: 'Errors',
  stage: 'prod',
  query: errorsQuery,
  condition: { op: 'above', threshold: 2, minutes: 5 },
  missing: 'keep',
  notify: true,
  enabled: true,
  state: 'ok',
  value: 0.5,
  evaluatedAt: new Date(NOW - 60_000).toISOString(),
  createdBy: 'bob',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...over,
});

describe('alert decisions', () => {
  it('reads the whole minutes that end three minutes before the current one', () => {
    expect(alertWindow(NOW, 5)).toEqual({
      from: Date.parse('2026-11-16T13:57:00.000Z'),
      to: Date.parse('2026-11-16T14:02:00.000Z'),
    });
  });

  it('fires past the threshold: records the change, keeps a history row and emails', () => {
    const d = decideAlert(rule(), 3.4166, NOW, CONSOLE);
    const at = new Date(NOW).toISOString();
    expect(d.state).toBe('alarm');
    expect(d.patch).toEqual({ state: 'alarm', value: 3.4166, evaluatedAt: at, stateSince: at });
    expect(d.event).toEqual({
      ts: at,
      rule: 'a1',
      name: 'Errors',
      stage: 'prod',
      from: 'ok',
      to: 'alarm',
      value: 3.4166,
      threshold: 2,
      unit: 'percent',
    });
    expect(d.notification).toEqual({
      subject: '[ALARM] atlas/prod: 5xx rate above 2% over 5 min',
      message: [
        'Errors is firing.',
        '',
        '5xx rate, 5 min to 14:02 UTC: 3.42%',
        'Fires when above 2%.',
        '',
        'https://platform.example.com/apps/atlas/alerts?stage=prod',
      ].join('\n'),
    });
  });

  it('emails a recovery and going without data out of alarm, but not ok and no data trading places', () => {
    const recovered = decideAlert(rule({ state: 'alarm' }), 1, NOW, CONSOLE);
    expect([recovered.state, recovered.notification?.subject]).toEqual([
      'ok',
      '[OK] atlas/prod: 5xx rate above 2% over 5 min',
    ]);
    const silent = rule({ state: 'alarm', missing: 'ok' });
    expect(decideAlert(silent, null, NOW, CONSOLE).notification?.message).toMatch(
      /^Errors is back to normal\.\n\n5xx rate, 5 min to 14:02 UTC: no data/,
    );
    // A new rule's first value: a change worth a history row, not an email.
    const first = decideAlert(
      rule({ state: 'no_data', value: undefined, evaluatedAt: undefined }),
      0,
      NOW,
      CONSOLE,
    );
    expect([first.state, first.event?.from, first.notification]).toEqual(['ok', 'no_data', undefined]);
    // Nobody asked to be told.
    expect(decideAlert(rule({ notify: false }), 9, NOW, CONSOLE).notification).toBeUndefined();
  });

  it('records an unchanged rule only when its value moved or its last record is old', () => {
    expect(decideAlert(rule(), 0.5, NOW, CONSOLE).patch).toBeUndefined();
    expect(decideAlert(rule(), 0.7, NOW, CONSOLE).patch).toEqual({
      state: 'ok',
      value: 0.7,
      evaluatedAt: new Date(NOW).toISOString(),
    });
    const stale = rule({ evaluatedAt: new Date(NOW - RECORD_EVERY_MS).toISOString() });
    expect(decideAlert(stale, 0.5, NOW, CONSOLE).patch).toMatchObject({
      evaluatedAt: new Date(NOW).toISOString(),
    });
    // A window without data keeps its state (`keep`), and null is a value like any other.
    const quiet = rule({ value: null });
    expect(decideAlert(quiet, null, NOW, CONSOLE)).toMatchObject({
      state: 'ok',
      patch: undefined,
      event: undefined,
    });
  });

  it('describes queries and units in the email, and keeps the subject within what SNS takes', () => {
    const slow = rule({
      query: { metric: 'latency', stat: 'p95', filter: { routes: [`GET /api/${'x'.repeat(120)}`] } },
      condition: { op: 'above', threshold: 800, minutes: 15 },
    });
    const n = alertNotification(slow, 'ok', 'alarm', 1000, alertWindow(NOW, 15), CONSOLE);
    expect(n.subject).toHaveLength(100);
    expect(n.subject.startsWith('[ALARM] atlas/prod: p95 latency of GET /api/xxx')).toBe(true);
    expect(n.message).toContain(', 15 min to 14:02 UTC: 1000ms\nFires when above 800ms.');
    const denials = rule({
      query: { metric: 'rate_limit', stat: 'count' },
      condition: { op: 'below', threshold: 1, minutes: 60 },
    });
    expect(alertNotification(denials, 'alarm', 'no_data', null, alertWindow(NOW, 60), CONSOLE)).toMatchObject(
      {
        subject: '[NO DATA] atlas/prod: rate limit checks below 1 over 60 min',
        message: expect.stringMatching(/^Errors has no data, so it is no longer firing\./) as unknown,
      },
    );
  });

  it('starts a rule over when its stage, query or condition changes, not its name or notifications', () => {
    const input: AlertRuleInput = rule();
    expect(
      resetsState(input, { ...input, name: 'Renamed', notify: false, missing: 'ok', enabled: false }),
    ).toBe(false);
    expect(resetsState(input, { ...input, stage: 'dev' })).toBe(true);
    expect(resetsState(input, { ...input, condition: { ...input.condition, threshold: 3 } })).toBe(true);
    expect(resetsState(input, { ...input, query: { ...errorsQuery, filter: { status: ['4xx'] } } })).toBe(
      true,
    );
    // The same query with its keys in another order is the same query.
    expect(
      resetsState(input, {
        ...input,
        query: { filter: { status: ['5xx'] }, stat: 'percent', metric: 'requests' },
      }),
    ).toBe(false);
  });

  it('reads history rows with their time from the sort key', () => {
    expect(
      toAlertEvent(
        decodeRows(AlertEventRow, [
          {
            pk: 'a#atlas#prod',
            sk: '2026-11-16T14:05:30.000Z#a1',
            rule: 'a1',
            name: 'Errors',
            stage: 'prod',
            from: 'ok',
            to: 'alarm',
            value: null,
            threshold: 2,
            ttl: 1,
          },
        ])[0]!,
      ),
    ).toEqual({
      ts: '2026-11-16T14:05:30.000Z',
      rule: 'a1',
      name: 'Errors',
      stage: 'prod',
      from: 'ok',
      to: 'alarm',
      value: null,
      threshold: 2,
    });
  });
});

describe('alert evaluator', () => {
  const stage = (app: string, name: string, over: Partial<StageItem> = {}): StageItem => ({
    app,
    stage: name,
    host: `${app}.example.com`,
    url: `https://${app}.example.com`,
    status: 'active',
    preview: false,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...over,
  });

  const evaluator = (options: {
    readonly alerts: Alerts;
    readonly stages?: ReadonlyArray<StageItem>;
    readonly values: (rule: {
      app: string;
      stage: string;
      query: SeriesQuery;
      from: number;
      to: number;
    }) => number | null;
    readonly published: PublishCommandInput[];
  }) =>
    AlertEvaluator.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          awsLayer({
            sns: () => ({
              send: async (command: { input: PublishCommandInput }) => {
                options.published.push(command.input);
                return {};
              },
            }),
          }),
          settingsLayer({ runtime: Effect.succeed({ ...runtime, alertsTopicArn: 'arn:alerts' }) }),
          memoryState({ stages: options.stages ?? [] }, options.alerts.db),
          Layer.fresh(AlertsTopic.layer).pipe(
            Layer.provide([
              awsLayer({
                sns: () => ({
                  send: async (command: { input: PublishCommandInput }) => {
                    options.published.push(command.input);
                    return {};
                  },
                }),
              }),
              settingsLayer({ runtime: Effect.succeed({ ...runtime, alertsTopicArn: 'arn:alerts' }) }),
            ]),
          ),
          Layer.mock(TelemetryQuery, {
            seriesWindow: (app, stageName, query, from, to) =>
              Effect.sync(() => options.values({ app, stage: stageName, query, from, to })),
          }),
        ),
      ),
    );

  effect.effect('does nothing but list rules when no rule is enabled', () =>
    Effect.gen(function* () {
      const layer = AlertEvaluator.layer.pipe(
        Layer.provide([
          withAlerts({ rules: [rule({ enabled: false })] }).layer,
          Layer.fresh(AlertsTopic.layer).pipe(Layer.provide([awsLayer({}), settingsLayer()])),
          settingsLayer(),
          // Neither stages nor telemetry are read: these die when called.
          Layer.mock(TelemetryQuery, {}),
          Layer.mock(Stages, {}),
        ]),
      );
      const result = yield* AlertEvaluator.use((e) => e.run).pipe(Effect.provide(layer));
      assert.deepStrictEqual(result, { rules: 0, changed: 0 });
    }),
  );

  effect.effect('moves rules on live stages, keeps history, and emails only a change it made', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const published: PublishCommandInput[] = [];
      const alerts = withAlerts({
        rules: [
          rule({ id: 'a1' }),
          rule({ id: 'a2', app: 'atlas', stage: 'pr-3' }),
          rule({ id: 'a3', app: 'blog', stage: 'prod' }),
          rule({
            id: 'a4',
            app: 'atlas',
            stage: 'prod',
            query: { metric: 'requests', stat: 'count' },
            condition: { op: 'below', threshold: 1, minutes: 60 },
            notify: false,
          }),
        ],
      });
      const windows: Array<[string, number]> = [];
      const layer = evaluator({
        alerts,
        published,
        // pr-3 was destroyed; blog has no stages at all.
        stages: [stage('atlas', 'prod'), stage('atlas', 'pr-3', { status: 'destroyed' })],
        values: ({ query, from, to }) => {
          windows.push([new Date(from).toISOString(), (to - from) / 60_000]);
          return query.stat === 'percent' ? 4 : 0;
        },
      });
      const result = yield* AlertEvaluator.use((e) => e.run).pipe(Effect.provide(layer));
      assert.deepStrictEqual(result, { rules: 2, changed: 2 });
      assert.deepStrictEqual(
        windows.toSorted(([a], [b]) => a.localeCompare(b)),
        [
          ['2026-11-16T13:02:00.000Z', 60],
          ['2026-11-16T13:57:00.000Z', 5],
        ],
      );
      assert.deepStrictEqual(
        published.map((p) => [p.TopicArn, p.Subject]),
        [['arn:alerts', '[ALARM] atlas/prod: 5xx rate above 2% over 5 min']],
      );
      const after = yield* AlertRules.use((r) => r.listAll).pipe(Effect.provide(alerts.layer));
      assert.deepStrictEqual(
        after.map((r) => [r.id, r.state, r.value]).toSorted(([a], [b]) => String(a).localeCompare(String(b))),
        [
          ['a1', 'alarm', 4],
          ['a2', 'ok', 0.5],
          ['a3', 'ok', 0.5],
          ['a4', 'alarm', 0],
        ],
      );
      const history = yield* AlertRules.use((r) => r.history('atlas', 'prod', 0, NOW)).pipe(
        Effect.provide(alerts.layer),
      );
      assert.sameMembers(
        history.map((e: AlertEvent) => `${e.rule} ${e.from}→${e.to}`),
        ['a1 ok→alarm', 'a4 ok→alarm'],
      );

      // The next minute nothing changed: no email, no history, no writes.
      yield* TestClock.adjust('1 minute');
      const again = yield* AlertEvaluator.use((e) => e.run).pipe(Effect.provide(layer));
      assert.deepStrictEqual([again, published.length], [{ rules: 2, changed: 0 }, 1]);
    }),
  );

  effect.effect('leaves a rule another run or an edit moved first, without emailing', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const published: PublishCommandInput[] = [];
      const read = rule();
      const alerts = withAlerts({ rules: [read] });
      // What a run that read the rule before an overlapping one moved it would do.
      yield* AlertRules.use((r) => r.record(read, { state: 'alarm', value: 9 })).pipe(
        Effect.provide(alerts.layer),
      );
      const layer = evaluator({ alerts, published, stages: [stage('atlas', 'prod')], values: () => 9 });
      const stale = yield* AlertRules.use((r) => r.record(read, { state: 'alarm', value: 9 })).pipe(
        Effect.provide(alerts.layer),
      );
      assert.isFalse(stale);
      const result = yield* AlertEvaluator.use((e) => e.run).pipe(Effect.provide(layer));
      // It reads the current state (alarm): nothing to change, so nothing sent.
      assert.deepStrictEqual([result.changed, published.length], [0, 0]);
    }),
  );
});

// ------------------------------------------------------------------ the API

const atlas: SeedApp = {
  name: 'atlas',
  repo: 'bob/atlas',
  owners: ['bob'],
  createdBy: 'bob',
  createdAt: '2026-11-01T00:00:00.000Z',
};

const json = (res: Response) => Effect.promise(() => res.json());

const services = (options: TestServices = {}) =>
  testServices({ store: memoryState({ apps: [atlas] }), ...options });

/** The API's handlers over `options`' services, and bob's client. */
const setup = (options: TestServices = {}) =>
  Effect.map(apiTest(services(options)), ({ as }) => ({ as, bob: as('bob') }));

const input = (over: Partial<AlertRuleInput> = {}): AlertRuleInput => ({
  name: 'Errors',
  stage: 'prod',
  query: errorsQuery,
  condition: { op: 'above', threshold: 2, minutes: 5 },
  missing: 'ok',
  notify: true,
  enabled: true,
  ...over,
});

/** Alert rules and history in memory, with atlas: every use of `layer` reads the same tables (`db`). */
interface Alerts {
  readonly layer: Layer.Layer<StateRepos>;
  readonly db: MemoryDynamo;
}
const withAlerts = (
  seed: {
    readonly rules?: ReadonlyArray<AlertRule>;
    readonly events?: ReadonlyArray<AlertEvent & { readonly app: string }>;
  } = {},
): Alerts => {
  const db = memoryDynamo();
  return {
    db,
    layer: memoryState({ apps: [atlas], alertRules: seed.rules ?? [], alertEvents: seed.events ?? [] }, db),
  };
};

describe('alerts API', () => {
  effect.effect('creates, lists, updates and removes rules', () =>
    Effect.gen(function* () {
      const alerts = withAlerts();
      const { bob } = yield* setup({ store: alerts.layer });
      const params = { app: AppName.make('atlas') };
      const made = yield* bob.alerts.create({ params, payload: input() });
      assert.match(made.id, /^a[0-9a-z]{26}$/);
      assert.deepStrictEqual(
        [made.app, made.state, made.createdBy, made.stateSince === made.createdAt],
        ['atlas', 'no_data', 'bob', true],
      );
      yield* bob.alerts.create({ params, payload: input({ stage: 'dev', name: 'Dev' }) });

      const list = (stage?: string) =>
        bob.alerts.list({ params, query: stage ? { stage: StageName.make(stage) } : {} });
      assert.deepStrictEqual(
        (yield* list()).map((r) => r.name),
        ['Errors', 'Dev'],
      );
      assert.deepStrictEqual(
        (yield* list('dev')).map((r) => r.name),
        ['Dev'],
      );

      // The evaluator moved it; a rename keeps that, a new threshold starts it over.
      yield* AlertRules.use((r) => r.record(made, { state: 'alarm', value: 5, evaluatedAt: 'x' })).pipe(
        Effect.provide(alerts.layer),
      );
      const put = (payload: AlertRuleInput) =>
        bob.alerts.update({ params: { ...params, id: made.id }, payload });
      const renamed = yield* put(input({ name: 'Server errors' }));
      assert.deepStrictEqual([renamed.name, renamed.state, renamed.value], ['Server errors', 'alarm', 5]);
      const retuned = yield* put(
        input({ name: 'Server errors', condition: { op: 'above', threshold: 5, minutes: 5 } }),
      );
      assert.deepStrictEqual(
        [retuned.state, retuned.value, retuned.evaluatedAt, retuned.condition.threshold],
        ['no_data', undefined, undefined, 5],
      );

      yield* bob.alerts.remove({ params: { ...params, id: made.id } });
      assert.deepStrictEqual(yield* refusal(bob.alerts.remove({ params: { ...params, id: made.id } })), [
        'NotFound',
        'not_found',
      ]);
      assert.deepStrictEqual(
        (yield* list()).map((r) => r.name),
        ['Dev'],
      );
    }),
  );

  effect.effect('refuses what a rule can’t watch, too many rules, and other members', () =>
    Effect.gen(function* () {
      const full = Array.from({ length: 25 }, (_, i) => ({
        ...rule({ id: `a${String(i).padStart(2, '0')}` }),
      }));
      const blog: SeedApp = { ...atlas, name: 'blog', repo: 'ada/blog', owners: ['ada'], createdBy: 'ada' };
      const { as, bob } = yield* setup({ store: memoryState({ apps: [atlas, blog] }) });
      const create = (payload: AlertRuleInput, client = bob, app = 'atlas') =>
        client.alerts.create({ params: { app: AppName.make(app) }, payload });
      const message = <A, E extends { readonly message: string }>(call: Effect.Effect<A, E>) =>
        Effect.map(Effect.flip(call), (e) => e.message);

      assert.match(
        yield* message(create(input({ query: { metric: 'latency', stat: 'histogram' } }))),
        /histogram/,
      );
      assert.match(
        yield* message(
          create(input({ query: { metric: 'realtime', stat: 'sum', filter: { measure: 'events' } } })),
        ),
        /can't watch realtime/,
      );
      // A threshold its unit can't reach would never fire (or always would).
      assert.deepStrictEqual(
        yield* refusal(create(input({ condition: { op: 'above', threshold: 500, minutes: 5 } }))),
        ['BadRequest', 'bad_request'],
      );
      assert.strictEqual(
        yield* message(create(input({ condition: { op: 'above', threshold: 500, minutes: 5 } }))),
        'a percentage threshold is between 0 and 100, not 500',
      );
      assert.strictEqual(
        yield* message(
          create(
            input({
              query: { metric: 'latency', stat: 'p95' },
              condition: { op: 'below', threshold: -5, minutes: 5 },
            }),
          ),
        ),
        'a duration threshold is 0 or more, not -5',
      );
      const made = yield* create(input({ condition: { op: 'above', threshold: 100, minutes: 5 } }));
      assert.match(
        yield* message(
          bob.alerts.update({
            params: { app: AppName.make('atlas'), id: made.id },
            payload: input({ condition: { op: 'above', threshold: 101, minutes: 5 } }),
          }),
        ),
        /between 0 and 100, not 101/,
      );

      // Another member's app is one bob can't see; admins see every app.
      assert.deepStrictEqual(yield* refusal(create(input(), bob, 'blog')), ['NotFound', 'not_found']);
      yield* as('ada').alerts.list({ params: { app: AppName.make('atlas') }, query: {} });

      const crowded = yield* setup({
        store: withAlerts({ rules: full.map((r) => ({ ...r, app: 'atlas' })) }).layer,
      });
      const limited = yield* Effect.flip(create(input(), crowded.bob));
      assert.deepStrictEqual(
        [limited._tag, limited.message],
        ['LimitReached', 'an app has at most 25 alert rules'],
      );
      assert.deepStrictEqual(
        yield* refusal(
          bob.alerts.update({ params: { app: AppName.make('atlas'), id: 'nope' }, payload: input() }),
        ),
        ['NotFound', 'not_found'],
      );
    }),
  );

  effect.effect('refuses a rule its schema doesn’t allow, saying why', () =>
    Effect.gen(function* () {
      const request = yield* api(services());
      const res = yield* request('/v1/auth/cli', { method: 'POST', json: { githubToken: 'bob' } });
      const bob = { authorization: `Bearer ${((yield* json(res)) as { token: string }).token}` };
      const post = (body: unknown) =>
        request('/v1/apps/atlas/alerts', { method: 'POST', headers: bob, json: body });
      assert.strictEqual((yield* post(input({ stage: 'Prod!' }))).status, 400);
      assert.strictEqual(
        (yield* post({ ...input(), condition: { op: 'above', threshold: 1, minutes: 7 } })).status,
        400,
      );
      const outOfRange = yield* post(input({ condition: { op: 'above', threshold: 500, minutes: 5 } }));
      assert.strictEqual(outOfRange.status, 400);
      assert.deepStrictEqual(yield* json(outOfRange), {
        error: { code: 'bad_request', message: 'a percentage threshold is between 0 and 100, not 500' },
      });
    }),
  );

  effect.effect('lists state changes newest first, of one stage or all of them', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const event = (ts: string, stage: string, id: string): AlertEvent & { app: string } => ({
        app: 'atlas',
        ts,
        rule: id,
        name: id,
        stage,
        from: 'ok',
        to: 'alarm',
        value: 3,
        threshold: 2,
      });
      const { bob } = yield* setup({
        store: memoryState({
          apps: [atlas],
          // A rule on dev, a stage the store doesn't have (yet).
          alertRules: [rule({ id: 'a2', app: 'atlas', stage: 'dev' })],
          alertEvents: [
            event('2026-11-16T12:00:00.000Z', 'prod', 'a1'),
            event('2026-11-16T13:00:00.000Z', 'dev', 'a2'),
            event('2026-11-01T00:00:00.000Z', 'prod', 'a1'),
          ],
          stages: [
            {
              app: 'atlas',
              stage: 'prod',
              host: 'atlas.example.com',
              url: 'https://atlas.example.com',
              status: 'active',
              preview: false,
              createdAt: '2026-11-01T00:00:00.000Z',
              updatedAt: '2026-11-01T00:00:00.000Z',
            },
          ],
        }),
      });
      const history = (query: { readonly stage?: StageName; readonly range?: string }) =>
        bob.alerts.history({ params: { app: AppName.make('atlas') }, query });
      assert.deepStrictEqual(
        (yield* history({})).events.map((e) => `${e.stage} ${e.ts}`),
        ['dev 2026-11-16T13:00:00.000Z', 'prod 2026-11-16T12:00:00.000Z'],
      );
      assert.deepStrictEqual(
        (yield* history({ stage: StageName.make('prod'), range: '30d' })).events.map((e) => e.ts),
        ['2026-11-16T12:00:00.000Z', '2026-11-01T00:00:00.000Z'],
      );
    }),
  );
});
