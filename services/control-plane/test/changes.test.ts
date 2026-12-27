import { assert, describe, it } from '@effect/vitest';
import {
  ACTIVITY_CHANGES_MAX_CHARS,
  type ActivityEvent,
  type ActivityGroup,
  type AlertRuleInput,
  documentJsonSchema,
  documentMapper,
  MAX_ALERT_RULES_PER_APP,
  names,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Redacted, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { mergePage, type Source } from '../src/api/changes.ts';
import { memoryDynamo } from '../src/aws/memory.ts';
import type { DeploymentItem } from '../src/records.ts';
import { activityRow, isSortKey, toEvent } from '../src/repos/activity.ts';
import {
  apiTest,
  configuredDeployment,
  dataOver,
  memoryState,
  prodStage,
  refusal,
  runtime,
  seedDefinition,
  shop,
  type TestServices,
  testServices,
} from './support.ts';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const params = { app: AppName.make('shop') };
const here = { params, query: {} };
const TABLE = names.table('shop', 'prod');

const CONFIG = {
  db: true,
  web: { server: 'src/server.ts' },
  analytics: true,
  flags: { 'new-board': {} },
};

const Todo = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  done: Schema.optional(Schema.Boolean),
  note: Schema.optional(Schema.String),
  due: Schema.optional(Schema.NullOr(Schema.String)),
});
const TODOS = {
  name: 'todos',
  partition: ['id'],
  sort: [],
  indexes: [],
  schema: documentJsonSchema(Todo),
};
const todo = (id: string, more: Record<string, unknown> = {}) => ({ id, title: `Todo ${id}`, ...more });
const key = (id: string) => ({ pk: `todos#${id}`, sk: '#' });

/** Shop on prod with a flag and a collection of todos, all in the tables of `db`. */
const setup = Effect.fnUntraced(function* (
  options: Omit<TestServices, 'store' | 'data'> & {
    readonly deployments?: ReadonlyArray<DeploymentItem>;
    readonly todos?: ReadonlyArray<Record<string, unknown>>;
    /** Writes of activity rows fail. */
    readonly activityFails?: boolean;
  } = {},
) {
  yield* TestClock.setTime(NOW);
  const db = memoryDynamo();
  for (const document of options.todos ?? []) db.put(TABLE, documentMapper(TODOS).toItem(document));
  seedDefinition(db, TODOS);
  const { as } = yield* apiTest(
    testServices({
      ...options,
      data: dataOver(db),
      store: memoryState(
        {
          apps: [shop],
          stages: [prodStage()],
          deployments: options.deployments ?? [configuredDeployment('d1', CONFIG)],
        },
        db,
        (send) => (command, o) => {
          const { Item } = command.input as { Item?: { pk?: unknown } };
          if (options.activityFails && Item?.pk === telemetryKeys.activity('shop'))
            throw new Error('the table is throttled');
          return send(command, o);
        },
      ),
    }),
  );
  const bob = as('bob');
  const events = (query: Parameters<typeof bob.changes.activity>[0]['query'] = {}) =>
    Effect.map(bob.changes.activity({ params, query }), (r) => r.events);
  const recorded = (query: Parameters<typeof events>[0] = {}) =>
    Effect.map(events(query), (all) => all.filter((e) => e.kind !== 'deploy'));
  const revert = (id: string) => bob.changes.revertActivity({ params: { ...params, id } });
  const later = TestClock.adjust('1 minute');
  return { db, as, bob, events, recorded, revert, later };
});

const said = (e: ActivityEvent) => [e.kind, e.target, e.actor];

