import { S3Client } from '@aws-sdk/client-s3';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { assert, it as effect } from '@effect/vitest';
import {
  type AnalyticsStep,
  canNarrowTo,
  type DeploymentRecord,
  type ResolvedManifest,
  type SeriesQuery,
  type TelemetryEvent,
  telemetryKeys,
  vitalAttr,
  vitalBucket,
} from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, it } from 'vitest';
import {
  breakdownQuery,
  checkFilters,
  checkWhere,
  experimentCountsOf,
  experimentQuery,
  eventLinesQuery,
  eventPropNamesOf,
  eventPropsQuery,
  eventSeriesOf,
  eventSeriesQueries,
  eventUsersQuery,
  filterConditions,
  funnelOf,
  funnelQuery,
  MAX_ROWS,
  retentionOf,
  retentionQuery,
  sampleShare,
  sessionCountsQuery,
  sessionLinesQuery,
  sessionPathsQuery,
  sessionsOf,
  sessionsQuery,
  sessionsWithQuery,
  summaryOf,
  summaryQuery,
  userSample,
  vitalElementsQuery,
  vitalPagesOf,
  vitalVisitsOf,
  vitalVisitsQuery,
  vitalsQueries,
  vitalSummariesOf,
} from '../src/analytics/queries.ts';
import {
  analyticsSeries,
  analyticsTotals,
  coarseResolution,
  exposuresByFlag,
  toBreakdown,
  toEvents,
  vitalDevices,
  vitalHistograms,
  vitalPages,
  vitalSummaries,
} from '../src/analytics/rollups.ts';
import { Analytics, sessionSummary } from '../src/analytics/service.ts';
import { Aws } from '../src/aws/clients.ts';
import { analyticsRetentionDays } from '../src/config.ts';
import type { Row } from '../src/insights.ts';
import { AnalyticsSalt, expiredSaltDays } from '../src/jobs/salt.ts';
import { Logs } from '../src/logs.ts';
import type { DeploymentItem } from '../src/records.ts';
import { TelemetryTable } from '../src/repos/telemetry.ts';
import { aggregate, type AnalyticsLookup, type RollupUpdate } from '../src/telemetry/aggregate.ts';
import { checkedStages, stageAnalyticsOf } from '../src/telemetry/declared.ts';
import { TelemetryQuery, toSeriesResponse, windowValue } from '../src/telemetry/query.ts';
import {
  apiTest,
  awsLayer,
  memoryState,
  platform,
  refusal,
  runtime,
  settingsLayer,
  shop,
  testServices,
  type TestServices,
} from './support.ts';

const T = Date.parse('2026-11-14T10:15:30.000Z');
const HOUR = 3_600_000;
const base = { _p: 1 as const, app: 'shop', stage: 'prod', rev: 'd1' };
const who = { sid: 'sess12345678', country: 'DE', dev: 'mobile' as const, br: 'Safari', os: 'iOS' };

const view = (over: Partial<Extract<TelemetryEvent, { t: 'view' }>> = {}): TelemetryEvent => ({
  ...base,
  ...who,
  ts: T,
  t: 'view',
  path: '/board/7',
  route: '/board/:id',
  ch: 'search',
  ref: 'www.google.com',
  vis: 'vh1',
  n: 1,
  entry: '/board/:id',
  sb: 12,
  ...over,
});

const declared: AnalyticsLookup = (app, stage) =>
  app === 'shop' && stage === 'prod'
    ? { events: new Set(['list.shared']), flags: new Map([['pricing', ['control', 'cheap']]]) }
    : undefined;

/** The rollup a batch adds to, by key. */
const rows = (updates: ReadonlyArray<RollupUpdate>) => new Map(updates.map((u) => [`${u.pk} ${u.sk}`, u]));
const hour = telemetryKeys.time(Math.floor(T / HOUR) * HOUR);
const minute = telemetryKeys.time(Math.floor(T / 60_000) * 60_000);

