import { assert, describe, it } from '@effect/vitest';
import type {
  ActivityKind,
  IssueSuspect,
  ActivityEvent,
  AlertEvent,
  AlertRule,
  AlertState,
  DeadLetterItem,
  ErrorGroup,
  Issue,
  RouteStats,
  UpdateIssueRequest,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Fiber, Option, Redacted } from 'effect';
import { TestClock } from 'effect/testing';
import type { ErrorsOccurrences } from '../src/insights.ts';
import { countedBy, countOf, failingCall, measuredBy, ownFrame } from '../src/issue-words.ts';
import {
  byHour,
  byUrgency,
  closedOf,
  issueId,
  likelySuspects,
  trendOf,
  whereOf,
  whereOfError,
} from '../src/issues.ts';
import type { DeploymentItem, StageItem } from '../src/records.ts';
import {
  apiTest,
  configuredDeployment,
  memoryState,
  prodStage,
  refusal,
  shop,
  type TestServices,
  testServices,
} from './support.ts';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-10T12:30:00.000Z');
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
const params = { app: AppName.make('shop') };
const here = { params, query: {} };

const group = (fingerprint: string, over: Partial<ErrorGroup> = {}): ErrorGroup => ({
  fingerprint,
  stage: 'prod',
  name: 'TypeError',
  message: `${fingerprint} is undefined`,
  source: 'web',
  count: 3,
  firstSeen: ago(5),
  lastSeen: ago(1),
  status: 'open',
  sample: { route: '/cart/:id' },
  ...over,
});
const rule = (over: Partial<AlertRule> = {}): AlertRule => ({
  id: 'r1',
  app: 'shop',
  name: 'Errors on /buy',
  stage: 'prod',
  query: { metric: 'requests', stat: 'percent', filter: { status: ['5xx'], routes: ['POST /buy'] } },
  condition: { op: 'above', threshold: 2, minutes: 5 },
  missing: 'ok',
  notify: true,
  enabled: true,
  state: 'alarm',
  stateSince: ago(2),
  value: 7.5,
  evaluatedAt: ago(0),
  createdBy: 'bob',
  createdAt: ago(100),
  updatedAt: ago(100),
  ...over,
});
const letter = (id: string, over: Partial<DeadLetterItem> = {}): DeadLetterItem => ({
  id,
  kind: 'queue',
  name: 'digests',
  attempts: 3,
  error: { name: 'TimeoutError', message: 'took too long' },
  failedAt: ago(3),
  source: 'sdk',
  preview: '{}',
  ...over,
});
const route = (method: string, path: string, s5xx: number): RouteStats => ({
  method,
  route: path,
  req: 100,
  s4xx: 0,
  s5xx,
  p50: 1,
  p95: 1,
});

