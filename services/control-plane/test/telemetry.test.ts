import type { SNSClient } from '@aws-sdk/client-sns';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { assert, it as effect } from '@effect/vitest';
import {
  bucketStart,
  type CallTally,
  type CollectionDefinition,
  flagUsesOfRows,
  MAX_HOSTS_PER_CALLER,
  OTHER_HOSTS,
  type TelemetryEvent,
  telemetryKeys,
  usesOfRows,
} from '@ericminassian/platform-core';
import { Effect, Layer, Option } from 'effect';
import { describe, expect, it } from 'vitest';
import { AlertsTopic } from '../src/alerts/topic.ts';
import type { FakeSend } from '../src/aws/clients.ts';
import { memoryDynamo } from '../src/aws/memory.ts';
import { GitHub } from '../src/github.ts';
import { toLogLine } from '../src/logs.ts';
import {
  JobRow,
  LimitRow,
  MetricRow,
  RouteRow,
  StageRow,
  TelemetryTable,
  UptimeRow,
} from '../src/repos/telemetry.ts';
import {
  aggregate,
  aggregateEdge,
  MAX_ADDS,
  MAX_FLAG_USES,
  MAX_PAIRS,
  maxFollowUps,
  parseEdgeMessage,
  parseLogMessage,
  rollupUpdateInput,
} from '../src/telemetry/aggregate.ts';
import { type Report, reportedRow } from '../src/telemetry/definitions.ts';
import {
  parseRange,
  summarizeHealth,
  toCustomMetricStats,
  toJobStats,
  toLimitStats,
  toMetricsPoints,
  toRouteStats,
  toUptimePoint,
} from '../src/telemetry/query.ts';
import { TelemetryWriter } from '../src/telemetry/write.ts';
import {
  awsLayer,
  decodeRows,
  githubApp,
  memoryState,
  prodStage,
  runtime,
  seedState,
  settingsLayer,
} from './support.ts';

const T = Date.parse('2026-11-14T10:15:30.000Z');
/** Stages that declare no events or flags. */
const undeclared = () => undefined;
const base = { _p: 1 as const, app: 'todo', stage: 'prod', rev: 'd1' };

const req = (over: Partial<Extract<TelemetryEvent, { t: 'req' }>> = {}): TelemetryEvent => ({
  ...base,
  t: 'req',
  ts: T,
  method: 'GET',
  route: '/api/todos',
  path: '/api/todos',
  status: 200,
  dur: 42,
  ...over,
});

describe('parseLogMessage', () => {
  it('reads raw lines, text-format prefixes and JSON envelopes', () => {
    const line = JSON.stringify(req());
    expect(parseLogMessage(line)?.t).toBe('req');
    expect(parseLogMessage(`2026-11-14T10:15:30Z\tabc\tINFO\t${line}`)?.t).toBe('req');
    expect(parseLogMessage(JSON.stringify({ level: 'INFO', message: req() }))?.t).toBe('req');
    expect(parseLogMessage(JSON.stringify({ level: 'INFO', message: line }))?.t).toBe('req');
    expect(parseLogMessage('START RequestId: abc')).toBeNull();
    expect(parseLogMessage('{"not":"platform"}')).toBeNull();
  });

  it('drops events of long-running services, which apps on older SDKs still send', () => {
    const start = { ...base, t: 'env', ts: T, event: 'start', runtime: 'service', name: 'ais' };
    const run = { ...base, t: 'job', ts: T, kind: 'service', name: 'ais', status: 'error', dur: 5000 };
    expect(parseLogMessage(JSON.stringify(start))).toBeNull();
    expect(parseLogMessage(JSON.stringify(run))).toBeNull();
  });

  it('reads compact lines: no path when it is the route, spans counted, no first attempt', () => {
    const { path, ...compact } = req({ calls: 3, callMs: 12 }) as Extract<TelemetryEvent, { t: 'req' }>;
    expect(path).toBe('/api/todos');
    const line = JSON.stringify(compact);
    expect(parseLogMessage(line)).toEqual(compact);
    expect(toLogLine('web', T, line)).toMatchObject({ message: 'GET /api/todos 200 42ms', event: compact });
    const job = {
      ...base,
      t: 'job',
      ts: T,
      kind: 'queue',
      name: 'emails',
      status: 'ok',
      dur: 7,
      calls: 1,
      callMs: 3,
    };
    expect(parseLogMessage(JSON.stringify(job))).toEqual(job);
    const { rollups } = aggregate(
      [compact, req({ route: '/api/todos/:id', path: '/api/todos/7' })],
      undeclared,
    );
    const routes = rollups.filter((r) => r.pk === 'r#todo#prod#1h').map((r) => [r.sk, r.add.req]);
    expect(routes).toEqual([
      ['2026-11-14T10:00:00.000Z#GET /api/todos', 1],
      ['2026-11-14T10:00:00.000Z#GET /api/todos/:id', 1],
    ]);
  });
});

