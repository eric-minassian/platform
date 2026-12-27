import type { MetricDataResult } from '@aws-sdk/client-cloudwatch';
import { assert, it as effect } from '@effect/vitest';
import { type AlertRule, alertWindow, type SeriesQuery, telemetryKeys } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';
import { Aws, type FakeSend } from '../src/aws/clients.ts';
import { memoryDynamo } from '../src/aws/memory.ts';
import { cloudWatchSeriesRes } from '../src/cloudwatch.ts';
import { toRealtimeSeriesResponse } from '../src/jobs/realtime.ts';
import type { StageItem } from '../src/records.ts';
import { AlertRules } from '../src/repos/alert-rules.ts';
import { EdgeRow, type RowSchema, type SeriesRow, TelemetryTable } from '../src/repos/telemetry.ts';
import {
  type SeriesFamily,
  type SeriesRange,
  seriesFamily,
  seriesPlan,
  statusCounts,
  toEdgeDays,
  toRuleChecks,
  toSeriesResponse,
  windowValue,
  FAMILY_ROW,
  TelemetryQuery,
} from '../src/telemetry/query.ts';
import {
  api,
  apiTest,
  decodeRows,
  memoryState,
  runtime,
  settingsLayer,
  shop,
  type TestServices,
  testServices,
} from './support.ts';

const T0 = Date.parse('2026-11-16T10:00:00.000Z');
const MIN = 60_000;
const DAY = 86_400_000;
const at = (minutes: number) => new Date(T0 + minutes * MIN).toISOString();

/** Minutes 0 to 2 by the minute: a range's end is exclusive. */
const minutes3: SeriesRange = { from: T0, to: T0 + 3 * MIN, res: '1m' };

const answer = (
  items: ReadonlyArray<Record<string, unknown>>,
  q: SeriesQuery,
  range: SeriesRange = minutes3,
  family: SeriesFamily = seriesFamily(q)!,
) => toSeriesResponse(decodeRows(FAMILY_ROW[family] as RowSchema<SeriesRow>, items), q, family, range);

/** `key: values` of each line. */
const lines = (r: { series: ReadonlyArray<{ key: string; values: ReadonlyArray<number | null> }> }) =>
  Object.fromEntries(r.series.map((s) => [s.key, s.values]));

