import { type ChildProcess, execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DescribeLogStreamsCommand, GetLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  APPSYNC_SUBPROTOCOL,
  BEACON_PATH,
  type CapturedEmail,
  channelPath,
  DEV_STORAGE_PATH,
  EMAIL_INBOX_PATH,
  publicStores,
  REALTIME_PATH,
  type RealtimeClientConfig,
  names,
  type ResolvedManifest,
  STORAGE_PATH,
  type TelemetryEvent,
  type ViewResponse,
} from '@ericminassian/platform-core';
import { Aws, findEmulatorBinary } from '@ericminassian/platform-engine';
import { Context, Effect, Exit, Scope } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLocalAnalytics } from '../src/dev/analytics.ts';
import { spawnWebServer } from '../src/dev/index.ts';
import { type LocalStage, localEnv, startLocalStage } from '../src/dev/local-stage.ts';
import { createInbox, localMailUrl } from '../src/dev/mail.ts';
import { type LocalRouterState, localRouteRecord, startLocalRouter } from '../src/dev/router.ts';
import { relayStorage } from '../src/dev/storage-relay.ts';
import {
  acquireLocalWorker,
  acquireWorkerDispatch,
  type Dispatcher,
  type LocalWorker,
} from '../src/dev/worker.ts';
import { loadProject } from '../src/project.ts';
import { freePort, waitForPort } from '../src/util/net.ts';
import { FIXTURES } from './helpers.ts';

// End to end through the real engine + SDK on the AWS Emulator: what `plat dev`
// and `plat test` do, minus the router and the frontend dev server. The run shares
// one emulator (emulator-setup.ts), so each suite deploys the fixture as an app of
// its own: none sees another's stage.
const root = join(FIXTURES, 'basic-app');
const { manifest } = await loadProject(root);

describe.skipIf(!findEmulatorBinary())('local stage on the AWS Emulator', () => {
  let stage: LocalStage & { stop(): Promise<void> };
  let server: ChildProcess | undefined;
  let worker: LocalWorker | undefined;
  let dispatcher: Dispatcher | undefined;
  let workerOutput = '';
  // The worker and its dispatcher live here, as in `plat dev`'s scope.
  const scope = Scope.makeUnsafe();
  const inScope = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
    Effect.runPromise(Scope.provide(effect, scope));

  beforeAll(async () => {
    stage = await startLocalStage({ root, manifest, stage: 'test', port: 3999 });
    const jobsPort = await freePort();
    worker = await inScope(
      acquireLocalWorker(stage, manifest, root, { watch: false, jobsUrl: `http://127.0.0.1:${jobsPort}/` }),
    );
    worker.child.stdout?.on('data', (c) => (workerOutput += c));
    worker.child.stderr?.on('data', (c) => (workerOutput += c));
    dispatcher = await inScope(acquireWorkerDispatch(stage, manifest, worker, () => {}, { port: jobsPort }));
  });

  afterAll(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    server?.kill('SIGTERM');
    await stage?.stop();
  });

  it('stops what started before a step that fails', async () => {
    let started: LocalWorker | undefined;
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          started = yield* acquireLocalWorker(stage, manifest, root, { watch: false });
          return yield* Effect.fail('the next step failed');
        }),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const child = started!.child;
    if (child.exitCode === null && child.signalCode === null)
      await new Promise((resolve) => child.once('exit', resolve));
    expect(child.signalCode ?? child.exitCode).not.toBeNull();
  });

  it('provisions the stage and returns bindings', () => {
    expect(stage.bindings.app).toBe('basic-app');
    expect(stage.bindings.stage).toBe('test');
    expect(stage.bindings.table).toBeTruthy();
    expect(stage.bindings.jobs?.queues).toEqual(['jobs']);
    expect(stage.result.workerFunction?.name).toBeTruthy();
  });

  it('runs a cron in the local worker, with its own timeout', async () => {
    const r = await dispatcher!.runCron('tick');
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(workerOutput).toContain('tick 30');
  });

  it('runs the jobs the SDK hands the dispatcher, now or when they come due', async () => {
    const job = (n: number) =>
      JSON.stringify({
        __platform: 'job',
        kind: 'queue',
        name: 'jobs',
        id: `m${n}`,
        attempt: 1,
        sentAt: Date.now(),
        body: { n },
      });
    const now = await fetch(dispatcher!.url, { method: 'POST', body: job(42) });
    expect(now.status).toBe(202);
    const later = await fetch(dispatcher!.url, {
      method: 'POST',
      body: job(43),
      headers: { 'x-platform-deliver-at': String(Date.now() + 1_500) },
    });
    expect(later.status).toBe(202);
    expect(dispatcher!.pending()).toBe(1);
    const deadline = Date.now() + 30_000;
    while (dispatcher!.pending() > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    while (!workerOutput.includes('hello from basic-app') && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 200));
    expect(workerOutput).toContain('hello from basic-app');
    expect(dispatcher!.pending()).toBe(0);
  });

  it('serves the app through the SDK server wrapper', async () => {
    const spawned = await spawnWebServer(stage, manifest, root, { watch: false });
    server = spawned.child;
    let output = '';
    server.stdout?.on('data', (c) => (output += c));
    server.stderr?.on('data', (c) => (output += c));
    await waitForPort(spawned.port, '127.0.0.1', 30_000).catch((err) => {
      throw new Error(`${(err as Error).message}\n${output}`);
    });
    const res = await fetch(`http://127.0.0.1:${spawned.port}/hello`);
    expect(await res.text()).toBe('hello from basic-app /hello');
    const health = await fetch(`http://127.0.0.1:${spawned.port}/__platform/health`);
    expect(health.status).toBe(200);
  });
});

