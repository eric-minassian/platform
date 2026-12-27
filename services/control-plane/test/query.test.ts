import { assert, describe, it } from '@effect/vitest';
import {
  flagUseAttribute,
  type RouteStats,
  telemetryKeys,
  useAttribute,
  useStatusAttribute,
} from '@ericminassian/platform-core';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { Aws } from '../src/aws/clients.ts';
import { memoryDynamo } from '../src/aws/memory.ts';
import { TelemetryTable } from '../src/repos/telemetry.ts';
import {
  costKey,
  countsUses,
  countsUsesSince,
  impactRoutes,
  impactWindows,
  TelemetryQuery,
} from '../src/telemetry/query.ts';
import { runtime, settingsLayer } from './support.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-10T12:30:20.000Z');

/** Telemetry queries over the rows given, by table key. */
const querying = (
  rows: ReadonlyArray<Record<string, unknown> & { readonly pk: string; readonly sk: string }>,
) => {
  const db = memoryDynamo();
  for (const row of rows) db.put(runtime.telemetryTable, row);
  const aws = Aws.layerFake({ ddb: db.send });
  const layer = TelemetryQuery.layer.pipe(
    Layer.provide(Layer.fresh(TelemetryTable.layer)),
    Layer.provide([aws, settingsLayer()]),
  );
  return <A, E>(f: (query: TelemetryQuery['Service']) => Effect.Effect<A, E>) =>
    Effect.provide(TelemetryQuery.use(f), layer);
};

describe('a range', () => {
  it.effect('whose minutes have expired is counted from its hours, by every read', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const at = (hour: string) => `2026-12-05T${hour}:00:00.000Z`;
      const { stage, route, job, metric, limit } = telemetryKeys;
      const row = (pk: string, hour: string, name: string, rest: Record<string, unknown>) => ({
        pk,
        sk: `${at(hour)}${name && `#${name}`}`,
        ...rest,
      });
      const query = querying(
        ['02', '03', '04', '05'].flatMap((hour, i) => {
          const n = [1000, 1, 2, 1000][i]!;
          return [
            row(stage('shop', 'prod', '1h'), hour, '', { req: n, s2xx: n }),
            row(route('shop', 'prod', '1h'), hour, 'GET /', { method: 'GET', route: '/', req: n, s2xx: n }),
            row(job('shop', 'prod', '1h'), hour, 'queue:send', { kind: 'queue', name: 'send', ok: n }),
            row(metric('shop', 'prod', '1h'), hour, 'sold', { name: 'sold', count: n, sum: n }),
            row(limit('shop', 'prod', '1h'), hour, 'api', { name: 'api', allowed: n, denied: 0 }),
          ];
        }),
      );
      const range = { from: Date.parse(at('03')), to: Date.parse(at('05')), res: '1m' as const };
      const [metrics, routes, jobs, custom, limits] = yield* query((q) =>
        Effect.all([
          q.metrics('shop', 'prod', range),
          q.routes('shop', 'prod', range),
          q.jobs('shop', 'prod', range, []),
          q.customMetrics('shop', 'prod', range),
          q.limits('shop', 'prod', range),
        ]),
      );
      assert.deepStrictEqual([metrics.res, metrics.points.map((p) => p.req)], ['1h', [1, 2]]);
      assert.deepStrictEqual(
        [routes[0]?.req, jobs[0]?.ok, custom.metrics[0]?.count, limits.limits[0]?.allowed],
        [3, 3, 3, 3],
      );
    }),
  );
});

