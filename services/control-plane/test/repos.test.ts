import { ConditionalCheckFailedException, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { assert, describe, it } from '@effect/vitest';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import { Clock, Effect, Exit, Layer, Option } from 'effect';
import { TestClock } from 'effect/testing';
import { Aws } from '../src/aws/clients.ts';
import { memoryDynamo } from '../src/aws/memory.ts';
import { appItem, type DeploymentItem, deploymentItems, deploymentKey, stageItem } from '../src/records.ts';
import { Apps } from '../src/repos/apps.ts';
import { Deployments } from '../src/repos/deployments.ts';
import { Orgs } from '../src/repos/orgs.ts';
import { Stages } from '../src/repos/stages.ts';
import { StateTable } from '../src/repos/state.ts';
import { settingsLayer } from './support.ts';

type Command = { readonly constructor: { readonly name: string }; readonly input: Record<string, unknown> };

/** The repositories over a DynamoDB client that answers with `send`. */
const store = (send: (command: Command) => unknown) => {
  const sent: Command[] = [];
  const layer = Layer.mergeAll(Apps.layer, Orgs.layer, Stages.layer, Deployments.layer).pipe(
    Layer.provide(StateTable.layer),
    Layer.provide([
      Aws.layerFake({
        ddb: async (command: Command) => {
          sent.push(command);
          return send(command);
        },
      }),
      settingsLayer(),
    ]),
  );
  const repos = Effect.all({ apps: Apps, orgs: Orgs, stages: Stages, deployments: Deployments });
  return {
    sent,
    use: <A, E>(f: (s: Effect.Success<typeof repos>) => Effect.Effect<A, E>) =>
      Effect.provide(Effect.flatMap(repos, f), layer),
  };
};

const conditionFailed = () => {
  throw new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });
};

const app = {
  name: 'shop',
  repo: 'bob/shop',
  org: 'bob',
  createdBy: 'bob',
  createdAt: '2026-11-01T00:00:00Z',
};