describe('the processor’s browser rollups', () => {
  it('counts a session’s first view: views, a session, a bounce, a new visitor and user, and its vitals', () => {
    const r = rows(aggregate([view({ nv: true, nu: true, ttfb: 350, fcp: 900 })], declared).rollups);
    const stage = r.get(`b#shop#prod#1m ${minute}`)!;
    assert.deepStrictEqual(stage.add, {
      views: 1,
      sessions: 1,
      bounces: 1,
      visitors: 1,
      users: 1,
      [vitalAttr('ttfb', vitalBucket('ttfb', 350))]: 1,
      [vitalAttr('fcp', vitalBucket('fcp', 900))]: 1,
    });
    assert.ok(r.get(`b#shop#prod#1d ${telemetryKeys.time(Date.parse('2026-11-14T00:00:00Z'))}`));
    // Pages and dimensions only by the hour and day.
    assert.isUndefined(r.get(`bp#shop#prod#1m ${minute}#/board/:id`));
    assert.deepStrictEqual(r.get(`bp#shop#prod#1h ${hour}#/board/:id`)?.add, {
      views: 1,
      entries: 1,
      bounces: 1,
      [vitalAttr('ttfb', vitalBucket('ttfb', 350))]: 1,
      [vitalAttr('fcp', vitalBucket('fcp', 900))]: 1,
    });
    assert.deepStrictEqual(r.get(`bd#shop#prod#1h ${hour}#channel#search`)?.add, {
      sessions: 1,
      bounces: 1,
      visitors: 1,
    });
    // The referrer row has no bounces: the line that takes one back doesn't name it.
    assert.deepStrictEqual(r.get(`bd#shop#prod#1h ${hour}#referrer#www.google.com`)?.add, {
      sessions: 1,
      visitors: 1,
    });
    assert.deepStrictEqual(r.get(`bd#shop#prod#1h ${hour}#country#DE`)?.add, {
      views: 1,
      sessions: 1,
      bounces: 1,
      visitors: 1,
    });
    assert.deepStrictEqual(r.get(`bd#shop#prod#1h ${hour}#country#DE`)?.set, { dim: 'country', value: 'DE' });
    // Device rows carry vitals, for the Vitals page's split.
    assert.include(
      Object.keys(r.get(`bd#shop#prod#1h ${hour}#device#mobile`)!.add),
      vitalAttr('fcp', vitalBucket('fcp', 900)),
    );
  });

  it('counts later views by page and by the dimensions every view carries', () => {
    const r = rows(aggregate([view({ n: 3, ref: undefined })], declared).rollups);
    assert.deepStrictEqual(r.get(`b#shop#prod#1m ${minute}`)?.add, { views: 1 });
    assert.deepStrictEqual(r.get(`bp#shop#prod#1h ${hour}#/board/:id`)?.add, { views: 1 });
    assert.deepStrictEqual(r.get(`bd#shop#prod#1h ${hour}#os#iOS`)?.add, { views: 1 });
    assert.isUndefined(r.get(`bd#shop#prod#1h ${hour}#channel#search`));
  });

  it('takes a bounce back where it was counted, from the session’s entry page and dimensions', () => {
    const started = T - 2 * HOUR;
    const leave: TelemetryEvent = {
      ...base,
      ...who,
      ts: T,
      t: 'leave',
      path: '/board/7',
      route: '/board/:id',
      ms: 12_000,
      lcp: 2_600,
      inp: 120,
      cls: 0.02,
      rage: 2,
      unb: { entry: '/', ch: 'direct', at: started },
    };
    const r = rows(aggregate([leave], declared).rollups);
    const then = telemetryKeys.time(Math.floor(started / HOUR) * HOUR);
    assert.deepStrictEqual(r.get(`b#shop#prod#1h ${then}`)?.add, { bounces: -1 });
    assert.deepStrictEqual(r.get(`bp#shop#prod#1h ${then}#/`)?.add, { bounces: -1 });
    assert.deepStrictEqual(r.get(`bd#shop#prod#1h ${then}#channel#direct`)?.add, { bounces: -1 });
    assert.deepStrictEqual(r.get(`bd#shop#prod#1h ${then}#browser#Safari`)?.add, { bounces: -1 });
    assert.isUndefined(r.get(`bd#shop#prod#1h ${then}#referrer#www.google.com`));
    // The page's time, clicks and vitals land in the leave's own bucket.
    assert.deepStrictEqual(r.get(`b#shop#prod#1h ${hour}`)?.add, {
      visMs: 12_000,
      rage: 2,
      [vitalAttr('lcp', vitalBucket('lcp', 2_600))]: 1,
      [vitalAttr('inp', vitalBucket('inp', 120))]: 1,
      [vitalAttr('cls', vitalBucket('cls', 0.02))]: 1,
    });
    assert.strictEqual(r.get(`bp#shop#prod#1h ${hour}#/board/:id`)?.add.visMs, 12_000);
    // Without `at` (an older ingest) the take-back is in the line's own bucket.
    const old = rows(aggregate([{ ...leave, unb: { entry: '/', ch: 'direct' } }], declared).rollups);
    assert.strictEqual(old.get(`b#shop#prod#1h ${hour}`)?.add.bounces, -1);
  });

  it('counts declared events and the platform’s own, and drops the rest', () => {
    const track = (
      name: string,
      over: Partial<Extract<TelemetryEvent, { t: 'track' }>> = {},
    ): TelemetryEvent => ({
      ...base,
      ...who,
      ts: T,
      t: 'track',
      name,
      src: 'browser',
      ...over,
    });
    const r = rows(
      aggregate(
        [
          track('list.shared'),
          track('list.shared', { src: 'server' }),
          track('$rage_click'),
          track('made.up'),
          track('list.shared', { stage: 'pr-1' }),
        ],
        declared,
      ).rollups,
    );
    assert.deepStrictEqual(r.get(`be#shop#prod#1m ${minute}#list.shared`)?.add, { count: 2 });
    // Frustration arrives as the platform's events, which the stage's counters count too.
    assert.deepStrictEqual(r.get(`b#shop#prod#1m ${minute}`)?.add, { rage: 1 });
    assert.deepStrictEqual(r.get(`be#shop#prod#1m ${minute}#list.shared`)?.set, { name: 'list.shared' });
    assert.ok(r.get(`be#shop#prod#1d ${telemetryKeys.time(Date.parse('2026-11-14T00:00:00Z'))}#$rage_click`));
    assert.isUndefined(r.get(`be#shop#prod#1m ${minute}#made.up`));
    // A stage whose live deployment declares nothing gets none.
    assert.isUndefined(r.get(`be#shop#pr-1#1m ${minute}#list.shared`));
  });

  it('counts exposures of declared flags and variants only', () => {
    const exposure = (flag: string, variant: string): TelemetryEvent => ({
      ...base,
      ...who,
      ts: T,
      t: 'exposure',
      flag,
      variant,
      unit: 'session',
      src: 'browser',
    });
    const agg = aggregate(
      [exposure('pricing', 'cheap'), exposure('pricing', 'free'), exposure('other', 'true')],
      declared,
    );
    assert.deepStrictEqual(
      agg.rollups.map((u) => [u.pk, u.sk, u.add.count]),
      [
        ['bx#shop#prod#1h', `${hour}#pricing#cheap`, 1],
        ['bx#shop#prod#1d', `${telemetryKeys.time(Date.parse('2026-11-14T00:00:00Z'))}#pricing#cheap`, 1],
      ],
    );
  });

  it('counts browser errors with the browser and their page, grouped with the server’s, and failed calls', () => {
    const err: TelemetryEvent = {
      ...base,
      ...who,
      ts: T,
      t: 'err',
      source: 'browser',
      view: 'v1',
      path: '/board/42',
      name: 'TypeError',
      message: 'x is undefined',
      stack: 'TypeError: x\n    at Board (src/board.tsx:3:1)',
      fingerprint: 'f00dfeed',
    };
    const call: TelemetryEvent = {
      ...base,
      ...who,
      ts: T,
      t: 'call',
      method: 'GET',
      route: '/api/x',
      status: 0,
      ms: 5,
      reason: 'network',
    };
    const agg = aggregate([err, call], declared);
    const r = rows(agg.rollups);
    assert.deepStrictEqual(r.get(`b#shop#prod#1m ${minute}`)?.add, { errors: 1, calls: 1 });
    assert.deepStrictEqual(r.get(`bp#shop#prod#1h ${hour}#/board/:id`)?.add, { errors: 1 });
    // The server's error counter is the server's.
    assert.isUndefined(r.get(`m#shop#prod#1m ${minute}`));
    assert.deepStrictEqual(agg.errors[0]?.sample, {
      stack: 'TypeError: x\n    at Board (src/board.tsx:3:1)',
      rev: 'd1',
      path: '/board/42',
      sid: 'sess12345678',
      view: 'v1',
      br: 'Safari',
      os: 'iOS',
      dev: 'mobile',
    });
    assert.strictEqual(agg.errors[0]?.source, 'browser');
  });

  it('keeps labels short', () => {
    const long = `/${'a'.repeat(300)}`;
    const r = aggregate([view({ route: long, path: long, n: 2 })], declared).rollups;
    const page = r.find((u) => u.pk === 'bp#shop#prod#1h')!;
    assert.strictEqual(String(page.set.route).length, 100);
  });

  it('reads what a stage declares from its live manifest, for the stages a batch has lines to check', () => {
    const manifest = {
      analytics: { events: ['signup'], replay: 0 },
      flags: { 'new-board': {}, pricing: { variants: ['a', 'b'] } },
    } as unknown as ResolvedManifest;
    const a = stageAnalyticsOf(manifest)!;
    assert.deepStrictEqual([...a.events], ['signup']);
    assert.deepStrictEqual(
      [...a.flags],
      [
        ['new-board', ['false', 'true']],
        ['pricing', ['a', 'b']],
      ],
    );
    assert.isUndefined(stageAnalyticsOf({ flags: {} } as unknown as ResolvedManifest));
    const track = { ...base, ts: T, t: 'track', name: 'x', src: 'server' } as TelemetryEvent;
    assert.deepStrictEqual(checkedStages([view(), track, { ...track, stage: 'pr-2' }, track]), [
      ['shop', 'prod'],
      ['shop', 'pr-2'],
    ]);
  });
});

// ------------------------------------------------------------------ the series reader

describe('browser series', () => {
  const range = { from: T - 5 * 60_000, to: T, res: '5m' as const };
  const row = (ts: number, fields: Record<string, number>) => ({
    pk: 'b#shop#prod#1m',
    sk: telemetryKeys.time(ts),
    ...fields,
  });
  const m = (k: number) => Math.floor(T / 60_000) * 60_000 - k * 60_000;
  const items = [
    row(m(1), {
      visitors: 2,
      sessions: 3,
      views: 7,
      errors: 1,
      calls: 2,
      [vitalAttr('lcp', 4)]: 3,
      [vitalAttr('lcp', 6)]: 1,
    }),
    row(m(2), { visitors: 1, sessions: 1, views: 2, [vitalAttr('lcp', 1)]: 4 }),
  ];
  const query = (q: SeriesQuery) =>
    toSeriesResponse(items, q, q.metric === 'events' ? 'event' : 'browser', range);

  it('answers visitors, sessions, views, errors and failed calls from b# rows', () => {
    const total = (q: SeriesQuery) => query(q).series[0]!.values.reduce<number>((a, v) => a + (v ?? 0), 0);
    assert.deepStrictEqual(
      [
        total({ metric: 'visitors', stat: 'count' }),
        total({ metric: 'sessions', stat: 'count' }),
        total({ metric: 'browser_views', stat: 'count' }),
        total({ metric: 'browser_errors', stat: 'count' }),
        total({ metric: 'failed_calls', stat: 'count' }),
      ],
      [3, 4, 9, 1, 2],
    );
  });

  it('answers a vital’s percentiles from its histogram, in its own unit', () => {
    const p75 = windowValue(
      items,
      { metric: 'vitals', stat: 'p75', filter: { vital: 'lcp' } },
      'browser',
      range.from,
      range.to,
    );
    // 8 values: four ≤ 1000, three in (2000, 2500], one in (3000, 3500]: p75 is in the third bucket group.
    assert.isTrue(p75 !== null && p75 > 2000 && p75 <= 2500, String(p75));
    const res = query({ metric: 'vitals', stat: 'histogram', filter: { vital: 'cls' } });
    assert.strictEqual(res.histogram?.[0]?.length, 15);
    assert.strictEqual(query({ metric: 'vitals', stat: 'p75', filter: { vital: 'cls' } }).unit, 'score');
  });

  it('answers events by name, as alert rules watch them', () => {
    const events = [
      { pk: 'be#shop#prod#1m', sk: `${telemetryKeys.time(m(1))}#signup`, name: 'signup', count: 4 },
      { pk: 'be#shop#prod#1m', sk: `${telemetryKeys.time(m(1))}#list.shared`, name: 'list.shared', count: 1 },
    ];
    const grouped = toSeriesResponse(
      events,
      { metric: 'events', stat: 'count', groupBy: 'name' },
      'event',
      range,
    );
    assert.deepStrictEqual(
      grouped.series.map((s) => [s.key, s.values.reduce<number>((a, v) => a + (v ?? 0), 0)]),
      [
        ['signup', 4],
        ['list.shared', 1],
      ],
    );
    assert.strictEqual(
      windowValue(
        events,
        { metric: 'events', stat: 'count', filter: { names: ['signup'] } },
        'event',
        range.from,
        range.to,
      ),
      4,
    );
  });
});