// Realtime the way a browser meets it under `plat dev`: the config and the
// WebSocket through the local router, events published by the SDK with the
// stage's IAM credentials into the emulator's Event API.
describe.skipIf(!findEmulatorBinary())('local realtime on the AWS Emulator', () => {
  const realtimeManifest: ResolvedManifest = {
    ...manifest,
    name: 'basic-realtime',
    realtime: { subscribe: 'public', channels: ['board', 'boards/*'] },
  };
  let stage: LocalStage & { stop(): Promise<void> };
  let router: Server;
  let base: string;

  beforeAll(async () => {
    stage = await startLocalStage({ root, manifest: realtimeManifest, stage: 'test', port: 3998 });
    const realtime = stage.realtime!;
    const record = localRouteRecord({
      app: realtimeManifest.name,
      stage: 'test',
      deploymentId: stage.deploymentId,
      hasServer: false,
      hasStatic: true,
      serverRoutes: ['/api/'],
      spa: true,
      realtime: { namespace: realtime.config.namespace, subscribe: realtime.config.subscribe },
    });
    router = await startLocalRouter({ port: 0, state: () => ({ record, staticDir: root, realtime }) });
    base = `127.0.0.1:${(router.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    router?.close();
    await stage?.stop();
  });

  /** One publish through the SDK, in a process with the stage's environment, like the server. */
  const publish = (channel: string, event: unknown) =>
    promisify(execFile)(
      process.execPath,
      [join(FIXTURES, 'realtime-publish.ts'), channel, JSON.stringify(event)],
      { env: localEnv(stage, realtimeManifest), cwd: root },
    );

  it('serves the stage’s config at the realtime path', async () => {
    const config = (await (await fetch(`http://${base}${REALTIME_PATH}`)).json()) as RealtimeClientConfig;
    expect(config).toEqual(stage.realtime!.config);
    expect(config.namespace).toBe(stage.bindings.realtime?.namespace);
    expect(config.subscribe).toBe('public');
    expect(config.apiKey).toBeTruthy();
  });

  it('delivers an event published by the SDK to a WebSocket subscribed through the router', async () => {
    const config = stage.realtime!.config;
    const auth = { host: config.host, 'x-api-key': config.apiKey! };
    const header = Buffer.from(JSON.stringify(auth)).toString('base64url');
    const ws = new WebSocket(`ws://${base}${REALTIME_PATH}`, [APPSYNC_SUBPROTOCOL, `header-${header}`]);
    const received = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no event within 20 s')), 20_000);
      ws.addEventListener('error', () => reject(new Error('WebSocket error')));
      ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'connection_init' })));
      ws.addEventListener('message', (m) => {
        const msg = JSON.parse(String(m.data)) as { type: string; event?: string };
        if (msg.type === 'connection_ack')
          ws.send(
            JSON.stringify({
              type: 'subscribe',
              id: 's1',
              channel: channelPath(config.namespace, 'boards/*'),
              authorization: auth,
            }),
          );
        else if (msg.type === 'subscribe_success')
          publish('boards/b1', { stroke: 1 }).catch((err: Error) => reject(err));
        else if (msg.type === 'data') {
          clearTimeout(timer);
          // AppSync carries each event as one JSON string.
          resolve(JSON.parse(msg.event!));
        } else if (msg.type.endsWith('error')) reject(new Error(String(m.data)));
      });
    });
    try {
      expect(await received).toEqual({ stroke: 1 });
    } finally {
      ws.close();
    }
  });
});