describe('Apps, orgs and stages', () => {
  it.effect('decodes items without their keys', () =>
    Effect.gen(function* () {
      const { use } = store(() => ({ Item: appItem(app) }));
      assert.deepStrictEqual(yield* use((s) => s.apps.get('shop')), Option.some(app));
    }),
  );

  it.effect('reads older stage items that predate the uptime fields', () =>
    Effect.gen(function* () {
      const stage = {
        app: 'shop',
        stage: 'prod',
        host: 'shop.example.com',
        url: 'https://shop.example.com',
        status: 'active' as const,
        preview: false,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
      };
      const { use } = store(() => ({ Items: [stageItem(stage)] }));
      assert.deepStrictEqual(yield* use((s) => s.stages.list('shop')), [stage]);
    }),
  );

  it.effect('keeps all of a route, so a rollback restores realtime and public stores', () =>
    Effect.gen(function* () {
      const route = {
        v: 1 as const,
        app: 'shop',
        stage: 'prod',
        d: 'd1',
        o: 'fn.example',
        s: 'shop/prod/d1',
        r: ['/api/'],
        spa: 1 as const,
        rt: { n: 'shop--prod', m: 's' as const },
        p: ['snapshots'],
      };
      const stage = {
        app: 'shop',
        stage: 'prod',
        host: 'shop.example.com',
        url: 'https://shop.example.com',
        status: 'active' as const,
        preview: false,
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:00:00Z',
        route,
        previousRoute: route,
      };
      const { use } = store(() => ({ Item: stageItem(stage) }));
      assert.deepStrictEqual(yield* use((s) => s.stages.get('shop', 'prod')), Option.some(stage));
    }),
  );

  it.effect('treats a malformed item as a defect', () =>
    Effect.gen(function* () {
      const { use } = store(() => ({ Item: { pk: 'APP#shop', sk: 'META', name: 'shop' } }));
      const exit = yield* Effect.exit(use((s) => s.apps.get('shop')));
      assert.isTrue(Exit.hasDies(exit));
    }),
  );

  /** A transaction cancelled by the condition of its item at `index`. */
  const cancelledAt =
    (index: number, of = 2) =>
    () => {
      throw new TransactionCanceledException({
        message: 'Transaction cancelled',
        $metadata: {},
        CancellationReasons: Array.from({ length: of }, (_, i) =>
          i === index ? { Code: 'ConditionalCheckFailed' } : { Code: 'None' },
        ),
      });
    };

  it.effect('registers an app in its org, and tells a taken name from a deleted org', () =>
    Effect.gen(function* () {
      const created = store(() => ({}));
      yield* created.use((s) => s.apps.create(app));
      const items = created.sent[0]?.input.TransactItems as Array<Record<string, Record<string, unknown>>>;
      assert.strictEqual(items[0]?.Put?.ConditionExpression, 'attribute_not_exists(pk)');
      assert.deepStrictEqual(items[1]?.Update?.Key, { pk: 'ORG#bob', sk: 'META' });
      assert.strictEqual(items[1]?.Update?.UpdateExpression, 'ADD apps :app');
      assert.deepStrictEqual(items[1]?.Update?.ExpressionAttributeValues, { ':app': new Set(['shop']) });

      const taken = yield* Effect.flip(store(cancelledAt(0)).use((s) => s.apps.create(app)));
      assert.strictEqual(taken._tag, 'AlreadyExists');
      const gone = yield* Effect.flip(store(cancelledAt(1)).use((s) => s.apps.create(app)));
      assert.strictEqual(gone._tag, 'OrgGone');
    }),
  );

  it.effect('moves an app between orgs only while it is still in the first', () =>
    Effect.gen(function* () {
      const moved = store(() => ({}));
      assert.isTrue(yield* moved.use((s) => s.apps.move('shop', 'bob', 'acme')));
      const items = moved.sent[0]?.input.TransactItems as Array<Record<string, Record<string, unknown>>>;
      assert.strictEqual(items[0]?.Update?.ConditionExpression, 'org = :from');
      assert.deepStrictEqual(
        items.slice(1).map((i) => [i.Update?.Key, i.Update?.UpdateExpression]),
        [
          [{ pk: 'ORG#bob', sk: 'META' }, 'DELETE apps :app'],
          [{ pk: 'ORG#acme', sk: 'META' }, 'ADD apps :app'],
        ],
      );
      assert.isFalse(yield* store(cancelledAt(0, 3)).use((s) => s.apps.move('shop', 'bob', 'acme')));
    }),
  );

  it.effect('reads an org with its apps from their set, and versions its changes', () =>
    Effect.gen(function* () {
      const org = {
        name: 'acme',
        members: [{ github: 'bob', role: 'owner' as const, addedAt: 'x', addedBy: 'bob' }],
        createdBy: 'bob',
        createdAt: 'x',
        version: 3,
      };
      const read = store(() => ({ Item: { pk: 'ORG#acme', sk: 'META', ...org, apps: new Set(['b', 'a']) } }));
      assert.deepStrictEqual(
        yield* read.use((s) => s.orgs.get('acme')),
        Option.some({ ...org, apps: ['a', 'b'] }),
      );
      // Without apps, DynamoDB has no set at all.
      const empty = store(() => ({ Item: { pk: 'ORG#acme', sk: 'META', ...org } }));
      assert.deepStrictEqual(yield* empty.use((s) => s.orgs.get('acme')), Option.some({ ...org, apps: [] }));

      const updated = store(() => ({ Attributes: { ...org, version: 4, description: 'Shop' } }));
      const next = yield* updated.use((s) => s.orgs.update('acme', 3, { description: 'Shop' }));
      assert.deepStrictEqual(next, Option.some({ ...org, version: 4, description: 'Shop', apps: [] }));
      assert.strictEqual(updated.sent[0]?.input.ConditionExpression, '#version = :version');
      const values = updated.sent[0]?.input.ExpressionAttributeValues as Record<string, unknown> | undefined;
      assert.strictEqual(values?.[':version'], 3);
      assert.isTrue(Option.isNone(yield* store(conditionFailed).use((s) => s.orgs.update('acme', 3, {}))));

      // Deleting needs the version read and no apps.
      const deleted = store(() => ({}));
      assert.isTrue(yield* deleted.use((s) => s.orgs.delete('acme', 3)));
      assert.strictEqual(
        deleted.sent[0]?.input.ConditionExpression,
        '#version = :version AND attribute_not_exists(apps)',
      );
      assert.isFalse(yield* store(conditionFailed).use((s) => s.orgs.delete('acme', 3)));
    }),
  );

  it.effect('applies a status change only from the expected status', () =>
    Effect.gen(function* () {
      const applied = store(() => ({}));
      assert.isTrue(
        yield* applied.use((s) => s.deployments.update('shop', 'd1', { status: 'running' }, 'queued')),
      );
      assert.deepStrictEqual(applied.sent[0]?.input, {
        TableName: 'platform',
        Key: { pk: 'APP#shop', sk: 'DEP#d1' },
        UpdateExpression: 'SET #k0 = :v0',
        ExpressionAttributeNames: { '#k0': 'status', '#status': 'status' },
        ExpressionAttributeValues: { ':v0': 'running', ':ifStatus': 'queued' },
        ConditionExpression: '#status = :ifStatus',
      });
      const raced = store(conditionFailed);
      assert.isFalse(
        yield* raced.use((s) => s.deployments.update('shop', 'd1', { status: 'running' }, 'queued')),
      );
    }),
  );

  it.effect('removes attributes patched to undefined and stamps the stage', () =>
    Effect.gen(function* () {
      const { sent, use } = store((cmd) => ({
        Attributes: stageItem({
          app: 'shop',
          stage: 'prod',
          host: 'h',
          url: 'u',
          status: 'destroyed',
          preview: false,
          createdAt: 'c',
          updatedAt: String((cmd.input.ExpressionAttributeValues as Record<string, unknown>)[':v2']),
        }),
      }));
      const stage = yield* use((s) =>
        s.stages.update('shop', 'prod', { status: 'destroyed', route: undefined }),
      );
      assert.strictEqual(sent[0]?.input.UpdateExpression, 'SET #k0 = :v0, #k2 = :v2 REMOVE #k1');
      assert.deepStrictEqual(sent[0]?.input.ExpressionAttributeNames, {
        '#k0': 'status',
        '#k1': 'route',
        '#k2': 'updatedAt',
      });
      assert.strictEqual(stage.status, 'destroyed');
    }),
  );
});