describe('alert rules on browser series', () => {
  effect.effect('read a vital’s or an event’s window from minute rollups', () =>
    Effect.gen(function* () {
      const read: string[] = [];
      const ddb = {
        send: (command: { input: { ExpressionAttributeValues: Record<string, string> } }) => {
          const pk = command.input.ExpressionAttributeValues[':pk']!;
          read.push(pk);
          return {
            Items: pk.startsWith('b#')
              ? [{ sk: telemetryKeys.time(T - 120_000), [vitalAttr('inp', vitalBucket('inp', 700))]: 3 }]
              : [{ sk: `${telemetryKeys.time(T - 120_000)}#signup`, name: 'signup', count: 2 }],
          };
        },
      };
      const layer = TelemetryQuery.layer.pipe(
        Layer.provide(Layer.fresh(TelemetryTable.layer)),
        Layer.provide([Aws.layerFake({ ddb: ddb.send }), settingsLayer()]),
      );
      const [inp, signups] = yield* Effect.all([
        TelemetryQuery.use((q) =>
          q.seriesWindow(
            'shop',
            'prod',
            { metric: 'vitals', stat: 'p75', filter: { vital: 'inp' } },
            T - 300_000,
            T,
          ),
        ),
        TelemetryQuery.use((q) =>
          q.seriesWindow(
            'shop',
            'prod',
            { metric: 'events', stat: 'count', filter: { names: ['signup'] } },
            T - 300_000,
            T,
          ),
        ),
      ]).pipe(Effect.provide(layer));
      assert.deepStrictEqual(read, ['b#shop#prod#1m', 'be#shop#prod#1m']);
      assert.isTrue(inp! > 600 && inp! <= 800, String(inp));
      assert.strictEqual(signups, 2);
    }),
  );
});

// ------------------------------------------------------------------ rollups as the API answers them

describe('analytics from rollups', () => {
  const b = (ts: number, f: Record<string, number>) => ({ sk: telemetryKeys.time(ts), ...f });

  it('totals rows, keeping bounces between zero and the sessions', () => {
    assert.deepStrictEqual(
      analyticsTotals([b(T, { visitors: 2, views: 5, sessions: 2, bounces: 3, visMs: 9, errors: 1 })]),
      {
        visitors: 2,
        views: 5,
        sessions: 2,
        bounces: 2,
        visMs: 9,
        errors: 1,
      },
    );
    assert.strictEqual(analyticsTotals([b(T, { sessions: 0, bounces: -1 })]).bounces, 0);
  });

  it('sums minute rows into the range’s buckets', () => {
    const from = Math.floor(T / HOUR) * HOUR;
    const series = analyticsSeries(
      [
        b(from + 60_000, { views: 2, sessions: 1, bounces: 2, visMs: 40 }),
        b(from + 120_000, { views: 3, visitors: 1, visMs: 2 }),
        // A visit from before the range that turned out to be more than a bounce, in it.
        b(from + 40 * 60_000, { bounces: -1 }),
      ],
      { from, to: from + HOUR - 1, res: '30m' },
    );
    assert.deepStrictEqual(series, [
      { t: telemetryKeys.time(from), visitors: 1, views: 5, sessions: 1, bounces: 1, visMs: 42 },
      {
        t: telemetryKeys.time(from + 30 * 60_000),
        visitors: 0,
        views: 0,
        sessions: 0,
        bounces: 0,
        visMs: 0,
      },
    ]);
  });

  it('breaks down by page, entry page and dimension, busiest first', () => {
    const pages = [
      { sk: `${hour}#/`, route: '/', views: 4, entries: 3, bounces: 1, visMs: 100 },
      { sk: `${hour}#/b`, route: '/b', views: 9, visMs: 50, errors: 2 },
    ];
    assert.deepStrictEqual(toBreakdown(pages, 'page', 10), [
      { value: '/b', views: 9, visMs: 50, entries: 0, entryBounces: 0, errors: 2 },
      { value: '/', views: 4, visMs: 100, entries: 3, entryBounces: 1, errors: 0 },
    ]);
    assert.deepStrictEqual(toBreakdown(pages, 'entry', 10), [{ value: '/', sessions: 3, bounces: 1 }]);
    const dims = [
      {
        sk: `${hour}#country#DE`,
        dim: 'country',
        value: 'DE',
        sessions: 2,
        visitors: 2,
        views: 5,
        bounces: 1,
      },
      {
        sk: `${hour}#country#US`,
        dim: 'country',
        value: 'US',
        sessions: 4,
        visitors: 3,
        views: 6,
        bounces: 0,
      },
      { sk: `${hour}#referrer#x.com`, dim: 'referrer', value: 'x.com', sessions: 1, visitors: 1 },
    ];
    assert.deepStrictEqual(toBreakdown(dims, 'country', 1), [
      { value: 'US', sessions: 4, visitors: 3, views: 6, bounces: 0 },
    ]);
    assert.deepStrictEqual(toBreakdown(dims, 'referrer', 5), [{ value: 'x.com', sessions: 1, visitors: 1 }]);
  });

  it('answers vitals: p75 and shares overall, by page and by device', () => {
    const rowsOf = [
      { sk: `${hour}#/`, route: '/', views: 3, [vitalAttr('lcp', 0)]: 3, [vitalAttr('lcp', 8)]: 1 },
      { sk: `${hour}#device#mobile`, dim: 'device', value: 'mobile', views: 2, [vitalAttr('lcp', 8)]: 2 },
    ];
    const lcp = vitalSummaries(vitalHistograms([rowsOf[0]!]))[0]!;
    assert.deepStrictEqual([lcp.vital, lcp.count, lcp.good, lcp.poor], ['lcp', 4, 0.75, 0.25]);
    assert.isNull(vitalSummaries(vitalHistograms([]))[1]!.p75);
    assert.deepStrictEqual(
      vitalPages([rowsOf[0]!], 5).map((p) => [p.route, p.views, p.split]),
      [['/', 3, { lcp: { good: 0.75, needsImprovement: 0, poor: 0.25 } }]],
    );
    // The buckets behind the shares, for the vitals the page reported.
    const hist = vitalPages([rowsOf[0]!], 5)[0]?.hist;
    assert.deepStrictEqual(Object.keys(hist ?? {}), ['lcp']);
    assert.deepStrictEqual([hist?.lcp?.[0], hist?.lcp?.[8]], [3, 1]);
    const [mobile] = vitalDevices([rowsOf[1]!]);
    assert.deepStrictEqual([mobile?.device, mobile?.views, (mobile?.lcp ?? 0) > 4000], ['mobile', 2, true]);
  });

  it('lists events with their previous counts, declared ones that didn’t happen too', () => {
    const range = { from: T - HOUR, to: T, res: '1h' as const };
    const { events } = toEvents(
      [
        { sk: `${hour}#signup`, name: 'signup', count: 3 },
        { sk: `${hour}#old`, name: 'old', count: 1 },
      ],
      [{ sk: `${hour}#signup`, name: 'signup', count: 5 }],
      ['signup', 'invite'],
      range,
    );
    assert.deepStrictEqual(events, [
      { name: 'signup', count: 3, previous: 5, declared: true },
      { name: 'old', count: 1, previous: 0, declared: false },
      { name: 'invite', count: 0, previous: 0, declared: true },
    ]);
  });

  it('counts exposures by flag and variant, an hour at a time', () => {
    const at = (n: number) => telemetryKeys.time(Date.parse('2026-11-28T00:00:00Z') + n * 3_600_000);
    assert.deepStrictEqual(
      [
        ...exposuresByFlag(
          [
            { sk: `${at(1)}#f#a`, flag: 'f', variant: 'a', count: 2 },
            { sk: `${at(3)}#f#a`, flag: 'f', variant: 'a', count: 3 },
            { sk: `${at(1)}#f#b`, flag: 'f', variant: 'b', count: 1 },
            { sk: `${at(9)}#f#b`, flag: 'f', variant: 'b', count: 9 },
          ],
          Date.parse('2026-11-28T01:20:00Z'),
          Date.parse('2026-11-28T04:00:00Z'),
        ),
      ],
      [['f', { a: [2, 0, 3], b: [1, 0, 0] }]],
    );
  });

  it('reads tables by the hour up to three days back, by the day beyond', () => {
    const now = Date.parse('2026-11-28T12:00:00Z');
    assert.strictEqual(coarseResolution(now - 2 * 86_400_000, now, now), '1h');
    assert.strictEqual(coarseResolution(now - 7 * 86_400_000, now, now), '1d');
    assert.strictEqual(coarseResolution(now - 40 * 86_400_000, now - 39 * 86_400_000, now), '1d');
  });
});