// Mail the way `plat dev` handles it: the app's server sends with the SDK on a
// stage whose bindings say `local`, the send counts against the stage's limit
// in the emulator's telemetry table, and the message lands in the inbox the
// local router serves. Nothing reaches SES.
describe.skipIf(!findEmulatorBinary())('local email on the AWS Emulator', () => {
  const emailManifest: ResolvedManifest = {
    ...manifest,
    name: 'basic-email',
    // The fixture server sends what it's given; paths resolve from the app's root.
    web: { ...manifest.web!, server: '../email-server.ts' },
    email: { name: 'Basic', dailyLimit: 2, keepBodies: false },
  };
  let stage: LocalStage & { stop(): Promise<void> };
  let router: Server;
  let server: ChildProcess | undefined;
  let base: string;
  const inbox = createInbox({ app: emailManifest.name });
  const state: LocalRouterState = {
    record: localRouteRecord({
      app: emailManifest.name,
      stage: 'test',
      deploymentId: 'd-email',
      hasServer: true,
      hasStatic: true,
      serverRoutes: ['/api/'],
      spa: true,
    }),
    staticDir: root,
  };

  beforeAll(async () => {
    stage = await startLocalStage({ root, manifest: emailManifest, stage: 'test', port: 3997 });
    router = await startLocalRouter({ port: 0, state: () => state, inbox });
    const port = (router.address() as AddressInfo).port;
    base = `http://127.0.0.1:${port}`;
    const spawned = await spawnWebServer(stage, emailManifest, root, {
      watch: false,
      mailUrl: localMailUrl(base),
    });
    server = spawned.child;
    let output = '';
    server.stdout?.on('data', (c) => (output += c));
    server.stderr?.on('data', (c) => (output += c));
    await waitForPort(spawned.port, '127.0.0.1', 30_000).catch((err) => {
      throw new Error(`${(err as Error).message}\n${output}`);
    });
    state.server = { host: '127.0.0.1', port: spawned.port };
  });

  afterAll(async () => {
    inbox.close();
    server?.kill('SIGTERM');
    router?.close();
    await stage?.stop();
  });

  const send = async (message: object) => {
    const res = await fetch(`${base}/api/send`, { method: 'POST', body: JSON.stringify(message) });
    return { status: res.status, body: (await res.json()) as { id?: string; reason?: string } };
  };

  it('binds the stage to its tenant in local mode', () => {
    expect(stage.bindings.email).toMatchObject({
      mode: 'local',
      name: 'Basic',
      tenant: 'basic-email--test',
      dailyLimit: 2,
      usageTable: stage.platform.telemetryTable,
    });
    expect(stage.bindings.email?.from).toMatch(/^basic-email--test@mail\./);
  });

  it('shows what the server sends in the inbox, and counts it against the daily limit', async () => {
    const sent = await send({
      to: ['alice@example.com'],
      subject: 'Welcome to Basic',
      text: 'Hello Alice',
      html: '<p>Hello <b>Alice</b></p>',
    });
    expect(sent.status).toBe(200);

    const list = (await (await fetch(`${base}${EMAIL_INBOX_PATH}/messages`)).json()) as {
      messages: CapturedEmail[];
    };
    expect(list.messages).toEqual([
      {
        id: sent.body.id,
        at: expect.any(String) as unknown,
        app: 'basic-email',
        stage: 'test',
        from: `"Basic" <${stage.bindings.email!.from}>`,
        // A reserved test domain: deployed stages would skip it, the inbox shows it.
        to: ['alice@example.com'],
        replyTo: [],
        subject: 'Welcome to Basic',
        text: 'Hello Alice',
        html: '<p>Hello <b>Alice</b></p>',
      },
    ]);
    const page = await (await fetch(`${base}${EMAIL_INBOX_PATH}`)).text();
    expect(page).toContain('Welcome to Basic');
    const body = await (await fetch(`${base}${EMAIL_INBOX_PATH}/${sent.body.id}/html`)).text();
    expect(body).toContain('<p>Hello <b>Alice</b></p>');

    // The limit is 2 recipients a day: one is left, so two more are refused and nothing arrives.
    const refused = await send({ to: ['b@example.com', 'c@example.com'], subject: 'Two', text: 'x' });
    expect(refused).toMatchObject({ status: 409, body: { reason: 'daily-limit' } });
    expect((await send({ to: 'b@example.com', subject: 'One more', text: 'x' })).status).toBe(200);
    expect(inbox.messages().map((m) => m.subject)).toEqual(['One more', 'Welcome to Basic']);
  });
});