describe('Deployments', () => {
  const manifest = parseManifestSync({ name: 'shop', web: { static: 'dist' } });
  const deployment: DeploymentItem = {
    id: 'd2',
    app: 'shop',
    stage: 'prod',
    status: 'succeeded',
    actor: 'bob',
    manifest,
    events: [{ ts: 1_000, level: 'info', msg: 'started' }],
    createdAt: '2026-11-01T00:00:00Z',
  };
  const { manifest: _m, events: _e, ...summary } = deployment;
  /** A deployment item from before the manifest and log moved out. */
  const legacy = (over: Partial<DeploymentItem> & Record<string, unknown> = {}) => ({
    ...deploymentKey('shop', 'd1'),
    gsi1pk: 'DEP#d1',
    gsi1sk: 'DEP',
    ...deployment,
    id: 'd1',
    events: [
      { ts: 10, level: 'info', msg: 'one' },
      { ts: 20, level: 'info', msg: 'two' },
    ],
    ...over,
  });
  const name = (c: Command) => c.constructor.name;
  const key = (c: Command) => c.input.Key as Record<string, string> | undefined;

  it.effect('writes a deployment as a small item of its own, its manifest and its log, together', () =>
    Effect.gen(function* () {
      const { sent, use } = store(() => ({}));
      yield* use((s) => s.deployments.create(deployment));
      assert.strictEqual(name(sent[0]!), 'TransactWriteCommand');
      const items = (sent[0]!.input.TransactItems as Array<{ Put: { Item: Record<string, unknown> } }>).map(
        (t) => t.Put.Item,
      );
      assert.deepStrictEqual(items, [
        { pk: 'APP#shop', sk: 'DEP#d2', gsi1pk: 'DEPS#shop#prod', gsi1sk: 'd2', ...summary },
        { pk: 'DEP#d2', sk: 'MANIFEST', app: 'shop', manifest },
        { pk: 'DEP#d2', sk: 'LOG#0000000001000#0', events: deployment.events },
        { pk: 'DEP#d2', sk: 'LOG', entries: 1 },
      ]);
    }),
  );

  it.effect('reads a deployment by id with its manifest and its log in order', () =>
    Effect.gen(function* () {
      const { sent, use } = store((c) => {
        if (name(c) === 'QueryCommand')
          return {
            Items: [
              { pk: 'DEP#d2', sk: 'LOG#0000000001000#0', events: deployment.events },
              {
                pk: 'DEP#d2',
                sk: 'LOG#0000000002000#000001abcd',
                events: [{ ts: 2_000, level: 'warn', msg: 'w' }],
              },
              { pk: 'DEP#d2', sk: 'MANIFEST', app: 'shop', manifest },
            ],
          };
        return { Item: { pk: 'APP#shop', sk: 'DEP#d2', gsi1pk: 'DEPS#shop#prod', gsi1sk: 'd2', ...summary } };
      });
      const found = yield* use((s) => s.deployments.get('d2'));
      assert.deepStrictEqual(
        found,
        Option.some({
          ...deployment,
          events: [...deployment.events, { ts: 2_000, level: 'warn' as const, msg: 'w' }],
        }),
      );
      assert.deepStrictEqual(sent[0]?.input.ExpressionAttributeValues, { ':p': 'DEP#d2' });
      assert.isTrue(sent[0]?.input.ConsistentRead);
      assert.deepStrictEqual(key(sent[1]!), { pk: 'APP#shop', sk: 'DEP#d2' });
    }),
  );

  it.effect('reads a deployment recorded before, with what it kept on its own item', () =>
    Effect.gen(function* () {
      const { use } = store((c) => {
        if (name(c) === 'QueryCommand')
          return c.input.IndexName === 'gsi1' ? { Items: [{ pk: 'APP#shop', sk: 'DEP#d1' }] } : { Items: [] };
        return { Item: legacy() };
      });
      const found = Option.getOrThrow(yield* use((s) => s.deployments.get('d1')));
      assert.deepStrictEqual(found.manifest, manifest);
      assert.deepStrictEqual(
        found.events.map((e) => e.msg),
        ['one', 'two'],
      );
    }),
  );

  it.effect('reads a known app’s deployment and its manifest at once, without the log', () =>
    Effect.gen(function* () {
      const { sent, use } = store(() => ({
        Responses: {
          platform: [
            { pk: 'DEP#d1', sk: 'MANIFEST', app: 'shop', manifest: { ...manifest, description: 'newer' } },
            legacy(),
          ],
        },
      }));
      const found = Option.getOrThrow(yield* use((s) => s.deployments.getWithManifest('shop', 'd1')));
      // A manifest the deployer wrote since is the one that counts.
      assert.strictEqual(found.manifest?.description, 'newer');
      assert.notProperty(found, 'events');
      assert.deepStrictEqual(sent.map(name), ['BatchGetCommand']);
      assert.deepStrictEqual(sent[0]?.input.RequestItems, {
        platform: {
          Keys: [deploymentKey('shop', 'd1'), { pk: 'DEP#d1', sk: 'MANIFEST' }],
          ConsistentRead: true,
        },
      });
    }),
  );

  it.effect('reads the deployments of many apps at once in one batch', () =>
    Effect.gen(function* () {
      const db = memoryDynamo();
      for (const [appName, id] of [
        ['shop', 'd1'],
        ['blog', 'd2'],
      ] as const) {
        for (const item of deploymentItems({ ...summary, app: appName, id, manifest, events: [] }))
          db.put('platform', item);
      }
      const { sent, use } = store((c) => db.send(c as never));
      const found = yield* use((s) =>
        Effect.all(
          [
            s.deployments.getWithManifest('shop', 'd1'),
            s.deployments.getWithManifest('blog', 'd2'),
            s.deployments.getWithManifest('blog', 'd1'),
          ],
          { concurrency: 'unbounded' },
        ),
      );
      assert.deepStrictEqual(
        found.map((d) => Option.map(d, (x) => `${x.app}/${x.id}`)),
        [Option.some('shop/d1'), Option.some('blog/d2'), Option.none()],
      );
      assert.deepStrictEqual(sent.map(name), ['BatchGetCommand']);
    }),
  );

  it.effect('lists a stage’s deployments through its index once every one has moved', () =>
    Effect.gen(function* () {
      const moved = store((c) =>
        name(c) === 'GetCommand'
          ? { Item: { pk: 'PLATFORM', sk: 'LAYOUT', deployments: 2 } }
          : { Items: [{ pk: 'APP#shop', sk: 'DEP#d2', gsi1pk: 'DEPS#shop#prod', gsi1sk: 'd2', ...summary }] },
      );
      assert.deepStrictEqual(yield* moved.use((s) => s.deployments.list('shop', 20, 'prod')), [summary]);
      assert.deepStrictEqual(moved.sent[1]?.input, {
        IndexName: 'gsi1',
        KeyConditionExpression: 'gsi1pk = :p',
        ExpressionAttributeValues: { ':p': 'DEPS#shop#prod' },
        ScanIndexForward: false,
        Limit: 20,
        TableName: 'platform',
      });

      // Before: the app's items, filtered, and what they still carry left out.
      const before = store((c) => (name(c) === 'GetCommand' ? {} : { Items: [legacy()] }));
      const [listed] = yield* before.use((s) => s.deployments.list('shop', 20, 'prod'));
      assert.notProperty(listed, 'events');
      assert.notProperty(listed, 'manifest');
      assert.strictEqual(before.sent[1]?.input.FilterExpression, '#stage = :stage');
    }),
  );

  it.effect('appends a log batch as an item of its own, after the ones before it, counted', () =>
    Effect.gen(function* () {
      let entries = 0;
      const { sent, use } = store((c) => {
        if (name(c) !== 'UpdateCommand') return {};
        entries += (c.input.ExpressionAttributeValues as { ':n': number })[':n'];
        return { Attributes: { entries } };
      });
      yield* use((s) =>
        Effect.gen(function* () {
          yield* s.deployments.appendEvents('shop', 'd2', [{ ts: 5_000, level: 'info', msg: 'a' }]);
          yield* s.deployments.appendEvents('shop', 'd2', [{ ts: 5_000, level: 'info', msg: 'b' }]);
        }),
      );
      assert.deepStrictEqual(sent.map(name), ['UpdateCommand', 'PutCommand', 'UpdateCommand', 'PutCommand']);
      assert.deepStrictEqual(key(sent[0]!), { pk: 'DEP#d2', sk: 'LOG' });
      assert.strictEqual(
        sent[0]?.input.ConditionExpression,
        'attribute_not_exists(entries) OR entries < :max',
      );
      const [a, b] = [sent[1], sent[3]].map((c) => c?.input.Item as { pk: string; sk: string });
      assert.strictEqual(a?.pk, 'DEP#d2');
      assert.match(a!.sk, /^LOG#0000000005000#\d{6}[0-9a-f]{4}$/);
      assert.isTrue(a!.sk < b!.sk);
      assert.strictEqual(sent[1]?.input.ConditionExpression, 'attribute_not_exists(pk)');
    }),
  );

  it.effect('keeps a log’s first 500 entries, and stops writing once it has them', () =>
    Effect.gen(function* () {
      let entries = 497;
      const { sent, use } = store((c) => {
        if (name(c) !== 'UpdateCommand') return {};
        if (entries >= 500)
          throw new ConditionalCheckFailedException({
            message: 'The conditional request failed',
            $metadata: {},
          });
        entries += (c.input.ExpressionAttributeValues as { ':n': number })[':n'];
        return { Attributes: { entries } };
      });
      const batch = (n: number) =>
        Array.from({ length: n }, (_, i) => ({ ts: 9_000 + i, level: 'info' as const, msg: `m${i}` }));
      yield* use((s) =>
        Effect.gen(function* () {
          yield* s.deployments.appendEvents('shop', 'd2', batch(5));
          yield* s.deployments.appendEvents('shop', 'd2', batch(5));
        }),
      );
      // The first batch fills the log (3 of its 5); the second is only counted, and refused.
      assert.deepStrictEqual(sent.map(name), ['UpdateCommand', 'PutCommand', 'UpdateCommand']);
      const written = (sent[1]!.input.Item as { events: ReadonlyArray<{ msg: string }> }).events;
      assert.deepStrictEqual(
        written.map((e) => e.msg),
        ['m0', 'm1', 'm2'],
      );
    }),
  );

  it.effect('changes a deployment and its manifest together, or neither', () =>
    Effect.gen(function* () {
      const applied = store(() => ({}));
      assert.isTrue(
        yield* applied.use((s) => s.deployments.update('shop', 'd2', { status: 'succeeded', manifest })),
      );
      const [own, put] = applied.sent[0]!.input.TransactItems as Array<
        Record<string, Record<string, unknown>>
      >;
      assert.strictEqual(own?.Update?.ConditionExpression, 'attribute_exists(pk)');
      assert.deepStrictEqual(put?.Put?.Item, { pk: 'DEP#d2', sk: 'MANIFEST', app: 'shop', manifest });

      const raced = store(() => {
        throw new TransactionCanceledException({
          message: 'Transaction cancelled',
          $metadata: {},
          CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
        });
      });
      assert.isFalse(
        yield* raced.use((s) =>
          s.deployments.update('shop', 'd2', { status: 'running', manifest }, 'queued'),
        ),
      );
    }),
  );

  it.effect('moves deployments from before, leaving those in flight for a later run', () =>
    Effect.gen(function* () {
      const finished = legacy();
      // A deploy job runs at most 15 minutes: one older than that is as good as finished.
      yield* TestClock.setTime(Date.parse('2026-11-29T12:00:00Z'));
      const now = new Date(yield* Clock.currentTimeMillis).toISOString();
      const running = legacy({ id: 'd3', status: 'running', startedAt: now, sk: 'DEP#d3', gsi1pk: 'DEP#d3' });
      const abandoned = legacy({ id: 'd4', status: 'queued', sk: 'DEP#d4', gsi1pk: 'DEP#d4' });
      const { sent, use } = store((c) => {
        if (name(c) === 'GetCommand') return {};
        if (name(c) === 'ScanCommand') return { Items: [finished, running, abandoned] };
        return {};
      });
      assert.deepStrictEqual(yield* use((s) => s.deployments.migrate), { moved: 2, waiting: 1 });
      const writes = sent.filter((c) => name(c) !== 'GetCommand' && name(c) !== 'ScanCommand').slice(0, 3);
      assert.deepStrictEqual(
        writes.map((c) => [name(c), c.input.Item ? (c.input.Item as { sk: string }).sk : key(c)?.sk]),
        [
          ['PutCommand', 'MANIFEST'],
          ['PutCommand', 'LOG#0000000000010#0'],
          ['UpdateCommand', 'DEP#d1'],
        ],
      );
      assert.strictEqual(writes[0]?.input.ConditionExpression, 'attribute_not_exists(pk)');
      assert.strictEqual(
        writes[2]?.input.UpdateExpression,
        'SET gsi1pk = :g, gsi1sk = :id REMOVE events, manifest',
      );
      assert.deepStrictEqual(writes[2]?.input.ExpressionAttributeValues, {
        ':g': 'DEPS#shop#prod',
        ':id': 'd1',
        ':status': 'succeeded',
        ':n': 2,
      });
    }),
  );

  it.effect('records the layout once nothing is left to move, and reads only that after', () =>
    Effect.gen(function* () {
      const { sent, use } = store((c) => (name(c) === 'ScanCommand' ? { Items: [legacy()] } : {}));
      yield* use((s) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(yield* s.deployments.migrate, { moved: 1, waiting: 0 });
          const layout = sent.at(-1)!;
          assert.deepStrictEqual(
            { ...(layout.input.Item as object), at: undefined },
            { pk: 'PLATFORM', sk: 'LAYOUT', deployments: 2, at: undefined },
          );
          const count = sent.length;
          assert.deepStrictEqual(yield* s.deployments.migrate, { moved: 0, waiting: 0 });
          assert.strictEqual(sent.length, count);
        }),
      );
    }),
  );
});