describe('aggregate', () => {
  it('merges requests into stage and route series per resolution', () => {
    const agg = aggregate(
      [
        req(),
        req({ status: 500, dur: 900 }),
        req({ status: 404, dur: 3, cold: true, route: '/api/todos/:id', path: '/api/todos/7' }),
      ],
      undeclared,
    );
    const minute = agg.rollups.find((r) => r.pk === 'm#todo#prod#1m');
    expect(minute).toMatchObject({ sk: '2026-11-14T10:15:00.000Z' });
    expect(minute!.add).toMatchObject({ req: 3, s2xx: 1, s4xx: 1, s5xx: 1, cold: 1, l0: 1, l3: 1, l7: 1 });
    // Handling time, summed: what the compute chooser reads concurrency from.
    expect(minute!.add.dur).toBe(42 + 900 + 3);
    expect(agg.rollups.filter((r) => r.pk.startsWith('m#'))).toHaveLength(3);
    const routes = agg.rollups.filter((r) => r.pk === 'r#todo#prod#1h');
    expect(routes.map((r) => r.sk).toSorted()).toEqual([
      '2026-11-14T10:00:00.000Z#GET /api/todos',
      '2026-11-14T10:00:00.000Z#GET /api/todos/:id',
    ]);
    // 1m TTL = 3 days after the bucket.
    expect(minute!.ttl).toBe(Math.floor(Date.parse('2026-11-14T10:15:00Z') / 1000) + 3 * 86400);
  });

  it('leaves the platform’s health probes out of the traffic', () => {
    const health = { route: '/__platform/health', path: '/__platform/health' };
    const agg = aggregate([req(health), req({ ...health, status: 500, cold: true }), req()], undeclared);
    const minute = agg.rollups.find((r) => r.pk === 'm#todo#prod#1m');
    // Only the app's request counts, its handling time included (the compute chooser reads `dur`).
    expect(minute!.add).toEqual({ req: 1, dur: 42, s2xx: 1, l3: 1 });
    expect(agg.rollups.filter((r) => r.pk.startsWith('r#')).map((r) => r.sk)).toEqual([
      '2026-11-14T10:15:00.000Z#GET /api/todos',
      '2026-11-14T10:00:00.000Z#GET /api/todos',
      '2026-11-14T00:00:00.000Z#GET /api/todos',
    ]);
    expect(aggregate([req(health)], undeclared).rollups).toEqual([]);
  });

  it('tracks jobs, metrics and environment starts', () => {
    const agg = aggregate(
      [
        { ...base, t: 'job', ts: T, kind: 'queue', name: 'emails', status: 'ok', dur: 20 },
        { ...base, t: 'job', ts: T + 1000, kind: 'queue', name: 'emails', status: 'error', dur: 30 },
        { ...base, t: 'metric', ts: T, name: 'signup', value: 2 },
        { ...base, t: 'env', ts: T, event: 'start', runtime: 'web', initMs: 120 },
      ],
      undeclared,
    );
    const job = agg.rollups.find((r) => r.pk === 'j#todo#prod#1h');
    expect(job!.add).toMatchObject({ ok: 1, error: 1 });
    expect(job!.set).toMatchObject({ kind: 'queue', name: 'emails', lastRun: T + 1000 });
    expect(agg.rollups.find((r) => r.pk === 'c#todo#prod#1d')!.add).toEqual({ count: 1, sum: 2 });
    // A server's start carries its INIT, for the compute chooser's cold starts.
    expect(agg.rollups.find((r) => r.pk === 'm#todo#prod#1m')!.add).toEqual({
      webStarts: 1,
      webInitMs: 120,
      webInits: 1,
    });
  });

  it('counts rate limit checks per limit, allowed apart from denied', () => {
    const limit = (ts: number, name: string, ok: boolean): TelemetryEvent => ({
      ...base,
      t: 'limit',
      ts,
      name,
      ok,
    });
    const agg = aggregate(
      [
        limit(T, 'signups', true),
        limit(T + 1000, 'signups', false),
        limit(T + 2000, 'signups', false),
        limit(T, 'writes', true),
      ],
      undeclared,
    );
    const hourly = agg.rollups.filter((r) => r.pk === 'l#todo#prod#1h');
    expect(hourly.map((r) => [r.sk, r.add, r.set])).toEqual([
      ['2026-11-14T10:00:00.000Z#signups', { allowed: 1, denied: 2 }, { name: 'signups' }],
      ['2026-11-14T10:00:00.000Z#writes', { allowed: 1 }, { name: 'writes' }],
    ]);
    expect(agg.rollups.filter((r) => r.pk === 'l#todo#prod#1d')).toHaveLength(2);
    // Minute buckets too, for the explorer and alert rules.
    expect(agg.rollups.filter((r) => r.pk === 'l#todo#prod#1m').map((r) => r.sk)).toEqual([
      '2026-11-14T10:15:00.000Z#signups',
      '2026-11-14T10:15:00.000Z#writes',
    ]);
  });

  it('writes every series by the minute, routes with each status class and cold starts', () => {
    const agg = aggregate(
      [
        req(),
        req({ status: 302, cold: true }),
        req({ status: 503 }),
        { ...base, t: 'job', ts: T, kind: 'queue', name: 'emails', status: 'ok', dur: 20 },
        { ...base, t: 'metric', ts: T, name: 'cart', value: 40, unit: 'usd' },
        { ...base, t: 'metric', ts: T + 1, name: 'cart', value: 90, unit: 'usd' },
        { ...base, t: 'metric', ts: T + 2, name: 'cart', value: 10, unit: 'usd' },
      ],
      undeclared,
    );
    const minute = (prefix: string) => agg.rollups.find((r) => r.pk === `${prefix}#todo#prod#1m`);
    expect(minute('r')).toMatchObject({
      sk: '2026-11-14T10:15:00.000Z#GET /api/todos',
      add: { req: 3, s2xx: 1, s3xx: 1, s5xx: 1, cold: 1 },
      set: { method: 'GET', route: '/api/todos' },
    });
    // A minute row lives as long as the whole stage's.
    expect(minute('r')!.ttl).toBe(minute('m')!.ttl);
    expect(minute('j')).toMatchObject({ sk: '2026-11-14T10:15:00.000Z#queue:emails', add: { ok: 1 } });
    // Custom metrics keep their largest value too, at every resolution.
    expect(agg.rollups.filter((r) => r.pk.startsWith('c#')).map((r) => [r.pk, r.add, r.max])).toEqual([
      ['c#todo#prod#1m', { count: 3, sum: 140 }, { max: 90 }],
      ['c#todo#prod#1h', { count: 3, sum: 140 }, { max: 90 }],
      ['c#todo#prod#1d', { count: 3, sum: 140 }, { max: 90 }],
    ]);
  });

  it('adds up what called what by the hour: every caller’s pairs in the stage’s one row', () => {
    const job: TelemetryEvent = {
      ...base,
      t: 'job',
      ts: T,
      kind: 'queue',
      name: 'refresh',
      status: 'ok',
      dur: 90,
      uses: [
        { op: 'db.transact', name: 'items,sources', n: 1, ms: 9 },
        { op: 'fetch', name: 'GET api.example.com', n: 3, ms: 60, err: 2, st: { 429: 1, 503: 1 } },
        { op: 'fetch', name: 'POST api.example.com', n: 1, ms: 20, err: 1, st: { 503: 1 } },
        { op: 'email.send', n: 1, ms: 30 },
        { op: 'flags.evaluate', name: 'digest', n: 2, ms: 0 },
        // An app's own span, which is a call to nothing.
        { op: 'parse', name: 'feed', n: 4, ms: 4 },
      ],
    };
    const agg = aggregate(
      [
        req({ uses: [{ op: 'db.query', name: 'items', n: 2, ms: 8 }] }),
        req({
          ts: T + 1000,
          uses: [
            { op: 'db.query', name: 'items', n: 1, ms: 5 },
            { op: 'db.put', name: 'items', n: 1, ms: 4, err: 1 },
            { op: 'flags.evaluate', name: 'digest', n: 1, ms: 0 },
          ],
        }),
        job,
        // The next hour's, and a line of an SDK that tallies nothing.
        { ...job, ts: T + 3_600_000 },
        req(),
      ],
      undeclared,
    );
    const rows = agg.rollups.filter((r) => r.pk.startsWith('x#'));
    expect(rows.map((r) => [r.pk, r.sk])).toEqual([
      ['x#todo#prod', '2026-11-14T10:00:00.000Z'],
      ['x#todo#prod', '2026-11-14T11:00:00.000Z'],
    ]);
    expect(rows[0]!.ttl).toBe(Date.parse('2026-11-14T10:00:00Z') / 1000 + 35 * 86_400);
    expect(rows[0]!.set).toEqual({});
    // And by the minute, kept for a few days.
    const minutes = agg.rollups.filter((r) => r.pk === 'xm#todo#prod');
    expect(minutes.map((r) => r.sk)).toEqual(
      [T, T + 3_600_000].map((t) => telemetryKeys.time(bucketStart(t, '1m'))),
    );
    expect(minutes[0]!.add).toEqual(rows[0]!.add);
    expect(minutes[0]!.ttl).toBe(bucketStart(T, '1m') / 1000 + 3 * 86_400);
    // As `GET …/uses` reads it back.
    expect(usesOfRows([rows[0]!.add])).toEqual([
      {
        from: 'queue:refresh',
        to: 'host:api.example.com',
        mode: 'call',
        calls: 4,
        errors: 3,
        ms: 80,
        status: { 429: 1, 503: 2 },
      },
      { from: 'route:GET /api/todos', to: 'collection:items', mode: 'read', calls: 3, errors: 0, ms: 13 },
      { from: 'queue:refresh', to: 'email', mode: 'send', calls: 1, errors: 0, ms: 30 },
      { from: 'queue:refresh', to: 'collection:items', mode: 'write', calls: 1, errors: 0, ms: 9 },
      { from: 'queue:refresh', to: 'collection:sources', mode: 'write', calls: 1, errors: 0, ms: 9 },
      { from: 'route:GET /api/todos', to: 'collection:items', mode: 'write', calls: 1, errors: 1, ms: 4 },
    ]);
    expect(flagUsesOfRows([rows[0]!.add])).toEqual([
      { flag: 'digest', from: 'queue:refresh', n: 2 },
      { flag: 'digest', from: 'route:GET /api/todos', n: 1 },
    ]);
  });

  it('keeps a caller’s most called hosts apart, and the rest as one', () => {
    const host = (i: number): CallTally => ({ op: 'fetch', name: `GET h${i}.example.com`, n: 1, ms: 1 });
    const hosts = MAX_HOSTS_PER_CALLER + 5;
    const { rollups } = aggregate(
      [
        ...Array.from({ length: hosts }, (_, i) => req({ uses: [host(i)] })),
        // Called again, so among those kept however late they come.
        req({ uses: [host(hosts - 1), host(hosts - 2), { op: 'fetch', name: OTHER_HOSTS, n: 7, ms: 7 }] }),
      ],
      undeclared,
    );
    const uses = usesOfRows(rollups.filter((r) => r.pk.startsWith('x#')).map((r) => r.add));
    expect(uses).toHaveLength(MAX_HOSTS_PER_CALLER + 1);
    expect(uses[0]).toMatchObject({ to: 'host:*', calls: 5 + 7, ms: 5 + 7 });
    expect(uses.slice(1, 3).map((u) => [u.to, u.calls])).toEqual([
      [`host:h${hosts - 2}.example.com`, 2],
      [`host:h${hosts - 1}.example.com`, 2],
    ]);
    expect(uses.reduce((n, u) => n + u.calls, 0)).toBe(hosts + 2 + 7);
  });

  it('adds more pairs than one update takes in several, and leaves out the least called past the most', () => {
    const lines = Array.from({ length: MAX_PAIRS + 50 }, (_, i) =>
      req({
        route: `/${String(i).padStart(4, '0')}`,
        uses: [{ op: 'db.get', name: 'items', n: i < 50 ? 1 : 2, ms: 3 }],
      }),
    );
    const updates = (events: TelemetryEvent[]) =>
      aggregate(events, undeclared).rollups.filter((r) => r.pk.startsWith('x#'));
    const parts = updates(lines);
    expect(parts.map((p) => p.part)).toEqual([undefined, 1, 2, 3]);
    expect(new Set(parts.map((p) => `${p.pk} ${p.sk}`)).size).toBe(1);
    for (const p of parts) {
      expect(Object.keys(p.add).length).toBeLessThanOrEqual(MAX_ADDS);
      // DynamoDB takes an expression of 4 KB.
      expect(rollupUpdateInput(p).UpdateExpression.length).toBeLessThan(4096);
    }
    const uses = usesOfRows(parts.map((p) => p.add));
    expect(uses).toHaveLength(MAX_PAIRS);
    expect(uses.every((u) => u.calls === 2 && u.ms === 3)).toBe(true);
    // The same updates from the same lines: what lets a batch's retry go on where it stopped.
    expect(updates(lines)).toEqual(parts);
  });

  it('keeps the most evaluated flags of a batch, which take no pair’s place', () => {
    const flag = (name: string, n: number) => ({ op: 'flags.evaluate', name, n, ms: 0 });
    const lines = Array.from({ length: MAX_PAIRS }, (_, i) =>
      req({ route: `/${i}`, uses: [{ op: 'db.get', name: 'items', n: 1, ms: 0 }, flag('layout', 1)] }),
    );
    const { rollups } = aggregate([...lines, req({ uses: [flag('beta', 5)] })], undeclared);
    const rows = rollups.filter((r) => r.pk.startsWith('x#')).map((r) => r.add);
    expect(usesOfRows(rows)).toHaveLength(MAX_PAIRS);
    const flags = flagUsesOfRows(rows);
    expect(flags).toHaveLength(MAX_FLAG_USES);
    expect(flags[0]).toEqual({ flag: 'beta', from: 'route:GET /api/todos', n: 5 });
  });

  it('keeps the latest definition of each collection from each deployment a batch holds', () => {
    const coll = (
      ts: number,
      name: string,
      over: Partial<CollectionDefinition> = {},
      rev = 'd2',
    ): TelemetryEvent => ({
      ...base,
      rev,
      t: 'coll',
      ts,
      def: { name, partition: ['owner'], sort: [], indexes: [], ...over },
    });
    const agg = aggregate(
      [
        coll(T + 5, 'items', { sort: ['id'] }),
        coll(T + 1, 'items'),
        // A process of the deployment before: which counts is for the row to say.
        coll(T + 6, 'items', {}, 'd1'),
        coll(T + 2, 'sources'),
        // Neither can be a row's key.
        coll(T + 2, ''),
        coll(T + 2, 'x'.repeat(2_000)),
      ],
      undeclared,
    );
    expect(agg.rollups).toEqual([]);
    expect(agg.definitions).toEqual([
      {
        pk: 'coll#todo#prod',
        sk: 'items',
        app: 'todo',
        stage: 'prod',
        def: JSON.stringify({ name: 'items', partition: ['owner'], sort: ['id'], indexes: [] }),
        rev: 'd2',
        at: T + 5,
        ttl: Math.floor(T / 1000) + 400 * 86_400,
      },
      expect.objectContaining({ sk: 'items', rev: 'd1', at: T + 6 }),
      expect.objectContaining({ sk: 'sources', rev: 'd2' }),
    ]);
  });

  it('groups errors by fingerprint and keeps the latest sample', () => {
    const err = (ts: number, message: string): TelemetryEvent => ({
      ...base,
      t: 'err',
      ts,
      source: 'http',
      name: 'TypeError',
      message,
      fingerprint: 'abc',
      trace: `t${ts}`,
    });
    const agg = aggregate([err(T + 5, 'second'), err(T, 'first')], undeclared);
    expect(agg.errors).toHaveLength(1);
    expect(agg.errors[0]).toMatchObject({
      pk: 'e#todo#prod',
      sk: 'abc',
      count: 2,
      firstSeen: new Date(T).toISOString(),
      lastSeen: new Date(T + 5).toISOString(),
      message: 'second',
      sample: { trace: `t${T + 5}` },
    });
  });

  it('builds ADD/SET update expressions', () => {
    const input = rollupUpdateInput({
      pk: 'p',
      sk: 's',
      add: { req: 2 },
      set: { route: '/x' },
      ttl: 9,
    });
    expect(input.UpdateExpression).toBe('SET #ttl = :ttl, #s0 = :s0 ADD #a0 :a0');
    expect(input.ExpressionAttributeNames).toEqual({ '#ttl': 'ttl', '#a0': 'req', '#s0': 'route' });
    expect(input.ExpressionAttributeValues).toEqual({ ':ttl': 9, ':a0': 2, ':s0': '/x' });
    expect(input).not.toHaveProperty('ReturnValues');
  });

  it('keeps a maximum: set when the row has none, raised after when the batch beat it', () => {
    const u = { pk: 'p', sk: 's', add: { count: 1, sum: 7 }, set: {}, max: { max: 7 }, ttl: 9 };
    const input = rollupUpdateInput(u);
    expect(input.UpdateExpression).toBe(
      'SET #ttl = :ttl, #x0 = if_not_exists(#x0, :x0) ADD #a0 :a0, #a1 :a1',
    );
    expect(input.ExpressionAttributeNames).toMatchObject({ '#x0': 'max' });
    expect(input.ReturnValues).toBe('ALL_NEW');
    // The row came back with its own (the batch's, or a larger one): nothing more to write.
    expect(maxFollowUps(u, { max: 7 })).toEqual([]);
    expect(maxFollowUps(u, { max: 12 })).toEqual([]);
    expect(maxFollowUps(u, { max: 3 })).toEqual([
      {
        Key: { pk: 'p', sk: 's' },
        UpdateExpression: 'SET #m = :m',
        ConditionExpression: '#m < :m',
        ExpressionAttributeNames: { '#m': 'max' },
        ExpressionAttributeValues: { ':m': 7 },
      },
    ]);
  });
});

