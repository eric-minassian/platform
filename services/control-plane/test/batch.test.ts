import { gzipSync } from 'node:zlib';
import type { S3Client } from '@aws-sdk/client-s3';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { assert, describe, it } from '@effect/vitest';
import {
  type EdgeLogRecord,
  platformNames,
  type StageStatus,
  type TelemetryEvent,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { Clock, Effect, Exit, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { AwsError } from '../src/aws/error.ts';
import type { StageItem } from '../src/records.ts';
import { TelemetryTable } from '../src/repos/telemetry.ts';
import {
  accumulated,
  accumulator,
  addEdgeLines,
  addLines,
  aggregate,
  MAX_ADDS,
  type RollupUpdate,
} from '../src/telemetry/aggregate.ts';
import {
  batchWrites,
  bufferKey,
  CHUNK,
  HEARTBEAT_MS,
  LEASE_MS,
  MIN_REMAINING_MS,
  payloadBatchId,
  progressAfter,
  remainingWrites,
  TelemetryProcessor,
  writeId,
} from '../src/telemetry/batch.ts';
import { DeclaredAnalytics } from '../src/telemetry/declared.ts';
import { deliveredPayloads, jsonObjects, type LogsPayload } from '../src/telemetry/delivery.ts';
import { BatchLedger, type BatchProgress, NO_PROGRESS } from '../src/telemetry/ledger.ts';
import { TelemetryWriter } from '../src/telemetry/write.ts';
import { awsLayer, memoryState, platform, settingsLayer } from './support.ts';

const T = Date.parse('2026-11-14T10:15:30.000Z');
const BUCKET = platformNames.telemetryBucket('000000000000', 'us-east-1');
const KEY = 'batches/2026/11/14/platform-telemetry-1-2026-11-14-10-16-30-0b2d6b4c';

let lineId = 0;
const line = (event: Record<string, unknown>) => ({
  id: String(++lineId).padStart(56, '0'),
  timestamp: Number(event.ts),
  message: JSON.stringify({ _p: 1, rev: 'd1', ...event }),
});
const req = (app: string, stage: string, over: Record<string, unknown> = {}) =>
  line({
    app,
    stage,
    t: 'req',
    ts: T,
    method: 'GET',
    route: '/api/todos',
    status: 200,
    dur: 42,
    trace: `t${lineId}`,
    ...over,
  });
const job = (app: string, stage: string, name: string) =>
  line({ app, stage, t: 'job', ts: T, kind: 'cron', name, status: 'ok', dur: 7, trace: `j${lineId}` });
const metric = (app: string, stage: string, name: string, value = 1) =>
  line({ app, stage, t: 'metric', ts: T, name, value });
const coll = (app: string, stage: string, name: string) =>
  line({ app, stage, t: 'coll', ts: T, def: { name, partition: ['id'], sort: [], indexes: [] } });
const err = (app: string, stage: string, fingerprint: string) =>
  line({ app, stage, t: 'err', ts: T, source: 'http', name: 'TypeError', message: 'boom', fingerprint });
const view = (app: string, stage: string) =>
  line({
    app,
    stage,
    t: 'view',
    ts: T,
    route: '/',
    path: '/',
    ch: 'direct',
    vis: 'h1',
    n: 1,
    entry: '/',
    sb: 7,
    sid: 's1',
    view: 'v1',
    span: 'v1',
    trace: `v${lineId}`,
  });
const hit = (host: string, over: Partial<EdgeLogRecord> = {}) => ({
  id: String(++lineId).padStart(56, '0'),
  timestamp: T,
  message: JSON.stringify({
    'timestamp(ms)': String(T),
    'x-host-header': host,
    'cs-method': 'GET',
    'cs-uri-stem': '/',
    'sc-status': '200',
    'sc-content-type': 'text/html',
    ...over,
  }),
});

const payload = (
  logGroup: string,
  logEvents: LogsPayload['logEvents'],
  logStream = 'stream',
): LogsPayload => ({
  logGroup,
  logStream,
  logEvents,
});
const web = (app: string, stage: string) => `/platform/apps/${app}/${stage}/web`;
const worker = (app: string, stage: string) => `/platform/apps/${app}/${stage}/worker`;
const browser = (app: string, stage: string) => `/platform/apps/${app}/${stage}/browser`;

/** A payload as CloudWatch Logs sends it. */
const record = (p: LogsPayload | { messageType: string; [k: string]: unknown }) =>
  gzipSync(
    JSON.stringify(
      'logEvents' in p && !('messageType' in p)
        ? {
            messageType: 'DATA_MESSAGE',
            owner: '000000000000',
            subscriptionFilters: ['platform-telemetry'],
            ...p,
          }
        : p,
    ),
  );
/** An object Firehose writes: its records end to end. */
const buffer = (...records: Uint8Array[]) => Buffer.concat(records);

const CONTROL = record({
  messageType: 'CONTROL_MESSAGE',
  owner: 'CloudwatchLogs',
  logGroup: '',
  logStream: '',
  subscriptionFilters: [],
  logEvents: [
    { id: '', timestamp: T, message: 'CWL CONTROL MESSAGE: Checking health of destination Firehose.' },
  ],
});

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

describe('delivered payloads', () => {
  it('finds JSON objects laid end to end, braces and quotes in their strings included', () => {
    const text = '{"a":"}{"}{"b":{"c":"\\"}"}}\n{"d":"é{"} {"e":1}';
    const bytes = Buffer.from(text);
    assert.deepStrictEqual(
      [...jsonObjects(bytes)].map(([s, e]) => JSON.parse(bytes.toString('utf8', s, e)) as unknown),
      [{ a: '}{' }, { b: { c: '"}' } }, { d: 'é{' }, { e: 1 }],
    );
  });

  it('reads every log group’s payloads from a buffer of gzipped records, without control messages', () => {
    const a = payload(web('todo', 'prod'), [req('todo', 'prod')]);
    const b = payload(platformNames.edgeLogGroup, [hit('todo.example.com')]);
    const c = payload(browser('todo', 'prod'), [view('todo', 'prod')], 'other');
    const got = [...deliveredPayloads(buffer(record(a), CONTROL, record(b), record(c)))];
    assert.deepStrictEqual(got, [a, b, c]);
  });

  it('reads one Firehose decompressed too, with newlines between, and skips what isn’t a payload', () => {
    const a = payload(web('todo', 'prod'), [req('todo', 'prod')]);
    const text = [
      JSON.stringify({ messageType: 'DATA_MESSAGE', ...a }),
      '{"messageType":"DATA_MESSAGE","logGroup":}',
      JSON.stringify({ hello: 'world' }),
      JSON.stringify({
        messageType: 'DATA_MESSAGE',
        logGroup: web('todo', 'prod'),
        logStream: 's',
        logEvents: [{ id: 'x' }, a.logEvents[0]],
      }),
    ].join('\n');
    const got = [...deliveredPayloads(Buffer.from(text))];
    assert.deepStrictEqual(got, [a, { ...a, logStream: 's' }]);
  });

  it('throws on a buffer that isn’t whole gzip, before reading any of it', () => {
    const whole = buffer(record(payload(web('todo', 'prod'), [req('todo', 'prod')])));
    assert.throws(() => deliveredPayloads(whole.subarray(0, whole.length - 6)));
  });
});

// ---------------------------------------------------------------------------
// Writes and progress
// ---------------------------------------------------------------------------

describe('batch writes', () => {
  const agg = aggregate(
    [
      req('todo', 'prod'),
      coll('todo', 'prod', 'items'),
      err('todo', 'prod', 'fp1'),
      metric('todo', 'prod', 'cart'),
    ].map((l) => JSON.parse(l.message) as TelemetryEvent),
    () => undefined,
  );
  const writes = batchWrites(agg, T);

  it('makes the rollup rows first, the error groups after and the definitions last, each in key order', () => {
    const kinds = writes.map((w) => w.kind);
    assert.strictEqual(kinds.indexOf('group'), agg.rollups.length);
    assert.deepStrictEqual(kinds.slice(-2), ['group', 'definition']);
    assert.deepStrictEqual(
      writes.map((w) => w.key),
      writes.map((w) => w.key).toSorted(),
    );
  });

  it('names each update of a row that takes several, so a retry makes only those left', () => {
    const uses = Array.from({ length: MAX_ADDS }, (_, i) => ({
      ...(JSON.parse(req('todo', 'prod').message) as Extract<TelemetryEvent, { t: 'req' }>),
      route: `/r${i}`,
      uses: [{ op: 'db.get', name: 'items', n: 1, ms: 1 }],
    }));
    const calls = batchWrites(
      aggregate(uses, () => undefined),
      T,
    ).filter((w) => w.key.includes('x#todo#prod'));
    assert.lengthOf(calls, 2);
    const p = progressAfter(calls, NO_PROGRESS, calls, [calls[1]!]);
    assert.deepStrictEqual(remainingWrites(calls, p), [calls[0]!]);
  });

  it('marks a day it adds calls to once the day is over, after they are in', () => {
    const uses = [
      {
        ...(JSON.parse(req('todo', 'prod').message) as Extract<TelemetryEvent, { t: 'req' }>),
        uses: [{ op: 'db.get', name: 'items', n: 1, ms: 1 }],
      },
    ];
    const calls = aggregate(uses, () => undefined);
    const midnight = Date.parse('2026-11-15T00:00:00.000Z');
    assert.notInclude(
      batchWrites(calls, midnight - 1).map((w) => w.kind),
      'late',
    );
    const last = batchWrites(calls, midnight).at(-1);
    assert.deepStrictEqual(last?.kind === 'late' && [last.day.pk, last.day.sk], [
      'xd#todo#prod',
      '2026-11-14T00:00:00.000Z',
    ]);
    // A batch without calls has no day to mark.
    assert.notInclude(
      batchWrites(agg, midnight).map((w) => w.kind),
      'late',
    );
  });

  it('goes on after the writes earlier runs made, whole chunks by key and the rest by name', () => {
    const [a, b, c, d] = [writes.slice(0, 3), writes[3]!, writes[4]!, writes.slice(5)];
    // The first chunk all in: `after` passes it.
    let p: BatchProgress = progressAfter(writes, NO_PROGRESS, a, a);
    assert.deepStrictEqual(p, { after: a[2]!.key, applied: [] });
    assert.deepStrictEqual(remainingWrites(writes, p), writes.slice(3));
    // The next one partly: those in are named.
    p = progressAfter(writes, p, [b, c, ...d], [c]);
    assert.deepStrictEqual(p, { after: a[2]!.key, applied: [writeId(c.key)] });
    assert.deepStrictEqual(remainingWrites(writes, p), [b, ...d]);
    // Then whole: `after` passes the named one, which is dropped.
    p = progressAfter(writes, p, [b, ...d], [b, ...d]);
    assert.deepStrictEqual(p, { after: writes.at(-1)!.key, applied: [] });
    assert.deepStrictEqual(remainingWrites(writes, p), []);
  });

  it('takes buffers of the bucket’s prefix only, from keys as EventBridge spells them', () => {
    assert.strictEqual(bufferKey(KEY), KEY);
    assert.strictEqual(bufferKey('batches/2026/11/14/a%3Ab+c'), 'batches/2026/11/14/a:b c');
    assert.strictEqual(bufferKey('failed/processing-failed/x'), undefined);
    assert.strictEqual(bufferKey('batches/../secrets'), undefined);
    assert.strictEqual(bufferKey('batches/%E0%A4%A'), undefined);
  });

  it('names a payload delivered straight by its stream and events', () => {
    const p = payload(web('todo', 'prod'), [req('todo', 'prod'), req('todo', 'prod')]);
    assert.strictEqual(payloadBatchId(p), payloadBatchId({ ...p }));
    assert.notStrictEqual(payloadBatchId(p), payloadBatchId({ ...p, logEvents: p.logEvents.slice(0, 1) }));
    assert.match(payloadBatchId(p), /^cwl\//);
  });
});

// ---------------------------------------------------------------------------
// The processor
// ---------------------------------------------------------------------------

/** The telemetry table as the processor's writes leave it: counters per row, groups' counts. */
interface Table {
  readonly rows: Map<string, Record<string, number>>;
  readonly groups: Map<string, number>;
  readonly definitions: string[];
  readonly alerts: string[];
  readonly traces: Set<string>;
  /** The days marked as having lines that came in late. */
  readonly late: string[];
  /** Writes made: rows, groups and definitions. */
  writes: number;
}

const stage = (app: string, name: string, status: StageStatus = 'active'): StageItem => ({
  app,
  stage: name,
  host: `${app}.example.com`,
  url: `https://${app}.example.com`,
  status,
  preview: name !== 'prod',
  createdAt: 'x',
  updatedAt: 'x',
});

/**
 * The processor on an in-memory table and ledger. `fail(key)` says whether a write of that row or
 * group (`pk sk`) fails this time; `objects` are the bucket's.
 */
const processor = (o: {
  readonly objects?: Record<string, Uint8Array>;
  readonly fail?: (row: string) => boolean;
  readonly ledger?: Map<string, LedgerRow>;
  /** How long each rollup write takes (on the test clock). */
  readonly writeMs?: number;
}) => {
  const table: Table = {
    rows: new Map(),
    groups: new Map(),
    definitions: [],
    alerts: [],
    traces: new Set(),
    late: [],
    writes: 0,
  };
  const ledger = o.ledger ?? new Map<string, LedgerRow>();
  const fail = o.fail ?? (() => false);
  const failure = (row: string) =>
    new AwsError({
      code: 'ProvisionedThroughputExceededException',
      message: row,
      retryable: true,
      cause: undefined,
    });
  const write = (u: RollupUpdate) =>
    Effect.sync(() => {
      const row = `${u.pk} ${u.sk}`;
      const counters = table.rows.get(row) ?? {};
      for (const [k, v] of Object.entries(u.add)) counters[k] = (counters[k] ?? 0) + v;
      table.rows.set(row, counters);
      table.writes++;
    });
  const writer = Layer.succeed(
    TelemetryWriter,
    TelemetryWriter.of({
      rollup: (u) =>
        Effect.suspend(() => {
          const row = `${u.pk} ${u.sk}`;
          if (o.writeMs) return Effect.andThen(Effect.sleep(o.writeMs), () => write(u));
          if (fail(row)) return Effect.fail(failure(row));
          return write(u);
        }),
      group: (g) =>
        Effect.suspend(() => {
          const row = `${g.pk} ${g.sk}`;
          if (fail(row)) return Effect.fail(failure(row));
          const before = table.groups.get(row);
          table.groups.set(row, (before ?? 0) + g.count);
          table.writes++;
          return Effect.succeed(before === undefined);
        }),
      definition: (d) =>
        Effect.suspend(() => {
          const row = `${d.pk} ${d.sk}`;
          if (fail(row)) return Effect.fail(failure(row));
          table.definitions.push(row);
          table.writes++;
          return Effect.void;
        }),
      late: (day) =>
        Effect.sync(() => {
          table.late.push(`${day.pk} ${day.sk}`);
          table.writes++;
        }),
      alert: (g) => Effect.sync(() => void table.alerts.push(g.sk)),
      list: (items) =>
        Effect.sync(() => {
          for (const i of items) table.traces.add(`${i.pk} ${i.sk}`);
        }),
    }),
  );
  const s3 = {
    send: async (command: { input: { Bucket: string; Key: string } }) => {
      const body = command.input.Bucket === BUCKET ? o.objects?.[command.input.Key] : undefined;
      if (!body) throw Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
      return { Body: { transformToByteArray: async () => new Uint8Array(body) } };
    },
  } as unknown as S3Client;
  const layer = TelemetryProcessor.layer.pipe(
    Layer.provide([
      writer,
      memoryLedger(ledger),
      Layer.succeed(
        DeclaredAnalytics,
        DeclaredAnalytics.of({ lookup: () => Effect.succeed(() => undefined) }),
      ),
      awsLayer({ s3: () => s3 }),
      settingsLayer(),
      memoryState({
        stages: [stage('todo', 'prod'), stage('todo', 'pr-3'), stage('gone', 'prod', 'destroyed')],
      }),
    ]),
  );
  return {
    table,
    ledger,
    run: <A, E>(f: (p: TelemetryProcessor['Service']) => Effect.Effect<A, E>) =>
      TelemetryProcessor.use(f).pipe(Effect.provide(layer)),
  };
};

interface LedgerRow {
  done?: number;
  progress: BatchProgress;
  owner?: string;
  lease?: number;
  /** Renewals of its hold. */
  renewed?: number;
}

/** `BatchLedger` in memory, as `ledger.ts` keeps it in the table. */
const memoryLedger = (rows: Map<string, LedgerRow>) =>
  Layer.succeed(
    BatchLedger,
    BatchLedger.of({
      claim: (id, owner, until) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          const row = rows.get(id) ?? { progress: NO_PROGRESS };
          if (row.done !== undefined) return { status: 'done' } as const;
          if (row.lease !== undefined && row.lease >= now) return { status: 'busy' } as const;
          rows.set(id, { ...row, owner, lease: until });
          return { status: 'claimed', progress: row.progress } as const;
        }),
      renew: (id, owner, until) =>
        Effect.sync(() => {
          const row = rows.get(id);
          if (row?.owner !== owner) return false;
          rows.set(id, { ...row, lease: until, renewed: (row.renewed ?? 0) + 1 });
          return true;
        }),
      progress: (id, owner, progress, until) =>
        Effect.sync(() => {
          const row = rows.get(id);
          if (row?.owner !== owner) return false;
          rows.set(id, { ...row, progress, lease: until });
          return true;
        }),
      release: (id, owner, progress) =>
        Effect.sync(() => {
          const row = rows.get(id);
          if (row?.owner === owner) rows.set(id, { progress });
        }),
      finish: (id, owner) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          const row = rows.get(id);
          if (row?.owner !== owner) return false;
          rows.set(id, { done: now, progress: NO_PROGRESS });
          return true;
        }),
    }),
  );