describe('series from rollups', () => {
  const stageRows = [
    { sk: at(0), req: 10, s2xx: 7, s3xx: 1, s4xx: 1, s5xx: 1 },
    { sk: at(1), req: 4, s2xx: 4 },
  ];

  it('reads whole-stage rows unless a query filters or groups by route', () => {
    expect(seriesFamily({ metric: 'requests', stat: 'count' })).toBe('stage');
    expect(seriesFamily({ metric: 'latency', stat: 'p95', groupBy: 'route' })).toBe('route');
    expect(seriesFamily({ metric: 'cold_starts', stat: 'count', filter: { routes: ['GET /a'] } })).toBe(
      'route',
    );
    expect(seriesFamily({ metric: 'job_duration', stat: 'p50' })).toBe('job');
    expect(seriesFamily({ metric: 'realtime', stat: 'sum', filter: { measure: 'events' } })).toBeUndefined();
  });

  it('answers requests by status class: counts, shares, and dense zero-filled buckets', () => {
    const counts = answer(stageRows, { metric: 'requests', stat: 'count', groupBy: 'status' });
    expect(counts.timestamps).toEqual([at(0), at(1), at(2)]);
    expect(counts.unit).toBe('count');
    expect(lines(counts)).toEqual({ '2xx': [7, 4, 0], '3xx': [1, 0, 0], '4xx': [1, 0, 0], '5xx': [1, 0, 0] });
    // A share is null in a bucket with no requests behind it, and says each bucket's requests.
    const busy = [
      { sk: at(0), req: 40, s2xx: 28, s3xx: 4, s4xx: 4, s5xx: 4 },
      { sk: at(1), req: 20, s2xx: 20 },
    ];
    const shares = answer(busy, { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } });
    expect(shares.unit).toBe('percent');
    expect(lines(shares)).toEqual({ all: [10, 0, null] });
    expect(shares.series[0]!.samples).toEqual([40, 20, 0]);
    const rate = answer(stageRows, { metric: 'requests', stat: 'rate' });
    expect(rate.unit).toBe('per_second');
    expect(lines(rate)).toEqual({ all: [0.166667, 0.0666667, 0] });
  });

  it('reads route rows from before they counted 2xx and 3xx as 2xx for the rest', () => {
    expect(statusCounts({ req: 5, s4xx: 1, s5xx: 1 })).toEqual({ '2xx': 3, '3xx': 0, '4xx': 1, '5xx': 1 });
    expect(statusCounts({ req: 2, s4xx: 2 })).toEqual({ '2xx': 0, '3xx': 0, '4xx': 2, '5xx': 0 });
    const rows = [
      { sk: `${at(0)}#GET /a`, req: 5, s4xx: 1, s5xx: 1 },
      { sk: `${at(1)}#GET /a`, req: 2, s2xx: 1, s3xx: 1, cold: 1 },
      { sk: `${at(0)}#POST /b`, req: 30, s5xx: 30, cold: 10 },
    ];
    const q: SeriesQuery = {
      metric: 'requests',
      stat: 'count',
      groupBy: 'status',
      filter: { routes: ['GET /a'] },
    };
    expect(lines(answer(rows, q))).toEqual({
      '2xx': [3, 1, 0],
      '3xx': [0, 1, 0],
      '4xx': [1, 0, 0],
      '5xx': [1, 0, 0],
    });
    expect(
      lines(answer(rows, { metric: 'cold_starts', stat: 'percent', filter: { routes: ['POST /b'] } })),
    ).toEqual({ all: [33.3333, null, null] });
  });

  it('sums minute rows into coarser buckets, histograms included, with null percentiles where empty', () => {
    const rows = [
      { sk: `${at(0)}#GET /a`, req: 16, l2: 16 },
      { sk: `${at(3)}#GET /a`, req: 4, l5: 4 },
    ];
    const range: SeriesRange = { from: T0, to: T0 + 9 * MIN, res: '5m' };
    const q: SeriesQuery = { metric: 'latency', stat: 'p95', filter: { routes: ['GET /a'] } };
    const p95 = answer(rows, q, range);
    expect(p95).toEqual({
      res: '5m',
      timestamps: [at(0), at(5)],
      unit: 'ms',
      series: [{ key: 'all', values: [213, null], samples: [20, 0] }],
    });
    expect(lines(answer(rows, { ...q, stat: 'p50' }, range))).toEqual({ all: [19, null] });
    const hist = answer(rows, { ...q, stat: 'histogram' }, range);
    expect(lines(hist)).toEqual({ all: [20, 0] });
    expect(hist.histogram).toEqual([
      [0, 0, 16, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    ]);
  });

  it('leaves out a latency percentile of a bucket with too few requests to mean anything', () => {
    const rows = [
      { sk: `${at(0)}#GET /a`, req: 4, l2: 4 },
      { sk: `${at(3)}#GET /a`, req: 1, l5: 1 },
      ...Array.from({ length: 15 }, (_, i) => ({ sk: `${at(5 + i)}#GET /a`, req: 4, l3: 4 })),
    ];
    const range: SeriesRange = { from: T0, to: T0 + 19 * MIN, res: '5m' };
    const q: SeriesQuery = { metric: 'latency', stat: 'p95', filter: { routes: ['GET /a'] } };
    // Five requests, then MIN_BUCKET_REQUESTS (20) in each of the others.
    expect(lines(answer(rows, q, range))).toEqual({ all: [null, 49, 49, 49] });
    // A p99 of twenty is the slowest of them: it needs a hundred.
    expect(lines(answer(rows, { ...q, stat: 'p99' }, range))).toEqual({ all: [null, null, null, null] });
    // An alert's window keeps its percentile.
    expect(windowValue(rows.slice(0, 2), q, seriesFamily(q)!, T0, T0 + 5 * MIN)).toBe(213);
  });

  it('answers the latency percentiles of a quiet app in buckets wide enough to hold the requests', () => {
    // Four requests a minute: a 1-minute bucket can't carry a percentile, a 5-minute one can.
    const rows = Array.from({ length: 10 }, (_, i) => ({ sk: `${at(i)}#GET /a`, req: 4, l3: 4 }));
    const q: SeriesQuery = { metric: 'latency', stat: 'p95', filter: { routes: ['GET /a'] } };
    const p95 = answer(rows, q, { from: T0, to: T0 + 9 * MIN, res: '1m' });
    expect(p95.res).toBe('5m');
    expect(p95.series[0]!.values).toEqual([49, 49]);
    expect(p95.note).toBe('5-minute buckets (low traffic)');
    // Counts aren't percentiles: their buckets stay as asked.
    expect(answer(rows, { ...q, stat: 'count' }, { from: T0, to: T0 + 9 * MIN, res: '1m' }).res).toBe('1m');
  });

  it('answers the 5xx rate of a quiet app in buckets wide enough that one error is not a spike', () => {
    // Four requests a minute and one error: a 1-minute bucket would read 25%.
    const rows = Array.from({ length: 10 }, (_, i) => ({
      sk: at(i),
      req: 4,
      s2xx: i === 2 ? 3 : 4,
      s5xx: i === 2 ? 1 : 0,
    }));
    const q: SeriesQuery = { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } };
    const rate = answer(rows, q, { from: T0, to: T0 + 9 * MIN, res: '1m' });
    expect(rate.res).toBe('5m');
    expect(lines(rate)).toEqual({ all: [5, 0] });
    expect(rate.series[0]!.samples).toEqual([20, 20]);
    expect(rate.note).toBe('5-minute buckets (low traffic)');
  });

  it('answers jobs by job and by outcome, leaving out rows of long-running services', () => {
    const rows = [
      { sk: `${at(0)}#queue:emails`, kind: 'queue', name: 'emails', ok: 3, error: 1 },
      { sk: `${at(0)}#cron:digest`, kind: 'cron', name: 'digest', ok: 1 },
      { sk: `${at(1)}#queue:emails`, kind: 'queue', name: 'emails', error: 2 },
      // Stored before services were removed, until its TTL runs out.
      { sk: `${at(1)}#service:ais`, kind: 'service', name: 'ais', ok: 4, error: 1, l3: 5, starts: 1 },
    ];
    expect(lines(answer(rows, { metric: 'jobs', stat: 'percent', filter: { outcome: 'error' } }))).toEqual({
      all: [20, 100, null],
    });
    expect(lines(answer(rows, { metric: 'jobs', stat: 'count', groupBy: 'job' }))).toEqual({
      'queue:emails': [4, 2, 0],
      'cron:digest': [1, 0, 0],
    });
    expect(lines(answer(rows, { metric: 'jobs', stat: 'count', groupBy: 'outcome' }))).toEqual({
      ok: [4, 0, 0],
      error: [1, 2, 0],
    });
    expect(
      lines(
        answer(rows, { metric: 'jobs', stat: 'count', filter: { jobs: ['cron:digest'], outcome: 'ok' } }),
      ),
    ).toEqual({ all: [1, 0, 0] });
    expect(lines(answer(rows, { metric: 'job_duration', stat: 'count' }))).toEqual({ all: [0, 0, 0] });
    // A bucket of one run reads its duration; of more, or of rows without `dur`, the histogram's estimate.
    const timed = [
      { sk: `${at(0)}#cron:digest`, kind: 'cron', name: 'digest', ok: 1, l7: 1, dur: 520 },
      { sk: `${at(1)}#cron:digest`, kind: 'cron', name: 'digest', ok: 1, l7: 1, dur: 610 },
      { sk: `${at(1)}#queue:emails`, kind: 'queue', name: 'emails', ok: 1, l7: 1 },
    ];
    expect(lines(answer(timed, { metric: 'job_duration', stat: 'p95', groupBy: 'job' }))).toEqual({
      'cron:digest': [520, 610, null],
      'queue:emails': [null, 975, null],
    });
    expect(lines(answer(timed, { metric: 'job_duration', stat: 'p95' }))).toEqual({ all: [520, 975, null] });
    expect(windowValue(rows, { metric: 'jobs', stat: 'count' }, 'job', T0, T0 + 3 * MIN)).toBe(7);
  });

  it('answers custom metrics in their own unit: sums, averages, maxima and counts', () => {
    const rows = [
      { sk: `${at(0)}#cart`, name: 'cart', unit: 'usd', count: 2, sum: 50, max: 40 },
      { sk: `${at(1)}#cart`, name: 'cart', unit: 'usd', count: 1, sum: 90, max: 90 },
      // Recorded before rollups kept a maximum.
      { sk: `${at(0)}#signups`, name: 'signups', unit: 'count', count: 3, sum: 3 },
    ];
    const cart = (stat: SeriesQuery['stat']) =>
      answer(rows, { metric: 'custom', stat, filter: { names: ['cart'] } });
    expect([cart('sum').unit, lines(cart('sum'))]).toEqual(['usd', { all: [50, 90, 0] }]);
    expect(lines(cart('avg'))).toEqual({ all: [25, 90, null] });
    expect(lines(cart('max'))).toEqual({ all: [40, 90, null] });
    expect([cart('count').unit, lines(cart('count'))]).toEqual(['count', { all: [2, 1, 0] }]);
    expect(lines(answer(rows, { metric: 'custom', stat: 'max', filter: { names: ['signups'] } }))).toEqual({
      all: [null, null, null],
    });
    // Lines in different units are in none of them.
    const byName = answer(rows, { metric: 'custom', stat: 'sum', groupBy: 'name' });
    expect([byName.unit, byName.series.map((s) => s.key)]).toEqual(['count', ['cart', 'signups']]);
  });

  it('answers rate limit checks, as the denied share unless the filter says otherwise', () => {
    const rows = [
      { sk: `${at(0)}#signups`, name: 'signups', allowed: 3, denied: 1 },
      { sk: `${at(0)}#writes`, name: 'writes', allowed: 4 },
    ];
    expect(lines(answer(rows, { metric: 'rate_limit', stat: 'percent' }))).toEqual({
      all: [12.5, null, null],
    });
    expect(lines(answer(rows, { metric: 'rate_limit', stat: 'count' }))).toEqual({ all: [8, 0, 0] });
    expect(
      lines(answer(rows, { metric: 'rate_limit', stat: 'percent', filter: { outcome: 'allowed' } })),
    ).toEqual({ all: [87.5, null, null] });
    // A limit nothing was denied by still has a share: 0%.
    expect(lines(answer(rows, { metric: 'rate_limit', stat: 'percent', groupBy: 'name' }))).toEqual({
      signups: [25, null, null],
      writes: [0, null, null],
    });
  });

  it('keeps the 10 busiest groups and says how many there were', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ sk: `${at(0)}#GET /r${i}`, req: i + 1 }));
    const r = answer(rows, { metric: 'requests', stat: 'count', groupBy: 'route' });
    expect(r.series.map((s) => s.key)).toEqual(Array.from({ length: 10 }, (_, i) => `GET /r${11 - i}`));
    expect(r.note).toBe('showing the top 10 of 12 routes');
    // Routes without a matching request aren't lines of a count.
    const errors = answer([...rows, { sk: `${at(0)}#GET /x`, req: 2, s5xx: 2 }], {
      metric: 'requests',
      stat: 'count',
      groupBy: 'route',
      filter: { status: ['5xx'] },
    });
    expect([errors.series.map((s) => s.key), errors.note]).toEqual([['GET /x'], undefined]);
  });

  it('answers in hours or days where minute or hour rows have expired, and says so', () => {
    const now = T0;
    expect(seriesPlan({ from: now - DAY, to: now, res: '10m' }, now)).toEqual({
      range: { from: now - DAY, to: now, res: '10m' },
      stored: '1m',
    });
    expect(seriesPlan({ from: now - 4 * DAY, to: now - 3.9 * DAY, res: '5m' }, now)).toEqual({
      range: { from: now - 4 * DAY, to: now - 3.9 * DAY, res: '1h' },
      stored: '1h',
      note: 'minute data is kept for 3 days, so this range is in 1h buckets',
    });
    expect(seriesPlan({ from: now - 40 * DAY, to: now, res: '1h' }, now)).toMatchObject({
      range: { res: '1d' },
      stored: '1d',
      note: 'hourly data is kept for 35 days, so this range is in 1d buckets',
    });
  });
});