describe('a page of changes and deployments', () => {
  const event = (at: number, id: string): ActivityEvent => ({
    id,
    ts: new Date(at).toISOString(),
    app: 'shop',
    actor: 'bob',
    kind: id.startsWith('d') ? 'deploy' : 'app.update',
  });
  const source = (events: ReadonlyArray<ActivityEvent>, more = false): Source => {
    const last = events.at(-1);
    return { events, ...(more && last ? { next: { after: `after ${last.id}`, ts: last.ts } } : {}) };
  };
  const ids = (page: { readonly events: ReadonlyArray<ActivityEvent> }) => page.events.map((e) => e.id);

  it('takes the newest of both, up to its limit, and goes on in each from there', () => {
    const changes = source([event(9, 'a'), event(6, 'b'), event(2, 'c')]);
    const deploys = source([event(7, 'd1'), event(5, 'd2')]);
    const page = mergePage(changes, deploys, 3);
    assert.deepStrictEqual(ids(page), ['a', 'd1', 'b']);
    assert.deepStrictEqual(page.next, { a: `${new Date(6).toISOString()}#b`, d: 'd1' });
    assert.deepStrictEqual(mergePage(changes, deploys, 10), {
      events: [event(9, 'a'), event(7, 'd1'), event(6, 'b'), event(5, 'd2'), event(2, 'c')],
    });
  });

  it('holds back what is older than a source has said', () => {
    // More changes follow `b`, any of which could be newer than d2.
    const page = mergePage(
      source([event(9, 'a'), event(6, 'b')], true),
      source([event(7, 'd1'), event(5, 'd2')]),
      10,
    );
    assert.deepStrictEqual(ids(page), ['a', 'd1', 'b']);
    assert.deepStrictEqual(page.next, { a: 'after b', d: 'd1' });
  });

  it('goes on past a page that a filter emptied', () => {
    const empty: Source = { events: [], next: { after: 'x', ts: new Date(8).toISOString() } };
    const page = mergePage(empty, source([event(9, 'd1'), event(3, 'd2')]), 10);
    assert.deepStrictEqual([ids(page), page.next], [['d1'], { a: 'x', d: 'd1' }]);
    // Nothing of a source taken: it goes on from where it was.
    assert.deepStrictEqual(mergePage(empty, source([event(3, 'd2')]), 10), {
      events: [],
      next: { a: 'x' },
    });
  });
});