// ------------------------------------------------------------------ Logs Insights

/** The fields lines carry, which no alias may name (Logs Insights calls that a cycle). */
const LINE_FIELDS = new Set([
  't',
  'ts',
  'app',
  'stage',
  'rev',
  'trace',
  'span',
  'parent',
  'sid',
  'view',
  'user',
  'country',
  'dev',
  'br',
  'os',
  'path',
  'route',
  'ref',
  'ch',
  'us',
  'um',
  'uc',
  'vis',
  'n',
  'entry',
  'nv',
  'nu',
  'sb',
  'sw',
  'ttfb',
  'fcp',
  'unb',
  'ms',
  'scroll',
  'lcp',
  'inp',
  'cls',
  'lcpEl',
  'inpEl',
  'clsEl',
  'rage',
  'dead',
  'name',
  'props',
  'src',
  'method',
  'status',
  'reason',
  'flag',
  'variant',
  'unit',
  'seq',
  'bytes',
  'source',
  'message',
  'stack',
  'fingerprint',
]);

/**
 * What Logs Insights refused on AWS: an alias that names a field of the lines,
 * or one an earlier stage of the same query already defined.
 */
function aliasProblems(query: string): string[] {
  const problems: string[] = [];
  const defined = new Set<string>();
  for (const stage of query.split('\n| ')) {
    const here = [...stage.matchAll(/\bas ([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]!);
    for (const alias of here) {
      if (LINE_FIELDS.has(alias)) problems.push(`${alias} names a field of the lines: ${stage}`);
      if (defined.has(alias)) problems.push(`${alias} is defined twice: ${query}`);
    }
    for (const alias of here) defined.add(alias);
  }
  return problems;
}

describe('analytics queries', () => {
  it('never names a field of the lines, or a field an earlier stage defined, as an alias', () => {
    const steps = [
      { kind: 'page' as const, route: '/' },
      { kind: 'event' as const, name: 'signup' },
    ];
    const queries = [
      summaryQuery({ filters: [{ dim: 'country', value: 'US' }], from: 0, to: 1, step: 60_000 }),
      breakdownQuery({
        by: 'referrer',
        filters: [{ dim: 'device', value: 'mobile' }],
        from: 0,
        to: 1,
        limit: 5,
      }),
      ...Object.values(vitalsQueries({ filters: [], from: 0, to: 1, res: '1h', limit: 5 })),
      vitalElementsQuery({ vital: 'inp', from: 0, to: 1, limit: 5 }),
      eventPropsQuery({ name: 'signup', prop: 'plan', from: 0, to: 1, limit: 5 }),
      eventLinesQuery({ name: 'signup', from: 0, to: 1 }),
      eventUsersQuery({ from: 0, to: 1 }),
      ...Object.values(
        eventSeriesQueries({
          name: 'signup',
          by: 'plan',
          where: { prop: 'size', value: 'L' },
          from: 0,
          to: 1,
          res: '1h',
        }),
      ).filter((q) => q !== undefined),
      vitalVisitsQuery({ vital: 'lcp', route: '/', filters: [], from: 0, to: 1, limit: 5 }),
      funnelQuery({ steps, unit: 'session', from: 0, to: 1, keep: 10 }),
      funnelQuery({ steps, unit: 'user', from: 0, to: 1, count: true }),
      retentionQuery({ period: 'day', start: steps[0], return: steps[1], from: 0, to: 1, keep: 8 }),
      retentionQuery({ period: 'week', start: undefined, return: undefined, from: 0, to: 1, count: true }),
      sessionsQuery({ filters: { page: '/' }, from: 0, to: 1, limit: 5 }),
      sessionsWithQuery({ kind: 'err', from: 0, to: 1, limit: 5 }),
      sessionCountsQuery({ sids: ['s1'], from: 0, to: 1 }),
      sessionPathsQuery({ sids: ['s1'], from: 0, to: 1 }),
      sessionLinesQuery('s1', 0, 1),
      experimentQuery({
        experiment: { flag: 'f', goal: { kind: 'page', route: '/' }, variants: ['false', 'true'] },
        from: 0,
        to: 1,
      }),
    ];
    assert.deepStrictEqual(queries.flatMap(aliasProblems), []);
  });

  it('checks filters and turns them into conditions: one dimension’s values are alternatives', () => {
    assert.strictEqual(
      checkFilters([{ dim: 'page', value: 'board' }]),
      'page must be a page path like /board',
    );
    assert.match(checkFilters([{ dim: 'country', value: 'D"E' }]) ?? '', /isn't a value/);
    assert.match(
      checkFilters([{ dim: 'channel', value: 'search' }], ['page', 'device']) ?? '',
      /filters by page, device/,
    );
    assert.deepStrictEqual(
      filterConditions([
        { dim: 'country', value: 'DE' },
        { dim: 'country', value: 'FR' },
        { dim: 'referrer', value: 'x.com' },
      ]),
      ['country in ["DE", "FR"]', 'ref = "x.com"'],
    );
  });

  it('counts a filtered summary per session, then per bucket of the session’s start', () => {
    const q = summaryQuery({
      filters: [
        { dim: 'page', value: '/b' },
        { dim: 'channel', value: 'search' },
      ],
      from: 0,
      to: 1_000,
      step: 300_000,
    });
    const stages = q.split('\n| ');
    assert.strictEqual(
      stages[0],
      'filter toMillis(@timestamp) >= 0 and toMillis(@timestamp) <= 1000 and `_p` = 1 and t in ["view", "leave", "track", "err"] and ispresent(sid)',
    );
    assert.include(stages[1], 'if(t = "view" and route in ["/b"], 1, 0) as pv');
    assert.include(stages[1], 'if(ch = "search", 1, 0) as m0');
    assert.include(stages[1], 'if(t = "leave" and route in ["/b"], ms, 0) as vm');
    // Every stage names its own fields (Logs Insights refuses to define one twice, as AWS showed).
    assert.strictEqual(
      stages[2],
      'stats sum(pv) as s_views, max(st) as s_started, min(vt) as s_start, max(nvf) as s_visitor, max(ub) as s_unbounced, sum(vm) as s_vis, sum(er) as s_errors, max(m0) as k0 by sid',
    );
    assert.strictEqual(stages[3], 'filter s_views > 0 and k0 = 1');
    assert.strictEqual(
      stages[4],
      'fields floor(s_start / 300000) * 300000 as bucket, s_started * (1 - s_unbounced) as s_bounced',
    );
    assert.strictEqual(
      stages[5],
      'stats count(*) as sessions, sum(s_views) as views, sum(s_visitor) as visitors, sum(s_bounced) as bounces, sum(s_vis) as visMs, sum(s_errors) as errors by bucket',
    );
    assert.deepStrictEqual(aliasProblems(q), []);
    const { totals, series } = summaryOf(
      [
        { bucket: '0', sessions: '2', views: '5', visitors: '1', bounces: '1', visMs: '40', errors: '0' },
        { bucket: '300000', sessions: '1', views: '1', visitors: '1', bounces: '0', visMs: '9', errors: '2' },
      ],
      [0, 300_000, 600_000],
      300_000,
    );
    assert.deepStrictEqual(totals, { visitors: 2, views: 6, sessions: 3, bounces: 1, visMs: 49, errors: 2 });
    assert.deepStrictEqual(
      series.map((p) => p.views),
      [5, 1, 0],
    );
  });

  it('breaks filtered views down by a dimension, and reads vitals from views and leaves', () => {
    assert.strictEqual(
      breakdownQuery({ by: 'device', filters: [{ dim: 'page', value: '/' }], from: 0, to: 1, limit: 10 }),
      [
        'filter toMillis(@timestamp) >= 0 and toMillis(@timestamp) <= 1 and `_p` = 1 and t = "view" and ispresent(dev) and route = "/"',
        'fields dev as value',
        'stats count(*) as views, countDistinct(sid) as sessions, countDistinct(vis) as visitors by value',
        'sort visitors desc',
        'limit 10',
      ].join('\n| '),
    );
    const v = vitalsQueries({ filters: [{ dim: 'os', value: 'iOS' }], from: 0, to: 1, res: '1h', limit: 5 });
    assert.include(v.totals, 't in ["view", "leave"] and os = "iOS"');
    assert.include(v.totals, 'if(lcp <= 2500, 1, 0) as lcp_good, if(lcp > 4000, 1, 0) as lcp_poor');
    // `p75_lcp`: an alias naming the field it reads is a cycle to Logs Insights.
    assert.include(
      v.series,
      'stats pct(lcp, 75) as p75_lcp, pct(inp, 75) as p75_inp, pct(cls, 75) as p75_cls, pct(fcp, 75) as p75_fcp, pct(ttfb, 75) as p75_ttfb by bin(1h) as bucket',
    );
    assert.include(v.pages, 'stats sum(isView) as views, pct(lcp, 75) as p75_lcp');
    assert.deepStrictEqual(Object.values(v).flatMap(aliasProblems), []);
    assert.deepStrictEqual(vitalPagesOf([{ route: '/', views: '3', p75_lcp: '2400.2', p75_cls: '0.1234' }]), [
      { route: '/', views: 3, lcp: 2400, inp: null, cls: 0.123, fcp: null, ttfb: null, split: {} },
    ]);
    assert.deepStrictEqual(
      vitalPagesOf([{ route: '/', views: '3', lcp_n: '3', lcp_g: '1', lcp_p: '1' }])[0]?.split,
      {
        lcp: { good: 0.3333, needsImprovement: 0.3333, poor: 0.3333 },
      },
    );
    const [lcp, inp] = vitalSummariesOf({ lcp_n: '4', lcp_p75: '2612.5', lcp_g: '2', lcp_p: '1' });
    assert.deepStrictEqual(lcp, {
      vital: 'lcp',
      count: 4,
      p75: 2613,
      good: 0.5,
      needsImprovement: 0.25,
      poor: 0.25,
    });
    assert.deepStrictEqual([inp?.count, inp?.p75], [0, null]);
  });

  it('names only props it can address', () => {
    assert.include(
      eventPropsQuery({ name: 'list.shared', prop: 'size', from: 0, to: 1, limit: 5 }),
      'fields props.size as value\n| stats count(*) as hits by value',
    );
    assert.throws(() => eventPropsQuery({ name: 'x', prop: 'a b', from: 0, to: 1, limit: 5 }));
  });

  it("lists an event's props from its latest lines, most carried first, leaving out names a query can't address", () => {
    const query = eventLinesQuery({ name: 'list.shared', from: 0, to: 1 });
    assert.include(query, 't = "track" and name = "list.shared"');
    assert.include(query, 'fields @message\n| sort @timestamp desc\n| limit 500');
    assert.deepStrictEqual(
      eventPropNamesOf([
        { props: { size: 3, via: 'link' } },
        { props: { size: 1 } },
        {},
        { props: { 'not a prop': 1, plan: 'pro' } },
      ]),
      [
        { prop: 'size', count: 2 },
        { prop: 'plan', count: 1 },
        { prop: 'via', count: 1 },
      ],
    );
  });

  const funnelSteps = [
    { kind: 'page' as const, route: '/' },
    { kind: 'event' as const, name: 'signup' },
    { kind: 'event' as const, name: 'list.shared' },
  ];

  it('reads a funnel’s units with each step’s first and last time, and samples them by bucket or hash', () => {
    const q = funnelQuery({ steps: funnelSteps, unit: 'session', from: 0, to: 1 });
    assert.include(
      q,
      '((t = "view" and route = "/") or (t = "track" and name = "signup") or (t = "track" and name = "list.shared"))',
    );
    assert.include(q, 'min(f0) as a0, max(l0) as b0');
    assert.include(q, 'max(sbk) as s by sid\n');
    assert.match(q, /\| limit 10000$/);
    assert.match(
      funnelQuery({ steps: funnelSteps, unit: 'session', from: 0, to: 1, keep: 30 }),
      /and s >= 0 and s < 30/,
    );
    assert.match(
      funnelQuery({ steps: funnelSteps, unit: 'user', from: 0, to: 1, keep: 4, count: true }),
      /user like \/\^\[0-3\]\/.*stats count\(\*\) as units$/s,
    );
    assert.deepStrictEqual(sampleShare(36_000, 'session'), { keep: 25, share: 0.25 });
    assert.deepStrictEqual(sampleShare(20_000, 'user'), { keep: 7, share: 0.4375 });
    assert.strictEqual(userSample(16), undefined);
    assert.strictEqual(userSample(1), 'user like /^[0]/');
  });

  it('follows each unit through the steps in order, within the window, with median times between', () => {
    const BIG = '9999999999999';
    const unit = (a: number[], b: number[]): Row =>
      Object.fromEntries(
        a.flatMap((x, i) => [
          [`a${i}`, String(x)],
          [`b${i}`, String(b[i])],
        ]),
      );
    const res = funnelOf(
      [
        unit([1_000, 2_000, 5_000], [1_000, 2_000, 5_000]),
        // Signed up before the first view, and again after it: the later one counts.
        unit([1_000, 500, 9_000], [1_000, 3_000, 9_000]),
        // Shared before signing up only: it stops at the second step.
        unit([1_000, 4_000, 2_000], [1_000, 4_000, 2_000]),
        { a0: BIG, b0: '0', a1: '10', b1: '10', a2: BIG, b2: '0' },
      ],
      funnelSteps,
      { unit: 'session' },
    );
    assert.deepStrictEqual(
      res.steps.map((s) => [s.count, s.conversion, s.medianMs]),
      [
        [3, 1, null],
        [3, 1, 2_000],
        [2, 0.6667, 4_500],
      ],
    );
    const within = funnelOf([unit([1, 10, 2 * 3_600_000], [1, 10, 2 * 3_600_000])], funnelSteps, {
      unit: 'user',
      windowMs: 3_600_000,
      sampled: 0.5,
    });
    assert.deepStrictEqual([within.steps.map((s) => s.count), within.sampled], [[1, 1, 0], 0.5]);
  });

  it('builds weekly cohorts of signed-in users from the periods they were active in', () => {
    assert.include(
      retentionQuery({
        period: 'week',
        start: { kind: 'event', name: 'signup' },
        return: undefined,
        from: 0,
        to: 1,
      }),
      'fields floor((toMillis(@timestamp) - 345600000) / 604800000) as period, if((t = "track" and name = "signup"), 1, 0) as s, if((t = "view"), 1, 0) as r',
    );
    const monday = Date.parse('2026-11-02T00:00:00Z');
    const week = (i: number) => String(Math.floor((monday - 345_600_000) / 604_800_000) + i);
    const res = retentionOf(
      [
        { user: 'aaaaaaaa', period: week(0), started: '1', returned: '1' },
        { user: 'aaaaaaaa', period: week(1), started: '0', returned: '1' },
        { user: 'aaaaaaaa', period: week(2), started: '1', returned: '1' },
        { user: 'bbbbbbbb', period: week(0), started: '1', returned: '1' },
        { user: 'cccccccc', period: week(1), started: '1', returned: '0' },
        { user: 'dddddddd', period: week(1), started: '0', returned: '1' },
      ],
      { period: 'week', from: monday, to: monday + 2 * 604_800_000 + 1 },
    );
    assert.deepStrictEqual(res.cohorts, [
      { start: '2026-11-02T00:00:00.000Z', size: 2, returned: [2, 1, 1] },
      { start: '2026-11-09T00:00:00.000Z', size: 1, returned: [1, 0] },
      { start: '2026-11-16T00:00:00.000Z', size: 0, returned: [0] },
    ]);
  });

  it('lists sessions from their views, with counts from their other lines', () => {
    const q = sessionsQuery({ filters: { page: '/b', country: 'DE' }, from: 0, to: 1, limit: 500 });
    assert.include(q, 'country = "DE"');
    assert.include(q, 'fields if(route = "/b", 1, 0) as hit');
    assert.include(
      q,
      'stats min(toMillis(@timestamp)) as s_start, max(toMillis(@timestamp)) as s_last, count(*) as s_pages, sum(hit) as s_hits, earliest(entry) as s_entry, earliest(ch) as s_ch, earliest(ref) as s_ref, earliest(country) as s_country, earliest(dev) as s_dev, earliest(br) as s_br, earliest(os) as s_os, latest(user) as s_user by sid',
    );
    assert.include(q, 'filter s_hits > 0\n| sort s_start desc');
    assert.match(q, /\| limit 100$/);
    assert.deepStrictEqual(aliasProblems(q), []);
    const list = sessionsOf(
      [
        {
          sid: 's1',
          s_start: '1000',
          s_last: '4000',
          s_pages: '2',
          s_entry: '/',
          s_ch: 'direct',
          s_country: 'DE',
          s_user: '',
        },
      ],
      [{ sid: 's1', errors: '1', events: '3', replays: '2', last: '9000' }],
      [
        { sid: 's1', route: '/' },
        { sid: 's2', route: '/other' },
        { sid: 's1', route: '/' },
        { sid: 's1', route: '/b' },
      ],
    );
    assert.deepStrictEqual(list, [
      {
        sid: 's1',
        start: new Date(1_000).toISOString(),
        end: new Date(9_000).toISOString(),
        durationMs: 8_000,
        pages: 2,
        entry: '/',
        ch: 'direct',
        country: 'DE',
        errors: 1,
        events: 3,
        replay: true,
        path: ['/', '/b'],
      },
    ]);
  });

  it('counts an event over time, narrowed by one prop and split by another', () => {
    const o = { name: 'signup', from: 0, to: HOUR, res: '30m' as const };
    const q = eventSeriesQueries({ ...o, by: 'plan', where: { prop: 'size', value: '2' } });
    // As text: the prop may have been a number.
    assert.include(q.totals, 'fields concat(props.size, "") as wanted\n| filter wanted = "2"');
    assert.include(q.groups, 'by bin(30m) as bucket, value');
    assert.isUndefined(eventSeriesQueries(o).groups);
    assert.throws(() => eventSeriesQueries({ ...o, by: 'a.b' }));
    assert.throws(() => eventSeriesQueries({ ...o, where: { prop: 'size', value: '"' } }));
    // What the console offers to press is what's taken here.
    for (const value of ['"', '\\', 'a\nb', '\u2028', 'x'.repeat(201)]) {
      assert.isFalse(canNarrowTo(value), JSON.stringify(value));
      assert.isDefined(checkWhere({ prop: 'size', value }));
    }
    for (const value of ['', "it's", 'a/b', 'é', 'x'.repeat(200)]) {
      assert.isTrue(canNarrowTo(value), JSON.stringify(value));
      assert.isUndefined(checkWhere({ prop: 'size', value }));
    }

    const start = Math.floor(T / HOUR) * HOUR;
    const at = (ms: number, f: Record<string, string>) => ({
      // As Logs Insights writes a `bin()`.
      bucket: new Date(start + ms).toISOString().replace('T', ' ').replace('Z', ''),
      ...f,
    });
    const found = eventSeriesOf(
      {
        totals: [{ hits: '14', people: '5' }],
        series: [at(0, { hits: '4', people: '3' }), at(HOUR / 2, { hits: '10', people: '4' })],
        groups: [
          at(HOUR / 2, { value: 'free', hits: '5' }),
          at(HOUR / 2, { value: 'team', hits: '2' }),
          at(HOUR / 2, { value: 'pro', hits: '2' }),
          at(0, { value: 'pro', hits: '2' }),
          at(0, { value: 'trial', hits: '1' }),
          at(HOUR / 2, { hits: '1' }),
          at(0, { value: '', hits: '1' }),
        ],
      },
      [start, start + HOUR / 2],
      '30m',
    );
    assert.deepStrictEqual([found.count, found.users], [14, 5]);
    // The three commonest, then the lines without the prop; `trial` is in neither.
    assert.deepStrictEqual(found.groups, [
      { value: 'free', count: 5 },
      { value: 'pro', count: 4 },
      { value: 'team', count: 2 },
      { value: null, count: 2 },
    ]);
    assert.deepStrictEqual(
      found.series.map((b) => [b.count, b.users, b.groups]),
      [
        [4, 3, [0, 2, 0, 1]],
        [10, 4, [5, 2, 2, 1]],
      ],
    );
  });

  it('finds a page’s slowest visits, each session once, on the line that carries the vital', () => {
    const o = {
      route: '/',
      filters: [{ dim: 'device' as const, value: 'mobile' }],
      from: 0,
      to: 1,
      limit: 2,
    };
    assert.include(vitalVisitsQuery({ ...o, vital: 'lcp' }), 't = "leave" and route = "/"');
    assert.include(vitalVisitsQuery({ ...o, vital: 'ttfb' }), 't = "view" and route = "/"');
    assert.include(vitalVisitsQuery({ ...o, vital: 'lcp' }), 'dev = "mobile"');
    assert.deepStrictEqual(
      vitalVisitsOf(
        'cls',
        [
          { sid: 's1', at: '1000', worst: '0.61234', country: 'DE' },
          { sid: 's1', at: '2000', worst: '0.5' },
          { sid: 's2', at: '3000', worst: '0.4', user: 'abcd1234' },
          { sid: 's3', at: '4000', worst: '0.3' },
        ],
        2,
      ),
      [
        { sid: 's1', ts: new Date(1_000).toISOString(), value: 0.612, country: 'DE' },
        { sid: 's2', ts: new Date(3_000).toISOString(), value: 0.4, user: 'abcd1234' },
      ],
    );
  });

  it('counts each variant’s units from first exposure, and their conversions after it', () => {
    const q = experimentQuery({
      experiment: {
        flag: 'pricing',
        goal: { kind: 'event', name: 'signup' },
        variants: ['control', 'cheap'],
      },
      from: 0,
      to: 1,
    });
    assert.include(q, '((t = "exposure" and flag = "pricing") or (t = "track" and name = "signup"))');
    assert.include(q, 'case(variant = "control", 0, variant = "cheap", 1, -1) as vi');
    assert.include(q, 'filter first < 9999999999999 and hi = lo and hi >= 0');
    assert.match(q, /stats count\(\*\) as exposed, sum\(conv\) as converted by hi$/);
    assert.deepStrictEqual(
      experimentCountsOf(
        [
          { hi: '1', exposed: '40', converted: '7' },
          { hi: '0', exposed: '38', converted: '4' },
          { hi: '5', exposed: '1', converted: '1' },
        ],
        ['control', 'cheap'],
      ),
      { control: { exposed: 38, converted: 4 }, cheap: { exposed: 40, converted: 7 } },
    );
  });

  it('summarizes a session from its lines', () => {
    const lines = [view({ ts: 2_000 }), view({ ts: 5_000, n: 2, ref: undefined, user: 'abcd1234' })];
    const req = {
      ...base,
      ts: 9_000,
      t: 'req',
      method: 'GET',
      route: '/api',
      status: 200,
      dur: 3,
      sid: who.sid,
    } as TelemetryEvent;
    const s = sessionSummary(
      who.sid,
      lines,
      [...lines, req].map((event) => ({ event })),
    );
    assert.deepStrictEqual(
      [s?.start, s?.durationMs, s?.pages, s?.entry, s?.ref, s?.user, s?.replay],
      [new Date(2_000).toISOString(), 7_000, 2, '/board/:id', 'www.google.com', 'abcd1234', false],
    );
    assert.isUndefined(sessionSummary(who.sid, [], [{ event: req }]));
  });
});

// ------------------------------------------------------------------ the service

describe('Analytics', () => {
  const NOW = Date.parse('2026-11-28T12:00:00.000Z');

  /** The service over DynamoDB rows by partition, Insights rows by query, and an S3 bucket's keys. */
  const service = (o: {
    rows?: Record<string, ReadonlyArray<Record<string, unknown>>>;
    insights?: (query: string) => ReadonlyArray<Row>;
    objects?: ReadonlyArray<{ Key: string; Size: number }>;
  }) => {
    const queries: string[] = [];
    const ddb = {
      send: async (command: { input: { ExpressionAttributeValues: Record<string, string> } }) => {
        const v = command.input.ExpressionAttributeValues;
        const items = (o.rows?.[v[':pk']!] ?? []).filter(
          (i) => String(i.sk) >= v[':a']! && String(i.sk) <= v[':b']! && (!v[':dim'] || i.dim === v[':dim']),
        );
        return { Items: items };
      },
    } as unknown as DynamoDBDocumentClient;
    const s3 = new S3Client({
      region: 'us-east-1',
      credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
    });
    Object.assign(s3, {
      send: async (command: { input: { Prefix?: string } }) => ({
        Contents: (o.objects ?? []).filter((x) => x.Key.startsWith(command.input.Prefix ?? '')),
      }),
    });
    const layer = Analytics.layer.pipe(
      Layer.provide(Layer.fresh(TelemetryTable.layer)),
      Layer.provide([
        awsLayer({ ddb: () => ddb, s3: () => s3 }),
        Layer.mock(Logs, {
          rows: (q) =>
            Effect.sync(() => {
              queries.push(q.query);
              return o.insights?.(q.query) ?? [];
            }),
        }),
        settingsLayer({ runtime: Effect.succeed({ ...runtime, analytics: { replayBucket: 'replays' } }) }),
      ]),
    );
    return {
      queries,
      use: <A, E>(f: (a: Analytics['Service']) => Effect.Effect<A, E>) =>
        Analytics.use(f).pipe(Effect.provide(layer)),
    };
  };

  effect.effect(
    'answers an unfiltered summary from minute rollups, with the previous period and who’s there now',
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        const at = (ms: number, f: Record<string, number>) => ({ sk: telemetryKeys.time(ms), ...f });
        // Hours for the chart's hourly buckets; minutes for the last five minutes. The range's end
        // is exclusive: the hour starting at NOW isn't in it.
        const { use } = service({
          rows: {
            'b#shop#prod#1h': [
              at(NOW - 3 * HOUR, { views: 4, sessions: 2, visitors: 2 }),
              at(NOW - HOUR, { views: 1, sessions: 1 }),
              at(NOW, { views: 50, sessions: 20 }),
              at(NOW - 7 * HOUR, { views: 9, sessions: 3 }),
            ],
            'b#shop#prod#1m': [
              at(NOW - 2 * 60_000, { views: 1, sessions: 1 }),
              at(NOW - 9 * 60_000, { sessions: 4 }),
            ],
          },
        });
        const res = yield* use((a) =>
          a.summary('shop', 'prod', { from: NOW - 6 * HOUR, to: NOW, res: '1h' }, []),
        );
        assert.deepStrictEqual(
          [res.source, res.res, res.totals.views, res.previous.views, res.live],
          ['rollups', '1h', 5, 9, 1],
        );
        assert.strictEqual(res.series.length, 6);
      }),
  );

  effect.effect('runs a filtered summary on Logs Insights, the previous period as one bucket', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const { use, queries } = service({
        insights: () => [{ bucket: String(NOW - HOUR), sessions: '2', views: '3' }],
      });
      const res = yield* use((a) =>
        a.summary('shop', 'prod', { from: NOW - 6 * HOUR, to: NOW, res: '1h' }, [
          { dim: 'channel', value: 'ai' },
        ]),
      );
      assert.deepStrictEqual([res.source, res.totals.sessions, res.previous.sessions], ['insights', 2, 2]);
      assert.include(queries[1], `floor(s_start / ${6 * HOUR + 1})`);
    }),
  );

  effect.effect('samples a funnel that has more units than Insights returns, and says how much', () =>
    Effect.gen(function* () {
      const full = Array.from({ length: MAX_ROWS }, () => ({ a0: '1', b0: '1', a1: '2', b1: '2' }));
      const { use, queries } = service({
        insights: (q) =>
          q.endsWith('as units') ? [{ units: '45000' }] : q.includes('s < ') ? full.slice(0, 9_000) : full,
      });
      const res = yield* use((a) =>
        a.funnel('shop', 'prod', {
          steps: [
            { kind: 'page', route: '/' },
            { kind: 'event', name: 'signup' },
          ],
          within: 'session',
          from: 0,
          to: 1,
        }),
      );
      assert.deepStrictEqual([res.sampled, res.steps[0]?.count], [0.2, 9_000]);
      assert.strictEqual(queries.length, 3);
      assert.match(queries[2]!, /s < 20/);
    }),
  );

  effect.effect('lists a recorded session’s chunks in order, each a presigned GET', () =>
    Effect.gen(function* () {
      const { use } = service({
        // `seq` is the recording page's `n` times 1,000 plus the chunk: a long session's outgrow the padding.
        objects: [
          { Key: 'shop/prod/2026-11-28/s1/100000', Size: 7 },
          { Key: 'shop/prod/2026-11-28/s1/01001', Size: 30 },
          { Key: 'shop/prod/2026-11-28/s1/01000', Size: 200 },
          { Key: 'shop/prod/2026-11-28/s2/01000', Size: 5 },
        ],
      });
      const res = yield* use((a) => a.replay('shop', 'prod', { sid: 's1', from: NOW - HOUR, to: NOW }));
      assert.deepStrictEqual(
        res.chunks.map((c) => [c.seq, c.bytes]),
        [
          [1000, 200],
          [1001, 30],
          [100000, 7],
        ],
      );
      assert.match(
        res.chunks[0]!.url,
        /^https:\/\/replays\.s3\.us-east-1\.amazonaws\.com\/shop\/prod\/2026-11-28\/s1\/01000\?.*X-Amz-Signature=/,
      );
      const missing = yield* Effect.flip(
        use((a) => a.replay('shop', 'prod', { sid: 's9', from: NOW - HOUR, to: NOW })),
      );
      assert.strictEqual(missing._tag, 'NotFound');
    }),
  );

  effect.effect('finds the sessions with errors first, then reads their views and counts', () =>
    Effect.gen(function* () {
      const { use, queries } = service({
        insights: (q) =>
          q.includes('as last by sid\n')
            ? [{ sid: 'sa' }]
            : q.includes('earliest(entry)')
              ? [{ sid: 'sa', s_start: '1000', s_last: '2000', s_pages: '1', s_entry: '/' }]
              : [{ sid: 'sa', errors: '2', events: '0', replays: '0', last: '3000' }],
      });
      const res = yield* use((a) =>
        a.sessions('shop', 'prod', { filters: { errors: true }, from: 0, to: 5_000, limit: 10 }),
      );
      assert.deepStrictEqual(
        res.sessions.map((s) => [s.sid, s.errors, s.durationMs]),
        [['sa', 2, 2_000]],
      );
      assert.include(queries[1], 'sid in ["sa"]');
    }),
  );
});