describe('series reads', () => {
  effect.effect('move only the attributes the query reads, and the keys', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0 + 5 * MIN);
      const projected: Array<ReadonlyArray<string>> = [];
      const ddb: FakeSend = (command) => {
        const input: { ProjectionExpression?: string; ExpressionAttributeNames?: Record<string, string> } =
          command.input;
        projected.push(
          (input.ProjectionExpression ?? '').split(', ').map((p) => input.ExpressionAttributeNames?.[p] ?? p),
        );
        return { Items: [{ pk: 'm#shop#prod#1m', sk: at(1), req: 3, s2xx: 2, s5xx: 1, cold: 1, l0: 3 }] };
      };
      const layer = TelemetryQuery.layer.pipe(
        Layer.provide(Layer.fresh(TelemetryTable.layer)),
        Layer.provide([Aws.layerFake({ ddb }), settingsLayer()]),
      );
      const range: SeriesRange = { from: T0, to: T0 + 5 * MIN, res: '5m' };
      const [byStatus] = yield* Effect.all([
        TelemetryQuery.use((q) =>
          q.series('shop', 'prod', { metric: 'requests', stat: 'count', groupBy: 'status' }, range),
        ),
        TelemetryQuery.use((q) => q.series('shop', 'prod', { metric: 'cold_starts', stat: 'count' }, range)),
        TelemetryQuery.use((q) =>
          q.seriesWindow('shop', 'prod', { metric: 'latency', stat: 'p95' }, T0, T0 + 5 * MIN),
        ),
      ]).pipe(Effect.provide(layer));
      assert.deepStrictEqual(projected, [
        ['pk', 'sk', 'req', 's2xx', 's3xx', 's4xx', 's5xx'],
        ['pk', 'sk', 'cold', 'req'],
        ['pk', 'sk', 'l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8', 'l9', 'l10', 'l11', 'l12'],
      ]);
      assert.deepStrictEqual(
        byStatus.series.map((l) => [l.key, l.values]),
        [
          ['2xx', [2]],
          ['5xx', [1]],
        ],
      );
    }),
  );
});