/** Shop on prod, with a worker and two secrets, and the errors, rules and letters a test gives. */
const setup = Effect.fnUntraced(function* (
  options: {
    readonly errors?: ReadonlyArray<ErrorGroup>;
    readonly rules?: ReadonlyArray<AlertRule>;
    readonly letters?: ReadonlyArray<DeadLetterItem>;
    readonly secrets?: ReadonlyArray<string>;
    /** When the app was registered, if not long ago. */
    readonly createdAt?: string;
    readonly stages?: ReadonlyArray<StageItem>;
    readonly deployments?: ReadonlyArray<DeploymentItem>;
    readonly occurrences?: ErrorsOccurrences['groups'];
    readonly services?: TestServices;
  } = {},
) {
  yield* TestClock.setTime(NOW);
  const groups = new Map((options.errors ?? []).map((g) => [g.fingerprint, g]));
  const letters = [...(options.letters ?? [])];
  const secrets = new Set(options.secrets ?? ['API_KEY', 'RANKING_KEY']);
  const queried: string[] = [];
  const { as } = yield* apiTest(
    testServices({
      issues: 'assembled',
      store: memoryState({
        apps: [{ ...shop, createdAt: options.createdAt ?? shop.createdAt }],
        stages: options.stages ?? [prodStage()],
        deployments: [
          {
            ...configuredDeployment('d1', {
              web: { server: 'src/server.ts' },
              worker: { entry: 'src/worker.ts' },
              queues: { digests: {} },
              secrets: ['API_KEY', 'RANKING_KEY'],
            }),
            createdAt: ago(6),
            finishedAt: ago(5.5),
          },
          ...(options.deployments ?? []),
        ],
        alertRules: options.rules ?? [],
      }),
      telemetry: {
        errors: (_app, stage) => Effect.succeed([...groups.values()].filter((g) => g.stage === stage)),
        error: (_app, _stage, fingerprint) => Effect.succeed(Option.fromNullishOr(groups.get(fingerprint))),
        setErrorStatus: (_app, _stage, fingerprint, status) =>
          Effect.sync(() => {
            const g = groups.get(fingerprint);
            if (g) groups.set(fingerprint, { ...g, status });
            return g !== undefined;
          }),
        routes: () => Effect.succeed([route('GET', '/cart/:id', 0), route('POST', '/cart/:id', 4)]),
        uses: (app, stage) =>
          Effect.succeed({
            app,
            stage,
            from: ago(24),
            to: ago(0),
            res: '1h' as const,
            flags: [],
            sdk: { live: '0.15.0', min: '0.15.0', counts: true },
            edge: { requests: 0, hits: 0, stores: [] },
            uses: [
              { from: 'route:POST /cart/:id', to: 'coll:carts', mode: 'write', calls: 4, errors: 4, ms: 9 },
              { from: 'route:GET /', to: 'coll:items', mode: 'read', calls: 9, errors: 0, ms: 9 },
            ],
          }),
      },
      logs: {
        errorsOccurrences: ({ seen }) =>
          Effect.sync(() => {
            queried.push(`${seen.length} groups`);
            return { res: '1h' as const, timestamps: [], groups: options.occurrences ?? [] };
          }),
      },
      queues: {
        deadLetters: () => Effect.sync(() => ({ total: letters.length, items: letters })),
        discard: () => Effect.sync(() => letters.splice(0).map(({ name }) => name)),
      },
      secrets: {
        list: () =>
          Effect.sync(() =>
            [...secrets].map((name) => ({ name, scope: 'stage' as const, updatedAt: ago(9) })),
          ),
        put: (_app, name) => Effect.sync(() => void secrets.add(name)),
        remove: (_app, name) => Effect.sync(() => void secrets.delete(name)),
      },
      ...options.services,
    }),
  );
  const bob = as('bob');
  const issues = (status?: 'open' | 'closed') =>
    Effect.map(bob.changes.issues({ params, query: status ? { status } : {} }), (r) => r.issues);
  const issue = (id: string) => bob.changes.issue({ params: { ...params, id }, query: {} });
  const update = (id: string, payload: UpdateIssueRequest) =>
    Effect.map(
      bob.changes.updateIssue({ params: { ...params, id }, query: {}, payload }),
      (r) => r.issues[0]!,
    );
  return { as, bob, issues, issue, update, queried };
});

const shown = (issues: ReadonlyArray<Issue>) => issues.map((i) => [i.id, i.status]);