describe('activity', () => {
  it.effect('has every change with who made it, beside the deployments, newest first', () =>
    Effect.gen(function* () {
      const deployment = (id: string, minutes: number, over: Partial<DeploymentItem> = {}) => ({
        ...configuredDeployment(id, CONFIG),
        createdAt: new Date(NOW + minutes * 60_000).toISOString(),
        message: `Change ${id}`,
        ...over,
      });
      const { as, bob, events, later } = yield* setup({
        deployments: [
          deployment('d1', -60),
          deployment('d2', 0.5, { status: 'failed' }),
          deployment('d3', 0.6, { status: 'awaiting_upload' }),
        ],
        secrets: { put: () => Effect.void },
      });
      yield* bob.manage.putSecret({
        params: { ...params, name: 'API_KEY' },
        query: {},
        payload: { value: Redacted.make('hunter2') },
      });
      yield* later;
      yield* as('ada').flags.update({
        params: { ...params, flag: 'new-board' },
        query: {},
        payload: { enabled: true, rollout: 25 },
      });
      const all = yield* events();
      assert.deepStrictEqual(all.map(said), [
        ['flag.update', 'new-board', 'ada'],
        ['deploy', undefined, 'bob'],
        ['secret.set', 'API_KEY', 'bob'],
        ['deploy', undefined, 'bob'],
      ]);
      assert.deepStrictEqual(
        [all[1]?.deployment, all[1]?.failed, all[1]?.note, all[3]?.failed],
        ['d2', true, 'Change d2', undefined],
      );
      assert.deepStrictEqual(
        all[0]?.changes?.map((c) => [c.path, c.before, c.after]),
        [
          ['enabled', false, true],
          ['rollout', 0, 25],
        ],
      );
      // A secret's value is nowhere in it.
      assert.notInclude(JSON.stringify(all), 'hunter2');

      const pages: string[][] = [];
      let cursor: string | undefined;
      do {
        const page = yield* bob.changes.activity({ params, query: { limit: 1, cursor } });
        pages.push(page.events.map((e) => e.kind));
        cursor = page.cursor;
      } while (cursor !== undefined && pages.length < 10);
      assert.deepStrictEqual(pages.flat(), ['flag.update', 'deploy', 'secret.set', 'deploy']);
    }),
  );

  it.effect('narrows to a group, a person, a stage and a target', () =>
    Effect.gen(function* () {
      const { as, bob, events } = yield* setup({ todos: [todo('1'), todo('2')] });
      const update = (id: string, title: string) => ({
        op: 'update' as const,
        key: key(id),
        set: { title },
        expect: { title: `Todo ${id}` },
      });
      yield* bob.manage.writeData({
        ...here,
        payload: { collection: 'todos', writes: [update('1', 'One')] },
      });
      yield* as('ada').manage.writeData({
        ...here,
        payload: { collection: 'todos', writes: [update('2', 'Two'), { op: 'insert', document: todo('3') }] },
      });
      const count = (query: Parameters<typeof events>[0]) => Effect.map(events(query), (e) => e.length);
      const of = (group: ActivityGroup) => count({ group });
      assert.deepStrictEqual([yield* of('data'), yield* of('deploys'), yield* of('flags')], [2, 1, 0]);
      assert.deepStrictEqual((yield* events({ actor: 'ada' })).map(said), [['data.update', 'todos', 'ada']]);
      assert.strictEqual(yield* count({ stage: StageName.make('pr-1') }), 0);
      // One document's history has the writes of several it was in; a collection's has every one.
      assert.strictEqual(yield* count({ target: 'todos/1' }), 1);
      assert.strictEqual(yield* count({ target: 'todos/3' }), 1);
      assert.strictEqual(yield* count({ target: 'todos/' }), 2);
      assert.deepStrictEqual(yield* refusal(bob.changes.activity({ params, query: { cursor: 'x' } })), [
        'BadRequest',
        'bad_request',
      ]);
    }),
  );

  it.effect('doesn’t show an app what one that had its name before did', () =>
    Effect.gen(function* () {
      const { db, bob, recorded, revert } = yield* setup();
      yield* TestClock.setTime(Date.parse(shop.createdAt) - 1_000);
      yield* bob.manage.writeData({
        ...here,
        payload: { collection: 'todos', writes: [{ op: 'insert', document: todo('1') }] },
      });
      yield* TestClock.setTime(NOW);
      assert.deepStrictEqual(yield* recorded(), []);
      const row = db.items(runtime.telemetryTable).find((i) => i.pk === telemetryKeys.activity('shop'));
      assert.deepStrictEqual(yield* refusal(revert(String(row?.id))), ['NotFound', 'not_found']);
    }),
  );

  it.effect('takes only a cursor it gave out', () =>
    Effect.gen(function* () {
      const { bob, later } = yield* setup();
      const page = (cursor?: string) =>
        bob.changes.activity({ params, query: { limit: 1, ...(cursor === undefined ? {} : { cursor }) } });
      for (const name of ['One', 'Two']) {
        yield* bob.manage.writeData({
          ...here,
          payload: { collection: 'todos', writes: [{ op: 'insert', document: todo(name) }] },
        });
        yield* later;
      }
      const first = yield* page();
      const { events } = yield* page(first.cursor);
      assert.deepStrictEqual(
        [...first.events, ...events].map((e) => e.target),
        ['todos/Two', 'todos/One'],
      );
      const cursor = (position: unknown) => Buffer.from(JSON.stringify(position)).toString('base64url');
      for (const a of ['', 'x', '2026-12-10', `2026-12-10T12:00:00.000Z#${'0'.repeat(25)}`])
        assert.deepStrictEqual(yield* refusal(page(cursor({ a }))), ['BadRequest', 'bad_request'], a);
      for (const d of ['', 'a#b'])
        assert.deepStrictEqual(yield* refusal(page(cursor({ d }))), ['BadRequest', 'bad_request'], d);
      // Of an app that had the name before: there's nothing older of this one.
      const { a } = JSON.parse(Buffer.from(first.cursor!, 'base64url').toString()) as { a: string };
      assert.isTrue(isSortKey(a));
      const old = activityRow('shop', Date.parse(shop.createdAt) - 1_000, {
        actor: 'eve',
        kind: 'app.update',
      });
      assert.deepStrictEqual(yield* page(cursor({ a: old.sk, d: null })), { events: [] });
    }),
  );

  it.effect('goes on past pages that large changes fill', () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup();
      const at = (minutes: number, actor: string) =>
        activityRow('shop', NOW - minutes * 60_000, {
          actor,
          kind: 'data.update',
          target: 'todos',
          changes: [{ path: 'note', before: 'x'.repeat(ACTIVITY_CHANGES_MAX_CHARS - 100) }],
        });
      // Over 4 MB of one person's changes, in fewer rows than a filtered read looks at.
      for (let i = 0; i < 700; i++) db.put(runtime.telemetryTable, at(i, 'bob'));
      db.put(runtime.telemetryTable, at(700, 'ada'));
      assert.deepStrictEqual((yield* events({ actor: 'ada' })).map(said), [['data.update', 'todos', 'ada']]);
    }),
  );

  it.effect('a change that can’t be recorded is made all the same', () =>
    Effect.gen(function* () {
      const { db, bob, recorded } = yield* setup({ activityFails: true });
      const { documents } = yield* bob.manage.writeData({
        ...here,
        payload: { collection: 'todos', writes: [{ op: 'insert', document: todo('1') }] },
      });
      assert.lengthOf(documents, 1);
      assert.lengthOf(db.items(TABLE), 1);
      assert.deepStrictEqual(yield* recorded(), []);
    }),
  );

  it('leaves out rows of a kind this code doesn’t know', () => {
    const row = { id: 'x', ts: '2026-12-10T00:00:00.000Z', app: 'shop', actor: 'bob' };
    assert.isTrue(toEvent({ ...row, kind: 'app.update' })._tag === 'Some');
    assert.isTrue(toEvent({ ...row, kind: 'from.the.future' })._tag === 'None');
  });
});

