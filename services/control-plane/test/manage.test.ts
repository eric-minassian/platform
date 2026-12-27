import { assert, describe, it } from '@effect/vitest';
import {
  type BoardChart,
  JOB_PAYLOAD_MAX_BYTES,
  type JobPayload,
  type LogEvent,
  payloadJsonSchema,
  REALTIME_MAX_EVENT_BYTES,
  type StoredObjectInfo,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Option, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { memoryDynamo } from '../src/aws/memory.ts';
import { RealtimeFailed } from '../src/channels.ts';
import {
  apiTest,
  ciRun,
  configuredDeployment,
  dataOver,
  liveShop,
  memoryState,
  platform,
  prodStage,
  refusal,
  runtime,
  shop,
  type TestServices,
  testServices,
} from './support.ts';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const params = { app: AppName.make('shop') };
const here = { params, query: {} };
const named = (name: string) => ({ params: { ...params, name }, query: {} });

/** Shop on prod with one of everything the console can change by hand. */
const CONFIG = {
  db: true,
  web: { server: 'src/server.ts' },
  worker: { entry: 'src/worker.ts' },
  queues: { digests: {} },
  events: ['item.saved'],
  crons: { refresh: 'rate(1 hour)' },
  storage: { covers: { public: true }, exports: { expireAfterDays: 30 } },
  secrets: ['API_KEY', 'RANKING_KEY'],
  email: true,
  realtime: { subscribe: 'public', channels: { 'board/*': {}, news: {} } },
};
const SCHEMAS = {
  queues: { digests: payloadJsonSchema(Schema.Struct({ user: Schema.String })) },
  events: {},
  channels: { 'board/*': payloadJsonSchema(Schema.Struct({ x: Schema.Finite })) },
};

const setup = Effect.fnUntraced(function* (options: Omit<TestServices, 'store'> = {}) {
  yield* TestClock.setTime(NOW);
  const db = memoryDynamo();
  const live = configuredDeployment('d1', CONFIG);
  const { as } = yield* apiTest(
    testServices({
      ...options,
      store: memoryState(
        {
          apps: [shop],
          stages: [prodStage()],
          deployments: [{ ...live, manifest: { ...live.manifest!, schemas: SCHEMAS } }],
        },
        db,
      ),
    }),
  );
  const bob = as('bob');
  const recorded = Effect.map(bob.changes.activity(here), ({ events }) =>
    events.filter((e) => e.kind !== 'deploy'),
  );
  return { db, as, bob, recorded };
});

/** A line as the logs answer it: what the platform's own fields say isn't what's tested. */
const logLine = (line: Record<string, unknown>) => line as unknown as LogEvent;

const messageOf = (call: Effect.Effect<unknown, unknown>) =>
  Effect.map(Effect.flip(call), (e) => (e as { readonly message: string }).message);

describe('files', () => {
  const info = (key: string, size: number): StoredObjectInfo => ({ key, size });

  it.effect('records what an upload left, and has the edge drop what it replaced', () =>
    Effect.gen(function* () {
      const invalidated: ReadonlyArray<string>[] = [];
      const { bob, recorded } = yield* setup({
        files: {
          // `b` never arrived.
          present: (_store, keys) =>
            Effect.succeed(keys.filter((k) => !k.endsWith('b.webp')).map((k) => info(k, 1536))),
          invalidate: (_store, keys) => Effect.sync(() => void invalidated.push(keys)),
        },
      });
      const uploaded = (store: string, keys: string[], replaced?: string[]) =>
        bob.manage.storageUploaded({ ...here, payload: { store, keys, ...(replaced ? { replaced } : {}) } });
      yield* uploaded('covers', ['items/a.webp', 'items/b.webp', 'items/c.webp'], ['items/a.webp']);
      assert.deepStrictEqual(invalidated, [['items/a.webp']]);
      const [event] = yield* recorded;
      assert.deepStrictEqual(
        [event?.kind, event?.target, event?.count, event?.note],
        ['storage.put', 'covers', 2, '3.0 KB, 1 replaced'],
      );
      // A private store has nothing at the edge.
      yield* uploaded('exports', ['a.csv'], ['a.csv']);
      assert.lengthOf(invalidated, 1);
      assert.strictEqual(yield* messageOf(uploaded('covers', ['b.webp'])), 'the file uploaded not found');
      assert.deepStrictEqual(yield* refusal(uploaded('old', ['a'])), ['NotFound', 'not_found']);
      assert.deepStrictEqual(yield* refusal(uploaded('covers', ['../a'])), ['BadRequest', 'bad_request']);
    }),
  );

  it.effect('deletes files, and says which and how large', () =>
    Effect.gen(function* () {
      const removed: ReadonlyArray<string>[] = [];
      const invalidated: ReadonlyArray<string>[] = [];
      const { bob, recorded } = yield* setup({
        files: {
          present: (_store, keys) => Effect.succeed(keys.map((k) => info(k, 2048))),
          remove: (_store, keys) => Effect.sync(() => void removed.push(keys)),
          invalidate: (_store, keys) => Effect.sync(() => void invalidated.push(keys)),
        },
      });
      const remove = (store: string, keys: string[]) =>
        bob.manage.storageDelete({ ...here, payload: { store, keys } });
      yield* remove('covers', ['items/a.webp', 'items/a.webp']);
      const [event] = yield* recorded;
      assert.deepStrictEqual([removed, invalidated], [[['items/a.webp']], [['items/a.webp']]]);
      assert.deepStrictEqual(
        [event?.kind, event?.target, event?.note],
        ['storage.delete', 'covers/items/a.webp', '2.0 KB'],
      );
      assert.deepStrictEqual(yield* refusal(remove('old', ['a'])), ['NotFound', 'not_found']);
    }),
  );

  it.effect('counts each declared store, with how long it keeps files', () =>
    Effect.gen(function* () {
      const { bob } = yield* setup({
        files: {
          usage: (store, prefix = '') =>
            Effect.succeed({
              total: { prefix, files: store.store === 'covers' ? 3 : 1, bytes: 10, exact: true },
              folders: [],
            }),
        },
      });
      const usage = (query: { store?: string; prefix?: string }) =>
        bob.manage.storageUsage({ params, query });
      assert.deepStrictEqual(
        (yield* usage({})).stores.map((s) => [s.store, s.public, s.expireAfterDays, s.total.files]),
        [
          ['covers', true, undefined, 3],
          ['exports', false, 30, 1],
        ],
      );
      assert.deepStrictEqual(
        (yield* usage({ store: 'covers', prefix: 'items/' })).stores.map((s) => s.total.prefix),
        ['items/'],
      );
      assert.deepStrictEqual(yield* refusal(usage({ prefix: 'items/' })), ['BadRequest', 'bad_request']);
      assert.deepStrictEqual(yield* refusal(usage({ store: 'old' })), ['NotFound', 'not_found']);
    }),
  );

  it.effect('gives a public store’s file the address it’s served at', () =>
    Effect.gen(function* () {
      const { bob } = yield* setup({
        files: {
          object: (_store, key) => Effect.succeed({ ...info(key, 1), url: 'https://signed.example' }),
        },
      });
      const object = (store: string) =>
        bob.manage.storageObject({ params, query: { store, key: 'items/a b.webp' } });
      assert.strictEqual(
        (yield* object('covers')).publicUrl,
        'https://shop.example.com/__platform/storage/covers/items/a%20b.webp',
      );
      assert.isUndefined((yield* object('exports')).publicUrl);
    }),
  );
});

describe('messages and events', () => {
  /** What was sent, and the runs the logs have by their trace. */
  type Run = { kind?: 'event'; payload?: string; payloadCut?: true };
  const sending = (runs: Record<string, Run | Run[]> = {}) => {
    const sent: Array<{ job: JobPayload; delay: number | undefined }> = [];
    const looked: unknown[] = [];
    return {
      sent,
      looked,
      options: {
        queues: {
          send: (_app, _stage, _manifest, job, delay) => Effect.sync(() => void sent.push({ job, delay })),
        },
        logs: {
          trace: ({ trace, from, to }) =>
            Effect.sync(() => {
              looked.push([trace, to - from]);
              const run = runs[trace];
              return (run ? [run].flat() : []).map((r) =>
                logLine({ t: 'job', kind: 'queue', name: 'digests', trace, ...r }),
              );
            }),
        },
      } satisfies TestServices,
    };
  };

  it.effect('sends a queue what the app would, checked against its schema', () =>
    Effect.gen(function* () {
      const { sent, options } = sending();
      const { bob, recorded } = yield* setup(options);
      const send = (payload: object) => bob.manage.sendMessage({ ...named('digests'), payload });
      const { trace, bytes } = yield* send({ payload: { user: 'u1' }, delaySeconds: 60 });
      const [message] = sent;
      assert.deepInclude(message?.job, {
        kind: 'queue',
        name: 'digests',
        attempt: 1,
        body: { user: 'u1' },
        trace,
        sentAt: NOW,
      });
      assert.strictEqual(message?.delay, 60);
      assert.isAbove(bytes, 0);
      const [event] = yield* recorded;
      assert.deepStrictEqual(
        [event?.kind, event?.target, event?.trace, event?.note],
        ['job.send', 'digests', trace, undefined],
      );

      assert.strictEqual(
        yield* messageOf(send({ payload: {} })),
        'payload doesn’t fit its schema: user is required',
      );
      assert.strictEqual(yield* messageOf(send({})), 'payload is missing: the JSON to send');
      assert.deepStrictEqual(
        yield* refusal(bob.manage.sendMessage({ ...named('nope'), payload: { payload: 1 } })),
        ['NotFound', 'not_found'],
      );
      assert.lengthOf(sent, 1);
    }),
  );

  it.effect('never writes the platform’s own jobs, which act on any app’s stages', () =>
    Effect.gen(function* () {
      const { sent, options } = sending();
      const { as } = yield* apiTest(
        testServices({ ...options, store: memoryState({ apps: [{ ...shop, name: 'platform' }] }) }),
      );
      const own = (name: string) => ({ params: { app: AppName.make('platform'), name }, query: {} });
      const payload = { payload: { kind: 'destroy', app: 'vault', stage: 'prod' } };
      for (const member of ['bob', 'ada']) {
        const { manage } = as(member);
        for (const call of [
          manage.sendMessage({ ...own('stages'), payload }),
          manage.publishEvent({ ...own('any'), payload }),
          manage.invokeJob({ ...own('rollback'), payload }),
        ])
          assert.deepStrictEqual(yield* refusal(call), ['Forbidden', 'platform_owned']);
      }
      assert.isEmpty(sent);
    }),
  );

  it.effect('publishes an event now, of any JSON when it has no schema', () =>
    Effect.gen(function* () {
      const { sent, options } = sending();
      const { bob } = yield* setup(options);
      const publish = (payload: object) => bob.manage.publishEvent({ ...named('item.saved'), payload });
      yield* publish({ payload: { any: 1 } });
      assert.deepInclude(sent[0]?.job, { kind: 'event', name: 'item.saved', detail: { any: 1 } });
      assert.deepStrictEqual(yield* refusal(publish({ payload: 1, delaySeconds: 5 })), [
        'BadRequest',
        'bad_request',
      ]);
      assert.deepStrictEqual(yield* refusal(publish({ payload: 'x'.repeat(JOB_PAYLOAD_MAX_BYTES) })), [
        'BadRequest',
        'payload_too_large',
      ]);
    }),
  );

  it.effect('runs again what a run was given, when its line has all of it', () =>
    Effect.gen(function* () {
      const { sent, looked, options } = sending({
        whole: { payload: '{"user":"u9"}' },
        cut: { payload: '{"user":"u', payloadCut: true },
        silent: {},
        old: { payload: '{"was":1}' },
        // Failed once, then retried.
        retried: [{ payload: '{"user":"u1"}' }, { payload: '{"user":"u1"}' }],
        batch: [{ payload: '{"user":"u1"}' }, { payload: '{"user":"u2"}' }],
        // An event of the same name, sent by the same request.
        both: [{ kind: 'event', payload: '{"user":"u1"}' }, { payload: '{"user":"u2"}' }],
        event: { kind: 'event', payload: '{"user":"u1"}' },
      });
      const { bob, recorded } = yield* setup(options);
      const rerun = (rerunOf: string) =>
        bob.manage.sendMessage({ ...named('digests'), payload: { rerunOf } });
      yield* rerun('whole');
      assert.deepInclude(sent[0]?.job, { body: { user: 'u9' } });
      assert.deepStrictEqual(looked[0], ['whole', 30 * 86_400_000]);
      assert.strictEqual((yield* recorded)[0]?.note, 'Rerun of whole');

      assert.include(yield* messageOf(rerun('cut')), 'only the start of its payload');
      assert.include(yield* messageOf(rerun('silent')), 'didn’t log its payload');
      assert.include(yield* messageOf(rerun('gone')), 'no run of the queue digests has the trace gone');
      assert.include(yield* messageOf(rerun('event')), 'no run of the queue digests has the trace event');
      assert.include(yield* messageOf(rerun('batch')), 'several runs of digests, given different payloads');
      // What an older version sent doesn't fit what the queue takes now.
      assert.include(yield* messageOf(rerun('old')), 'doesn’t fit its schema');
      assert.lengthOf(sent, 1);

      yield* rerun('retried');
      yield* rerun('both');
      assert.deepStrictEqual(
        sent.slice(1).map((s) => s.job.body),
        [{ user: 'u1' }, { user: 'u2' }],
      );
    }),
  );
});

describe('realtime', () => {
  it.effect('publishes on a declared channel, or one its pattern covers', () =>
    Effect.gen(function* () {
      const published: unknown[] = [];
      const { bob, recorded } = yield* setup({
        channels: {
          publish: (app, stage, channel, event) =>
            channel === 'board/closed'
              ? Effect.fail(new RealtimeFailed({ message: 'AppSync refused the event: too fast' }))
              : Effect.sync(() => void published.push([app, stage, channel, event])),
        },
      });
      const publish = (channel: string, event: unknown) =>
        bob.manage.publishRealtime({ ...here, payload: { channel, event } });
      yield* publish('board/7', { x: 1 });
      assert.deepStrictEqual(published, [['shop', 'prod', 'board/7', '{"x":1}']]);
      const [event] = yield* recorded;
      assert.deepStrictEqual(
        [event?.kind, event?.target, event?.note],
        ['realtime.publish', 'board/7', '7 bytes'],
      );

      assert.strictEqual(
        yield* messageOf(publish('board/7', { x: 'one' })),
        'event doesn’t fit its schema: x: Expected number',
      );
      assert.strictEqual(
        yield* messageOf(publish('chat', 1)),
        'shop/prod declares no channel chat: it has board/*, news',
      );
      // A pattern is for listening: an event goes to one channel.
      assert.deepStrictEqual(yield* refusal(publish('board/*', { x: 1 })), ['NotFound', 'not_found']);
      assert.deepStrictEqual(yield* refusal(publish('news', 'x'.repeat(REALTIME_MAX_EVENT_BYTES))), [
        'BadRequest',
        'payload_too_large',
      ]);
      assert.strictEqual(
        yield* messageOf(publish('board/closed', { x: 1 })),
        'AppSync refused the event: too fast',
      );
      assert.lengthOf(yield* recorded, 1);
    }),
  );
});

describe('email', () => {
  const sent = (minutes: number, to: string, status: string) => {
    const at = new Date(NOW - minutes * 60_000).toISOString();
    const id = `m${minutes}`;
    return {
      pk: telemetryKeys.emailMessages('shop', 'prod'),
      sk: `${at}#${id}`,
      id,
      ts: at,
      to,
      subject: `Hello ${id}`,
      status,
      events: [{ type: 'sent', ts: at }],
      body: false,
    };
  };

  it.effect('lists what was sent, newest first, by address and by status', () =>
    Effect.gen(function* () {
      const { db, bob } = yield* setup();
      for (const row of [
        sent(1, 'Lee@Example.com', 'delivered'),
        sent(2, 'sam@example.com', 'bounced'),
        sent(3, 'lee@example.org', 'bounced'),
      ])
        db.put(runtime.telemetryTable, row);
      const list = (query: Parameters<typeof bob.manage.emailMessages>[0]['query']) =>
        bob.manage.emailMessages({ params, query });
      const ids = (query: Parameters<typeof list>[0]) =>
        Effect.map(list(query), (r) => r.messages.map((m) => m.id));
      assert.deepStrictEqual(yield* ids({}), ['m1', 'm2', 'm3']);
      assert.deepStrictEqual(yield* ids({ to: 'lee@' }), ['m1', 'm3']);
      assert.deepStrictEqual(yield* ids({ to: 'lee', status: 'bounced' }), ['m3']);
      const first = yield* list({ limit: 2 });
      assert.deepStrictEqual(
        (yield* list({ limit: 2, cursor: first.cursor })).messages.map((m) => m.id),
        ['m3'],
      );
      assert.deepStrictEqual(yield* refusal(list({ cursor: 'x' })), ['BadRequest', 'bad_request']);
    }),
  );

  it.effect('never lists what another app sent, which had the name before', () =>
    Effect.gen(function* () {
      const { db, bob } = yield* setup();
      const before = Math.ceil((NOW - Date.parse(shop.createdAt)) / 60_000) + 1;
      for (const row of [sent(1, 'lee@example.com', 'sent'), sent(before, 'sam@example.com', 'sent')])
        db.put(runtime.telemetryTable, row);
      const { messages } = yield* bob.manage.emailMessages({ params, query: {} });
      assert.deepStrictEqual(
        messages.map((m) => m.to),
        ['lee@example.com'],
      );
    }),
  );

  it.effect('looks through as many messages however large they are', () =>
    Effect.gen(function* () {
      const { db, bob } = yield* setup();
      // Over 4 MB of them, in fewer than a filtered read looks at.
      for (let i = 0; i < 700; i++)
        db.put(runtime.telemetryTable, {
          ...sent(i, 'sam@example.com', 'delivered'),
          text: 'x'.repeat(8_000),
        });
      db.put(runtime.telemetryTable, sent(700, 'lee@example.com', 'delivered'));
      const { messages } = yield* bob.manage.emailMessages({ params, query: { to: 'lee' } });
      assert.deepStrictEqual(
        messages.map((m) => m.id),
        ['m700'],
      );
    }),
  );

  it.effect('says why there is no body', () =>
    Effect.gen(function* () {
      const { bob } = yield* setup({
        email: {
          body: (_app, _stage, id) =>
            Effect.succeed(id === 'kept' ? Option.some({ html: '<p>Hi</p>' }) : Option.none()),
        },
      });
      const body = (id: string) => bob.manage.emailBody({ params: { ...params, id }, query: {} });
      assert.deepStrictEqual(yield* body('kept'), { html: '<p>Hi</p>' });
      assert.include(yield* messageOf(body('m1')), 'email.keepBodies in plat.config.ts');
    }),
  );

  it.effect('puts an address on the list and pauses sending, each in the activity', () =>
    Effect.gen(function* () {
      const asked: string[] = [];
      const { bob, recorded } = yield* setup({
        email: {
          suppress: (_app, stage, address, reason) =>
            Effect.sync(() => {
              asked.push(`${stage} ${address} ${reason}`);
              return { address, reason, since: new Date(NOW).toISOString() };
            }),
          pause: () => Effect.succeed({ status: 'paused', pausedBy: 'manual' }),
        },
      });
      const suppress = (address: string, reason?: 'bounce' | 'complaint') =>
        bob.manage.suppress({ ...here, payload: { address, ...(reason ? { reason } : {}) } });
      assert.strictEqual((yield* suppress('lee@example.com')).address, 'lee@example.com');
      yield* suppress('kim@example.com', 'complaint');
      assert.deepStrictEqual(yield* refusal(suppress('nobody')), ['BadRequest', 'bad_request']);
      assert.deepStrictEqual(asked, ['prod lee@example.com bounce', 'prod kim@example.com complaint']);
      assert.deepStrictEqual(yield* bob.manage.pauseEmail(here), { status: 'paused', pausedBy: 'manual' });
      assert.deepStrictEqual(
        (yield* recorded)
          .map((e) => [e.kind, e.target])
          .toSorted((a, b) => String(a[1]).localeCompare(String(b[1]))),
        [
          ['email.suppress', 'kim@example.com'],
          ['email.suppress', 'lee@example.com'],
          ['email.pause', undefined],
        ],
      );
    }),
  );
});

describe('secrets', () => {
  it.effect('say who set them and what they’re for, never what they are', () =>
    Effect.gen(function* () {
      const { bob, as } = yield* setup({
        secrets: {
          put: () => Effect.void,
          list: () =>
            Effect.succeed([
              { name: 'API_KEY', scope: 'stage' as const, updatedAt: '2026-12-10T12:00:00.000Z' },
              { name: 'SHARED', scope: 'shared' as const, updatedAt: '2026-12-10T12:00:00.000Z' },
              { name: 'OLD', scope: 'stage' as const, updatedAt: '2026-01-01T00:00:00.000Z' },
            ]),
        },
      });
      const put = (who: typeof bob, name: string, scope?: 'shared') =>
        who.manage.putSecret({
          params: { ...params, name },
          query: scope ? { scope } : {},
          payload: { value: Redacted.make('hunter2') },
        });
      yield* put(bob, 'API_KEY');
      yield* put(as('ada'), 'SHARED', 'shared');
      // The same name for the stage alone isn't who set the shared one.
      yield* TestClock.adjust('1 minute');
      yield* put(bob, 'SHARED');
      const answer = yield* bob.manage.secrets(here);
      assert.deepStrictEqual(
        answer.secrets.map((s) => [s.name, s.updatedBy]),
        [
          ['API_KEY', 'bob'],
          ['SHARED', 'ada'],
          ['OLD', undefined],
        ],
      );
      assert.deepStrictEqual(answer.missing, ['RANKING_KEY']);
      assert.notInclude(JSON.stringify([answer, yield* bob.changes.activity(here)]), 'hunter2');
    }),
  );
});

describe('the board', () => {
  const chart: BoardChart = {
    id: 'c1',
    title: 'Requests',
    view: { kind: 'metrics', queries: [{ id: 'a', metric: 'requests', stat: 'count' }], chart: 'bar' },
  };

  it.effect('starts with what the app declares, and keeps what someone saved', () =>
    Effect.gen(function* () {
      const { bob, as, recorded } = yield* setup();
      const save = (who: typeof bob, charts: ReadonlyArray<BoardChart>, base?: string) =>
        who.observe.saveBoard({ params, payload: { charts, ...(base ? { base } : {}) } });
      const start = yield* bob.observe.board(here);
      assert.isFalse(start.saved);
      assert.includeMembers(
        start.charts.map((c) => c.id),
        ['requests', 'jobs', 'realtime'],
      );

      const saved = yield* save(bob, [chart]);
      assert.deepStrictEqual([saved.saved, saved.updatedBy], [true, 'bob']);
      assert.deepStrictEqual((yield* bob.observe.board(here)).charts, [chart]);
      assert.deepStrictEqual(
        (yield* recorded).map((e) => [e.kind, e.target, e.note]),
        [['app.update', 'metrics board', '1 chart']],
      );

      // ada opened it before anyone had saved one, and then before bob's.
      assert.deepStrictEqual(yield* refusal(save(as('ada'), [])), ['Conflict', 'changed']);
      yield* TestClock.adjust('1 minute');
      yield* save(as('ada'), [], saved.updatedAt);
      assert.deepStrictEqual(yield* refusal(save(bob, [chart], saved.updatedAt)), ['Conflict', 'changed']);
    }),
  );

  it.effect('takes no chart the explorer couldn’t draw', () =>
    Effect.gen(function* () {
      const { bob } = yield* setup();
      const save = (charts: ReadonlyArray<BoardChart>) =>
        bob.observe.saveBoard({ params, payload: { charts } });
      assert.strictEqual(yield* messageOf(save([chart, chart])), 'two charts have the id c1');
      const wrong = {
        ...chart.view,
        queries: [{ id: 'a', metric: 'requests', stat: 'p95' }],
      } as BoardChart['view'];
      assert.include(yield* messageOf(save([{ ...chart, view: wrong }])), 'Requests, query a: ');
    }),
  );
});

describe('domains', () => {
  it.effect('checks prod’s own names and every live stage’s', () =>
    Effect.gen(function* () {
      const asked: unknown[] = [];
      const { as } = yield* apiTest(
        testServices({
          settings: {
            platform: {
              ...platform,
              hosts: { 'go.example.org': { app: 'shop' }, 'www.example.org': { app: 'other' } },
            },
          },
          store: memoryState({
            ...liveShop(),
            stages: [
              prodStage(),
              prodStage({ stage: 'pr-7', host: 'shop-pr-7.example.com', preview: true }),
              prodStage({ stage: 'pr-1', host: 'shop-pr-1.example.com', status: 'destroyed' }),
              // Never got as far as a route.
              prodStage({ stage: 'pr-9', host: 'shop-pr-9.example.com', route: undefined }),
            ],
          }),
          domains: { check: (hosts) => Effect.sync(() => (asked.push(...hosts), [])) },
        }),
      );
      yield* as('bob').stages.domains({ params });
      assert.deepStrictEqual(
        (asked as Array<{ host: string; stage: string; own: boolean }>)
          .map((h) => [h.host, h.stage, h.own])
          .toSorted(([a], [b]) => String(a).localeCompare(String(b))),
        [
          ['go.example.org', 'prod', false],
          ['shop-pr-7.example.com', 'pr-7', true],
          ['shop.example.com', 'prod', true],
        ],
      );
    }),
  );
});

describe('what a deployment did', () => {
  it.effect('is measured from when it went live to when the next one did, or a rollback', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const asked: unknown[] = [];
      const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
      const deployment = (id: string, minutes: number, over = {}) => ({
        ...configuredDeployment(id, {}),
        createdAt: at(minutes - 2),
        finishedAt: at(minutes),
        ...over,
      });
      const answer = { minutes: 60, before: null, after: null, routes: [], newErrors: [] };
      const { as } = yield* apiTest(
        testServices({
          store: memoryState({
            apps: [shop],
            stages: [prodStage({ currentDeployment: 'd3' })],
            deployments: [
              deployment('d1', -300),
              deployment('d2', -200),
              deployment('dx', -190, { status: 'failed' }),
              deployment('d3', -100),
            ],
          }),
          telemetry: {
            impact: (app, stage, window) => Effect.sync(() => (asked.push([app, stage, window]), answer)),
          },
        }),
      );
      const impact = (id: string) => as('bob').deployments.impact({ params: { id } });
      yield* impact('d1');
      yield* impact('d2');
      yield* impact('d3');
      assert.deepStrictEqual(asked, [
        ['shop', 'prod', { from: NOW - 300 * 60_000, until: NOW - 200 * 60_000, first: true }],
        ['shop', 'prod', { from: NOW - 200 * 60_000, until: NOW - 100 * 60_000, first: false }],
        ['shop', 'prod', { from: NOW - 100 * 60_000, first: false }],
      ]);
      // One that never went live did nothing, and nothing is read for it.
      assert.deepStrictEqual(yield* impact('dx'), answer);
      assert.lengthOf(asked, 3);
    }),
  );
});