describe('what an issue says', () => {
  it('names the part of the stage it’s about, when it is one', () => {
    assert.strictEqual(whereOf({ routes: ['GET /a'] }), 'route:GET /a');
    assert.strictEqual(whereOf({ jobs: ['cron:refresh'] }), 'cron:refresh');
    assert.isUndefined(whereOf({ routes: ['GET /a', 'GET /b'] }));
    assert.isUndefined(whereOf(undefined));
    assert.strictEqual(
      whereOfError({ source: 'browser', sample: { route: '/a/:id', path: '/a/1' } }),
      'page:/a/:id',
    );
    assert.strictEqual(whereOfError({ source: 'worker', sample: { job: 'queue:digests' } }), 'queue:digests');
    assert.isUndefined(whereOfError({ source: 'web', sample: {} }));
  });

  it('has the day by hour when its own row tells', () => {
    const quiet = trendOf({ firstSeen: ago(90), lastSeen: ago(30), count: 9 }, NOW);
    assert.deepStrictEqual(quiet, Array(24).fill(0));
    const burst = trendOf({ firstSeen: ago(2.1), lastSeen: ago(2.05), count: 7 }, NOW);
    assert.deepStrictEqual([burst?.length, burst?.[21], burst?.reduce((a, b) => a + b, 0)], [24, 7, 7]);
    // Seen over several hours: only the logs say when.
    assert.isUndefined(trendOf({ firstSeen: ago(5), lastSeen: ago(1), count: 9 }, NOW));
  });

  it('has what a rule measured, in what it measures', () => {
    const { query, condition } = rule();
    assert.strictEqual(measuredBy({ query, condition, value: 7.526 }), '5xx rate 7.53% over 5 min, above 2%');
    assert.isUndefined(measuredBy({ query, condition, value: null }));
    const failed = {
      metric: 'jobs',
      stat: 'count',
      filter: { jobs: ['queue:digests'], outcome: 'error' },
    } as const;
    const above3 = { op: 'above', threshold: 3, minutes: 15 } as const;
    assert.strictEqual(
      measuredBy({ query: failed, condition: above3, value: 8 }),
      '8 failed runs in 15 min, above 3',
    );
    assert.strictEqual(
      measuredBy({ query: failed, condition: above3, value: 1 }),
      '1 failed run in 15 min, above 3',
    );
    assert.deepStrictEqual(countOf(failed, [0, 9, 40]), { count: 49, noun: 'failed runs' });
    assert.deepStrictEqual(countOf(query, [1, 2]), {});
    assert.strictEqual(
      countedBy({ metric: 'requests', stat: 'count', filter: { status: ['5xx'], routes: ['GET /'] } }),
      '5xx responses',
    );
    assert.strictEqual(countedBy({ metric: 'browser_errors', stat: 'count' }), 'browser errors');
  });

  it('has the first frame of the app’s own code, and the call that fails the most there', () => {
    assert.strictEqual(
      ownFrame(
        'Error: x\n    at next (node:internal/a:1:1)\n    at x (/a/node_modules/b.js:1:1)\n    at rank (src/rank.ts:6:9)',
      ),
      'rank (src/rank.ts:6:9)',
    );
    assert.isUndefined(ownFrame('Error: x'));
    const use = { from: 'queue:digests', ms: 9 } as const;
    const uses = [
      { ...use, to: 'collection:carts', mode: 'write', calls: 9, errors: 4 },
      {
        ...use,
        to: 'host:api.example.net',
        mode: 'call',
        calls: 61,
        errors: 40,
        status: { 429: 28, 500: 2 },
      },
      { ...use, from: 'route:GET /', to: 'collection:items', mode: 'read', calls: 90, errors: 90 },
    ] as const;
    assert.strictEqual(failingCall('queue:digests', uses), 'api.example.net answered 429 to 28 of 61 calls');
    assert.strictEqual(failingCall('queue:digests', uses.slice(0, 1)), '4 of 9 writes to carts failed');
    assert.isUndefined(failingCall('cron:tick', uses));
  });

  it('counts when dead letters failed by the hour', () => {
    const trend = byHour([ago(0), ago(1), ago(1.1), ago(30)], NOW);
    assert.deepStrictEqual([trend.length, trend.slice(-3)], [24, [0, 2, 1]]);
  });

  it('comes firing first, then what holds now, then the latest seen', () => {
    const issue = (id: string, over: Partial<Issue>): Issue => ({
      id,
      kind: 'error',
      stage: 'prod',
      status: 'open',
      title: id,
      ...over,
    });
    assert.deepStrictEqual(
      [
        issue('old', { lastSeen: ago(9) }),
        issue('new', { lastSeen: ago(1) }),
        issue('secret', { kind: 'secret' }),
        issue('alert', { status: 'firing', lastSeen: ago(3) }),
      ]
        .toSorted(byUrgency)
        .map((i) => i.id),
      ['alert', 'secret', 'new', 'old'],
    );
  });
});