describe('uses', () => {
  it.effect('adds up the hours a range touches, with what the edge served', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const uses = telemetryKeys.uses('shop', 'prod');
      const edge = telemetryKeys.edge('shop', 'prod', '1h');
      const at = (hours: number) => telemetryKeys.time(Date.parse('2026-12-10T12:00:00.000Z') - hours * HOUR);
      const read = { from: 'route:GET /cart', to: 'coll:carts', mode: 'read' as const };
      const call = { from: 'queue:digests', to: 'host:api.example.com', mode: 'call' as const };
      const weekly = { from: 'queue:digests', flag: 'weekly', n: 3 };
      const query = querying([
        { pk: uses, sk: at(0), [useAttribute('n', read)]: 4, [useAttribute('m', read)]: 40 },
        {
          pk: uses,
          sk: at(1),
          [useAttribute('n', read)]: 6,
          [useAttribute('e', read)]: 1,
          [useAttribute('n', call)]: 3,
          [useAttribute('e', call)]: 2,
          [useStatusAttribute(call, '503')]: 2,
          [flagUseAttribute(weekly)]: weekly.n,
        },
        { pk: uses, sk: at(8), [useAttribute('n', read)]: 100 },
        { pk: edge, sk: at(1), req: 50, hits: 20, 'store:covers': 30, 'storehit:covers': 18 },
        // Written before the edge's hits were counted.
        { pk: edge, sk: at(0), req: 5 },
      ]);
      const answer = yield* query((q) => q.uses('shop', 'prod', { from: NOW - 7 * HOUR, to: NOW }, '0.15.2'));
      assert.deepStrictEqual(
        [answer.from, answer.to],
        // Up to now: the hour isn't over.
        ['2026-12-10T05:00:00.000Z', telemetryKeys.time(NOW)],
      );
      assert.deepStrictEqual(answer.uses, [
        { ...read, calls: 10, errors: 1, ms: 40 },
        { ...call, calls: 3, errors: 2, ms: 0, status: { 503: 2 } },
      ]);
      assert.deepStrictEqual(answer.edge, {
        requests: 55,
        hits: 20,
        stores: [{ store: 'covers', requests: 30, hits: 18 }],
      });
      assert.deepStrictEqual(answer.sdk, { live: '0.15.2', min: '0.15.0', counts: true });
      assert.isUndefined(answer.buckets);
      assert.strictEqual(answer.res, '1h');
      assert.deepStrictEqual(answer.flags, [weekly]);
      const digests = yield* query((q) =>
        q.uses('shop', 'prod', { from: NOW - 7 * HOUR, to: NOW }, '0.15.2', { node: 'queue:digests' }),
      );
      assert.deepStrictEqual(digests.flags, [weekly]);

      const carts = yield* query((q) =>
        q.uses('shop', 'prod', { from: NOW - 7 * HOUR, to: NOW }, '0.15.2', { node: 'coll:carts' }),
      );
      assert.deepStrictEqual(carts.uses, [{ ...read, calls: 10, errors: 1, ms: 40 }]);
      assert.deepStrictEqual(carts.flags, []);
      assert.deepStrictEqual(carts.buckets, [
        { time: at(1), reads: 6, writes: 0, failed: 1 },
        { time: at(0), reads: 4, writes: 0 },
      ]);
      assert.isUndefined(carts.edge.buckets);

      const covers = yield* query((q) =>
        q.uses('shop', 'prod', { from: NOW - 7 * HOUR, to: NOW }, '0.15.2', { node: 'store:covers' }),
      );
      assert.deepStrictEqual(covers.edge.buckets, [{ time: at(1), requests: 30, hits: 18 }]);
    }),
  );

  it.effect('adds up only the minutes a short range touches, while those are kept', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const minutes = telemetryKeys.usesMinute('shop', 'prod');
      const hours = telemetryKeys.uses('shop', 'prod');
      const read = { from: 'route:GET /cart', to: 'store:covers', mode: 'read' as const };
      const calls = (n: number) => ({ [useAttribute('n', read)]: n });
      const served = (n: number) => ({ req: n, hits: n, 'store:covers': n });
      const at = (time: string) => `2026-12-${time}:00.000Z`;
      const query = querying([
        { pk: minutes, sk: at('10T12:14'), ...calls(100) },
        { pk: minutes, sk: at('10T12:15'), ...calls(1) },
        { pk: minutes, sk: at('10T12:30'), ...calls(2) },
        { pk: hours, sk: at('10T12:00'), ...calls(103) },
        { pk: telemetryKeys.edge('shop', 'prod', '1m'), sk: at('10T12:20'), ...served(5) },
        { pk: telemetryKeys.edge('shop', 'prod', '1h'), sk: at('10T12:00'), ...served(500) },
        { pk: hours, sk: at('06T12:00'), ...calls(40) },
      ]);
      const over = (from: number, to: number) =>
        query((q) => q.uses('shop', 'prod', { from, to }, '0.15.2', { node: 'store:covers' }));

      const quarter = yield* over(NOW - 15 * MIN, NOW);
      assert.deepStrictEqual(
        [quarter.res, quarter.from, quarter.to],
        ['1m', at('10T12:15'), telemetryKeys.time(NOW)],
      );
      assert.deepStrictEqual(
        quarter.uses.map((use) => use.calls),
        [3],
      );
      assert.deepStrictEqual(quarter.buckets, [
        { time: at('10T12:15'), reads: 1, writes: 0 },
        { time: at('10T12:30'), reads: 2, writes: 0 },
      ]);
      assert.strictEqual(quarter.edge.requests, 5);
      assert.deepStrictEqual(quarter.edge.buckets, [{ time: at('10T12:20'), requests: 5, hits: 0 }]);

      // Four days ago there are only hours: the whole ones it touches.
      const old = yield* over(Date.parse(at('06T12:10')), Date.parse(at('06T12:20')));
      assert.deepStrictEqual([old.res, old.from, old.to], ['1h', at('06T12:00'), at('06T13:00')]);
      assert.deepStrictEqual(
        old.uses.map((use) => use.calls),
        [40],
      );
    }),
  );

  it.effect(
    'answers what’s left of a range past the hours: the edge’s days, and since when there are calls',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const uses = telemetryKeys.uses('shop', 'prod');
        const read = { from: 'route:GET /cart', to: 'store:covers', mode: 'read' as const };
        const calls = (n: number) => ({ [useAttribute('n', read)]: n });
        const edge = (n: number) => ({ pk: telemetryKeys.edge('shop', 'prod', '1d'), req: n, hits: n });
        const query = querying([
          { sk: '2026-10-20T00:00:00.000Z', ...edge(70) },
          { sk: '2026-11-05T00:00:00.000Z', ...edge(5) },
          { sk: '2026-11-06T00:00:00.000Z', ...edge(6) },
          { pk: uses, sk: '2026-11-06T09:00:00.000Z', ...calls(9) },
          { sk: '2026-12-09T00:00:00.000Z', ...edge(8) },
          { pk: uses, sk: '2026-12-09T09:00:00.000Z', ...calls(2) },
        ]);
        const over = (from: string, to: string) =>
          Effect.map(
            query((q) => q.uses('shop', 'prod', { from: Date.parse(from), to: Date.parse(to) }, '0.15.0')),
            (answer) => ({
              res: answer.res,
              over: [answer.from, answer.to],
              since: answer.sdk.since,
              requests: answer.edge.requests,
              calls: answer.uses.map((use) => use.calls),
            }),
          );
        const kept = '2026-11-05T13:00:00.000Z';

        // Three hours: the day they're in, which the stage's other counts take too.
        assert.deepStrictEqual(yield* over('2026-10-20T03:00:00.000Z', '2026-10-20T06:00:00.000Z'), {
          res: '1d',
          over: ['2026-10-20T00:00:00.000Z', '2026-10-21T00:00:00.000Z'],
          since: kept,
          requests: 70,
          calls: [],
        });
        // Two days, the first partly gone.
        assert.deepStrictEqual(yield* over('2026-11-05T02:00:00.000Z', '2026-11-06T10:00:00.000Z'), {
          res: '1d',
          over: ['2026-11-05T00:00:00.000Z', '2026-11-07T00:00:00.000Z'],
          since: kept,
          requests: 11,
          calls: [9],
        });
        // Months, up to now.
        assert.deepStrictEqual(yield* over('2026-10-20T03:00:00.000Z', telemetryKeys.time(NOW)), {
          res: '1d',
          over: ['2026-10-20T00:00:00.000Z', telemetryKeys.time(NOW)],
          since: kept,
          requests: 89,
          calls: [11],
        });
        // The hours are all there.
        assert.isUndefined((yield* over('2026-11-06T02:00:00.000Z', '2026-11-06T10:00:00.000Z')).since);
      }),
  );

  it.effect('says since when they’re counted, where that’s inside the range', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const query = querying([]);
      const since = (range: number) =>
        Effect.map(
          query((q) =>
            q.uses('shop', 'prod', { from: NOW - range, to: NOW }, '0.15.0', { since: NOW - 5 * HOUR }),
          ),
          ({ sdk }) => sdk.since,
        );
      assert.strictEqual(yield* since(12 * HOUR), telemetryKeys.time(NOW - 5 * HOUR));
      assert.isUndefined(yield* since(HOUR));

      const at = (
        day: number,
        sdk: string,
        status: 'succeeded' | 'failed' | 'rolled_back' = 'succeeded',
      ) => ({
        status,
        sdk,
        finishedAt: `2026-12-0${day}T10:00:00.000Z`,
      });
      const counting = [at(8, '0.15.1'), at(7, '0.15.0', 'rolled_back')];
      const from = Date.parse('2026-12-07T10:00:00.000Z');
      // The failed one served nothing, whatever it was built with.
      assert.strictEqual(countsUsesSince([...counting, at(6, '0.15.0', 'failed'), at(5, '0.14.1')]), from);
      // It always has, as far as is known; or what's live doesn't.
      assert.isUndefined(countsUsesSince(counting));
      assert.isUndefined(countsUsesSince([at(9, '0.14.1'), ...counting]));
      assert.isUndefined(countsUsesSince([]));
    }),
  );

  it.effect('answers a long range by day, a part’s calls and a store’s too', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const uses = telemetryKeys.uses('shop', 'prod');
      const at = (time: string) => `2026-12-${time}:00:00.000Z`;
      const read = { from: 'route:GET /cart', to: 'store:covers', mode: 'read' as const };
      const calls = (n: number) => ({ [useAttribute('n', read)]: n });
      const served = (n: number) => ({ req: n, hits: n, 'store:covers': n, 'storehit:covers': n - 1 });
      const query = querying([
        { pk: uses, sk: at('07T13'), ...calls(1) },
        { pk: uses, sk: at('08T01'), ...calls(2) },
        { pk: uses, sk: at('08T02'), ...calls(3), [useAttribute('e', read)]: 1 },
        { pk: uses, sk: at('10T12'), ...calls(4) },
        // An hour before the range, and the day it's in.
        { pk: telemetryKeys.edge('shop', 'prod', '1h'), sk: at('07T11'), ...served(100) },
        { pk: telemetryKeys.edge('shop', 'prod', '1d'), sk: at('07T00'), ...served(150) },
        { pk: telemetryKeys.edge('shop', 'prod', '1h'), sk: at('07T13'), ...served(50) },
        { pk: telemetryKeys.edge('shop', 'prod', '1h'), sk: at('08T01'), ...served(7) },
        { pk: telemetryKeys.edge('shop', 'prod', '1d'), sk: at('08T00'), ...served(7) },
      ]);
      const answer = yield* query((q) =>
        q.uses('shop', 'prod', { from: NOW - 3 * DAY, to: NOW }, '0.15.2', { node: 'store:covers' }),
      );
      assert.deepStrictEqual(
        [answer.from, answer.to, answer.res],
        [at('07T12'), telemetryKeys.time(NOW), '1d'],
      );
      assert.deepStrictEqual(answer.uses, [{ ...read, calls: 10, errors: 1, ms: 0 }]);
      assert.deepStrictEqual(answer.buckets, [
        { time: at('07T00'), reads: 1, writes: 0 },
        { time: at('08T00'), reads: 5, writes: 0, failed: 1 },
        { time: at('10T00'), reads: 4, writes: 0 },
      ]);
      assert.deepStrictEqual(answer.edge, {
        requests: 57,
        hits: 57,
        stores: [{ store: 'covers', requests: 57, hits: 55 }],
        buckets: [
          { time: at('07T00'), requests: 50, hits: 49 },
          { time: at('08T00'), requests: 7, hits: 6 },
        ],
      });
    }),
  );

  it('knows which SDKs count', () => {
    for (const v of ['0.15.0', '0.15.1', '0.16.0', '1.0.0', '0.15.0-beta.1']) assert.isTrue(countsUses(v), v);
    for (const v of ['0.14.9', '0.9.2', 'local', undefined]) assert.isFalse(countsUses(v), v);
  });
});