describe('reverting', () => {
  it.effect('puts documents back as they were, once', () =>
    Effect.gen(function* () {
      const { db, bob, recorded, revert, later } = yield* setup({
        todos: [todo('1', { done: false }), todo('2')],
      });
      const before = db.items(TABLE);
      const { activity } = yield* bob.manage.writeData({
        ...here,
        payload: {
          collection: 'todos',
          writes: [
            { op: 'update', key: key('1'), set: { note: 'x' }, remove: ['done'], expect: { done: false } },
            { op: 'delete', key: key('2'), expect: todo('2') },
            { op: 'insert', document: todo('3') },
          ],
        },
      });
      const [event] = yield* recorded();
      assert.deepStrictEqual(
        [event?.id, event?.kind, event?.target, event?.count, event?.revert],
        [activity, 'data.update', 'todos', 3, 'available'],
      );
      assert.includeDeepMembers(
        [...(event?.changes ?? [])],
        [
          { path: '1.done', before: false },
          { path: '1.note', after: 'x' },
          { path: '2.title', before: 'Todo 2' },
          { path: '3.title', after: 'Todo 3' },
        ],
      );

      yield* later;
      const { events } = yield* revert(activity);
      assert.deepStrictEqual(db.items(TABLE), before);
      assert.deepStrictEqual(
        events.map((e) => [e.kind, e.revertOf, e.revert]),
        [['data.update', activity, 'available']],
      );
      const [, original] = yield* recorded();
      assert.strictEqual(original?.revert, 'reverted');
      assert.deepStrictEqual(yield* refusal(revert(activity)), ['Conflict', 'changed']);

      // Taking back the revert makes the change again.
      yield* later;
      yield* revert(events[0]!.id);
      assert.deepStrictEqual(
        db.items(TABLE).map((i) => [i.id, i.done, i.note]),
        [
          ['1', undefined, 'x'],
          ['3', undefined, undefined],
        ],
      );
    }),
  );

  it.effect('puts a null back as one, and a document that never fit its schema', () =>
    Effect.gen(function* () {
      // From before `title` was required.
      const { db, bob, revert, later } = yield* setup({
        todos: [todo('1', { due: null }), { id: '2', done: true }],
      });
      const before = db.items(TABLE);
      const { activity } = yield* bob.manage.writeData({
        ...here,
        payload: {
          collection: 'todos',
          writes: [
            { op: 'update', key: key('1'), set: { due: 'monday' }, expect: { due: null } },
            { op: 'delete', key: key('2'), expect: { id: '2', done: true } },
          ],
        },
      });
      yield* later;
      yield* revert(activity);
      assert.deepStrictEqual(db.items(TABLE), before);
      assert.isNull(db.items(TABLE)[0]?.due);
    }),
  );

  it.effect('refuses when a document has changed again, and writes nothing', () =>
    Effect.gen(function* () {
      const { db, bob, revert } = yield* setup({ todos: [todo('1')] });
      const set = (title: string, expect: string) =>
        bob.manage.writeData({
          ...here,
          payload: {
            collection: 'todos',
            writes: [{ op: 'update', key: key('1'), set: { title }, expect: { title: expect } }],
          },
        });
      const first = yield* set('One', 'Todo 1');
      yield* set('Uno', 'One');
      const error = yield* Effect.flip(revert(first.activity));
      assert.deepStrictEqual(
        [error._tag, error.message],
        ['Conflict', '1 has a new title since you read it: nothing was written'],
      );
      assert.strictEqual(db.items(TABLE)[0]?.title, 'Uno');
    }),
  );

  it.effect('has nothing to put back for a change too large to keep, or of another kind', () =>
    Effect.gen(function* () {
      const { bob, recorded, revert } = yield* setup({
        todos: [todo('1')],
        secrets: { put: () => Effect.void },
      });
      const { activity } = yield* bob.manage.writeData({
        ...here,
        payload: {
          collection: 'todos',
          writes: [
            {
              op: 'update',
              key: key('1'),
              set: { title: 'x'.repeat(ACTIVITY_CHANGES_MAX_CHARS) },
              expect: { title: 'Todo 1' },
            },
          ],
        },
      });
      yield* bob.manage.putSecret({
        params: { ...params, name: 'API_KEY' },
        query: {},
        payload: { value: Redacted.make('x') },
      });
      const all = yield* recorded();
      const large = all.find((e) => e.id === activity);
      // It still says which field.
      assert.deepStrictEqual([large?.changes, large?.revert], [[{ path: 'title' }], undefined]);
      for (const { id, revert: can } of all) {
        assert.isUndefined(can);
        assert.deepStrictEqual(yield* refusal(revert(id)), ['Conflict', 'changed']);
      }
      assert.deepStrictEqual(yield* refusal(revert('nope')), ['NotFound', 'not_found']);
    }),
  );

  it.effect('puts a flag’s rules back, unless they’ve changed since', () =>
    Effect.gen(function* () {
      const { bob, recorded, revert, later } = yield* setup();
      const update = (payload: { enabled?: boolean; rollout?: number }) =>
        bob.flags.update({ params: { ...params, flag: 'new-board' }, query: {}, payload });
      const state = Effect.map(bob.flags.list(here), (r) => r.flags[0]!.state);
      yield* update({ enabled: true, rollout: 10 });
      yield* later;
      yield* update({ rollout: 50 });
      const [second, first] = yield* recorded();
      // Only the change that still stands offers its way back.
      assert.deepStrictEqual([second?.revert, first?.revert], ['available', undefined]);
      const error = yield* Effect.flip(revert(first!.id));
      assert.deepStrictEqual(
        [error._tag, error.message],
        ['Conflict', 'Flag new-board has changed since: nothing was put back'],
      );
      yield* later;
      yield* revert(second!.id);
      assert.deepInclude(yield* state, { enabled: true, rollout: 10 });
      assert.deepStrictEqual(
        (yield* recorded()).map((e) => e.revert),
        ['available', 'reverted', 'available'],
      );
      // Now the first can be: a flag nobody had set goes back to what its declaration says.
      yield* later;
      const { events } = yield* revert(first!.id);
      assert.deepInclude(yield* state, { enabled: false, rollout: 0 });
      assert.deepStrictEqual(
        events[0]?.changes?.map((c) => [c.path, c.before, c.after]),
        [
          ['enabled', true, false],
          ['rollout', 10, 0],
        ],
      );
    }),
  );

  it.effect('offers a flag’s newest change alone when an older one left it the same', () =>
    Effect.gen(function* () {
      const { bob, recorded, later } = yield* setup();
      for (const enabled of [true, false, true]) {
        yield* bob.flags.update({
          params: { ...params, flag: 'new-board' },
          query: {},
          payload: { enabled },
        });
        yield* later;
      }
      assert.deepStrictEqual(
        (yield* recorded()).map((e) => e.revert),
        ['available', undefined, undefined],
      );
    }),
  );

  it.effect('takes back a new alert rule, a change to one, and a removal', () =>
    Effect.gen(function* () {
      const { bob, recorded, revert, later } = yield* setup();
      const rule: AlertRuleInput = {
        name: 'Errors',
        stage: 'prod',
        query: { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } },
        condition: { op: 'above', threshold: 2, minutes: 5 },
        missing: 'ok',
        notify: true,
        enabled: true,
      };
      const rules = bob.alerts.list(here);
      const latest = Effect.map(recorded(), ([e]) => e!);
      const { id } = yield* bob.alerts.create({ params, payload: rule });
      const created = yield* latest;
      yield* later;
      yield* bob.alerts.update({
        params: { ...params, id },
        payload: { ...rule, condition: { ...rule.condition, threshold: 9 } },
      });
      const updated = yield* latest;
      assert.deepStrictEqual(
        [updated.kind, updated.target, updated.changes],
        ['alert.update', 'Errors', [{ path: 'condition.threshold', before: 2, after: 9 }]],
      );
      assert.deepStrictEqual(
        (yield* recorded()).map((e) => e.revert),
        ['available', undefined],
      );
      assert.deepStrictEqual(yield* refusal(revert(created.id)), ['Conflict', 'changed']);
      yield* later;
      yield* revert(updated.id);
      assert.strictEqual((yield* rules)[0]?.condition.threshold, 2);

      yield* later;
      yield* bob.alerts.remove({ params: { ...params, id } });
      const removed = yield* latest;
      yield* later;
      yield* revert(removed.id);
      const [back] = yield* rules;
      // The same rule, evaluated from the start.
      assert.deepStrictEqual([back?.id, back?.name, back?.state], [id, 'Errors', 'no_data']);

      yield* later;
      yield* revert(created.id);
      assert.deepStrictEqual(yield* rules, []);
      // What was put back and is gone since can't be taken back twice.
      assert.deepStrictEqual(yield* refusal(revert(removed.id)), ['Conflict', 'changed']);
    }),
  );

  it.effect('puts no rule back past what an app may have', () =>
    Effect.gen(function* () {
      const { bob, recorded, revert, later } = yield* setup();
      const create = (name: string) =>
        bob.alerts.create({
          params,
          payload: {
            name,
            stage: 'prod',
            query: { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } },
            condition: { op: 'above', threshold: 2, minutes: 5 },
            missing: 'ok',
            notify: true,
            enabled: true,
          },
        });
      const { id } = yield* create('Removed');
      yield* later;
      yield* bob.alerts.remove({ params: { ...params, id } });
      const [removed] = yield* recorded();
      yield* later;
      for (let i = 0; i < MAX_ALERT_RULES_PER_APP; i++) yield* create(`Rule ${i}`);
      assert.deepStrictEqual(yield* refusal(create('One more')), ['LimitReached', 'limit']);
      assert.deepStrictEqual(yield* refusal(revert(removed!.id)), ['LimitReached', 'limit']);
      assert.lengthOf(yield* bob.alerts.list(here), MAX_ALERT_RULES_PER_APP);
      // It's still there to put back once there's room.
      const [first] = yield* bob.alerts.list(here);
      yield* bob.alerts.remove({ params: { ...params, id: first!.id } });
      yield* revert(removed!.id);
      assert.lengthOf(yield* bob.alerts.list(here), MAX_ALERT_RULES_PER_APP);
    }),
  );
});