describe('what closed lately', () => {
  const event = (over: Partial<ActivityEvent>): ActivityEvent => ({
    id: 'e1',
    ts: ago(3),
    app: 'shop',
    stage: 'prod',
    actor: 'bob',
    kind: 'dead.redrive',
    ...over,
  });
  const fired = (ruleId: string, hours: number, from: AlertState, to: AlertState): AlertEvent => ({
    ts: ago(hours),
    rule: ruleId,
    name: ruleId,
    stage: 'prod',
    from,
    to,
    value: 4,
    threshold: 2,
  });

  it('is each rule that recovered, job whose letters are gone, secret set and stage back up', () => {
    const closed = closedOf(
      {
        stage: 'prod',
        host: 'shop.example.com',
        rules: [
          rule({ id: 'over', state: 'ok' }),
          rule({ id: 'still' }),
          rule({ id: 'never', state: 'ok' }),
          rule({ id: 'off', state: 'ok', enabled: false }),
        ],
      },
      {
        alerts: [
          fired('off', 1, 'alarm', 'ok'),
          fired('over', 2, 'alarm', 'ok'),
          fired('over', 4, 'ok', 'alarm'),
          fired('over', 40, 'alarm', 'ok'),
          fired('still', 5, 'alarm', 'ok'),
        ],
        events: [
          event({ target: 'digests', count: 3 }),
          event({ target: 'digests', count: 9, ts: ago(9) }),
          event({ target: 'digests', stage: 'pr-1' }),
          event({ kind: 'dead.discard', target: 'tick', count: 1 }),
          event({ count: 2 }),
        ],
        firstSet: [event({ kind: 'secret.set', target: 'API_KEY' })],
      },
      ago(6),
    );
    assert.deepStrictEqual(
      closed.map((i) => [i.id, i.count, i.resolved]),
      [
        ['alert:over', undefined, { at: ago(2), how: 'recovered' }],
        ['dead:invoke:digests', 3, { at: ago(3), by: 'bob', how: 'redriven' }],
        ['dead:invoke:tick', 1, { at: ago(3), by: 'bob', how: 'discarded' }],
        ['secret:API_KEY', undefined, { at: ago(3), by: 'bob', how: 'set' }],
        ['down', undefined, { at: ago(6), how: 'recovered' }],
      ],
    );
    assert.deepInclude(closed[0], {
      status: 'resolved',
      firstSeen: ago(4),
      message: '5xx rate 4% over 5 min, above 2%',
    });
  });

  it.effect('is told of on its own page, and listed until it’s an issue again', () =>
    Effect.gen(function* () {
      const { bob, issue, issues, update } = yield* setup({
        errors: [group('open1')],
        letters: [letter('m1'), letter('m2')],
        secrets: ['API_KEY'],
      });
      yield* bob.manage.discard({ ...here, payload: {} });
      yield* bob.manage.putSecret({
        params: { ...params, name: 'RANKING_KEY' },
        query: { stage: StageName.make('prod') },
        payload: { value: Redacted.make('x') },
      });
      yield* update('err:open1', { action: 'resolve' });
      const at = new Date(NOW).toISOString();
      const closed = new Map((yield* issues('closed')).map((i) => [i.id, i.resolved]));
      assert.deepStrictEqual(
        closed,
        new Map([
          ['err:open1', { at, by: 'bob', how: 'resolved' }],
          ['dead:queue:digests', { at, by: 'bob', how: 'discarded' }],
          ['secret:RANKING_KEY', { at, by: 'bob', how: 'set' }],
        ]),
      );
      for (const [id, resolved] of closed)
        assert.deepInclude((yield* issue(id)).issue, { status: 'resolved', resolved }, id);
      assert.deepStrictEqual(yield* refusal(update('secret:RANKING_KEY', { action: 'mute' })), [
        'Conflict',
        'changed',
      ]);
      // A new value for a secret that had one closes nothing.
      yield* TestClock.adjust('15 days');
      yield* bob.manage.putSecret({
        params: { ...params, name: 'RANKING_KEY' },
        query: { stage: StageName.make('prod') },
        payload: { value: Redacted.make('y') },
      });
      assert.deepStrictEqual(shown(yield* issues('closed')), [['err:open1', 'resolved']]);
      yield* update('err:open1', { action: 'reopen' });
      assert.deepStrictEqual(shown(yield* issues('closed')), []);
    }),
  );
});