describe('counts over a range', () => {
  effect.effect('start with it, not with the hour it starts in', () =>
    Effect.gen(function* () {
      const db = memoryDynamo();
      const put = (family: 'route' | 'job' | 'metric' | 'limit', res: '1m' | '1h', time: string, n: number) =>
        db.put(runtime.telemetryTable, {
          pk: telemetryKeys[family]('shop', 'prod', res),
          ...{
            route: { sk: `${time}#GET /`, method: 'GET', route: '/', req: n },
            job: { sk: `${time}#queue:digests`, kind: 'queue', name: 'digests', ok: n, error: 1 },
            metric: { sk: `${time}#signups`, name: 'signups', count: n, sum: n },
            limit: { sk: `${time}#search`, name: 'search', allowed: n, denied: 1 },
          }[family],
        });
      for (const family of ['route', 'job', 'metric', 'limit'] as const) {
        put(family, '1h', at(0), 60);
        for (let minute = 0; minute < 30; minute++) put(family, '1m', at(minute), 2);
      }
      const layer = TelemetryQuery.layer.pipe(
        Layer.provide(Layer.fresh(TelemetryTable.layer)),
        Layer.provide([Aws.layerFake({ ddb: db.send }), settingsLayer()]),
      );
      const counted = (range: { from: number; to: number; res: '1m' | '1h' }) =>
        TelemetryQuery.use((q) =>
          Effect.all([
            Effect.map(q.routes('shop', 'prod', range), ([r]) => r?.req),
            Effect.map(q.jobs('shop', 'prod', range, []), ([j]) => [j?.ok, j?.error]),
            Effect.map(q.customMetrics('shop', 'prod', range), ({ metrics: [m] }) => m?.sum),
            Effect.map(q.limits('shop', 'prod', range), ({ limits: [l] }) => [l?.allowed, l?.denied]),
          ]),
        ).pipe(Effect.provide(layer));
      assert.deepStrictEqual(yield* counted({ from: T0 + 15 * MIN, to: T0 + 30 * MIN, res: '1m' }), [
        30,
        [30, 15],
        30,
        [30, 15],
      ]);
      assert.deepStrictEqual(yield* counted({ from: T0, to: T0 + 60 * MIN, res: '1h' }), [
        60,
        [60, 1],
        60,
        [60, 1],
      ]);
    }),
  );
});