describe('what a deployment did, once rolled back', () => {
  it.effect('is measured as before, and ends what the one before it did', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
      const deployment = (id: string, minutes: number, status: 'succeeded' | 'rolled_back') => ({
        ...configuredDeployment(id, {}),
        status,
        createdAt: at(minutes - 2),
        finishedAt: at(minutes),
      });
      const windows: unknown[] = [];
      const answer = { minutes: 60, before: null, after: null, routes: [], newErrors: [] };
      const { as } = yield* apiTest(
        testServices({
          store: memoryState({
            apps: [shop],
            stages: [prodStage({ currentDeployment: 'd1' })],
            deployments: [deployment('d1', -300, 'succeeded'), deployment('d2', -270, 'rolled_back')],
          }),
          telemetry: {
            impact: (_app, _stage, window) => Effect.sync(() => (windows.push(window), answer)),
          },
        }),
      );
      yield* as('bob').deployments.impact({ params: { id: 'd1' } });
      yield* as('bob').deployments.impact({ params: { id: 'd2' } });
      assert.deepStrictEqual(windows, [
        { from: NOW - 300 * 60_000, until: NOW - 270 * 60_000, first: true },
        { from: NOW - 270 * 60_000, first: false },
      ]);
    }),
  );
});

describe('who may call what', () => {
  type Client = Effect.Success<ReturnType<typeof setup>>['bob'];
  const doc = { key: { pk: 'todos#1', sk: '#' }, expect: {} };
  /** Endpoints of one app that read or change something by hand, each with a request that's valid. */
  const calls = (as: Client): Record<string, Effect.Effect<unknown, unknown>> => ({
    issues: as.changes.issues(here),
    issue: as.changes.issue({ params: { ...params, id: 'down' }, query: {} }),
    updateIssue: as.changes.updateIssue({
      params: { ...params, id: 'down' },
      query: {},
      payload: { action: 'mute' },
    }),
    activity: as.changes.activity(here),
    revertActivity: as.changes.revertActivity({ params: { ...params, id: 'x' } }),
    collections: as.manage.collections(here),
    queryData: as.manage.queryData({ ...here, payload: { collection: 'todos' } }),
    writeData: as.manage.writeData({
      ...here,
      payload: { collection: 'todos', writes: [{ op: 'delete', ...doc }] },
    }),
    storage: as.manage.storage(here),
    storageUrl: as.manage.storageUrl({ params, query: { store: 'covers', key: 'a' } }),
    storageUsage: as.manage.storageUsage(here),
    storageObject: as.manage.storageObject({ params, query: { store: 'covers', key: 'a' } }),
    storageUpload: as.manage.storageUpload({
      ...here,
      payload: { store: 'covers', files: [{ key: 'a', size: 1 }] },
    }),
    storageUploaded: as.manage.storageUploaded({ ...here, payload: { store: 'covers', keys: ['a'] } }),
    storageDelete: as.manage.storageDelete({ ...here, payload: { store: 'covers', keys: ['a'] } }),
    secrets: as.manage.secrets(here),
    sendMessage: as.manage.sendMessage({ ...named('digests'), payload: { payload: { user: 'u' } } }),
    publishEvent: as.manage.publishEvent({ ...named('item.saved'), payload: { payload: 1 } }),
    publishRealtime: as.manage.publishRealtime({ ...here, payload: { channel: 'news', event: 1 } }),
    runCron: as.manage.runCron(named('refresh')),
    emailMessages: as.manage.emailMessages(here),
    emailBody: as.manage.emailBody({ params: { ...params, id: 'm' }, query: {} }),
    emailDomain: as.observe.emailDomain(here),
    suppress: as.manage.suppress({ ...here, payload: { address: 'a@example.com' } }),
    pauseEmail: as.manage.pauseEmail(here),
    uses: as.observe.uses(here),
    board: as.observe.board(here),
    saveBoard: as.observe.saveBoard({ params, payload: { charts: [] } }),
    realtimeTail: as.observe.realtimeTail({ params, query: { channel: 'news' } }),
    domains: as.stages.domains({ params }),
    impact: as.deployments.impact({ params: { id: 'd1' } }),
    traces: as.observe.traces({ params, query: { q: 'digests' } }),
    vitalVisits: as.analytics.vitalVisits({ params, query: { vital: 'lcp', route: '/' } }),
    eventUsers: as.analytics.eventUsers(here),
    eventSeries: as.analytics.eventSeries(named('Signup')),
    remove: as.apps.remove({ params, query: { confirm: 'shop' } }),
  });

  it.effect('an app’s members alone: to anyone else it isn’t there, and CI only deploys', () =>
    Effect.gen(function* () {
      const cy = { github: 'cy', role: 'member' as const };
      // No service says what it would do: whatever got past the check would die.
      const { as } = yield* setup({
        settings: { platform: { ...platform, members: [...platform.members, cy] } },
      });
      for (const [name, call] of Object.entries(calls(as('cy'))))
        assert.deepStrictEqual([name, ...(yield* refusal(call))], [name, 'NotFound', 'not_found']);
      for (const [name, call] of Object.entries(calls(as(ciRun('bob/shop')))))
        assert.deepStrictEqual([name, (yield* refusal(call))[0]], [name, 'Forbidden']);
    }),
  );

  it.effect('a stage nothing is live on has nothing to change', () =>
    Effect.gen(function* () {
      const { bob } = yield* setup({ data: dataOver(memoryDynamo()) });
      const query = { stage: StageName.make('pr-3') };
      for (const call of [
        bob.manage.sendMessage({ ...named('digests'), query, payload: { payload: {} } }),
        bob.manage.publishEvent({ ...named('item.saved'), query, payload: { payload: 1 } }),
        bob.manage.publishRealtime({ params, query, payload: { channel: 'news', event: 1 } }),
        bob.manage.storageDelete({ params, query, payload: { store: 'covers', keys: ['a'] } }),
        bob.manage.runCron({ ...named('refresh'), query }),
        bob.changes.issue({ params: { ...params, id: 'down' }, query }),
      ])
        assert.deepStrictEqual(yield* refusal(call as Effect.Effect<unknown, unknown>), [
          'NotFound',
          'not_found',
        ]);
    }),
  );
});