describe('issues', () => {
  it.effect('are what needs attention, from everywhere it’s known', () =>
    Effect.gen(function* () {
      const { bob, issues, queried } = yield* setup({
        errors: [
          group('open1'),
          group('done1', { status: 'resolved', lastSeen: ago(50) }),
          group('page1', {
            source: 'browser',
            sample: { path: '/about' },
            firstSeen: ago(2.1),
            lastSeen: ago(2.05),
          }),
        ],
        rules: [
          rule(),
          rule({ id: 'r2', name: 'Fine', state: 'ok' }),
          rule({ id: 'r3', name: 'Off', enabled: false }),
        ],
        letters: [
          letter('m1'),
          letter('m2', { failedAt: ago(1), error: { name: 'Boom', message: 'at last' } }),
          letter('m3', { kind: 'cron', name: 'refresh', failedAt: null }),
        ],
        secrets: ['API_KEY'],
        stages: [prodStage({ up: false, upChangedAt: ago(0.2) })],
        occurrences: [{ fingerprint: 'open1', counts: Array.from({ length: 24 }, (_, i) => i) }],
      });
      const open = yield* issues();
      assert.deepStrictEqual(shown(open), [
        [issueId.down, 'firing'],
        ['alert:r1', 'firing'],
        ['dead:cron:refresh', 'open'],
        ['secret:RANKING_KEY', 'open'],
        ['dead:queue:digests', 'open'],
        ['err:open1', 'open'],
        ['err:page1', 'open'],
      ]);
      const by = new Map(open.map((i) => [i.id, i]));
      assert.deepInclude(by.get('down'), { title: 'shop.example.com', firstSeen: ago(0.2) });
      assert.deepInclude(by.get('alert:r1'), {
        title: 'Errors on /buy',
        message: '5xx rate 7.5% over 5 min, above 2%',
        where: 'route:POST /buy',
        firstSeen: ago(2),
      });
      // The last failure's error, and how long it has gone on.
      assert.deepInclude(by.get('dead:queue:digests'), {
        title: 'digests',
        message: 'Boom: at last',
        where: 'queue:digests',
        count: 2,
        firstSeen: ago(3),
        lastSeen: ago(1),
      });
      // The route's method is the one that fails, by the day's traffic.
      assert.deepInclude(by.get('err:open1'), {
        title: 'TypeError: open1 is undefined',
        where: 'route:POST /cart/:id',
        trend: Array.from({ length: 24 }, (_, i) => i),
      });
      assert.strictEqual(by.get('err:page1')?.where, 'page:/about');
      // One query for the only group whose row doesn't say when it happened.
      assert.deepStrictEqual(queried, ['1 groups']);
      assert.deepStrictEqual(shown(yield* issues('closed')), [['err:done1', 'resolved']]);
      assert.deepStrictEqual(
        (yield* bob.changes.issues({ params, query: { stage: StageName.make('pr-1') } })).issues,
        [],
      );
      // An app's row says how many, without a trend's query.
      const [app] = yield* bob.apps.list();
      assert.deepStrictEqual(
        [app?.issues, queried.length],
        [{ open: 7, firing: 2, secrets: 1, stages: { prod: { open: 7, firing: 2 } } }, 1],
      );
    }),
  );

  it.effect('are listed without trends when the logs don’t answer in time', () =>
    Effect.gen(function* () {
      const { issues } = yield* setup({
        errors: [group('open1')],
        services: { logs: { errorsOccurrences: () => Effect.die(new Error('throttled')) } },
      });
      const [issue] = yield* issues();
      assert.strictEqual(issue?.id, 'err:open1');
      assert.isUndefined(issue?.trend);
    }),
  );

  it.effect('has what it’s made from, what changed before it, and the calls around it', () =>
    Effect.gen(function* () {
      const { bob, issue } = yield* setup({
        errors: [group('open1', { firstSeen: new Date(NOW + 5 * 60_000).toISOString() })],
        rules: [rule()],
        secrets: ['API_KEY', 'RANKING_KEY'],
      });
      yield* bob.manage.deleteSecret({ params: { ...params, name: 'RANKING_KEY' }, query: {} });
      yield* TestClock.adjust('10 minutes');
      const error = yield* issue('err:open1');
      assert.strictEqual(error.error?.fingerprint, 'open1');
      assert.deepStrictEqual(
        error.suspects.map((s) => [
          s.kind,
          s.kind === 'deploy' ? s.deployment.id : s.event.target,
          s.minutes,
        ]),
        [
          ['change', 'RANKING_KEY', 5],
          ['deploy', 'd1', 335],
        ],
      );
      assert.deepStrictEqual(
        error.uses.map((u) => u.to),
        ['coll:carts'],
      );
      assert.strictEqual((yield* issue('alert:r1')).rule?.id, 'r1');
      // A secret that isn't set has no time of its own: its removal is when it began.
      const secret = yield* issue('secret:RANKING_KEY');
      assert.deepStrictEqual(
        secret.suspects.map((s) => s.kind === 'change' && s.event.kind),
        ['secret.remove'],
      );
      for (const id of ['err:nope', 'alert:nope', 'secret:API_KEY', 'dead:queue:digests', 'down', 'x'])
        assert.deepStrictEqual(yield* refusal(issue(id)), ['NotFound', 'not_found'], id);
    }),
  );
});