const time = (ms: number) => ({ remainingMs: () => ms });
const plenty = time(300_000);

/** Runs `effect` to its end, moving the test clock on while it waits. */
const settle = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    for (let i = 0; i < 200 && !fiber.pollUnsafe(); i++) {
      yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
      yield* TestClock.adjust('1 second');
    }
    return yield* Fiber.join(fiber);
  });

describe('telemetry processor', () => {
  const lines = {
    todoWebA: [req('todo', 'prod'), req('todo', 'prod', { status: 500 }), req('todo', 'prod')],
    todoWebB: [req('todo', 'prod'), req('todo', 'prod', { route: '/api/other' })],
    todoWorker: [job('todo', 'prod', 'tick'), job('todo', 'prod', 'tick'), metric('todo', 'prod', 'cart', 3)],
    todoBrowser: [view('todo', 'prod')],
    previewWeb: [req('todo', 'pr-3')],
    edge: [
      hit('todo.example.com'),
      hit('todo.example.com', { 'cs-uri-stem': '/app.js', 'sc-content-type': 'text/javascript' }),
      hit('todo--pr-3.example.com'),
      hit('gone.example.com'),
    ],
  };
  const payloads = [
    payload(web('todo', 'prod'), lines.todoWebA, 'a'),
    payload(web('todo', 'prod'), lines.todoWebB, 'b'),
    payload(worker('todo', 'prod'), lines.todoWorker),
    payload(browser('todo', 'prod'), lines.todoBrowser),
    payload(web('todo', 'pr-3'), lines.previewWeb),
    payload(platformNames.edgeLogGroup, lines.edge),
  ];
  const object = buffer(CONTROL, ...payloads.map(record));
  const minute = telemetryKeys.time(Date.parse('2026-11-14T10:15:00.000Z'));
  const row = (pk: string, sk = minute) => `${pk} ${sk}`;

  it.effect('merges every log group’s lines of a buffer into one write per row', () =>
    Effect.gen(function* () {
      const p = processor({ objects: { [KEY]: object } });
      const summary = yield* p.run((s) => s.buffer({ bucket: BUCKET, key: KEY }, plenty));
      const { rows } = p.table;
      // Both web streams' requests in one row of the stage, per resolution.
      assert.deepInclude(rows.get(row('m#todo#prod#1m')), { req: 5, s2xx: 4, s5xx: 1 });
      assert.deepInclude(rows.get(row('m#todo#prod#1d', telemetryKeys.time(Date.parse('2026-11-14')))), {
        req: 5,
      });
      assert.deepInclude(rows.get(row('j#todo#prod#1m', `${minute}#cron:tick`)), { ok: 2 });
      assert.deepInclude(rows.get(row('c#todo#prod#1m', `${minute}#cart`)), { count: 1, sum: 3 });
      assert.deepInclude(rows.get(row('b#todo#prod#1m')), { views: 1, sessions: 1 });
      assert.deepInclude(rows.get(row('m#todo#pr-3#1m')), { req: 1 });
      // The edge's rows, for stages the platform serves.
      assert.deepInclude(rows.get(row('v#todo#prod#1m')), { req: 2, pages: 1 });
      assert.deepInclude(rows.get(row('v#todo#pr-3#1m')), { req: 1 });
      assert.isFalse([...rows.keys()].some((k) => k.startsWith('v#gone#')));
      // As many writes as rows: none twice.
      assert.strictEqual(p.table.writes, rows.size);
      assert.strictEqual(summary.writes, rows.size);
      // The same lines aggregated payload by payload, as each was a delivery, write more.
      const each = payloads.reduce((n, pl) => {
        const acc = accumulator();
        if (pl.logGroup === platformNames.edgeLogGroup)
          addEdgeLines(
            acc,
            pl.logEvents.map((e) => e.message),
            platform,
            (app) => app === 'todo',
          );
        else
          addLines(
            acc,
            pl.logEvents.map((e) => JSON.parse(e.message) as TelemetryEvent),
            () => undefined,
          );
        return n + accumulated(acc).rollups.length;
      }, 0);
      assert.isAbove(each, rows.size);
      // A trace row per root line of the stages' own groups (the edge has none).
      assert.strictEqual(
        p.table.traces.size,
        lines.todoWebA.length + lines.todoWebB.length + 2 + 1 + lines.previewWeb.length,
      );
      assert.strictEqual(summary.traces, p.table.traces.size);
      assert.strictEqual(p.ledger.get(KEY)?.done !== undefined, true);
    }),
  );

  it.effect('adds nothing twice when a buffer is delivered again', () =>
    Effect.gen(function* () {
      const p = processor({ objects: { [KEY]: object } });
      yield* p.run((s) => s.buffer({ bucket: BUCKET, key: KEY }, plenty));
      const after = structuredClone([...p.table.rows]);
      const writes = p.table.writes;
      const again = yield* p.run((s) => s.buffer({ bucket: BUCKET, key: KEY }, plenty));
      assert.strictEqual(again.skipped, 'done');
      assert.strictEqual(p.table.writes, writes);
      assert.deepStrictEqual([...p.table.rows], after);
    }),
  );

  it.effect('goes on from the writes a failed run made, and alerts once on a group it found new', () =>
    Effect.gen(function* () {
      const batch = [
        req('todo', 'prod', { uses: [{ op: 'db.query', name: 'items', n: 2, ms: 8 }] }),
        coll('todo', 'prod', 'items'),
        err('todo', 'prod', 'fp1'),
        metric('todo', 'prod', 'cart'),
      ];
      const hour = telemetryKeys.time(Date.parse('2026-11-14T10:00:00.000Z'));
      const calls = row(telemetryKeys.uses('todo', 'prod'), hour);
      const definition = row(telemetryKeys.collections('todo', 'prod'), 'items');
      const objects = { [KEY]: buffer(record(payload(web('todo', 'prod'), batch))) };
      const clean = processor({ objects });
      yield* clean.run((s) => s.buffer({ bucket: BUCKET, key: KEY }, plenty));

      // The minute's stage row, the hour's calls and the definition are throttled past the SDK's retries
      // once.
      const flaky = new Set([row('m#todo#prod#1m'), calls, definition]);
      const p = processor({ objects, fail: (r) => flaky.delete(r) });
      const first = yield* Effect.exit(p.run((s) => s.buffer({ bucket: BUCKET, key: KEY }, plenty)));
      assert.isTrue(Exit.isFailure(first));
      assert.strictEqual(p.table.writes, clean.table.writes - 3);
      // Released with what got in, for the retry.
      assert.isUndefined(p.ledger.get(KEY)?.owner);
      assert.strictEqual(p.ledger.get(KEY)?.progress.applied.length, clean.table.writes - 3);
      assert.deepStrictEqual(p.table.alerts, ['fp1']);

      const retry = yield* p.run((s) => s.buffer({ bucket: BUCKET, key: KEY }, plenty));
      assert.strictEqual(retry.writes, 3);
      assert.deepStrictEqual(new Map(p.table.rows), new Map(clean.table.rows));
      assert.deepStrictEqual(Object.values(p.table.rows.get(calls)!), [2, 8]);
      assert.deepStrictEqual(p.table.definitions, [definition]);
      assert.deepStrictEqual([...p.table.groups], [[`${telemetryKeys.errors('todo', 'prod')} fp1`, 1]]);
      assert.deepStrictEqual(p.table.alerts, ['fp1']);
      assert.isDefined(p.ledger.get(KEY)?.done);
    }),
  );

  it.effect('marks a day only once every line of it is in, the ones a failed run left too', () =>
    Effect.gen(function* () {
      // The day after the batch's.
      yield* TestClock.setTime(Date.parse('2026-11-15T09:00:00.000Z'));
      const batch = [req('todo', 'prod', { uses: [{ op: 'db.query', name: 'items', n: 2, ms: 8 }] })];
      const calls = row(
        telemetryKeys.uses('todo', 'prod'),
        telemetryKeys.time(Date.parse('2026-11-14T10:00:00.000Z')),
      );
      const flaky = new Set([calls]);
      const p = processor({
        objects: { [KEY]: buffer(record(payload(web('todo', 'prod'), batch))) },
        fail: (r) => flaky.delete(r),
      });
      const run = Effect.exit(p.run((s) => s.buffer({ bucket: BUCKET, key: KEY }, plenty)));
      assert.isTrue(Exit.isFailure(yield* run));
      assert.deepStrictEqual([p.table.rows.has(calls), p.table.late], [false, []]);
      assert.isTrue(Exit.isSuccess(yield* run));
      assert.deepStrictEqual(
        [p.table.rows.has(calls), p.table.late],
        [true, ['xd#todo#prod 2026-11-14T00:00:00.000Z']],
      );
    }),
  );

  it.effect('writes a big batch in chunks, and stops short of its time for the retry to go on', () =>
    Effect.gen(function* () {
      // 90 metrics: 270 rows.
      const metrics = Array.from({ length: 90 }, (_, i) =>
        metric('todo', 'prod', `m${String(i).padStart(2, '0')}`),
      );
      const objects = { [KEY]: buffer(record(payload(worker('todo', 'prod'), metrics))) };
      const p = processor({ objects });
      let chunks = 0;
      // Time for two chunks.
      const run = { remainingMs: () => (chunks++ < 2 ? 300_000 : MIN_REMAINING_MS - 1) };
      const first = yield* Effect.exit(p.run((s) => s.buffer({ bucket: BUCKET, key: KEY }, run)));
      assert.isTrue(Exit.isFailure(first));
      assert.strictEqual(p.table.writes, 2 * CHUNK);
      const progress = p.ledger.get(KEY)!.progress;
      assert.deepStrictEqual(progress.applied, []);
      assert.isDefined(progress.after);

      const retry = yield* p.run((s) => s.buffer({ bucket: BUCKET, key: KEY }, plenty));
      assert.strictEqual(retry.writes, 270 - 2 * CHUNK);
      assert.strictEqual(p.table.rows.size, 270);
      assert.isTrue([...p.table.rows.values()].every((c) => c.count === 1));
    }),
  );

  /** A buffer of 90 metrics (270 rows), and its writes in order. */
  const metricsBuffer = () => {
    const metrics = Array.from({ length: 90 }, (_, i) =>
      metric('todo', 'prod', `m${String(i).padStart(2, '0')}`),
    );
    const events = metrics.map((l) => JSON.parse(l.message) as TelemetryEvent);
    return {
      objects: { [KEY]: buffer(record(payload(worker('todo', 'prod'), metrics))) },
      writes: batchWrites(
        aggregate(events, () => undefined),
        T,
      ),
    };
  };

  /** What a run that died leaves: its hold (unexpired) and the progress it recorded, `done` writes in. */
  const died = (p: ReturnType<typeof processor>, writes: ReturnType<typeof batchWrites>, done: number) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      for (const w of writes.slice(0, done))
        if (w.kind === 'rollup') p.table.rows.set(`${w.update.pk} ${w.update.sk}`, { ...w.update.add });
      p.ledger.set(KEY, {
        progress: done ? { after: writes[done - 1]!.key, applied: [] } : NO_PROGRESS,
        owner: 'died',
        lease: now + LEASE_MS,
      });
    });

  for (const done of [0, 2 * CHUNK])
    it.effect(
      done
        ? 'a retry that comes before a dead run’s hold lapses waits it out, then writes only what it didn’t'
        : 'a retry waits out the hold of a run that died before it wrote anything',
      () =>
        Effect.gen(function* () {
          const { objects, writes } = metricsBuffer();
          const p = processor({ objects });
          yield* died(p, writes, done);
          const t0 = yield* Clock.currentTimeMillis;
          const summary = yield* settle(p.run((s) => s.buffer({ bucket: BUCKET, key: KEY }, plenty)));
          assert.strictEqual(summary.writes, writes.length - done);
          assert.strictEqual(p.table.rows.size, writes.length);
          assert.isTrue([...p.table.rows.values()].every((c) => c.count === 1));
          assert.isDefined(p.ledger.get(KEY)?.done);
          // It waited for the hold, no longer.
          const waited = (yield* Clock.currentTimeMillis) - t0;
          assert.isAtLeast(waited, LEASE_MS);
          assert.isAtMost(waited, LEASE_MS + 5_000);
        }),
    );

  it.effect('leaves a buffer to a live run that keeps renewing its hold, without failing', () =>
    Effect.gen(function* () {
      const p = processor({ objects: { [KEY]: object } });
      p.ledger.set(KEY, { progress: NO_PROGRESS, owner: 'alive', lease: LEASE_MS });
      const alive = yield* Effect.forkChild(
        Effect.forever(
          Effect.andThen(Effect.sleep(HEARTBEAT_MS), () =>
            Effect.map(Clock.currentTimeMillis, (now) => {
              p.ledger.set(KEY, { ...p.ledger.get(KEY)!, lease: now + LEASE_MS });
            }),
          ),
        ),
      );
      const summary = yield* settle(p.run((s) => s.buffer({ bucket: BUCKET, key: KEY }, plenty)));
      yield* Fiber.interrupt(alive);
      assert.strictEqual(summary.skipped, 'held');
      assert.strictEqual(p.table.writes, 0);
      assert.strictEqual(p.ledger.get(KEY)?.owner, 'alive');
    }),
  );

  it.effect('renews its hold while it works, and stops writing once another run took the batch', () =>
    Effect.gen(function* () {
      const { objects, writes } = metricsBuffer();
      // A chunk takes 21 s: 100 writes of 3 s, 16 at a time.
      const p = processor({ objects, writeMs: 3_000 });
      const fiber = yield* Effect.forkChild(p.run((s) => s.buffer({ bucket: BUCKET, key: KEY }, plenty)));
      let renewed: number | undefined;
      for (let second = 1; second <= 120 && !fiber.pollUnsafe(); second++) {
        yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
        yield* TestClock.adjust('1 second');
        if (second === 15) {
          renewed = p.ledger.get(KEY)?.renewed;
          // Its renewals stalled and another run took over.
          p.ledger.set(KEY, { ...p.ledger.get(KEY)!, owner: 'other' });
        }
      }
      assert.strictEqual(renewed, 1);
      const exit = yield* Fiber.await(fiber);
      assert.isTrue(Exit.isFailure(exit));
      assert.strictEqual(p.table.writes, CHUNK);
      assert.isBelow(CHUNK, writes.length);
    }),
  );

  it.effect('passes over what isn’t a buffer of its bucket, and a buffer that expired', () =>
    Effect.gen(function* () {
      const p = processor({ objects: { [KEY]: object } });
      const other = yield* p.run((s) => s.buffer({ bucket: 'someone-elses', key: KEY }, plenty));
      const failed = yield* p.run((s) => s.buffer({ bucket: BUCKET, key: 'failed/x' }, plenty));
      const gone = yield* p.run((s) => s.buffer({ bucket: BUCKET, key: `${KEY}-gone` }, plenty));
      assert.deepStrictEqual(
        [other.skipped, failed.skipped, gone.skipped],
        ['not-a-buffer', 'not-a-buffer', 'gone'],
      );
      assert.strictEqual(p.table.writes, 0);
      assert.isDefined(p.ledger.get(`${KEY}-gone`)?.done);
    }),
  );

  it.effect('fails a buffer that doesn’t decompress, and lets it go for its retry', () =>
    Effect.gen(function* () {
      const p = processor({ objects: { [KEY]: object.subarray(0, object.length - 10) } });
      const exit = yield* Effect.exit(p.run((s) => s.buffer({ bucket: BUCKET, key: KEY }, plenty)));
      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(p.ledger.get(KEY), { progress: NO_PROGRESS });
    }),
  );

  it.effect('processes a payload delivered straight to the worker once', () =>
    Effect.gen(function* () {
      const p = processor({});
      const delivered = payloads[0]!;
      yield* p.run((s) => s.payload(delivered, plenty));
      const writes = p.table.writes;
      assert.deepInclude(p.table.rows.get(row('m#todo#prod#1m')), { req: 3 });
      const again = yield* p.run((s) => s.payload(delivered, plenty));
      assert.strictEqual(again.skipped, 'done');
      assert.strictEqual(p.table.writes, writes);
    }),
  );
});