describe('browser log retention', () => {
  it('keeps browser lines as platform.config.ts says, 90 days in prod and 7 elsewhere by default', () => {
    assert.deepStrictEqual(
      [analyticsRetentionDays(platform, 'prod'), analyticsRetentionDays(platform, 'pr-3')],
      [90, 7],
    );
    const longer = {
      ...platform,
      telemetry: { ...platform.telemetry, analyticsRetentionDays: { prod: 180, other: 14 } },
    };
    assert.strictEqual(analyticsRetentionDays(longer, 'prod'), 180);
  });
});

// ------------------------------------------------------------------ the salt job

describe('visitor salts', () => {
  it('deletes the salts of days before yesterday', () => {
    const now = Date.parse('2026-11-28T00:05:00Z');
    assert.deepStrictEqual(expiredSaltDays(['2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28'], now), [
      '2026-11-25',
      '2026-11-26',
    ]);
  });

  effect.effect('queries the salts older than yesterday and deletes them', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse('2026-11-28T00:05:00Z'));
      const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
      const ddb = {
        send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
          sent.push({ name: command.constructor.name, input: command.input });
          return command.constructor.name === 'QueryCommand'
            ? { Items: [{ sk: '2026-11-25' }, { sk: '2026-11-26' }] }
            : {};
        },
      } as unknown as DynamoDBDocumentClient;
      const res = yield* AnalyticsSalt.use((s) => s.run).pipe(
        Effect.provide(
          AnalyticsSalt.layer.pipe(
            Layer.provide(Layer.fresh(TelemetryTable.layer)),
            Layer.provide([awsLayer({ ddb: () => ddb }), settingsLayer()]),
          ),
        ),
      );
      assert.deepStrictEqual(res.deleted, ['2026-11-25', '2026-11-26']);
      assert.deepStrictEqual(sent[0]?.input.ExpressionAttributeValues, {
        ':pk': 'salt#analytics',
        ':before': '2026-11-27',
      });
      assert.deepStrictEqual(
        sent.slice(1).map((s) => [s.name, s.input.Key]),
        [
          ['DeleteCommand', { pk: 'salt#analytics', sk: '2026-11-25' }],
          ['DeleteCommand', { pk: 'salt#analytics', sk: '2026-11-26' }],
        ],
      );
    }),
  );
});