describe('aggregateEdge', () => {
  /** An access log record as CloudFront delivers it: every value a string, `-` for none. */
  const hit = (over: Record<string, string> = {}) =>
    JSON.stringify({
      'timestamp(ms)': String(T),
      'x-host-header': 'todo.example.com',
      'cs-method': 'GET',
      'cs-uri-stem': '/',
      'sc-status': '200',
      'sc-content-type': 'text/html',
      ...over,
    });

  const served = (app: string, stage: string) => app === 'todo' && (stage === 'prod' || stage === 'pr-3');

  it('counts each stage host’s requests by status class, and its page views', () => {
    const agg = aggregateEdge(
      [
        hit(),
        hit({ 'cs-uri-stem': '/assets/index-1a2b.js', 'sc-content-type': 'text/javascript' }),
        // A page the browser had cached: its 304 carries no content type.
        hit({ 'cs-uri-stem': '/docs', 'sc-status': '304', 'sc-content-type': '-' }),
        hit({ 'x-host-header': 'todo--pr-3.example.com', 'cs-uri-stem': '/nope', 'sc-status': '404' }),
      ],
      { domain: 'example.com' },
      served,
    );
    expect(agg.events).toBe(4);
    expect(agg.errors).toEqual([]);
    const minute = agg.rollups.find((r) => r.pk === 'v#todo#prod#1m');
    expect(minute).toMatchObject({ sk: '2026-11-14T10:15:00.000Z' });
    expect(minute!.add).toEqual({ req: 3, s2xx: 2, s3xx: 1, pages: 2 });
    expect(agg.rollups.find((r) => r.pk === 'v#todo#pr-3#1d')!.add).toEqual({ req: 1, s4xx: 1 });
    // Every resolution of each stage; a day's row is kept 400 days.
    expect(agg.rollups.map((r) => r.pk).toSorted()).toEqual([
      'v#todo#pr-3#1d',
      'v#todo#pr-3#1h',
      'v#todo#pr-3#1m',
      'v#todo#prod#1d',
      'v#todo#prod#1h',
      'v#todo#prod#1m',
    ]);
    const daily = agg.rollups.find((r) => r.pk === 'v#todo#prod#1d')!;
    expect(daily.ttl).toBe(Date.parse('2026-11-14T00:00:00Z') / 1000 + 400 * 86400);
  });

  it('counts what the edge’s cache answered, and each public store’s files read', () => {
    const file = (store: string, over: Record<string, string> = {}) =>
      hit({ 'cs-uri-stem': `/__platform/storage/${store}/a/1.png`, 'sc-content-type': 'image/png', ...over });
    const agg = aggregateEdge(
      [
        // Logs from before the field was delivered.
        hit(),
        hit({ 'x-edge-result-type': 'Miss' }),
        hit({ 'x-edge-result-type': 'Hit' }),
        file('covers', { 'x-edge-result-type': 'Miss' }),
        file('covers', { 'x-edge-result-type': 'RefreshHit' }),
        file('covers', { 'x-edge-result-type': 'Hit', 'sc-status': '304', 'sc-content-type': '-' }),
        file('avatars', { 'x-edge-result-type': 'Hit' }),
        // A guessed store and a missing file are requests alone: their names would grow the row.
        file('wp-admin', { 'x-edge-result-type': 'Error', 'sc-status': '404' }),
        file('Not_A_Store', { 'x-edge-result-type': 'Hit' }),
      ],
      { domain: 'example.com' },
      served,
    );
    expect(agg.rollups.map((r) => r.add)).toEqual(
      Array.from({ length: 3 }, () => ({
        req: 9,
        s2xx: 7,
        s3xx: 1,
        s4xx: 1,
        pages: 3,
        hits: 5,
        'store:covers': 3,
        'storehit:covers': 2,
        'store:avatars': 1,
        'storehit:avatars': 1,
      })),
    );
  });

  it('leaves out health checks, hosts of no stage the platform serves, and what isn’t a record', () => {
    const agg = aggregateEdge(
      [
        hit({ 'cs-uri-stem': '/__platform/health', 'sc-content-type': 'application/json' }),
        hit({ 'x-host-header': 'edge.platform.example.com' }),
        hit({ 'x-host-header': 'todo.example.org' }),
        hit({ 'sc-status': '-' }),
        // A name nothing serves: the router answers 404, and it isn't anyone's traffic.
        hit({ 'x-host-header': 'nothing-here.example.com', 'sc-status': '404' }),
        hit({ 'x-host-header': 'todo--pr-9.example.com' }),
        '{"message":"not a record"}',
        'not json',
      ],
      { domain: 'example.com' },
      served,
    );
    expect(agg).toEqual({ rollups: [], errors: [], definitions: [], days: [], events: 0 });
    expect(parseEdgeMessage('[]')).toBeNull();
    expect(parseEdgeMessage(hit())).toMatchObject({ 'x-host-header': 'todo.example.com' });
  });

  it('counts a host from platform.config.ts `hosts` for the stage it serves or redirects to', () => {
    const agg = aggregateEdge(
      [
        hit({ 'x-host-header': 'www.example.com' }),
        hit({ 'x-host-header': 'example.com', 'sc-status': '301', 'sc-content-type': '-' }),
        hit({ 'x-host-header': 'old.example.com', 'sc-status': '301', 'sc-content-type': '-' }),
      ],
      {
        domain: 'example.com',
        hosts: {
          'www.example.com': { app: 'todo' },
          'example.com': { redirect: 'www.example.com' },
          'old.example.com': { redirect: 'todo.example.com' },
        },
      },
      served,
    );
    expect(agg.events).toBe(3);
    expect(agg.rollups.find((r) => r.pk === 'v#todo#prod#1m')!.add).toEqual({
      req: 3,
      s2xx: 1,
      s3xx: 2,
      pages: 1,
    });
  });
});