// Public stores the way a browser meets them under `plat dev`: files in the
// emulator's storage bucket, served by the local router with the edge's headers.
describe.skipIf(!findEmulatorBinary())('local public stores on the AWS Emulator', () => {
  const filesManifest: ResolvedManifest = {
    ...manifest,
    name: 'basic-files',
    storage: ['uploads', 'snapshots'],
    storageOptions: { uploads: { public: false }, snapshots: { public: true } },
  };
  let stage: LocalStage & { stop(): Promise<void> };
  let router: Server;
  let base: string;

  beforeAll(async () => {
    stage = await startLocalStage({ root, manifest: filesManifest, stage: 'test', port: 3996 });
    const record = localRouteRecord({
      app: filesManifest.name,
      stage: 'test',
      deploymentId: stage.deploymentId,
      hasServer: false,
      hasStatic: true,
      serverRoutes: ['/api/'],
      spa: true,
      publicStores: publicStores(filesManifest),
    });
    const publicFiles = stage.publicFiles!;
    router = await startLocalRouter({ port: 0, state: () => ({ record, staticDir: root, publicFiles }) });
    base = `http://127.0.0.1:${(router.address() as AddressInfo).port}`;
    const s3 = Context.get(stage.services, Aws).clients.s3;
    await s3.send(
      new PutObjectCommand({
        Bucket: stage.bindings.storage!.bucket,
        Key: `${stage.bindings.storage!.publicPrefix}snapshots/fires/latest.json`,
        Body: '{"fires":3}',
        ContentType: 'application/json',
        CacheControl: 'public, max-age=60',
      }),
    );
  });

  afterAll(async () => {
    router?.close();
    await stage?.stop();
  });

  it('serves a public store’s files from the emulator', async () => {
    expect(stage.bindings.storage?.public).toEqual(['snapshots']);
    const res = await fetch(`${base}${STORAGE_PATH}snapshots/fires/latest.json`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ fires: 3 });
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');

    const part = await fetch(`${base}${STORAGE_PATH}snapshots/fires/latest.json`, {
      headers: { range: 'bytes=0-1' },
    });
    expect(part.status).toBe(206);
    expect(await part.text()).toBe('{"');
    const etag = res.headers.get('etag')!;
    const again = await fetch(`${base}${STORAGE_PATH}snapshots/fires/latest.json`, {
      headers: { 'if-none-match': etag },
    });
    expect(again.status).toBe(304);
  });

  it('answers 404 for missing files and private stores', async () => {
    expect((await fetch(`${base}${STORAGE_PATH}snapshots/fires/nope.json`)).status).toBe(404);
    expect((await fetch(`${base}${STORAGE_PATH}uploads/a.json`)).status).toBe(404);
  });

  it('takes browser uploads and downloads through the router’s relay, which the emulator refuses straight', async () => {
    // Signed as the SDK signs upload URLs.
    const s3 = Context.get(stage.services, Aws).clients.s3;
    const key = `${stage.bindings.storage!.prefix}uploads/covers/a.png`;
    const signed = await getSignedUrl(
      s3,
      new PutObjectCommand({ Bucket: stage.bindings.storage!.bucket, Key: key, ContentType: 'image/png' }),
      { expiresIn: 300 },
    );
    let relayPort = 0;
    const relayRouter = await startLocalRouter({
      port: 0,
      state: () => ({
        record: localRouteRecord({
          app: filesManifest.name,
          stage: 'test',
          deploymentId: 'd',
          hasServer: false,
          hasStatic: false,
          serverRoutes: [],
          spa: false,
        }),
      }),
      intercept: [
        async (req, res, url) => {
          if (url.pathname !== DEV_STORAGE_PATH) return false;
          await relayStorage(req, res, url, {
            endpoint: stage.conn.endpoint,
            ca: readFileSync(stage.conn.caFile),
            port: relayPort,
          });
          return true;
        },
      ],
    });
    relayPort = (relayRouter.address() as AddressInfo).port;
    const origin = `http://${filesManifest.name}.localhost:${relayPort}`;
    const body = new Uint8Array([137, 80, 78, 71]);
    try {
      // What a browser sends straight to the presigned URL: the emulator refuses its Origin.
      const straight = await new Promise<number>((resolve, reject) => {
        const req = httpsRequest(
          signed,
          {
            method: 'PUT',
            headers: { origin, 'content-type': 'image/png' },
            ca: readFileSync(stage.conn.caFile),
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.once('error', reject);
        req.end(body);
      });
      expect(straight).toBe(403);

      const relayed = await fetch(
        `http://127.0.0.1:${relayPort}${DEV_STORAGE_PATH}?to=${encodeURIComponent(signed)}`,
        { method: 'PUT', headers: { origin, 'content-type': 'image/png' }, body },
      );
      expect(relayed.status).toBe(200);
      expect(relayed.headers.get('access-control-allow-origin')).toBe(origin);
      const stored = await s3.send(
        new GetObjectCommand({ Bucket: stage.bindings.storage!.bucket, Key: key }),
      );
      expect(stored.ContentType).toBe('image/png');
      expect(await stored.Body!.transformToByteArray()).toEqual(body);

      // A script's download carries an Origin too (`Vault.openFile` fetches the sealed bytes).
      const download = await getSignedUrl(
        s3,
        new GetObjectCommand({ Bucket: stage.bindings.storage!.bucket, Key: key }),
        { expiresIn: 300 },
      );
      const fetched = await fetch(
        `http://127.0.0.1:${relayPort}${DEV_STORAGE_PATH}?to=${encodeURIComponent(download)}`,
        { headers: { origin } },
      );
      expect(fetched.status).toBe(200);
      expect(fetched.headers.get('access-control-allow-origin')).toBe(origin);
      expect(fetched.headers.get('content-type')).toBe('image/png');
      expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(body);
    } finally {
      relayRouter.close();
    }
  });
});

describe.skipIf(!findEmulatorBinary())('local analytics on the AWS Emulator', () => {
  const measured: ResolvedManifest = {
    ...manifest,
    name: 'basic-analytics',
    analytics: { events: [], replay: 1 },
    flags: { beta: {} },
  };
  const printed: TelemetryEvent[] = [];
  let stage: LocalStage & { stop(): Promise<void> };
  let router: Server;
  let base: string;

  beforeAll(async () => {
    stage = await startLocalStage({
      root,
      manifest: measured,
      stage: 'test',
      port: 3995,
      flags: { beta: true },
    });
    const record = localRouteRecord({
      app: measured.name,
      stage: 'test',
      deploymentId: stage.deploymentId,
      hasServer: false,
      hasStatic: true,
      serverRoutes: ['/api/'],
      spa: true,
      analytics: { replay: 1 },
    });
    const analytics = startLocalAnalytics(stage, measured, {
      flags: { beta: true },
      ca: readFileSync(stage.conn.caFile),
      print: (line) => printed.push(line),
      onError: (e) => {
        throw e;
      },
    });
    router = await startLocalRouter({ port: 0, state: () => ({ record, staticDir: root, analytics }) });
    base = `http://127.0.0.1:${(router.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    router?.close();
    await stage?.stop();
  });

  it('binds the agent and the run’s flags', () => {
    expect(stage.bindings.analytics?.agent).toMatch(/^\/__platform\/page\.[A-Za-z0-9_-]+\.js$/);
    expect(stage.bindings.flags).toEqual({ table: stage.platform.telemetryTable, local: { beta: true } });
  });

  it('answers beacons like the platform’s ingest, into the stage’s browser log group', async () => {
    const send = (body: unknown) =>
      fetch(`${base}${BEACON_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Firefox/133.0',
        },
        body: JSON.stringify(body),
      });
    const view = { t: 'view', ts: Date.now(), view: '0123456789abcdef', trace: 'a'.repeat(32), path: '/' };
    const res = await send({ v: 1, rev: stage.deploymentId, e: [view] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ViewResponse;
    expect(body).toMatchObject({ n: 1, flags: { beta: true }, replay: true });
    const err = { t: 'err', ts: Date.now(), path: '/', name: 'TypeError', message: 'boom', via: 'error' };
    expect((await send({ v: 1, rev: stage.deploymentId, sid: body.sid, e: [err] })).status).toBe(204);
    expect(printed.map((l) => l.t)).toEqual(['view', 'err']);

    const logs = Context.get(stage.services, Aws).clients.logs;
    const group = names.logGroup(measured.name, 'test', 'browser');
    const streams = await logs.send(new DescribeLogStreamsCommand({ logGroupName: group }));
    const events = await logs.send(
      new GetLogEventsCommand({
        logGroupName: group,
        logStreamName: streams.logStreams![0]!.logStreamName,
        startFromHead: true,
      }),
    );
    expect(events.events?.map((e) => (JSON.parse(e.message!) as { t: string }).t)).toEqual(['view', 'err']);
    logs.destroy();
  });
});