describe('edge traffic', () => {
  const edgeRows = [
    { sk: at(0), req: 12, s2xx: 9, s3xx: 2, s4xx: 1, pages: 3 },
    { sk: at(2), req: 5, s2xx: 5, pages: 1 },
  ];

  it('reads the edge rollups for page views and edge requests', () => {
    expect(seriesFamily({ metric: 'page_views', stat: 'count' })).toBe('edge');
    expect(seriesFamily({ metric: 'edge_requests', stat: 'count', groupBy: 'status' })).toBe('edge');
    expect(lines(answer(edgeRows, { metric: 'page_views', stat: 'count' }))).toEqual({ all: [3, 0, 1] });
    expect(lines(answer(edgeRows, { metric: 'edge_requests', stat: 'count', groupBy: 'status' }))).toEqual({
      '2xx': [9, 0, 5],
      '3xx': [2, 0, 0],
      '4xx': [1, 0, 0],
    });
    expect(
      lines(answer(edgeRows, { metric: 'edge_requests', stat: 'percent', filter: { status: ['4xx'] } })),
    ).toEqual({ all: [8.33333, null, 0] });
  });

  it('gives each day of the public directory its page views and requests', () => {
    const days = [T0 - DAY, T0, T0 + DAY].map((d) => Math.floor(d / DAY) * DAY);
    const rows = [
      { sk: new Date(days[0]!).toISOString(), req: 40, pages: 6 },
      { sk: new Date(days[2]!).toISOString(), req: 2 },
      { sk: new Date(days[2]! + DAY).toISOString(), req: 99, pages: 99 },
    ];
    expect(toEdgeDays(decodeRows(EdgeRow, rows), days)).toEqual({
      pageViews: [6, 0, 0],
      requests: [40, 0, 2],
    });
  });
});