describe('an app with a name another had before', () => {
  it.effect('has none of the other’s changes in its issues', () =>
    Effect.gen(function* () {
      const { bob, issues, issue } = yield* setup({
        errors: [group('open1', { firstSeen: new Date(NOW + 5 * 60_000).toISOString() })],
        createdAt: new Date(NOW + 60_000).toISOString(),
      });
      const named = { params: { ...params, name: 'RANKING_KEY' }, query: {} };
      yield* bob.manage.putSecret({ ...named, payload: { value: Redacted.make('x') } });
      yield* bob.manage.deleteSecret(named);
      yield* TestClock.adjust('10 minutes');
      const kinds = Effect.map(issue('err:open1'), ({ suspects }) => suspects.map((s) => s.kind));
      assert.deepStrictEqual(yield* kinds, ['deploy']);
      const { suspects } = yield* issue('secret:RANKING_KEY');
      assert.deepStrictEqual(
        suspects.map((s) => s.kind),
        ['deploy'],
      );
      yield* bob.manage.putSecret({ ...named, payload: { value: Redacted.make('x') } });
      const closed = yield* issues('closed');
      assert.include(
        closed.map((i) => i.id),
        'secret:RANKING_KEY',
      );
    }),
  );
});

describe('what could have led to an issue', () => {
  const change = (kind: ActivityKind, target: string, minutes: number): IssueSuspect => ({
    kind: 'change',
    minutes,
    event: {
      id: `${kind} ${target}`,
      ts: ago(minutes / 60),
      app: 'shop',
      stage: 'prod',
      actor: 'bob',
      kind,
      target,
    },
  });
  const named = (before: ReadonlyArray<IssueSuspect>, parts: ReadonlyArray<string>) =>
    likelySuspects(before, parts).map((s) => s.kind === 'change' && s.event.id);

  it('is any change of the hour before, and of the hours before that those to what it involves', () => {
    const before = [
      change('data.update', 'users/u_1', 300),
      change('access.rotate', '', 120),
      change('data.update', 'feeds/f_1', 240),
      change('job.send', 'refresh', 200),
      change('flag.update', 'ranking', 50),
    ];
    assert.deepStrictEqual(named(before, ['queue:refresh', 'collection:feeds']), [
      'flag.update ranking',
      'job.send refresh',
      'data.update feeds/f_1',
    ]);
    // An error of a page's: what it involves isn't known.
    assert.deepStrictEqual(named(before, ['page:/about']), ['flag.update ranking']);
  });
});

describe('what a rolled-back deployment broke', () => {
  const rolledBack = (id: string, live: number, over: Partial<DeploymentItem> = {}): DeploymentItem => ({
    ...configuredDeployment(id, { web: { server: 'src/server.ts' } }),
    status: 'rolled_back',
    createdAt: ago(live + 0.05),
    finishedAt: ago(live),
    ...over,
  });

  it.effect('is still told as its doing: the errors that began while it was live', () =>
    Effect.gen(function* () {
      const { issue, issues } = yield* setup({
        errors: [group('open1', { firstSeen: ago(1), lastSeen: ago(0.9) })],
        // One that never went live did nothing.
        deployments: [rolledBack('d2', 1.1), rolledBack('d3', 1.05, { status: 'failed' })],
      });
      const { suspects } = yield* issue('err:open1');
      assert.deepStrictEqual(
        suspects.map((s) => [s.kind === 'deploy' && s.deployment.id, s.minutes]),
        [
          ['d2', 6],
          ['d1', 270],
        ],
      );
      assert.strictEqual((yield* issues())[0]?.message, 'First seen 6 min after deployment d2');
    }),
  );

  it.effect('is when a secret it first declared went missing, once it’s live again', () =>
    Effect.gen(function* () {
      const { issue } = yield* setup({
        secrets: ['API_KEY', 'RANKING_KEY'],
        stages: [prodStage({ currentDeployment: 'd2' })],
        deployments: [
          rolledBack('d2', 2, {
            manifest: parseManifestSync({ name: 'shop', secrets: ['API_KEY', 'RANKING_KEY', 'NEW_KEY'] }),
            changes: [{ change: 'added', what: 'secret', name: 'NEW_KEY' }],
          }),
        ],
      });
      const { issue: missing, suspects } = yield* issue('secret:NEW_KEY');
      assert.strictEqual(missing.firstSeen, ago(2));
      assert.deepStrictEqual(
        suspects.map((s) => s.kind === 'deploy' && s.deployment.id),
        ['d2'],
      );
    }),
  );
});