// ---------------------------------------------------------------------------
// The ledger's rows
// ---------------------------------------------------------------------------

describe('batch ledger', () => {
  type Input = Record<string, unknown> & {
    UpdateExpression?: string;
    ConditionExpression?: string;
    ExpressionAttributeNames?: Record<string, string>;
    ExpressionAttributeValues?: Record<string, unknown>;
  };
  /** DynamoDB refuses names and values an expression doesn't use, and placeholders it isn't given. */
  const checkExpressions = (input: Input) => {
    const text = `${input.UpdateExpression ?? ''} ${input.ConditionExpression ?? ''}`;
    for (const name of Object.keys(input.ExpressionAttributeNames ?? {})) assert.include(text, name);
    for (const value of Object.keys(input.ExpressionAttributeValues ?? {})) assert.include(text, value);
    for (const used of text.match(/[#:][A-Za-z]+/g) ?? [])
      assert.property(
        used.startsWith('#') ? input.ExpressionAttributeNames : input.ExpressionAttributeValues,
        used,
      );
  };
  const ledger = (answer: (command: { constructor: { name: string }; input: Input }) => unknown) => {
    const sent: Input[] = [];
    const ddb = {
      send: async (command: { constructor: { name: string }; input: Input }) => {
        sent.push(command.input);
        if (command.constructor.name === 'UpdateCommand') checkExpressions(command.input);
        return answer(command);
      },
    } as unknown as DynamoDBDocumentClient;
    const layer = BatchLedger.layer.pipe(
      Layer.provide(Layer.fresh(TelemetryTable.layer)),
      Layer.provide([awsLayer({ ddb: () => ddb }), settingsLayer()]),
    );
    return {
      sent,
      use: <A, E>(f: (l: BatchLedger['Service']) => Effect.Effect<A, E>) =>
        BatchLedger.use(f).pipe(Effect.provide(layer)),
    };
  };
  const conditionFailed = () => {
    throw Object.assign(new Error('The conditional request failed'), {
      name: 'ConditionalCheckFailedException',
    });
  };

  it.effect('claims a batch that isn’t done or held, and answers how far earlier runs got', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T);
      const l = ledger(() => ({
        Attributes: { owner: 'me', lease: T + LEASE_MS, after: 'k', applied: ['x'] },
      }));
      const claim = yield* l.use((b) => b.claim(KEY, 'me', T + LEASE_MS));
      assert.deepStrictEqual(claim, { status: 'claimed', progress: { after: 'k', applied: ['x'] } });
      assert.deepInclude(l.sent[0], {
        Key: { pk: `tb#${KEY}`, sk: '-' },
        ConditionExpression:
          'attribute_not_exists(#done) AND (attribute_not_exists(#lease) OR #lease < :now)',
      });
      assert.deepInclude(l.sent[0]!.ExpressionAttributeValues, { ':now': T, ':until': T + LEASE_MS });
      // Kept two days past the buffer.
      assert.strictEqual(l.sent[0]!.ExpressionAttributeValues?.[':ttl'], T / 1000 + 16 * 86_400);
    }),
  );

  it.effect('tells a batch that’s done from one another run holds', () =>
    Effect.gen(function* () {
      const done = ledger((c) =>
        c.constructor.name === 'GetCommand' ? { Item: { done: 1 } } : conditionFailed(),
      );
      const held = ledger((c) =>
        c.constructor.name === 'GetCommand' ? { Item: { owner: 'x', lease: 9 } } : conditionFailed(),
      );
      assert.deepStrictEqual(yield* done.use((b) => b.claim(KEY, 'me', 1)), { status: 'done' });
      assert.deepStrictEqual(yield* held.use((b) => b.claim(KEY, 'me', 1)), { status: 'busy' });
      assert.deepInclude(done.sent[1], { ConsistentRead: true });
    }),
  );

  it.effect('records progress while it holds the batch, lets it go with it, and marks it done', () =>
    Effect.gen(function* () {
      const l = ledger(() => ({}));
      assert.isTrue(yield* l.use((b) => b.progress(KEY, 'me', { after: 'k', applied: [] }, 5)));
      yield* l.use((b) => b.release(KEY, 'me', { applied: ['x', 'y'] }));
      yield* l.use((b) => b.release(KEY, 'me', NO_PROGRESS));
      assert.isTrue(yield* l.use((b) => b.finish(KEY, 'me')));
      assert.deepStrictEqual(
        l.sent.map((i) => i.UpdateExpression),
        [
          'SET #lease = :until, #after = :after REMOVE #applied',
          'SET #applied = :applied REMOVE #lease, #owner, #after',
          'REMOVE #lease, #owner, #after, #applied',
          'SET #done = :now, #ttl = :ttl REMOVE #lease, #owner, #after, #applied',
        ],
      );
      assert.isTrue(l.sent.every((i) => i.ConditionExpression === '#owner = :owner'));
      const lost = ledger(conditionFailed);
      assert.isFalse(yield* lost.use((b) => b.progress(KEY, 'me', NO_PROGRESS, 5)));
      assert.isFalse(yield* lost.use((b) => b.finish(KEY, 'me')));
    }),
  );
});