describe('query mapping', () => {
  it('parses ranges and picks resolutions', () => {
    expect(parseRange({ range: '1h' }, T)).toEqual({ from: T - 3_600_000, to: T, res: '1m' });
    expect(parseRange({ range: '7d' }, T).res).toBe('1h');
    expect(parseRange({ range: '90d' }, T).res).toBe('1d');
    expect(parseRange({ from: '2026-11-01T00:00:00Z', to: String(T), res: '1h' }, T).from).toBe(
      Date.parse('2026-11-01T00:00:00Z'),
    );
  });

  it('zero-fills metric points and computes percentiles', () => {
    const range = {
      from: Date.parse('2026-11-14T10:00:00Z'),
      to: Date.parse('2026-11-14T10:03:00Z'),
      res: '1m' as const,
    };
    const points = toMetricsPoints(
      decodeRows(StageRow, [{ sk: '2026-11-14T10:01:00.000Z', req: 4, s2xx: 3, s5xx: 1, l3: 3, l7: 1 }]),
      range,
    );
    // 10:00, 10:01 and 10:02: the range's end is exclusive, so no bucket starts at 10:03.
    expect(points.map((p) => p.ts.slice(11, 16))).toEqual(['10:00', '10:01', '10:02']);
    expect(points[0]).toMatchObject({ req: 0, p50: null });
    // Percentiles land inside their bucket: p50 two thirds into 25–50ms, p99 near the top of 500ms–1s.
    expect(points[1]).toMatchObject({ req: 4, s2xx: 3, s5xx: 1, p50: 42, p99: 980 });
  });

  it('sums route and job stats across buckets', () => {
    const routes = toRouteStats(
      decodeRows(RouteRow, [
        { sk: 'a#GET /x', method: 'GET', route: '/x', req: 2, l2: 2 },
        { sk: 'b#GET /x', method: 'GET', route: '/x', req: 3, s5xx: 1, l2: 3 },
        { sk: 'b#POST /y', method: 'POST', route: '/y', req: 1, l5: 1 },
      ]),
    );
    expect(routes[0]).toMatchObject({ route: '/x', req: 5, s5xx: 1, p95: 24 });
    expect(routes).toHaveLength(2);
    const jobs = toJobStats(
      decodeRows(JobRow, [{ sk: 'a#cron:nightly', kind: 'cron', name: 'nightly', ok: 1, lastRun: T }]),
      [
        { kind: 'cron', name: 'nightly' },
        { kind: 'queue', name: 'emails' },
      ],
    );
    expect(jobs).toEqual([
      { kind: 'cron', name: 'nightly', ok: 1, error: 0, p95: null, lastRun: new Date(T).toISOString() },
      { kind: 'queue', name: 'emails', ok: 0, error: 0, p95: null },
    ]);
    // One run's p95 is how long it took, as its chart's bucket says; rows without `dur` interpolate.
    const timed = toJobStats(
      decodeRows(JobRow, [{ sk: 'a#cron:digest', kind: 'cron', name: 'digest', ok: 1, l7: 1, dur: 520 }]),
    );
    expect(timed[0]?.p95).toBe(520);
    const untimed = toJobStats(
      decodeRows(JobRow, [{ sk: 'a#cron:digest', kind: 'cron', name: 'digest', ok: 1, l7: 1 }]),
    );
    expect(untimed[0]?.p95).toBe(975);
  });

  it('sums custom metrics per name, zero-filled, with their latest unit', () => {
    const range = {
      from: Date.parse('2026-11-14T08:00:00Z'),
      to: Date.parse('2026-11-14T09:30:00Z'),
      res: '1h' as const,
    };
    const metrics = toCustomMetricStats(
      decodeRows(MetricRow, [
        { sk: '2026-11-14T08:00:00.000Z#signups', name: 'signups', unit: 'count', count: 3, sum: 3 },
        { sk: '2026-11-14T09:00:00.000Z#cart.total', name: 'cart.total', unit: 'usd', count: 2, sum: 85 },
        { sk: '2026-11-14T08:00:00.000Z#cart.total', name: 'cart.total', count: 1, sum: 10 },
      ]),
      range,
    );
    expect(metrics).toEqual([
      {
        name: 'cart.total',
        unit: 'usd',
        count: 3,
        sum: 95,
        points: [
          { ts: '2026-11-14T08:00:00.000Z', count: 1, sum: 10 },
          { ts: '2026-11-14T09:00:00.000Z', count: 2, sum: 85 },
        ],
      },
      {
        name: 'signups',
        unit: 'count',
        count: 3,
        sum: 3,
        points: [
          { ts: '2026-11-14T08:00:00.000Z', count: 3, sum: 3 },
          { ts: '2026-11-14T09:00:00.000Z', count: 0, sum: 0 },
        ],
      },
    ]);
  });

  it('zero-fills each limit and puts the most denied first', () => {
    const range = {
      from: Date.parse('2026-11-14T08:00:00Z'),
      to: Date.parse('2026-11-14T10:30:00Z'),
      res: '1h' as const,
    };
    const limits = toLimitStats(
      decodeRows(LimitRow, [
        { sk: '2026-11-14T08:00:00.000Z#writes', name: 'writes', allowed: 40 },
        { sk: '2026-11-14T10:00:00.000Z#writes', name: 'writes', allowed: 2, denied: 1 },
        { sk: '2026-11-14T09:00:00.000Z#signups', name: 'signups', allowed: 3, denied: 9 },
      ]),
      range,
    );
    expect(limits.map((l) => [l.name, l.allowed, l.denied])).toEqual([
      ['signups', 3, 9],
      ['writes', 42, 1],
    ]);
    expect(limits[1]!.points).toEqual([
      { ts: '2026-11-14T08:00:00.000Z', allowed: 40, denied: 0 },
      { ts: '2026-11-14T09:00:00.000Z', allowed: 0, denied: 0 },
      { ts: '2026-11-14T10:00:00.000Z', allowed: 2, denied: 1 },
    ]);
  });
  it('leaves out job rows of long-running services, stored before they were removed', () => {
    const items = [
      { sk: 'a#service:ais', kind: 'service', name: 'ais', starts: 2 },
      { sk: 'a#service:ais/poll', kind: 'service', name: 'ais/poll', ok: 3, l1: 3, lastRun: T },
      { sk: 'b#service:ais', kind: 'service', name: 'ais', starts: 1, ok: 1, error: 2, l9: 3 },
      { sk: 'b#queue:emails', kind: 'queue', name: 'emails', ok: 1 },
    ];
    expect(toJobStats(decodeRows(JobRow, items)).map((j) => [`${j.kind}:${j.name}`, j.ok, j.error])).toEqual([
      ['queue:emails', 1, 0],
    ]);
  });

  it('summarizes last-hour health', () => {
    const range = { from: T - 120_000, to: T, res: '1m' as const };
    const items = [{ sk: new Date(T - 60_000 - (T % 60_000)).toISOString(), req: 10, s5xx: 1, l4: 10 }];
    const h = summarizeHealth(
      toMetricsPoints(decodeRows(StageRow, items), range),
      decodeRows(StageRow, items),
      true,
    );
    expect(h).toMatchObject({ up: true, errorRate: 0.1, p95: 98 });
    expect(h.reqPerMin).toBeGreaterThan(0);
  });

  it('reads uptime rows from traffic and checks, and older rows as checks', () => {
    const ts = '2026-11-16T12:00:20.000Z';
    expect(
      toUptimePoint(
        decodeRows(UptimeRow, [{ sk: ts, source: 'traffic', ok: false, req: 40, s5xx: 31, ttl: 1 }])[0]!,
      ),
    ).toEqual({
      ts,
      ok: false,
      source: 'traffic',
      req: 40,
      s5xx: 31,
    });
    expect(
      toUptimePoint(decodeRows(UptimeRow, [{ sk: ts, source: 'check', ok: true, status: 200, ms: 41 }])[0]!),
    ).toEqual({
      ts,
      ok: true,
      source: 'check',
      status: 200,
      ms: 41,
    });
    expect(toUptimePoint(decodeRows(UptimeRow, [{ sk: ts, ok: false, status: 0, ms: 10_000 }])[0]!)).toEqual({
      ts,
      ok: false,
      source: 'check',
      status: 0,
      ms: 10_000,
    });
  });
});