describe('counting them for the console’s lists', () => {
  /** Shop with an unset secret, and what each count read. */
  const counting = Effect.fnUntraced(function* () {
    const read: string[] = [];
    const errors = [group('open1')];
    let answers: Effect.Effect<ReadonlyArray<ErrorGroup>> = Effect.sync(() => {
      read.push('errors');
      return errors;
    });
    const { bob, issues, update } = yield* setup({
      secrets: ['API_KEY'],
      services: { telemetry: { errors: () => Effect.suspend(() => answers) } },
    });
    return {
      bob,
      issues,
      update,
      read,
      errors,
      /** What reading the error groups does from now on. */
      answering: (effect: typeof answers) => {
        answers = effect;
      },
      count: Effect.map(bob.apps.list(), ([app]) => app?.issues),
    };
  });

  it.effect('counts once a minute, however often it’s asked', () =>
    Effect.gen(function* () {
      const { count, errors, read } = yield* counting();
      const open = (n: number) => ({
        open: n,
        firing: 0,
        secrets: 1,
        stages: { prod: { open: n, firing: 0 } },
      });
      assert.deepStrictEqual(yield* count, open(2));
      errors.push(group('open2'));
      yield* TestClock.adjust('59 seconds');
      assert.deepStrictEqual(yield* count, open(2));
      assert.lengthOf(read, 1);
      yield* TestClock.adjust('1 second');
      assert.deepStrictEqual(yield* count, open(3));
      assert.lengthOf(read, 2);
    }),
  );

  it.effect('counts again right after a change', () =>
    Effect.gen(function* () {
      const { bob, count } = yield* counting();
      assert.strictEqual((yield* count)?.secrets, 1);
      yield* TestClock.adjust('1 second');
      yield* bob.manage.putSecret({
        params: { ...params, name: 'RANKING_KEY' },
        query: { stage: StageName.make('prod') },
        payload: { value: Redacted.make('v') },
      });
      yield* TestClock.adjust('1 second');
      assert.deepInclude(yield* count, { open: 1, firing: 0, secrets: 0 });
    }),
  );

  it.effect('doesn’t keep a count that a change overtook', () =>
    Effect.gen(function* () {
      const { answering, count, errors, update } = yield* counting();
      // The secret is muted while the count reads the rest.
      answering(
        Effect.gen(function* () {
          answering(Effect.succeed(errors));
          yield* TestClock.adjust('1 millis');
          yield* Effect.orDie(update('secret:RANKING_KEY', { action: 'mute' }));
          return errors;
        }),
      );
      assert.strictEqual((yield* count)?.open, 2);
      yield* TestClock.adjust('1 second');
      assert.strictEqual((yield* count)?.open, 1);
    }),
  );

  it.effect('answers the last count when the next can’t be made in time', () =>
    Effect.gen(function* () {
      const { answering, count } = yield* counting();
      const first = yield* count;
      yield* TestClock.adjust('5 minutes');
      answering(Effect.never);
      const waiting = yield* Effect.forkChild(count);
      yield* TestClock.adjust('2 seconds');
      assert.deepStrictEqual(yield* Fiber.join(waiting), first);
    }),
  );

  it.effect('leaves them out of an app’s summary when there is no last one', () =>
    Effect.gen(function* () {
      const { answering, count } = yield* counting();
      answering(Effect.never);
      const waiting = yield* Effect.forkChild(count);
      yield* TestClock.adjust('2 seconds');
      assert.isUndefined(yield* Fiber.join(waiting));
    }),
  );
});