describe('the hours around a deployment', () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  const windows = (from: number, until?: number) => {
    const w = impactWindows({ from, until }, NOW);
    return (
      w && [w.minutes, iso(w.before.from), iso(w.before.to), iso(w.after.from), iso(w.after.to), w.after.res]
    );
  };

  it('are whole minutes on each side of the one it went live in', () => {
    assert.deepStrictEqual(windows(Date.parse('2026-12-10T10:00:30.000Z')), [
      60,
      '2026-12-10T09:00:00.000Z',
      '2026-12-10T10:00:00.000Z',
      '2026-12-10T10:01:00.000Z',
      '2026-12-10T11:01:00.000Z',
      '1m',
    ]);
    // As long as it was live, when that's less than an hour.
    const from = Date.parse('2026-12-10T10:00:00.000Z');
    assert.deepStrictEqual(windows(from, from + 10 * MIN)?.slice(0, 3), [
      10,
      '2026-12-10T09:50:00.000Z',
      '2026-12-10T10:00:00.000Z',
    ]);
    assert.strictEqual(windows(NOW - 5 * MIN)?.[0], 4);
    assert.isUndefined(windows(NOW - 10_000));
  });

  it('are hours once the minutes are gone, and none once those are too', () => {
    assert.deepStrictEqual(windows(Date.parse('2026-12-01T10:20:00.000Z')), [
      60,
      '2026-12-01T09:00:00.000Z',
      '2026-12-01T10:00:00.000Z',
      '2026-12-01T11:00:00.000Z',
      '2026-12-01T12:00:00.000Z',
      '1h',
    ]);
    const from = Date.parse('2026-12-01T10:20:00.000Z');
    assert.isUndefined(windows(from, from + 30 * MIN));
    assert.isUndefined(windows(NOW - 5 * 365 * DAY));
  });

  it('put first the routes that got worse', () => {
    const route = (path: string, req: number, s5xx: number, p95: number): RouteStats => ({
      method: 'GET',
      route: path,
      req,
      s4xx: 0,
      s5xx,
      p50: 1,
      p95,
    });
    const routes = impactRoutes(
      [
        route('/same', 100, 0, 50),
        route('/slow', 100, 0, 50),
        route('/broke', 100, 0, 50),
        route('/rare', 1, 0, 9),
      ],
      [
        route('/same', 100, 0, 50),
        route('/slow', 100, 0, 250),
        route('/broke', 100, 40, 50),
        route('/rare', 1, 0, 900),
      ],
    );
    // A p95 of one request says nothing.
    assert.deepStrictEqual(
      routes.map((r) => [r.route, r.before.p95, r.after.p95, r.after.s5xx]),
      [
        ['/broke', 50, 50, 40],
        ['/slow', 50, 250, 0],
      ],
    );
  });

  it.effect('compare the stage and its routes, and name the errors first seen since', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const live = Date.parse('2026-12-10T11:00:00.000Z');
      const row = (ms: number, req: number, s5xx: number) => ({
        pk: telemetryKeys.stage('shop', 'prod', '1m'),
        sk: telemetryKeys.time(ms),
        req,
        s5xx,
      });
      const error = (fingerprint: string, firstSeen: number) => ({
        pk: telemetryKeys.errors('shop', 'prod'),
        sk: fingerprint,
        name: 'TypeError',
        message: 'x is undefined',
        source: 'web',
        count: 4,
        firstSeen: new Date(firstSeen).toISOString(),
        lastSeen: new Date(NOW).toISOString(),
        status: 'open',
        sample: {},
      });
      const query = querying([
        row(live - 30 * MIN, 100, 1),
        row(live - 90 * MIN, 999, 9),
        row(live + 5 * MIN, 80, 8),
        row(live + 70 * MIN, 999, 9),
        error('before', live - HOUR),
        error('since', live + MIN),
      ]);
      const impact = yield* query((q) => q.impact('shop', 'prod', { from: live, first: false }));
      assert.deepStrictEqual(
        [
          impact.minutes,
          impact.before?.requests,
          impact.before?.s5xx,
          impact.after?.requests,
          impact.after?.s5xx,
        ],
        [60, 100, 1, 80, 8],
      );
      assert.deepStrictEqual(impact.newErrors, [
        { fingerprint: 'since', name: 'TypeError', message: 'x is undefined', count: 4 },
      ]);
      // A stage's first deployment has nothing before it to compare with.
      const first = yield* query((q) => q.impact('shop', 'prod', { from: live, first: true }));
      assert.deepStrictEqual([first.before, first.routes, first.after?.requests], [null, [], 80]);
    }),
  );
});

