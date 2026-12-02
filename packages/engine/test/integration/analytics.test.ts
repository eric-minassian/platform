import {
  DescribeLogGroupsCommand,
  DescribeLogStreamsCommand,
  GetLogEventsCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import {
  BatchWriteItemCommand,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
} from '@aws-sdk/client-dynamodb';
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import {
  ANALYTICS_APP_HEADER,
  ANALYTICS_ORIGIN_HEADER,
  ANALYTICS_REPLAY_HEADER,
  ANALYTICS_STAGE_HEADER,
  agentSitesKey,
  BEACON_PATH,
  FLAGS_SK,
  type FlagsDocument,
  LISTED_SINCE_SK,
  listKeys,
  names,
  newDeploymentId,
  type PlatformRuntimeConfig,
  parseSessionListView,
  REPLAY_PATH,
  routeHash,
  telemetryKeys,
  utcDay,
  type ViewResponse,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import { beforeAll, describe, expect, it } from 'vitest';
import { agentBundle } from '../../src/agent-bundle.ts';
import {
  cloudWatchLogSink,
  createIngest,
  dynamoIngestStore,
  type Ingest,
  type IngestRequest,
  s3MapSource,
  s3ReplaySink,
} from '../../src/analytics/index.ts';
import { type Engine, engineContext } from '../../src/index.ts';
import { hasEmulator, type SharedEmulator, useEmulator } from './emulator.ts';

const app = 'pages';
const stage = 'itest3';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

describe.skipIf(!hasEmulator)('the analytics ingest on the AWS Emulator', () => {
  let conn: SharedEmulator['conn'];
  let engine: Engine;
  let platform: PlatformRuntimeConfig;
  let ingest: Ingest;
  let deploymentId: string;
  const ctx = () => engineContext(engine);

  beforeAll(() => {
    ({ conn, engine, platform } = useEmulator());
    const c = engineContext(engine).clients;
    ingest = createIngest({
      store: dynamoIngestStore(c.dynamodb, platform.telemetryTable),
      logs: cloudWatchLogSink(c.logs, { instance: 'itest' }),
      maps: s3MapSource(c.s3, platform.artifactsBucket),
      replays: s3ReplaySink(c.s3, platform.analytics!.replayBucket),
      tokens: { verify: async () => undefined },
      secret: async () => 's',
      replaySessionsPerDay: 1,
      onError: (e) => {
        throw e;
      },
    });
  });

  const post = (
    body: unknown,
    over: Record<string, string> = {},
    path = BEACON_PATH,
    query = '',
  ): IngestRequest => ({
    method: 'POST',
    path,
    query,
    headers: {
      [ANALYTICS_ORIGIN_HEADER]: 's',
      [ANALYTICS_APP_HEADER]: app,
      [ANALYTICS_STAGE_HEADER]: stage,
      'user-agent': UA,
      'cloudfront-viewer-address': '203.0.113.7:443',
      ...over,
    },
    body: body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body)),
  });
  let n = 0;
  const view = (path: string) => {
    n++;
    return {
      t: 'view',
      ts: Date.now(),
      view: n.toString(16).padStart(16, '0'),
      trace: 'a'.repeat(32),
      path,
    };
  };

  async function browserLines(): Promise<Array<Record<string, unknown>>> {
    const group = names.logGroup(app, stage, 'browser');
    const streams = await ctx().clients.logs.send(new DescribeLogStreamsCommand({ logGroupName: group }));
    const out: Array<Record<string, unknown>> = [];
    for (const s of streams.logStreams ?? []) {
      const ev = await ctx().clients.logs.send(
        new GetLogEventsCommand({
          logGroupName: group,
          logStreamName: s.logStreamName,
          startFromHead: true,
        }),
      );
      for (const e of ev.events ?? []) out.push(JSON.parse(e.message!) as Record<string, unknown>);
    }
    return out;
  }

  it('deploys the browser log group and the agent, and the local platform has a replay bucket', async () => {
    deploymentId = newDeploymentId();
    const result = await engine.deployStage({
      manifest: parseManifestSync({
        name: app,
        web: { static: 'dist' },
        analytics: { replay: true },
        flags: { beta: {} },
      }),
      stage,
      deploymentId,
      platform,
      artifacts: {},
      webMode: 'external',
    });
    expect(result.bindings.flags).toEqual({ table: platform.telemetryTable });
    const groups = await ctx().clients.logs.send(
      new DescribeLogGroupsCommand({ logGroupNamePrefix: names.logGroup(app, stage, 'browser') }),
    );
    expect(groups.logGroups?.map((g) => [g.logGroupName, g.retentionInDays])).toEqual([
      [names.logGroup(app, stage, 'browser'), 7],
    ]);
    const agent = await ctx().clients.s3.send(
      new HeadObjectCommand({ Bucket: platform.sitesBucket, Key: agentSitesKey(agentBundle.agent.hash) }),
    );
    expect(agent.CacheControl).toBe('public, max-age=31536000, immutable');
    expect(platform.analytics?.replayBucket).toBe(`platform-${conn.accountId}-${conn.region}-replays`);
  });

  it('keeps sessions, salts and counters with conditional writes the emulator honors', async () => {
    const doc: FlagsDocument = {
      v: 1,
      updatedAt: 1,
      flags: { beta: { enabled: true, rollout: 100, salt: 'x' } },
    };
    await ctx().clients.dynamodb.send(
      new PutItemCommand({
        TableName: platform.telemetryTable,
        Item: {
          pk: { S: telemetryKeys.flags(app, stage) },
          sk: { S: FLAGS_SK },
          doc: { S: JSON.stringify(doc) },
        },
      }),
    );
    const replay = { [ANALYTICS_REPLAY_HEADER]: '1' };
    const first = JSON.parse(
      (await ingest(post({ v: 1, rev: deploymentId, e: [view('/')] }, replay))).body!,
    ) as ViewResponse;
    expect(first).toMatchObject({ n: 1, flags: { beta: true }, replay: true });
    const second = JSON.parse(
      (await ingest(post({ v: 1, rev: deploymentId, e: [view('/b')] }, replay))).body!,
    ) as ViewResponse;
    expect(second).toMatchObject({ sid: first.sid, n: 2, replay: true });
    // The day's cap is 1: another visitor isn't recorded.
    const other = JSON.parse(
      (
        await ingest(
          post(
            { v: 1, rev: deploymentId, e: [view('/')] },
            { ...replay, 'cloudfront-viewer-address': '198.51.100.1:1' },
          ),
        )
      ).body!,
    ) as ViewResponse;
    expect(other.replay).toBeUndefined();
    expect(other.sid).not.toBe(first.sid);
    // The bounce went with the second view; a track can't take it back again.
    await ingest(
      post({
        v: 1,
        rev: deploymentId,
        sid: first.sid,
        e: [{ t: 'track', ts: Date.now(), name: 'signup' }],
      }),
    );
    await ingest(
      post(
        { v: 1, rev: deploymentId, sid: other.sid, e: [{ t: 'track', ts: Date.now(), name: 'signup' }] },
        { 'cloudfront-viewer-address': '198.51.100.1:1' },
      ),
    );
    const lines = await browserLines();
    // Each take-back names the session's start, where its bounce was counted.
    const unb = (l: Record<string, unknown>) => {
      const u = l.unb as { entry: string; ch: string; at: number } | undefined;
      return u && { entry: u.entry, ch: u.ch, started: typeof u.at === 'number' };
    };
    const taken = { entry: '/', ch: 'direct', started: true };
    expect(lines.filter((l) => l.t === 'view').map((l) => [l.n, l.nv, unb(l)])).toEqual([
      [1, true, undefined],
      [2, undefined, taken],
      [1, true, undefined],
    ]);
    expect(lines.filter((l) => l.t === 'track').map((l) => [l.sid, unb(l)])).toEqual([
      [first.sid, undefined],
      [other.sid, taken],
    ]);

    // A chunk of the recorded session is stored, gzip-encoded for the console's player.
    const chunk = new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0]);
    const res = await ingest(post(chunk, {}, REPLAY_PATH, `sid=${first.sid}&seq=1000&start=${Date.now()}`));
    expect(res.status).toBe(204);
    const list = await ctx().clients.s3.send(
      new ListObjectsV2Command({
        Bucket: platform.analytics!.replayBucket,
        Prefix: names.replayPrefix(app, stage),
      }),
    );
    const key = list.Contents?.[0]?.Key;
    expect(key).toMatch(new RegExp(`^${app}/${stage}/\\d{4}-\\d{2}-\\d{2}/${first.sid}/00001000$`));
    const obj = await ctx().clients.s3.send(
      new GetObjectCommand({ Bucket: platform.analytics!.replayBucket, Key: key }),
    );
    expect(obj.ContentEncoding).toBe('gzip');
    expect((await browserLines()).filter((l) => l.t === 'replay')).toHaveLength(1);

    // Written once: a second chunk with the key is a no-op, and the first stays.
    const again = await ingest(
      post(
        new Uint8Array([0x1f, 0x8b, 9, 9]),
        {},
        REPLAY_PATH,
        `sid=${first.sid}&seq=1000&start=${Date.now()}`,
      ),
    );
    expect(again.status).toBe(204);
    const kept = await ctx().clients.s3.send(
      new GetObjectCommand({ Bucket: platform.analytics!.replayBucket, Key: key }),
    );
    expect(await kept.Body?.transformToByteArray()).toEqual(chunk);
    expect((await browserLines()).filter((l) => l.t === 'replay')).toHaveLength(1);
  });

  it('counts a recording’s chunks on its session row, up to the limits', async () => {
    const store = dynamoIngestStore(ctx().clients.dynamodb, platform.telemetryTable);
    const key = { app, stage, visitor: 'cap-test' };
    const row = {
      sid: '00000000000000aa',
      start: 1,
      last: 1,
      n: 1,
      entry: '/',
      ch: 'direct' as const,
      sb: 0,
      rev: 'd',
      rp: true,
    };
    expect(await store.putSession(key, row, undefined)).toBe(true);
    const limits = { bytes: 100, chunks: 3 };
    expect(await store.addReplayChunk(key, row.sid, 60, limits)).toBe(true);
    expect(await store.addReplayChunk(key, row.sid, 50, limits)).toBe(false);
    expect(await store.addReplayChunk(key, row.sid, 40, limits)).toBe(true);
    expect(await store.addReplayChunk(key, row.sid, 0, limits)).toBe(true);
    expect(await store.addReplayChunk(key, row.sid, 0, limits)).toBe(false);
    expect(await store.addReplayChunk(key, 'ffffffffffffffff', 1, { bytes: 1e6, chunks: 99 })).toBe(false);
    // Views of the session keep its count.
    expect(await store.continueSession(key, row, { last: 2, rev: 'd' })).toBe(true);
    expect(await store.addReplayChunk(key, row.sid, 0, limits)).toBe(false);
  });

  it('keeps each session’s list row, which a key range reads newest first', async () => {
    const day = utcDay(Date.now());
    const query = async (pk: string, between: readonly [string, string]) =>
      (
        await ctx().clients.dynamodb.send(
          new QueryCommand({
            TableName: platform.telemetryTable,
            KeyConditionExpression: 'pk = :pk AND sk BETWEEN :a AND :b',
            ExpressionAttributeValues: { ':pk': { S: pk }, ':a': { S: between[0] }, ':b': { S: between[1] } },
            ScanIndexForward: false,
          }),
        )
      ).Items ?? [];
    // The two sessions the beacons above started: the later one first.
    const rows = await query(telemetryKeys.sessionList(app, stage, day), listKeys.between(0, Date.now()));
    expect(rows).toHaveLength(2);
    const [other, first] = rows;
    expect(Number(other!.start!.N)).toBeGreaterThan(Number(first!.start!.N));
    expect({
      pages: first!.pages?.N,
      events: first!.events?.N,
      replay: first!.replay?.BOOL,
      entry: first!.entry?.S,
      ch: first!.ch?.S,
      routes: first!.views?.SS?.map((v) => parseSessionListView(v)?.route).toSorted(),
    }).toEqual({
      pages: '2',
      events: '1',
      replay: true,
      entry: '/',
      ch: 'direct',
      routes: [routeHash('/'), routeHash('/b')].toSorted(),
    });
    const since = await ctx().clients.dynamodb.send(
      new GetItemCommand({
        TableName: platform.telemetryTable,
        Key: { pk: { S: telemetryKeys.listedSince('sessions') }, sk: { S: LISTED_SINCE_SK } },
      }),
    );
    expect(Number(since.Item?.since?.N)).toBeGreaterThan(0);

    // Updates commute on DynamoDB as the ingest relies on: `last` keeps the newest, a later view's
    // fields only fill in, counts and views add.
    const store = dynamoIngestStore(ctx().clients.dynamodb, platform.telemetryTable);
    const key = { app, stage, start: Date.parse(`${day}T01:00:00Z`), sid: '00000000000000cc' };
    await store.listSession(key, {
      fill: { start: 5, entry: '/late', ch: 'social' },
      last: 900,
      pages: 1,
      views: ['a.0000000a'],
      ttl: 1e10,
    });
    await store.listSession(key, {
      first: { start: 1, entry: '/', ch: 'direct', ref: 'x.example' },
      last: 100,
      pages: 1,
      views: ['a.0000000a', 'b.0000000b'],
      ttl: 1e10,
    });
    await store.listSession(key, {
      fill: { start: 7, entry: '/later', ch: 'ai' },
      last: 50,
      events: 2,
      user: 'abcd1234',
      more: true,
      ttl: 1e10,
    });
    const [row] = await query(
      telemetryKeys.sessionList(app, stage, day),
      listKeys.between(key.start, key.start),
    );
    expect({
      start: row?.start?.N,
      last: row?.last?.N,
      entry: row?.entry?.S,
      ch: row?.ch?.S,
      ref: row?.ref?.S,
      pages: row?.pages?.N,
      events: row?.events?.N,
      user: row?.user?.S,
      more: row?.more?.BOOL,
      views: row?.views?.SS?.toSorted(),
    }).toEqual({
      start: '1',
      last: '900',
      entry: '/',
      ch: 'direct',
      ref: 'x.example',
      pages: '2',
      events: '2',
      user: 'abcd1234',
      more: true,
      views: ['a.0000000a', 'b.0000000b'],
    });
    // A day the list may miss rows of, which reads of it look up by the day's range.
    await store.markListGap(app, stage, day, 1e10);
    const gaps = await query(telemetryKeys.listGaps('sessions', app, stage), [day, day]);
    expect(gaps.map((g) => g.sk?.S)).toEqual([day]);
  });

  it('reads a list’s rows of a time range, both ends included, by its sort keys', async () => {
    const pkOf = (ms: number) => telemetryKeys.traceList(app, stage, utcDay(ms));
    const t0 = Date.parse('2026-11-28T23:59:59.998Z');
    const times = [t0 - 1, t0, t0 + 1, t0 + 2, t0 + 3, t0 + 4];
    const ids = ['00000000', 'ffffffff'];
    await ctx().clients.dynamodb.send(
      new BatchWriteItemCommand({
        RequestItems: {
          [platform.telemetryTable]: times.flatMap((ms) =>
            ids.map((id) => ({
              PutRequest: {
                Item: { pk: { S: pkOf(ms) }, sk: { S: listKeys.sk(ms, id) }, ttl: { N: '9999999999' } },
              },
            })),
          ),
        },
      }),
    );
    const read = async (from: number, to: number) => {
      const out: string[] = [];
      for (const day of listKeys.days(from, to)) {
        const [a, b] = listKeys.between(from, to);
        const res = await ctx().clients.dynamodb.send(
          new QueryCommand({
            TableName: platform.telemetryTable,
            KeyConditionExpression: 'pk = :pk AND sk BETWEEN :a AND :b',
            ExpressionAttributeValues: {
              ':pk': { S: telemetryKeys.traceList(app, stage, day) },
              ':a': { S: a },
              ':b': { S: b },
            },
            ScanIndexForward: false,
          }),
        );
        out.push(...(res.Items ?? []).map((i) => i.sk!.S!));
      }
      return out;
    };
    // Across midnight, newest first, every row of a millisecond at either end.
    expect(await read(t0, t0 + 2)).toEqual(
      [t0 + 2, t0 + 1, t0].flatMap((ms) => [listKeys.sk(ms, 'ffffffff'), listKeys.sk(ms, '00000000')]),
    );
    expect(listKeys.days(t0, t0 + 2)).toEqual(['2026-11-29', '2026-11-28']);
    expect(await read(t0 + 4, t0 + 4)).toHaveLength(2);
    expect(await read(t0 + 5, t0 + 9)).toEqual([]);
  });

  it('maps stacks with maps in the artifacts bucket', async () => {
    const map = { version: 3, sources: ['../src/a.ts'], names: ['boom'], mappings: 'AAAAA' };
    await ctx().clients.s3.send(
      new PutObjectCommand({
        Bucket: platform.artifactsBucket,
        Key: names.sourceMapKey(app, stage, deploymentId, 'assets/a-Ab12Cd34.js.map'),
        Body: JSON.stringify(map),
      }),
    );
    await ingest(
      post({
        v: 1,
        rev: deploymentId,
        e: [
          {
            t: 'err',
            ts: Date.now(),
            path: '/',
            name: 'Error',
            message: 'boom',
            stack: 'Error: boom\n    at x (/assets/a-Ab12Cd34.js:1:1)\n    at y (/assets/missing.js:1:1)',
          },
        ],
      }),
    );
    const err = (await browserLines()).find((l) => l.t === 'err');
    expect(String(err?.stack).split('\n').slice(1)).toEqual([
      '    at <anonymous> (src/a.ts:1:1)',
      '    at y (/assets/missing.js:1:1)',
    ]);
  });

  it('writes nothing for a stage whose browser log group is gone', async () => {
    const res = await ingest(
      post({ v: 1, rev: deploymentId, e: [view('/')] }, { [ANALYTICS_STAGE_HEADER]: 'nogroup' }),
    );
    expect(res.status).toBe(200);
  });

  it('deletes the stage’s replays and browser log group with it', async () => {
    await engine.destroyStage({ app, stage, platform, keepData: true });
    const list = await ctx().clients.s3.send(
      new ListObjectsV2Command({
        Bucket: platform.analytics!.replayBucket,
        Prefix: names.replayPrefix(app, stage),
      }),
    );
    expect(list.KeyCount ?? 0).toBe(0);
    const groups = await ctx().clients.logs.send(
      new DescribeLogGroupsCommand({ logGroupNamePrefix: names.logGroupPrefix(app, stage) }),
    );
    expect(groups.logGroups ?? []).toEqual([]);
  });
});