describe('changing an issue', () => {
  it.effect('mutes one until a time, and unmutes it', () =>
    Effect.gen(function* () {
      const { bob, issues, update } = yield* setup({ rules: [rule()] });
      const until = new Date(NOW + 2 * HOUR).toISOString();
      const muted = yield* update('alert:r1', { action: 'mute', until });
      assert.deepStrictEqual(
        [muted.status, muted.mute],
        ['muted', { by: 'bob', at: new Date(NOW).toISOString(), until }],
      );
      assert.deepStrictEqual(shown(yield* issues()), [['alert:r1', 'muted']]);
      assert.deepStrictEqual((yield* bob.apps.list())[0]?.issues, {
        open: 0,
        firing: 0,
        secrets: 0,
        stages: {},
      });
      const [event] = (yield* bob.changes.activity({ params, query: { group: 'alerts' } })).events;
      assert.deepStrictEqual(
        [event?.kind, event?.target, event?.note, event?.changes],
        [
          'issue.mute',
          'alert:r1',
          'Errors on /buy',
          [
            { path: 'status', before: 'firing', after: 'muted' },
            { path: 'muted', after: until },
          ],
        ],
      );
      // It holds until then, and no longer.
      yield* TestClock.adjust('2 hours');
      assert.deepStrictEqual(shown(yield* issues()), [['alert:r1', 'firing']]);
      yield* update('alert:r1', { action: 'mute' });
      yield* TestClock.adjust('30 days');
      assert.deepStrictEqual(shown(yield* issues()), [['alert:r1', 'muted']]);
      assert.strictEqual((yield* update('alert:r1', { action: 'unmute' })).status, 'firing');
      assert.deepStrictEqual(yield* refusal(update('alert:r1', { action: 'unmute' })), [
        'Conflict',
        'changed',
      ]);
      assert.deepStrictEqual(
        yield* refusal(update('alert:r1', { action: 'mute', until: new Date(NOW).toISOString() })),
        ['BadRequest', 'bad_request'],
      );
    }),
  );

  it.effect('resolves and reopens an error, whose mute goes with it', () =>
    Effect.gen(function* () {
      const { issues, update } = yield* setup({ errors: [group('open1')] });
      yield* update('err:open1', { action: 'mute' });
      assert.strictEqual((yield* update('err:open1', { action: 'resolve' })).status, 'resolved');
      assert.deepStrictEqual(shown(yield* issues()), []);
      assert.deepStrictEqual(yield* refusal(update('err:open1', { action: 'mute' })), [
        'Conflict',
        'changed',
      ]);
      const again = yield* update('err:open1', { action: 'reopen' });
      assert.deepStrictEqual([again.status, again.mute], ['open', undefined]);
      assert.deepStrictEqual(yield* refusal(update('err:open1', { action: 'reopen' })), [
        'Conflict',
        'changed',
      ]);
    }),
  );

  it.effect('shows a group an older console ignored as muted, and unmutes it', () =>
    Effect.gen(function* () {
      const { issues, update } = yield* setup({ errors: [group('old1', { status: 'ignored' })] });
      assert.deepStrictEqual(shown(yield* issues()), [['err:old1', 'muted']]);
      yield* update('err:old1', { action: 'unmute' });
      assert.deepStrictEqual(shown(yield* issues()), [['err:old1', 'open']]);
    }),
  );

  it.effect('leaves the others to their causes: they’re gone when those are', () =>
    Effect.gen(function* () {
      const { bob, issues, update } = yield* setup({
        rules: [rule()],
        letters: [letter('m1')],
        secrets: ['API_KEY'],
      });
      for (const id of ['alert:r1', 'dead:queue:digests', 'secret:RANKING_KEY'])
        assert.deepStrictEqual(
          yield* refusal(update(id, { action: 'resolve' })),
          ['Conflict', 'changed'],
          id,
        );
      yield* bob.manage.discard({ ...here, payload: {} });
      yield* bob.alerts.remove({ params: { ...params, id: 'r1' } });
      assert.deepStrictEqual(shown(yield* issues()), [['secret:RANKING_KEY', 'open']]);
    }),
  );
});