describe('window values', () => {
  const from = T0;
  const to = T0 + 5 * MIN;

  it('summarizes the whole window, not an average of its minutes', () => {
    const rows = [
      { sk: at(0), req: 10, s5xx: 1, l2: 10 },
      { sk: at(4), req: 30, s5xx: 9, l6: 30 },
      // The minute the window ends at isn't in it.
      { sk: at(5), req: 100, s5xx: 100 },
    ];
    const q = (over: Partial<SeriesQuery>): SeriesQuery => ({ metric: 'requests', stat: 'count', ...over });
    expect(windowValue(rows, q({ stat: 'percent', filter: { status: ['5xx'] } }), 'stage', from, to)).toBe(
      25,
    );
    expect(windowValue(rows, q({}), 'stage', from, to)).toBe(40);
    expect(windowValue(rows, q({ stat: 'rate' }), 'stage', from, to)).toBe(0.133333);
    expect(windowValue(rows, { metric: 'latency', stat: 'p95' }, 'stage', from, to)).toBe(483);
  });

  it('is 0 for counts with nothing in the window, and null for shares and percentiles', () => {
    expect(windowValue([], { metric: 'requests', stat: 'count' }, 'stage', from, to)).toBe(0);
    expect(
      windowValue([], { metric: 'jobs', stat: 'percent', filter: { outcome: 'error' } }, 'job', from, to),
    ).toBeNull();
    expect(windowValue([], { metric: 'latency', stat: 'p99' }, 'stage', from, to)).toBeNull();
    expect(
      windowValue([], { metric: 'custom', stat: 'sum', filter: { names: ['x'] } }, 'metric', from, to),
    ).toBe(0);
    expect(
      windowValue([], { metric: 'custom', stat: 'avg', filter: { names: ['x'] } }, 'metric', from, to),
    ).toBeNull();
  });
});

describe('series from CloudWatch', () => {
  const range: SeriesRange = { from: T0, to: T0 + 15 * MIN, res: '5m' };
  const result = (id: string, points: ReadonlyArray<readonly [number, number]>): MetricDataResult => ({
    Id: id,
    Timestamps: points.map(([m]) => new Date(T0 + m * MIN)),
    Values: points.map(([, v]) => v),
  });

  it('keeps to the resolutions CloudWatch still has', () => {
    const now = T0;
    expect(cloudWatchSeriesRes('1m', now - DAY, now)).toEqual({ res: '1m' });
    expect(cloudWatchSeriesRes('1m', now - 20 * DAY, now)).toEqual({
      res: '5m',
      note: 'CloudWatch keeps 1-minute data for 15 days, so this range is in 5m buckets',
    });
    expect(cloudWatchSeriesRes('30m', now - 70 * DAY, now).res).toBe('1h');
    expect(cloudWatchSeriesRes('1d', now - 70 * DAY, now)).toEqual({ res: '1d' });
  });

  it('adds up every AppSync metric behind a realtime measure, zero where there is none', () => {
    const r = toRealtimeSeriesResponse(
      [
        result('m0', [[0, 2]]),
        result('m1', [
          [0, 1],
          [5, 4],
        ]),
      ],
      range,
    );
    expect(r).toEqual({
      res: '5m',
      timestamps: [at(0), at(5), at(10)],
      unit: 'count',
      series: [{ key: 'all', values: [3, 4, 0] }],
    });
  });
});

// ------------------------------------------------------------------ the endpoints

const stage = (name: string, over: Partial<StageItem> = {}): StageItem => ({
  app: 'shop',
  stage: name,
  host: 'shop.example.com',
  url: 'https://shop.example.com',
  status: 'active',
  preview: false,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...over,
});

const json = (res: Response) => Effect.promise(() => res.json());