describe('a series of a custom metric', () => {
  const at = '2026-12-10T12:00:00.000Z';
  const row = (name: string, unit?: string) => ({
    pk: telemetryKeys.metric('shop', 'prod', '1h'),
    sk: `${at}#${name}`,
    name,
    count: 2,
    sum: 90,
    max: 60,
    ...(unit === undefined ? {} : { unit }),
  });
  const range = { from: NOW - HOUR, to: NOW, res: '1h' as const };
  const read = (names: ReadonlyArray<string>, stat: 'sum' | 'count' = 'sum') =>
    querying([row('feed_bytes', 'KB'), row('items')])((q) =>
      q.series('shop', 'prod', { metric: 'custom', stat, filter: { names } }, range),
    );

  it.effect('is in the unit the app records it in, and a count of it in none', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      assert.strictEqual((yield* read(['feed_bytes'])).unit, 'KB');
      assert.strictEqual((yield* read(['feed_bytes'], 'count')).unit, 'count');
      assert.strictEqual((yield* read(['items'])).unit, 'count');
    }),
  );
});

describe('cost', () => {
  it.effect('has each service’s days, those before they were kept as nothing', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const query = querying([
        { pk: costKey('shop'), sk: '2026-11-30', usd: 0.4 },
        {
          pk: costKey('shop'),
          sk: '2026-12-08',
          usd: 0.3,
          services: { 'AWS Lambda': 0.1, 'Amazon DynamoDB': 0.2 },
        },
        { pk: costKey('shop'), sk: '2026-12-09', usd: 0.5, services: { 'AWS Lambda': 0.5 } },
        { pk: costKey('old'), sk: '2026-12-09', usd: 0.5 },
      ]);
      const cost = yield* query((q) => q.cost('shop'));
      assert.deepStrictEqual(
        [cost.monthToDateUsd, cost.days.map((d) => d.date)],
        [0.8, ['2026-11-30', '2026-12-08', '2026-12-09']],
      );
      assert.deepStrictEqual(cost.services, [
        { service: 'AWS Lambda', usd: [0, 0.1, 0.5], monthToDateUsd: 0.6 },
        { service: 'Amazon DynamoDB', usd: [0, 0.2, 0], monthToDateUsd: 0.2 },
      ]);
      assert.notProperty(yield* query((q) => q.cost('old')), 'services');
    }),
  );
});