// ------------------------------------------------------------------ the API

const liveWith = (manifest: Partial<ResolvedManifest>): DeploymentItem => ({
  id: 'd1',
  app: 'shop',
  stage: 'prod',
  status: 'succeeded' satisfies DeploymentRecord['status'],
  actor: 'bob',
  events: [],
  createdAt: '2026-11-01T00:00:00.000Z',
  manifest: {
    name: 'shop',
    listed: true,
    auth: { enabled: false, required: false, account: false, native: [] },
    db: false,
    queues: {},
    events: [],
    eventOptions: {},
    crons: {},
    storage: [],
    storageOptions: {},
    secrets: [],
    secretDescriptions: {},
    env: {},
    e2ee: false,
    flags: {},
    ...manifest,
  },
});

const setup = (options: TestServices = {}) =>
  Effect.map(
    apiTest(
      testServices({
        store: memoryState({
          apps: [shop],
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
          deployments: [liveWith({ analytics: { events: ['signup'], replay: 0 } })],
        }),
        ...options,
      }),
    ),
    ({ as }) => as('bob'),
  );

const shopApp = { app: AppName.make('shop') };

describe('analytics API', () => {
  effect.effect('reads the stage’s analytics for members of the app, with checked filters', () =>
    Effect.gen(function* () {
      const calls: unknown[] = [];
      const bob = yield* setup({
        analytics: {
          summary: (app, stage, range, filters) =>
            Effect.sync(() => {
              calls.push([app, stage, range.res, filters]);
              const totals = { visitors: 0, views: 0, sessions: 0, bounces: 0, visMs: 0, errors: 0 };
              return {
                stage,
                from: '',
                to: '',
                res: range.res,
                totals,
                previous: totals,
                series: [],
                live: 0,
                source: 'rollups' as const,
              };
            }),
          events: (_app, _stage, _range, declaredEvents) =>
            Effect.sync(() => {
              calls.push(declaredEvents);
              return { stage: 'prod', from: '', to: '', res: '1h', events: [], series: [] };
            }),
        },
      });
      yield* bob.analytics.summary({
        params: shopApp,
        query: { range: '7d', f: [{ dim: 'country', value: 'DE' }] },
      });
      yield* bob.analytics.events({ params: shopApp, query: { range: '24h' } });
      assert.deepStrictEqual(calls, [['shop', 'prod', '1h', [{ dim: 'country', value: 'DE' }]], ['signup']]);

      assert.deepStrictEqual(
        yield* refusal(
          bob.analytics.summary({ params: shopApp, query: { f: [{ dim: 'page', value: 'x"' }] } }),
        ),
        ['BadRequest', 'bad_request'],
      );
      const vitals = yield* Effect.flip(
        bob.analytics.vitals({ params: shopApp, query: { f: [{ dim: 'channel', value: 'ai' }] } }),
      );
      assert.match(vitals.message, /filters by page, country/);
    }),
  );

  effect.effect(
    'makes the stage’s first funnel when asked for none: its home page, then its first declared event',
    () =>
      Effect.gen(function* () {
        const asked: unknown[] = [];
        const bob = yield* setup({
          analytics: {
            funnel: (_app, _stage, o) =>
              Effect.sync(() => {
                asked.push(o.steps);
                return {
                  unit: 'session' as const,
                  steps: o.steps.map((step) => ({ step, count: 1, conversion: 1, medianMs: null })),
                };
              }),
          },
        });
        const funnel = yield* bob.analytics.funnel({ params: shopApp, payload: { within: 'session' } });
        const steps: ReadonlyArray<AnalyticsStep> = [
          { kind: 'page', route: '/' },
          { kind: 'event', name: 'signup' },
        ];
        assert.deepStrictEqual(asked, [steps]);
        assert.deepStrictEqual(
          funnel.steps.map((s) => s.step),
          steps,
        );
        assert.deepStrictEqual(
          yield* refusal(
            bob.analytics.eventPropNames({
              params: { app: AppName.make('shop'), name: 'sign up' },
              query: {},
            }),
          ),
          ['BadRequest', 'bad_request'],
        );
      }),
  );

  effect.effect('hides other members’ apps, and refuses ids and steps it can’t query', () =>
    Effect.gen(function* () {
      const bob = yield* setup();
      const other = yield* setup({ store: memoryState({ apps: [{ ...shop, owners: ['ada'] }] }) });
      assert.deepStrictEqual(yield* refusal(other.analytics.sessions({ params: shopApp, query: {} })), [
        'NotFound',
        'not_found',
      ]);
      const badRequest = ['BadRequest', 'bad_request'];
      assert.deepStrictEqual(
        yield* refusal(
          bob.analytics.session({ params: { app: AppName.make('shop'), sid: '../x' }, query: {} }),
        ),
        badRequest,
      );
      assert.deepStrictEqual(
        yield* refusal(
          bob.analytics.sessions({ params: shopApp, query: { f: { user: 'bob@example.com' } } }),
        ),
        badRequest,
      );
      assert.deepStrictEqual(
        yield* refusal(
          bob.analytics.eventProps({
            params: { app: AppName.make('shop'), name: 'sign up' },
            query: { prop: 'size' },
          }),
        ),
        badRequest,
      );
      assert.deepStrictEqual(
        yield* refusal(
          bob.analytics.eventProps({
            params: { app: AppName.make('shop'), name: 'signup' },
            query: { prop: 'a.b' },
          }),
        ),
        badRequest,
      );
      for (const query of [{ by: 'a.b' }, { where: { prop: 'size', value: 'x"' } }])
        assert.deepStrictEqual(
          yield* refusal(
            bob.analytics.eventSeries({ params: { app: AppName.make('shop'), name: 'signup' }, query }),
          ),
          badRequest,
        );
      assert.deepStrictEqual(
        yield* refusal(
          bob.analytics.vitalVisits({ params: shopApp, query: { vital: 'lcp', route: 'home' } }),
        ),
        badRequest,
      );
      assert.deepStrictEqual(
        yield* refusal(
          bob.analytics.funnel({
            params: shopApp,
            payload: {
              steps: [
                { kind: 'page', route: 'home' },
                { kind: 'event', name: 'signup' },
              ],
              within: 'session',
            },
          }),
        ),
        badRequest,
      );
    }),
  );
});