const services = (options: TestServices = {}) =>
  testServices({ store: memoryState({ apps: [shop], stages: [stage('prod')] }), ...options });

/** bob's client, on the API's handlers over `options`' services. */
const asBob = (options: TestServices = {}) => Effect.map(apiTest(services(options)), ({ as }) => as('bob'));

/** The wire, signed in as bob: for the error bodies the request's own schemas answer. */
const wire = (options: TestServices = {}) =>
  Effect.gen(function* () {
    const request = yield* api(services(options));
    const res = yield* request('/v1/auth/cli', { method: 'POST', json: { githubToken: 'bob' } });
    const { token } = (yield* json(res)) as { token: string };
    return { request, bob: { authorization: `Bearer ${token}` } };
  });

const seriesPath = (q: unknown, params: Record<string, string> = {}) =>
  `/v1/apps/shop/series?${new URLSearchParams({ q: JSON.stringify(q), ...params }).toString()}`;

describe('a rule’s checks', () => {
  it('are the query over the window that ends the lag before each minute, as the evaluator reads it', () => {
    const query: SeriesQuery = { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } };
    const rows = decodeRows(FAMILY_ROW.stage as RowSchema<SeriesRow>, [
      { pk: 'm#shop#prod#1m', sk: at(0), req: 10, s2xx: 10 },
      { pk: 'm#shop#prod#1m', sk: at(3), req: 10, s2xx: 5, s5xx: 5 },
      { pk: 'm#shop#prod#1m', sk: at(5), req: 20, s2xx: 20 },
    ]);
    const checks = toRuleChecks(rows, query, 'stage', { minutes: 5, from: T0, to: T0 + 15 * MIN });
    assert.strictEqual(checks.unit, 'percent');
    assert.deepStrictEqual(
      checks.timestamps,
      Array.from({ length: 15 }, (_, i) => at(i)),
    );
    const [line] = checks.series;
    checks.timestamps.forEach((t, i) => {
      const { from, to } = alertWindow(Date.parse(t), 5);
      assert.strictEqual(line?.values[i], windowValue(rows, query, 'stage', from, to));
    });
    // Five minutes of them have the errors, whatever minute they're counted from.
    assert.deepStrictEqual(
      line?.values.map((v) => (v ?? 0) > 0),
      Array.from({ length: 15 }, (_, i) => i >= 7 && i < 12),
    );
  });
});

describe('series endpoint', () => {
  effect.effect('reads the query over the range, by default in about 150 buckets', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const asked: Array<{ app: string; stage: string; query: SeriesQuery; range: SeriesRange }> = [];
      const bob = yield* asBob({
        telemetry: {
          series: (app, stageName, query, range) =>
            Effect.sync(() => {
              asked.push({ app, stage: stageName, query, range });
              return { res: range.res, timestamps: [], unit: 'count', series: [] };
            }),
        },
      });
      const q = { metric: 'requests', stat: 'count', groupBy: 'status' } as const;
      const from = String(T0 - 6 * 3_600_000);
      yield* bob.observe.series({
        params: { app: AppName.make('shop') },
        query: { q, stage: StageName.make('dev'), from, to: String(T0) },
      });
      yield* bob.observe.series({
        params: { app: AppName.make('shop') },
        query: { q: { ...q, stage: 'dev' }, from, to: String(T0), res: '30m' },
      });
      assert.deepStrictEqual(
        asked.map((a) => [a.app, a.stage, a.query.groupBy, a.range.res]),
        [
          ['shop', 'dev', 'status', '5m'],
          // A query's own stage is the one read when the request names none.
          ['shop', 'dev', 'status', '30m'],
        ],
      );
    }),
  );

  effect.effect('reads a rule’s checks with `over`, for a day at most', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const asked: Array<unknown> = [];
      const { request, bob } = yield* wire({
        telemetry: {
          ruleChecks: (app, stageName, _query, range) =>
            Effect.sync(() => {
              asked.push([app, stageName, range.minutes, range.to - range.from]);
              return { res: '1m', timestamps: [], unit: 'count', series: [] };
            }),
        },
      });
      const get = (params: Record<string, string>) =>
        request(seriesPath({ metric: 'jobs', stat: 'count' }, params), { headers: bob });
      assert.strictEqual((yield* get({ range: '24h', over: '15' })).status, 200);
      assert.deepStrictEqual(asked, [['shop', 'prod', 15, DAY]]);
      for (const params of [
        { range: '24h', over: '7' },
        { range: '3d', over: '15' },
      ])
        assert.strictEqual((yield* get(params)).status, 400);
    }),
  );

  effect.effect('refuses another stage than the request’s, a query it can’t answer, and an unknown res', () =>
    Effect.gen(function* () {
      const { request, bob } = yield* wire({ telemetry: {} });
      const refused = (q: unknown, params: Record<string, string> = {}) =>
        Effect.gen(function* () {
          const res = yield* request(seriesPath(q, params), { headers: bob });
          assert.strictEqual(res.status, 400);
          return ((yield* json(res)) as { error: { message: string } }).error.message;
        });
      const ok = { metric: 'requests', stat: 'count' };
      assert.strictEqual(
        yield* refused({ ...ok, stage: 'dev' }, { stage: 'prod' }),
        'the query reads stage dev, not prod',
      );
      assert.match(yield* refused({ metric: 'latency', stat: 'count' }), /latency answers/);
      assert.match(yield* refused(ok, { res: '2m' }), /res is one of 1m, 5m/);
    }),
  );

  effect.effect('reads realtime from CloudWatch', () =>
    Effect.gen(function* () {
      const measures: string[] = [];
      const bob = yield* asBob({
        realtime: {
          series: (_app, _stage, measure, range) =>
            Effect.sync(() => {
              measures.push(measure);
              return { res: range.res, timestamps: [], unit: 'count', series: [{ key: 'all', values: [] }] };
            }),
        },
      });
      yield* bob.observe.series({
        params: { app: AppName.make('shop') },
        query: { q: { metric: 'realtime', stat: 'sum', filter: { measure: 'errors' } } },
      });
      assert.deepStrictEqual(measures, ['errors']);
    }),
  );
});