describe('telemetry processor', () => {
  effect.effect('raises a custom metric’s max a batch beat, and lets a larger concurrent one stand', () => {
    const updates: Array<Record<string, unknown>> = [];
    const ddb = {
      send: async (command: { input: Record<string, unknown> }) => {
        updates.push(command.input);
        if (command.input.ConditionExpression) {
          // The daily row was raised past this batch's meanwhile.
          if ((command.input.Key as { pk: string }).pk.endsWith('#1d'))
            throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
          return {};
        }
        // Rows already hold a max of 50, but the minute row is new (it gets the batch's).
        const pk = (command.input.Key as { pk: string }).pk;
        return { Attributes: { max: pk.endsWith('#1m') ? 90 : 50 } };
      },
    } as unknown as DynamoDBDocumentClient;
    const layer = TelemetryWriter.layer.pipe(
      Layer.provide([Layer.fresh(TelemetryTable.layer), Layer.fresh(AlertsTopic.layer)]),
      Layer.provide([awsLayer({ ddb: () => ddb }), settingsLayer(), memoryState(), Layer.mock(GitHub, {})]),
    );
    return Effect.gen(function* () {
      const { rollups } = aggregate([{ ...base, t: 'metric', ts: T, name: 'cart', value: 90 }], undeclared);
      yield* TelemetryWriter.use((w) => Effect.forEach(rollups, (u) => w.rollup(u), { discard: true }));
      const raised = updates.filter((u) => u.ConditionExpression === '#m < :m');
      assert.deepStrictEqual(
        raised.map((u) => (u.Key as { pk: string }).pk),
        ['c#todo#prod#1h', 'c#todo#prod#1d'],
      );
    }).pipe(Effect.provide(layer));
  });

  /** The writer over tables in memory. */
  const inMemory = (db = memoryDynamo(), wrap?: (send: FakeSend) => FakeSend) => ({
    db,
    rows: () => db.items(runtime.telemetryTable),
    layer: TelemetryWriter.layer.pipe(
      Layer.provide([
        memoryState({}, db, wrap),
        settingsLayer(),
        Layer.mock(AlertsTopic, {}),
        Layer.mock(GitHub, {}),
      ]),
    ),
  });

  effect.effect('keeps the live deployment’s definition, and the newest other’s beside it', () => {
    const { db, rows, layer } = inMemory();
    const live = (currentDeployment: string) =>
      seedState(db, { stages: [prodStage({ app: 'todo', currentDeployment })] });
    const define = (at: number, def: string, rev: string) =>
      TelemetryWriter.use((w) =>
        w.definition({
          pk: telemetryKeys.collections('todo', 'prod'),
          sk: 'items',
          app: 'todo',
          stage: 'prod',
          def,
          rev,
          at,
          ttl: Math.floor(at / 1000) + 9,
        }),
      );
    const row = () => rows()[0] as unknown as { v: number; said: ReadonlyArray<Report>; ttl: number };
    const said = () => row().said.map((r) => [r.rev, r.def, r.at]);
    const DAY = 86_400_000;
    return Effect.gen(function* () {
      live('d1');
      yield* define(T, '{"v":1}', 'd1');
      // Every process start reports it: only a changed one is written.
      yield* define(T + 1000, '{"v":1}', 'd1');
      assert.deepStrictEqual(said(), [['d1', '{"v":1}', T]]);
      // One about to go live reports before it does, which takes nothing from the one that is.
      yield* define(T + 2000, '{"v":2}', 'd2');
      assert.deepStrictEqual(
        said().map(([rev]) => rev),
        ['d1', 'd2'],
      );
      live('d2');
      // A process of the one before, started since.
      yield* define(T + 3000, '{"v":0}', 'd1');
      assert.deepStrictEqual(said(), [
        ['d2', '{"v":2}', T + 2000],
        ['d1', '{"v":0}', T + 3000],
      ]);
      // The next one stands beside the live one; what an older one says after that isn't kept.
      yield* define(T + 4000, '{"v":3}', 'd3');
      const { v } = row();
      yield* define(T + 5000, '{"v":1}', 'd1');
      assert.deepStrictEqual(
        said().map(([rev]) => rev),
        ['d2', 'd3'],
      );
      assert.strictEqual(row().v, v);
      // A line that comes late, and one a day on: the row outlives its TTL for as long as the app runs.
      yield* define(T + 1500, '{"v":9}', 'd2');
      yield* define(T + 2000 + DAY, '{"v":2}', 'd2');
      assert.deepStrictEqual(said()[0], ['d2', '{"v":2}', T + 2000 + DAY]);
      assert.strictEqual(row().ttl, Math.floor((T + 2000 + DAY) / 1000) + 9);
      assert.lengthOf(rows(), 1);
    }).pipe(Effect.provide(layer));
  });

  effect.effect('keeps both of two deployments’ definitions written at once', () => {
    const db = memoryDynamo();
    let raced = false;
    const { layer } = inMemory(db, (send) => (command, options) => {
      if (command.constructor.name === 'PutCommand' && !raced) {
        raced = true;
        // Another batch's write, between this one's read and its own.
        db.put(
          runtime.telemetryTable,
          reportedRow({ pk: 'coll#todo#prod', sk: 'items' }, { rev: 'd2', at: T, def: '2' }, 9),
        );
      }
      return send(command, options);
    });
    return Effect.gen(function* () {
      yield* TelemetryWriter.use((w) =>
        w.definition({
          pk: 'coll#todo#prod',
          sk: 'items',
          app: 'todo',
          stage: 'prod',
          def: '1',
          rev: 'd1',
          at: T,
          ttl: 9,
        }),
      );
      const [row] = db.items(runtime.telemetryTable) as unknown as Array<{ said: ReadonlyArray<Report> }>;
      assert.deepStrictEqual(
        row?.said.map((r) => r.rev),
        ['d2', 'd1'],
      );
    }).pipe(Effect.provide(layer));
  });

  effect.effect('lets a batch go on when a row it adds to is full', () => {
    const full = async () => {
      throw Object.assign(new Error('Item size to update has exceeded the maximum allowed size'), {
        name: 'ValidationException',
      });
    };
    const layer = TelemetryWriter.layer.pipe(
      Layer.provide([Layer.fresh(TelemetryTable.layer), Layer.mock(AlertsTopic, {})]),
      Layer.provide([
        awsLayer({ ddb: () => ({ send: full }) }),
        settingsLayer(),
        memoryState(),
        Layer.mock(GitHub, {}),
      ]),
    );
    const update = { pk: 'x#todo#prod', sk: 'h', add: { 'n|a|read|b': 1 }, set: {}, ttl: 1 };
    // It fails for good, so failing would dead-letter every stage's lines with it.
    return TelemetryWriter.use((w) => w.rollup(update)).pipe(Effect.provide(layer));
  });

  const err = (fingerprint: string, stage = 'prod'): TelemetryEvent => ({
    ...base,
    stage,
    t: 'err',
    ts: T,
    source: 'http',
    name: 'TypeError',
    message: `boom ${fingerprint}`,
    fingerprint,
  });

  effect.effect('adds to groups, answers the new and regressed ones, and alerts on them', () => {
    const updates: Array<Record<string, unknown>> = [];
    const published: string[] = [];
    const issues: string[] = [];
    // fp-new has never been seen, fp-back was resolved, fp-known is open.
    const before: Record<string, Record<string, unknown> | undefined> = {
      'fp-back': { status: 'resolved' },
      'fp-known': { status: 'open' },
    };
    const ddb = {
      send: async (command: { input: Record<string, unknown> }) => {
        updates.push(command.input);
        const sk = (command.input.Key as { sk: string }).sk;
        return command.input.ReturnValues === 'ALL_OLD' ? { Attributes: before[sk] } : {};
      },
    } as unknown as DynamoDBDocumentClient;
    const sns = {
      send: async (command: { input: { Subject: string } }) => void published.push(command.input.Subject),
    } as unknown as SNSClient;
    const layer = TelemetryWriter.layer.pipe(
      Layer.provide([Layer.fresh(TelemetryTable.layer), Layer.fresh(AlertsTopic.layer)]),
      Layer.provide([
        awsLayer({ ddb: () => ddb, sns: () => sns }),
        settingsLayer({
          runtime: Effect.succeed({ ...runtime, alertsTopicArn: 'arn:aws:sns:us-east-1:0:alerts' }),
          githubApp: Effect.succeedSome(githubApp),
        }),
        memoryState({
          apps: [{ name: 'todo', repo: 'eric/todo', owners: ['eric'], createdBy: 'eric', createdAt: 'x' }],
        }),
        Layer.mock(GitHub, {
          openIssue: (_app, repo, issue) =>
            Effect.sync(() => {
              issues.push(`${repo}: ${issue.title}`);
              return Option.some('https://github.com/eric/todo/issues/1');
            }),
        }),
      ]),
    );
    return Effect.gen(function* () {
      const agg = aggregate([req(), err('fp-new'), err('fp-back'), err('fp-known')], undeclared);
      const fresh = yield* TelemetryWriter.use((w) =>
        Effect.filter(agg.errors, (g) =>
          Effect.tap(w.group(g), (isNew) => (isNew ? w.alert(g) : Effect.void)),
        ),
      );
      assert.deepStrictEqual(
        fresh.map((g) => g.sk),
        ['fp-new', 'fp-back'],
      );
      const reopened = updates.filter((u) => u.UpdateExpression === 'SET #status = :open');
      assert.deepStrictEqual(
        reopened.map((u) => (u.Key as { sk: string }).sk),
        ['fp-back'],
      );
      assert.strictEqual(updates.filter((u) => u.TableName === 'platform-telemetry').length, updates.length);
      assert.sameMembers(published, ['[platform] todo/prod: TypeError', '[platform] todo/prod: TypeError']);
      assert.sameMembers(issues, [
        'eric/todo: [error] TypeError: boom fp-new',
        'eric/todo: [error] TypeError: boom fp-back',
      ]);
    }).pipe(Effect.provide(layer));
  });
});