describe('app summaries', () => {
  const rule = (id: string, over: Partial<AlertRule>): AlertRule => ({
    id,
    app: 'shop',
    name: id,
    stage: 'prod',
    query: { metric: 'requests', stat: 'count' },
    condition: { op: 'above', threshold: 1, minutes: 5 },
    missing: 'keep',
    notify: false,
    enabled: true,
    state: 'ok',
    createdBy: 'bob',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...over,
  });

  effect.effect('show prod’s hourly traffic and how many alert rules are firing', () =>
    Effect.gen(function* () {
      const traffic = Array.from({ length: 24 }, (_, i) => i);
      const bob = yield* asBob({
        telemetry: {
          health: () => Effect.succeed({ up: true, reqPerMin: 1, errorRate: 0, p95: 25 }),
          traffic: () => Effect.succeed(traffic),
        },
        store: memoryState({
          apps: [shop],
          stages: [stage('prod')],
          alertRules: [
            rule('a1', { state: 'alarm' }),
            // Disabled, so not firing whatever it last said.
            rule('a2', { state: 'alarm', enabled: false }),
            rule('a3', { state: 'no_data', stage: 'dev' }),
            rule('a4', { app: 'blog', state: 'alarm' }),
          ],
        }),
      });
      const list = yield* bob.apps.list();
      assert.deepStrictEqual(
        list.map((s) => [s.app.name, s.traffic?.length, s.traffic?.[23], s.alerts]),
        [['shop', 24, 23, { total: 3, alarm: 1 }]],
      );
      const one = yield* bob.apps.get({ params: { app: AppName.make('shop') } });
      assert.deepStrictEqual([one.traffic, one.alerts], [traffic, { total: 3, alarm: 1 }]);
    }),
  );

  effect.effect('leave traffic out without a prod stage, and delete the app’s rules with it', () =>
    Effect.gen(function* () {
      const db = memoryDynamo();
      const bob = yield* asBob({
        store: memoryState(
          {
            apps: [shop],
            stages: [stage('prod', { status: 'destroyed' })],
            alertRules: [rule('a1', {}), rule('b1', { app: 'blog' })],
          },
          db,
        ),
      });
      const summary = yield* bob.apps.get({ params: { app: AppName.make('shop') } });
      assert.deepStrictEqual([summary.traffic, summary.alerts], [undefined, { total: 1, alarm: 0 }]);
      yield* bob.apps.remove({ params: { app: AppName.make('shop') }, query: {} });
      const left = yield* AlertRules.use((r) => r.listAll).pipe(Effect.provide(memoryState({}, db)));
      assert.deepStrictEqual(
        left.map((r) => r.id),
        ['b1'],
      );
    }),
  );
});
