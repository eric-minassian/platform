import { assert, describe, it } from '@effect/vitest';
import {
  invokePayload,
  type InvokePayload,
  jobPayloadBytes,
  MIN_SDK_VERSION,
  type ResolvedManifest,
} from '@ericminassian/platform-core';
import { AppName, BadRequest, Conflict, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Redacted, Ref } from 'effect';
import { TestClock } from 'effect/testing';
import { WorkerJobFailed } from '../src/jobs/call.ts';
import {
  apiTest,
  ciRun,
  configuredDeployment,
  liveDeployment,
  memoryState,
  platform,
  prodStage,
  refusal,
  type SeedApp,
  shop,
  type TestServices,
  testServices,
} from './support.ts';

// The API's behavior and who may do what: the contract's handlers and middleware in the test's
// own runtime (`apiTest`), called through its typed client. What only the wire shows (signing in,
// error bodies, headers, streams, the request schemas' own messages) is server.test.ts's.

/** The API's handlers on test services: `as(caller)` is a client whose calls are the caller's. */
const setup = (options: TestServices = {}) => Effect.map(apiTest(testServices(options)), ({ as }) => as);

/** A CLI that sends the SDK version every deployment needs. */
const SDK = MIN_SDK_VERSION;

const shopParams = { params: { app: AppName.make('shop') } };

describe('orgs', () => {
  /** The test platform with cy, a member, beside ada (admin) and bob. */
  const withCy = {
    settings: {
      platform: { ...platform, members: [...platform.members, { github: 'cy', role: 'member' as const }] },
    },
  };

  it.effect('shares an org’s apps with its members, who owners add, and keeps an owner', () =>
    Effect.gen(function* () {
      const as = yield* setup({ store: memoryState({ apps: [shop] }), ...withCy });
      const [ada, bob, cy] = [as('ada'), as('bob'), as('cy')];
      const team = { params: { org: 'team' } };
      const member = (org: string, github: string) => ({ params: { org, github } });

      // cy sees nothing of bob's until bob shares it.
      assert.deepStrictEqual(yield* refusal(cy.apps.get(shopParams)), ['NotFound', 'not_found']);
      assert.deepStrictEqual(yield* refusal(cy.orgs.get({ params: { org: 'bob' } })), [
        'NotFound',
        'not_found',
      ]);

      const created = yield* bob.orgs.create({ payload: { name: 'team', description: 'The team' } });
      assert.deepStrictEqual(
        [created.name, created.description, created.members.map((m) => [m.github, m.role]), created.apps],
        ['team', 'The team', [['bob', 'owner']], []],
      );
      assert.deepStrictEqual(yield* refusal(bob.orgs.create({ payload: { name: 'team' } })), [
        'Conflict',
        'exists',
      ]);
      // Another member's personal org's name is theirs.
      assert.deepStrictEqual(yield* refusal(bob.orgs.create({ payload: { name: 'cy' } })), [
        'Forbidden',
        'reserved',
      ]);

      // Only platform members join, only an admin adds an admin, and only owners add anyone.
      assert.deepStrictEqual(
        yield* refusal(bob.orgs.setMember({ ...member('team', 'mallory'), payload: { role: 'member' } })),
        ['BadRequest', 'not_a_platform_member'],
      );
      assert.deepStrictEqual(
        yield* refusal(bob.orgs.setMember({ ...member('team', 'ada'), payload: { role: 'member' } })),
        ['Forbidden', 'admins_only'],
      );
      const added = yield* bob.orgs.setMember({ ...member('team', 'CY'), payload: { role: 'member' } });
      // As platform.config.ts spells it, added by bob.
      assert.deepStrictEqual(
        added.members.map((m) => [m.github, m.role, m.addedBy]),
        [
          ['bob', 'owner', 'bob'],
          ['cy', 'member', 'bob'],
        ],
      );
      assert.deepStrictEqual(
        yield* refusal(cy.orgs.setMember({ ...member('team', 'bob'), payload: { role: 'member' } })),
        ['Forbidden', 'owners_only'],
      );
      assert.deepStrictEqual(
        yield* refusal(bob.orgs.setMember({ ...member('team', 'bob'), payload: { role: 'member' } })),
        ['Conflict', 'last_owner'],
      );

      // Moving shop needs an owner of its org; then the team's members manage it.
      const record = yield* bob.apps.update({ ...shopParams, payload: { org: 'team' } });
      assert.deepStrictEqual([record.org, record.owners], ['team', ['bob', 'cy']]);
      yield* cy.apps.get(shopParams);
      assert.deepStrictEqual(
        (yield* cy.apps.list()).map((s) => s.app.name),
        ['shop'],
      );
      assert.deepStrictEqual((yield* bob.orgs.get(team)).apps, ['shop']);
      assert.deepStrictEqual((yield* bob.orgs.get({ params: { org: 'bob' } })).apps, []);
      // cy is a member, not an owner, of team, so can't take shop out of it.
      yield* cy.orgs.create({ payload: { name: 'cy' } });
      assert.deepStrictEqual(yield* refusal(cy.apps.update({ ...shopParams, payload: { org: 'cy' } })), [
        'Forbidden',
        'owners_only',
      ]);
      // Nor can bob move it into an org he isn't in.
      assert.deepStrictEqual(yield* refusal(bob.apps.update({ ...shopParams, payload: { org: 'cy' } })), [
        'NotFound',
        'not_found',
      ]);

      // The orgs each sees: their own; admins every one.
      const names = (client: typeof bob) => Effect.map(client.orgs.list(), (orgs) => orgs.map((o) => o.name));
      assert.deepStrictEqual(yield* names(cy), ['cy', 'team']);
      assert.deepStrictEqual(yield* names(ada), ['bob', 'cy', 'team']);

      // An org with apps stays; leaving and removing keep an owner.
      assert.deepStrictEqual(yield* refusal(bob.orgs.remove(team)), ['Conflict', 'has_apps']);
      yield* cy.orgs.removeMember(member('team', 'cy'));
      assert.deepStrictEqual(yield* refusal(cy.apps.get(shopParams)), ['NotFound', 'not_found']);
      assert.deepStrictEqual(yield* refusal(bob.orgs.removeMember(member('team', 'bob'))), [
        'Conflict',
        'last_owner',
      ]);

      yield* bob.apps.update({ ...shopParams, payload: { org: 'bob' } });
      yield* bob.orgs.remove(team);
      assert.deepStrictEqual(yield* refusal(bob.orgs.get(team)), ['NotFound', 'not_found']);
    }),
  );

  it.effect('registers apps in a named org its members belong to', () =>
    Effect.gen(function* () {
      const as = yield* setup({ store: memoryState(), ...withCy });
      const [bob, cy] = [as('bob'), as('cy')];
      yield* bob.orgs.create({ payload: { name: 'team' } });
      const create = (client: typeof bob, name: string, org?: string) =>
        client.apps.create({ payload: { name, repo: `x/${name}`, ...(org ? { org } : {}) } });
      // cy isn't in team: as far as cy can tell, there's no such org.
      assert.deepStrictEqual(yield* refusal(create(cy, 'notes', 'team')), ['NotFound', 'not_found']);
      const made = yield* create(bob, 'notes', 'team');
      assert.deepStrictEqual([made.org, made.owners], ['team', ['bob']]);
      assert.deepStrictEqual(yield* refusal(create(bob, 'other', 'nowhere')), ['NotFound', 'not_found']);
    }),
  );

  it.effect('lists platform members, and lets owners link a GitHub account CI deploys from', () =>
    Effect.gen(function* () {
      const as = yield* setup({
        store: memoryState({ apps: [{ ...shop, repo: 'acme-inc/shop' }] }),
        artifacts: {
          uploadForms: (_ref, files) =>
            Effect.succeed(Object.fromEntries(files.map((f) => [f, { url: 'https://s3', fields: {} }]))),
        },
      });
      const bob = as('bob');
      assert.deepStrictEqual(yield* bob.orgs.members(), [
        { github: 'ada', role: 'admin' },
        { github: 'bob', role: 'member' },
      ]);

      const deploy = as(ciRun('acme-inc/shop')).deployments.create({
        ...shopParams,
        payload: {
          stage: 'prod',
          manifest: { name: 'shop', web: { static: 'dist' } },
          files: ['static.zip'],
          sdk: SDK,
        },
      });
      assert.deepStrictEqual((yield* refusal(deploy))[0], 'Forbidden');

      const linked = yield* bob.orgs.update({ params: { org: 'bob' }, payload: { github: 'acme-inc' } });
      assert.strictEqual(linked.github, 'acme-inc');
      yield* deploy;

      const unlinked = yield* bob.orgs.update({ params: { org: 'bob' }, payload: { github: null } });
      assert.strictEqual(unlinked.github, undefined);
      assert.deepStrictEqual((yield* refusal(deploy))[0], 'Forbidden');
    }),
  );
});

describe('apps', () => {
  it.effect('registers, lists, updates and removes apps', () =>
    Effect.gen(function* () {
      const bob = (yield* setup({
        store: memoryState(),
        telemetry: {
          cost: (app) => Effect.succeed({ app, currency: 'USD', days: [], monthToDateUsd: 1.25 }),
        },
      }))('bob');

      const record = yield* bob.apps.create({ payload: { name: 'shop', repo: 'bob/shop' } });
      assert.strictEqual(record.name, 'shop');
      // In bob's personal org, made for it.
      assert.deepStrictEqual([record.org, record.owners], ['bob', ['bob']]);

      assert.deepStrictEqual(
        (yield* bob.apps.list()).map((s) => [s.app.name, s.costMonthToDateUsd, s.health]),
        [['shop', 1.25, null]],
      );

      const changed = yield* bob.apps.update({ ...shopParams, payload: { description: 'Shop' } });
      assert.deepStrictEqual([changed.description, changed.org], ['Shop', 'bob']);

      yield* bob.apps.remove({ ...shopParams, query: {} });
      assert.deepStrictEqual(yield* bob.apps.list(), []);
    }),
  );

  it.effect('lets admins adopt a name the root zone answers elsewhere, and nobody else', () =>
    Effect.gen(function* () {
      const as = yield* setup({
        settings: {
          platform: {
            ...platform,
            reservedAppNames: ['www', 'orbit', 'orbit-beta'],
            hosts: { 'home.example.com': { app: 'shop' } },
          },
        },
        // orbit.example.com is delegated to the account it's moving from.
        dns: {
          resolveNs: async (host) => (host === 'orbit.example.com' ? ['ns-1.awsdns-01.org'] : []),
        },
      });
      const [ada, bob] = [as('ada'), as('bob')];
      const create = (client: typeof ada, name: string, adopt?: boolean) =>
        client.apps.create({
          payload: { name, repo: `owner/${name}`, ...(adopt === undefined ? {} : { adopt }) },
        });
      const message = <A, E extends { readonly _tag: string; readonly message: string }>(
        call: Effect.Effect<A, E>,
      ) => Effect.map(Effect.flip(call), (e) => [e._tag, e.message]);

      // Without adopting, the reserved name and the delegation both refuse it, for admins too.
      assert.deepStrictEqual(yield* message(create(ada, 'orbit')), ['BadRequest', '"orbit" is reserved']);
      assert.deepStrictEqual(yield* message(create(bob, 'orbit', true)), [
        'Forbidden',
        'only platform admins can adopt a name',
      ]);
      // Names the platform or `hosts` use stay refused.
      for (const name of ['platform', 'home'])
        assert.deepStrictEqual((yield* refusal(create(ada, name, true)))[0], 'BadRequest');

      const record = yield* create(ada, 'orbit', true);
      assert.deepStrictEqual([record.name, record.adopted, record.org], ['orbit', true, 'ada']);
      // The beta name stays reserved, and a plain registration doesn't mark itself adopted.
      assert.deepStrictEqual((yield* refusal(create(bob, 'orbit-beta')))[0], 'BadRequest');
      assert.strictEqual((yield* create(bob, 'notes')).adopted, undefined);
    }),
  );

  it.effect('starts an app registered again under a name without what the one before it kept', () =>
    Effect.gen(function* () {
      const bob = (yield* setup({ telemetry: { cost: () => Effect.die(new Error('none')) } }))('bob');
      const register = bob.apps.create({ payload: { name: 'shop', repo: 'bob/shop' } });
      const changes = Effect.map(bob.changes.activity({ ...shopParams, query: {} }), ({ events }) =>
        events.map((e) => e.kind),
      );
      yield* TestClock.setTime(Date.parse('2026-12-01T00:00:00.000Z'));
      yield* register;
      yield* bob.observe.saveBoard({ ...shopParams, payload: { charts: [] } });
      yield* bob.apps.update({ ...shopParams, payload: { description: 'Shop' } });
      // Nothing changed, nothing to say.
      yield* bob.apps.update({ ...shopParams, payload: { description: 'Shop' } });
      assert.sameMembers(yield* changes, ['app.update', 'app.update', 'app.create']);
      yield* bob.apps.remove({ ...shopParams, query: {} });

      yield* TestClock.adjust('1 minute');
      yield* register;
      assert.isFalse((yield* bob.observe.board({ ...shopParams, query: {} })).saved);
      assert.deepStrictEqual(yield* changes, ['app.create']);
    }),
  );

  it.effect('refuses to remove an app that still has stages', () =>
    Effect.gen(function* () {
      const bob = (yield* setup({ store: memoryState({ apps: [shop], stages: [prodStage()] }) }))('bob');
      const refused = yield* Effect.flip(bob.apps.remove({ ...shopParams, query: {} }));
      assert.deepStrictEqual(
        refused,
        new Conflict({ code: 'has_stages', message: 'destroy stages first: prod' }),
      );
    }),
  );

  it.effect('deletes one with its stages when it’s confirmed, and takes no deploy meanwhile', () =>
    Effect.gen(function* () {
      const jobs = yield* Ref.make<ReadonlyArray<{ name: string; payload: unknown }>>([]);
      const as = yield* setup({
        store: memoryState({
          apps: [shop, { ...shop, name: 'platform' }],
          stages: [prodStage()],
          deployments: [{ ...configuredDeployment('d2', {}), status: 'awaiting_upload' as const }],
        }),
        artifacts: { locate: () => Effect.succeedSome({ bucket: 'artifacts', key: 'manifest.json' }) },
        telemetry: { cost: () => Effect.die(new Error('none')) },
        jobs,
      });
      const bob = as('bob');
      const remove = (app: string, confirm: string) =>
        bob.apps.remove({ params: { app: AppName.make(app) }, query: { confirm } });
      assert.deepStrictEqual(yield* refusal(remove('shop', 'shoes')), ['BadRequest', 'bad_request']);
      assert.deepStrictEqual(yield* refusal(remove('platform', 'platform')), ['Forbidden', 'console']);
      assert.deepStrictEqual(yield* remove('shop', 'shop'), { status: 'deleting' });
      assert.deepStrictEqual(yield* Ref.get(jobs), [
        { name: 'destroy', payload: { app: 'shop', stage: 'prod' } },
      ]);
      const summary = (yield* bob.apps.list()).find((s) => s.app.name === 'shop');
      assert.strictEqual(summary?.app.deleting?.by, 'bob');
      assert.deepStrictEqual(
        summary?.stages.map((s) => s.status),
        ['destroying'],
      );

      const refused = BadRequest.of(
        "shop is being deleted: register it again once it's gone to deploy to it",
      );
      const create = bob.deployments.create({
        ...shopParams,
        payload: { stage: StageName.make('prod'), manifest: { name: 'shop' }, sdk: SDK },
      });
      assert.deepStrictEqual(yield* Effect.flip(create), refused);
      assert.deepStrictEqual(yield* Effect.flip(bob.deployments.start({ params: { id: 'd2' } })), refused);
    }),
  );
});

describe('stages and deployments', () => {
  it.effect('creates, starts and lists a deployment', () =>
    Effect.gen(function* () {
      const jobs = yield* Ref.make<ReadonlyArray<{ name: string; payload: unknown }>>([]);
      const bob = (yield* setup({
        store: memoryState({ apps: [shop] }),
        jobs,
        artifacts: {
          uploadForms: (_ref, files) =>
            Effect.succeed(
              Object.fromEntries(files.map((f) => [f, { url: 'https://s3', fields: { key: f } }])),
            ),
          locate: (ref, file) =>
            Effect.succeedSome({ bucket: 'artifacts', key: `${ref.deployment}/${file}` }),
        },
      }))('bob');
      const create = (payload: Parameters<typeof bob.deployments.create>[0]['payload']) =>
        bob.deployments.create({ ...shopParams, payload });

      assert.deepStrictEqual(
        yield* refusal(create({ stage: 'prod', manifest: { name: 'shop', queues: { BAD: {} } } })),
        ['InvalidManifest', 'invalid_manifest'],
      );

      // Bundles built by an SDK older than 0.4.0 can't run on today's bindings and jobs.
      for (const sdk of [undefined, '0.3.0']) {
        const old = yield* Effect.flip(
          create({ stage: 'prod', manifest: { name: 'shop' }, ...(sdk ? { sdk } : {}) }),
        );
        assert.strictEqual(old._tag, 'BadRequest');
        assert.match(
          old.message,
          /needs 0\.4\.0 or later\. Upgrade @ericminassian\/platform and @ericminassian\/plat/,
        );
      }

      // Long-running services were removed in 0.5.0; a manifest from an older CLI that declares them is refused.
      const withServices = yield* Effect.flip(
        create({ stage: 'prod', manifest: { name: 'shop', services: { a: { entry: 'a.ts' } } }, sdk: SDK }),
      );
      assert.strictEqual(withServices._tag, 'InvalidManifest');
      assert.match(withServices.message, /removed in 0\.5\.0/);

      // Account routes' tokens act on users' accounts on every app: an admin must own the app.
      const account = yield* Effect.flip(
        create({
          stage: 'prod',
          manifest: { name: 'shop', web: { server: 'src/server.ts' }, auth: { account: true } },
          sdk: SDK,
        }),
      );
      assert.deepStrictEqual(account._tag === 'Forbidden' && account.code, 'admin_owner_required');
      assert.match(account.message, /^auth\.account needs shop to belong to an org a platform admin is in/);

      const { deployment, uploads } = yield* create({
        stage: 'prod',
        manifest: { name: 'shop', web: { server: 'src/server.ts' } },
        files: ['server.zip', 'manifest.json'],
        sdk: SDK,
        commit: 'c0ffee',
        message: 'first',
      });
      assert.strictEqual(deployment.status, 'awaiting_upload');
      assert.strictEqual(deployment.actor, 'bob');
      assert.deepStrictEqual(Object.keys(uploads).toSorted(), ['manifest.json', 'server.zip']);
      assert.deepStrictEqual(deployment.manifest?.web, {
        server: 'src/server.ts',
        spa: true,
        serverRoutes: ['/api/'],
        timeoutSeconds: 30,
        concurrency: 64,
        compute: 'auto',
        memoryMb: 1024,
      });

      const started = yield* bob.deployments.start({ params: { id: deployment.id } });
      assert.strictEqual(started.status, 'queued');
      assert.deepStrictEqual(yield* Ref.get(jobs), [{ name: 'deploy', payload: { id: deployment.id } }]);
      assert.deepStrictEqual(
        yield* Effect.flip(bob.deployments.start({ params: { id: deployment.id } })),
        new Conflict({ code: 'already_started', message: 'deployment is queued' }),
      );

      assert.deepStrictEqual(
        (yield* bob.stages.list(shopParams)).map((s) => [s.stage, s.status, s.url]),
        [['prod', 'deploying', 'https://shop.example.com']],
      );
      const listed = yield* bob.deployments.list({ ...shopParams, query: { stage: StageName.make('prod') } });
      assert.deepStrictEqual(
        listed.map((d) => [d.id, d.events, 'manifest' in d]),
        [[deployment.id, [], false]],
      );
      assert.strictEqual((yield* bob.deployments.get({ params: { id: deployment.id } })).message, 'first');
    }),
  );

  it.effect('refuses an email.dailyLimit above the platform’s limits.emailsPerDay', () =>
    Effect.gen(function* () {
      const bob = (yield* setup({
        store: memoryState({ apps: [shop] }),
        artifacts: { uploadForms: () => Effect.succeed({}) },
      }))('bob');
      const deploy = (email: unknown) =>
        bob.deployments.create({
          ...shopParams,
          payload: { stage: 'prod', manifest: { name: 'shop', email }, sdk: SDK },
        });

      const over = yield* Effect.flip(deploy({ dailyLimit: 2001 }));
      assert.deepStrictEqual(
        [over._tag, over.message],
        [
          'LimitReached',
          "email.dailyLimit is 2001, above the platform's ceiling of 2000 recipients a day (limits.emailsPerDay in platform.config.ts)",
        ],
      );
      yield* deploy({ dailyLimit: 2000 });
      // `email: true` takes the default limit.
      assert.deepStrictEqual((yield* deploy(true)).deployment.manifest?.email, {
        dailyLimit: 200,
        keepBodies: false,
      });
    }),
  );

  it.effect('destroys stages: prod only when confirmed, and says when nothing is left', () =>
    Effect.gen(function* () {
      const jobs = yield* Ref.make<ReadonlyArray<{ name: string; payload: unknown }>>([]);
      const bob = (yield* setup({ store: memoryState({ apps: [shop], stages: [prodStage()] }), jobs }))(
        'bob',
      );
      const destroy = (stage: string, confirm?: string) =>
        bob.stages.destroy({
          params: { app: AppName.make('shop'), stage: StageName.make(stage) },
          query: confirm ? { confirm } : {},
        });

      const unconfirmed = yield* Effect.flip(destroy('prod'));
      assert.deepStrictEqual(
        [unconfirmed._tag, unconfirmed.message],
        ['BadRequest', 'destroying prod needs ?confirm=shop'],
      );
      assert.deepStrictEqual(yield* destroy('prod', 'shop'), { status: 'destroying' });
      assert.deepStrictEqual(yield* Ref.get(jobs), [
        { name: 'destroy', payload: { app: 'shop', stage: 'prod' } },
      ]);
      assert.deepStrictEqual(yield* destroy('pr-4'), { status: 'destroyed' });
    }),
  );

  it.effect('lists stages without their routes', () =>
    Effect.gen(function* () {
      const bob = (yield* setup({
        store: memoryState({
          apps: [shop],
          stages: [prodStage({ emailPaused: true, emailChangedAt: '2026-11-02T00:00:00.000Z' })],
        }),
      }))('bob');
      const [stage] = yield* bob.stages.list(shopParams);
      assert.deepStrictEqual(Object.keys(stage ?? {}).toSorted(), [
        'app',
        'createdAt',
        'currentDeployment',
        'host',
        'preview',
        'stage',
        'status',
        'updatedAt',
        'url',
      ]);
    }),
  );

  it.effect('shows a deployment’s pin to its deploy’s caller alone', () =>
    Effect.gen(function* () {
      const pinned = { ...liveDeployment(), pin: 'd1.1700000000.internal.lambda-url.example.sig' };
      const as = yield* setup({
        store: memoryState({ apps: [shop], stages: [prodStage()], deployments: [pinned] }),
      });
      const read = (github: string) => as(github).deployments.get({ params: { id: 'd1' } });
      assert.strictEqual((yield* read('bob')).pin, pinned.pin);
      // An admin sees the deployment, not its pin.
      assert.notProperty(yield* read('ada'), 'pin');
      const [listed] = yield* as('bob').deployments.list({ ...shopParams, query: {} });
      assert.notProperty(listed, 'pin');
      assert.notProperty((yield* as('bob').apps.get(shopParams)).lastDeployment, 'pin');
    }),
  );

  it.effect('serves a deployment recorded with long-running services, without them', () =>
    Effect.gen(function* () {
      // Its manifest was stored before services were removed in 0.5.0.
      const recorded = liveDeployment({ services: { ais: { entry: 'src/ais.ts' } } } as never);
      const bob = (yield* setup({
        store: memoryState({ apps: [shop], stages: [prodStage()], deployments: [recorded] }),
      }))('bob');
      const { manifest } = yield* bob.deployments.get({ params: { id: 'd1' } });
      assert.strictEqual(manifest?.name, 'shop');
      assert.notProperty(manifest, 'services');
    }),
  );

  it.effect('rolls back on the worker, and says why when it refuses', () =>
    Effect.gen(function* () {
      const calls: Array<[string, unknown]> = [];
      const bob = (yield* setup({
        store: memoryState({ apps: [shop], stages: [prodStage()] }),
        call: (job, payload) => {
          calls.push([job.name, payload]);
          const to = (payload as { deploymentId?: string }).deploymentId;
          return to === 'd0' || to === undefined
            ? Effect.succeed({ currentDeployment: 'd0', url: 'https://shop.example.com' })
            : Effect.fail(new WorkerJobFailed({ message: `${to} is already live` }));
        },
      }))('bob');
      const prod = { params: { app: AppName.make('shop'), stage: StageName.make('prod') } };
      assert.deepStrictEqual(yield* bob.stages.rollback({ ...prod, payload: { deploymentId: 'd0' } }), {
        currentDeployment: 'd0',
        url: 'https://shop.example.com',
      });
      assert.deepStrictEqual(
        yield* Effect.flip(bob.stages.rollback({ ...prod, payload: { deploymentId: 'd1' } })),
        new Conflict({ code: 'rollback_failed', message: 'd1 is already live' }),
      );
      assert.deepStrictEqual(calls[0], [
        'rollback',
        { app: 'shop', stage: 'prod', deploymentId: 'd0', by: 'bob' },
      ]);
      // No deployment named rolls back to the previous one.
      assert.deepStrictEqual(yield* bob.stages.rollback({ ...prod, payload: {} }), {
        currentDeployment: 'd0',
        url: 'https://shop.example.com',
      });
      assert.deepStrictEqual(calls.at(-1), ['rollback', { app: 'shop', stage: 'prod', by: 'bob' }]);
    }),
  );
});

describe('the vault', () => {
  it.effect(
    'takes no deploy, rollback, destroy, delete, move or protection through the API, from anyone',
    () =>
      Effect.gen(function* () {
        const jobs = yield* Ref.make<ReadonlyArray<{ name: string; payload: unknown }>>([]);
        const vault: SeedApp = { ...shop, name: 'vault', repo: 'eric/platform', owners: ['ada'] };
        const as = yield* setup({
          store: memoryState({
            apps: [vault],
            stages: [prodStage({ app: 'vault', host: 'vault.example.com' })],
          }),
          jobs,
          call: () => Effect.die('the vault was rolled back'),
        });
        const app = { app: AppName.make('vault') };
        const prod = { params: { ...app, stage: StageName.make('prod') } };
        // Its owner, an admin, and a CI run of its repo alike.
        for (const caller of ['ada', ciRun('eric/platform')] as const) {
          const client = as(caller);
          assert.deepStrictEqual(
            yield* refusal(
              client.deployments.create({
                params: app,
                payload: { stage: 'prod', manifest: { name: 'vault' }, sdk: SDK },
              }),
            ),
            ['Forbidden', 'platform_owned'],
          );
          assert.deepStrictEqual(
            yield* refusal(client.stages.destroy({ ...prod, query: { confirm: 'vault' } })),
            ['Forbidden', 'platform_owned'],
          );
        }
        const ada = as('ada');
        for (const payload of [{ deploymentId: 'd0' }, {}])
          assert.deepStrictEqual(yield* refusal(ada.stages.rollback({ ...prod, payload })), [
            'Forbidden',
            'platform_owned',
          ]);
        assert.deepStrictEqual(yield* refusal(ada.apps.remove({ params: app, query: {} })), [
          'Forbidden',
          'platform_owned',
        ]);
        assert.deepStrictEqual(yield* refusal(ada.apps.update({ params: app, payload: { org: 'team' } })), [
          'Forbidden',
          'platform_owned',
        ]);
        assert.deepStrictEqual(
          yield* refusal(
            ada.apps.setAccess({ params: app, payload: { protect: 'all', members: [], emails: [] } }),
          ),
          ['Forbidden', 'platform_owned'],
        );
        assert.deepStrictEqual(yield* Ref.get(jobs), []);
        // What changes no code stays the owner's to change.
        const updated = yield* ada.apps.update({
          params: app,
          payload: { description: 'Keys for e2ee apps' },
        });
        assert.strictEqual(updated.description, 'Keys for e2ee apps');
      }),
  );
});

describe('observability', () => {
  it.effect('reads realtime activity for the live manifest’s namespace', () =>
    Effect.gen(function* () {
      const seen: Array<{ stage: string; realtime: unknown; res: string }> = [];
      const bob = (yield* setup({
        store: memoryState({
          apps: [shop],
          stages: [prodStage()],
          deployments: [liveDeployment({ realtime: { subscribe: 'public', channels: ['board'] } })],
        }),
        realtime: {
          stats: (app, stage, realtime, range) =>
            Effect.sync(() => {
              seen.push({ stage, realtime, res: range.res });
              return {
                app,
                stage,
                enabled: true,
                subscribe: 'public' as const,
                channels: ['board'],
                res: range.res,
                totals: { events: 3, publishes: 2, subscribes: 1, errors: 0 },
                points: [],
              };
            }),
        },
      }))('bob');
      const stats = yield* bob.observe.realtime({ ...shopParams, query: { range: '1h' } });
      assert.deepStrictEqual(stats.totals, { events: 3, publishes: 2, subscribes: 1, errors: 0 });
      assert.deepStrictEqual(seen, [
        { stage: 'prod', realtime: { subscribe: 'public', channels: ['board'] }, res: '1m' },
      ]);
    }),
  );

  it.effect('reads custom metrics for a member’s stage', () =>
    Effect.gen(function* () {
      const bob = (yield* setup({
        store: memoryState({ apps: [shop], stages: [prodStage()] }),
        telemetry: {
          customMetrics: (app, stage, range) =>
            Effect.succeed({
              app,
              stage,
              res: range.res === '1m' ? ('1h' as const) : range.res,
              metrics: [{ name: 'signups', unit: 'count', count: 2, sum: 5, points: [] }],
            }),
        },
      }))('bob');
      assert.deepStrictEqual(yield* bob.observe.customMetrics({ ...shopParams, query: { range: '24h' } }), {
        app: 'shop',
        stage: 'prod',
        res: '1h',
        metrics: [{ name: 'signups', unit: 'count', count: 2, sum: 5, points: [] }],
      });
    }),
  );

  it.effect('shows the edge floor to admins only', () =>
    Effect.gen(function* () {
      const ranges: string[] = [];
      const as = yield* setup({
        edge: {
          stats: (range) =>
            Effect.sync(() => {
              ranges.push(range.res);
              return {
                enabled: true,
                state: { on: true, since: '2026-11-16T10:02:00.000Z', why: 'a flood' },
                limit: 1000,
                threshold: 1000,
                res: range.res,
                totals: { blocked: 4, allowed: 100 },
                points: [],
                samples: [],
              };
            }),
        },
      });
      const body = yield* as('ada').admin.edge({ query: {} });
      assert.deepStrictEqual(body.totals, { blocked: 4, allowed: 100 });
      assert.deepStrictEqual(body.state, { on: true, since: '2026-11-16T10:02:00.000Z', why: 'a flood' });
      // 24 hours by default.
      assert.deepStrictEqual(ranges, ['1h']);
      assert.deepStrictEqual(yield* refusal(as('bob').admin.edge({ query: {} })), [
        'Forbidden',
        'admins_only',
      ]);
    }),
  );

  it.effect('reads rate limit checks for a member’s stage', () =>
    Effect.gen(function* () {
      const seen: Array<{ app: string; stage: string; res: string }> = [];
      const bob = (yield* setup({
        store: memoryState({ apps: [shop], stages: [prodStage()] }),
        telemetry: {
          limits: (app, stage, range) =>
            Effect.sync(() => {
              seen.push({ app, stage, res: range.res });
              return {
                app,
                stage,
                res: '1h' as const,
                limits: [{ name: 'signups', allowed: 3, denied: 9, points: [] }],
              };
            }),
        },
      }))('bob');
      assert.deepStrictEqual(
        yield* bob.observe.limits({ ...shopParams, query: { stage: StageName.make('pr-4'), range: '7d' } }),
        {
          app: 'shop',
          stage: 'pr-4',
          res: '1h',
          limits: [{ name: 'signups', allowed: 3, denied: 9, points: [] }],
        },
      );
      assert.deepStrictEqual(seen, [{ app: 'shop', stage: 'pr-4', res: '1h' }]);
    }),
  );

  it.effect('reads email for the live manifest’s tenant', () =>
    Effect.gen(function* () {
      const seen: Array<{ stage: string; email: unknown; res: string }> = [];
      const bob = (yield* setup({
        store: memoryState({
          apps: [shop],
          stages: [prodStage()],
          deployments: [liveDeployment({ email: { name: 'Shop', dailyLimit: 300, keepBodies: false } })],
        }),
        email: {
          stats: (app, stage, email, range) =>
            Effect.sync(() => {
              seen.push({ stage, email, res: range.res });
              return {
                app,
                stage,
                enabled: email !== undefined,
                res: range.res,
                totals: { sends: 4, deliveries: 3, bounces: 1, complaints: 0 },
                points: [],
              };
            }),
        },
      }))('bob');
      const stats = yield* bob.observe.email({ ...shopParams, query: { range: '7d' } });
      assert.deepStrictEqual(stats.totals, { sends: 4, deliveries: 3, bounces: 1, complaints: 0 });
      // A stage that was never deployed has no manifest to declare email.
      assert.strictEqual(
        (yield* bob.observe.email({ ...shopParams, query: { stage: StageName.make('pr-2') } })).enabled,
        false,
      );
      assert.deepStrictEqual(seen, [
        { stage: 'prod', email: { name: 'Shop', dailyLimit: 300, keepBodies: false }, res: '1h' },
        { stage: 'pr-2', email: undefined, res: '1h' },
      ]);
    }),
  );

  it.effect('prices the servers of stages that run all the time next to the cost history', () =>
    Effect.gen(function* () {
      const estimate = {
        at: '2026-11-16T07:30:00.000Z',
        request: { monthlyUsd: 0.02, coldStartsPerMonth: 100 },
        instance: { monthlyUsd: 2.4, environmentHoursPerMonth: 40 },
        requestsPerMonth: 1000,
        days: 3,
      };
      const bob = (yield* setup({
        store: memoryState({
          apps: [shop],
          stages: [
            prodStage({ computeEstimate: estimate }),
            prodStage({ stage: 'pr-4', preview: true, currentDeployment: 'd2' }),
            prodStage({ stage: 'staging', status: 'destroyed', currentDeployment: 'd3' }),
          ],
          deployments: [
            configuredDeployment('d1', { web: { server: 'src/server.ts' } }),
            configuredDeployment('d2', { web: { server: 'src/server.ts' } }, 'pr-4'),
            configuredDeployment('d3', { web: { server: 'src/server.ts' } }, 'staging'),
          ],
        }),
        telemetry: {
          cost: (app) => Effect.succeed({ app, currency: 'USD' as const, days: [], monthToDateUsd: 1.5 }),
        },
      }))('bob');
      assert.deepStrictEqual(yield* bob.observe.cost({ ...shopParams, query: {} }), {
        app: 'shop',
        currency: 'USD',
        days: [],
        monthToDateUsd: 1.5,
        // Prod's server, as the route says it runs, with the chooser's estimate; not the
        // preview's (request mode) or the destroyed stage's.
        compute: [{ stage: 'prod', setting: 'auto', compute: 'instance', estimate }],
      });
    }),
  );

  it.effect('lists error groups by their status', () =>
    Effect.gen(function* () {
      const group = {
        fingerprint: 'fp1',
        stage: 'prod',
        name: 'TypeError',
        message: 'x is undefined',
        source: 'http',
        count: 3,
        firstSeen: '2026-11-15T09:00:00.000Z',
        lastSeen: '2026-11-15T10:00:00.000Z',
        status: 'open' as const,
        sample: {},
      };
      const bob = (yield* setup({
        store: memoryState({ apps: [shop] }),
        telemetry: {
          errors: () => Effect.succeed([group, { ...group, fingerprint: 'fp2', status: 'ignored' as const }]),
        },
      }))('bob');
      assert.deepStrictEqual(
        (yield* bob.observe.errors({ ...shopParams, query: { status: 'open' } })).map((g) => g.fingerprint),
        ['fp1'],
      );
    }),
  );
});

describe('logs, traces and Logs Insights', () => {
  it.effect('passes structured filters on to the search', () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const bob = (yield* setup({
        store: memoryState({ apps: [shop] }),
        logs: { search: (options) => Effect.sync(() => (seen.push(options.filters), { lines: [] })) },
      }))('bob');
      yield* bob.observe.logs({ ...shopParams, query: { f: { levels: ['error'], status: ['5xx'] } } });
      assert.deepStrictEqual(seen, [{ levels: ['error'], status: ['5xx'] }]);
    }),
  );

  it.effect('reads context lines around a line, 50 each side unless asked', () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const bob = (yield* setup({
        store: memoryState({ apps: [shop] }),
        logs: {
          context: ({ app: _a, ...options }) =>
            Effect.sync(() => (seen.push(options), { lines: [], anchor: 0 })),
        },
      }))('bob');
      const context = (query: Parameters<typeof bob.observe.logContext>[0]['query']) =>
        bob.observe.logContext({ ...shopParams, query });
      yield* context({ stream: 'web', ts: '1794823200000' });
      yield* context({
        stage: StageName.make('pr-1'),
        stream: 'worker',
        ts: '2026-11-16T10:00:00Z',
        before: 0,
        after: 200,
      });
      assert.deepStrictEqual(seen, [
        { stage: 'prod', stream: 'web', ts: 1794823200000, before: 50, after: 50 },
        { stage: 'pr-1', stream: 'worker', ts: Date.parse('2026-11-16T10:00:00Z'), before: 0, after: 200 },
      ]);
      assert.deepStrictEqual((yield* refusal(context({ stream: 'web', ts: 'yesterday' })))[0], 'BadRequest');
      const tooMany = yield* Effect.flip(context({ stream: 'web', ts: '1', after: 201 }));
      assert.deepStrictEqual(
        [tooMany._tag, tooMany.message],
        ['BadRequest', 'before and after count lines, up to 200'],
      );
    }),
  );

  it.effect('runs Logs Insights on the stage the request names, over the last hour by default', () =>
    Effect.gen(function* () {
      const seen: Array<{ stage: string; query: string; span: number }> = [];
      const ops: SeedApp = { ...shop, name: 'ops', repo: 'ada/ops', owners: ['ada'], createdBy: 'ada' };
      const result = {
        columns: ['n'],
        rows: [['1']],
        recordsMatched: 1,
        recordsScanned: 1,
        bytesScanned: 10,
      };
      const bob = (yield* setup({
        store: memoryState({ apps: [shop, ops] }),
        logs: {
          insights: ({ stage, query, from, to }) =>
            Effect.sync(() => {
              seen.push({ stage, query, span: to - from });
              return result;
            }),
        },
      }))('bob');
      assert.deepStrictEqual(
        yield* bob.observe.insights({
          ...shopParams,
          payload: { stage: 'pr-1', query: 'stats count(*) as n' },
        }),
        result,
      );
      assert.deepStrictEqual(seen, [{ stage: 'pr-1', query: 'stats count(*) as n', span: 3_600_000 }]);
      // Members only read their apps' logs.
      assert.deepStrictEqual(
        yield* refusal(
          bob.observe.insights({
            params: { app: AppName.make('ops') },
            payload: { query: 'fields @message' },
          }),
        ),
        ['NotFound', 'not_found'],
      );
    }),
  );

  it.effect('lists traces and an error’s occurrences for the range', () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const bob = (yield* setup({
        store: memoryState({ apps: [shop] }),
        logs: {
          traces: ({ filters, limit, from, to }) =>
            Effect.sync(
              () => (seen.push({ filters, limit, span: to - from }), { traces: [], truncated: false }),
            ),
          errorOccurrences: ({ fingerprint, from, to }) =>
            Effect.sync(
              () => (
                seen.push({ fingerprint, span: to - from }),
                { res: '1h' as const, timestamps: [], counts: [], revs: [] }
              ),
            ),
        },
      }))('bob');
      yield* bob.observe.traces({
        ...shopParams,
        query: { range: '1h', f: { outcome: 'error', minMs: 500 }, limit: 50 },
      });
      yield* bob.observe.errorOccurrences({
        params: { app: AppName.make('shop'), fingerprint: '0a1b2c3d' },
        query: {},
      });
      assert.deepStrictEqual(seen, [
        { filters: { outcome: 'error', minMs: 500 }, limit: 50, span: 3_600_000 },
        { fingerprint: '0a1b2c3d', span: 7 * 86_400_000 },
      ]);
    }),
  );
});

describe('manage', () => {
  it.effect('lists secrets against the live manifest and sets them', () =>
    Effect.gen(function* () {
      const set: Array<[string, string, string | undefined]> = [];
      const bob = (yield* setup({
        store: memoryState({
          apps: [shop],
          stages: [prodStage()],
          deployments: [liveDeployment({ secrets: ['STRIPE_KEY', 'MAIL_KEY'] })],
        }),
        secrets: {
          list: () => Effect.succeed([{ name: 'STRIPE_KEY', scope: 'shared' as const }]),
          put: (_app, name, value, stage) =>
            Effect.sync(() => {
              // Redacted from the request on: unwrapped only for the store.
              assert.isTrue(Redacted.isRedacted(value));
              set.push([name, Redacted.value(value), stage]);
            }),
        },
      }))('bob');
      assert.deepStrictEqual(yield* bob.manage.secrets({ ...shopParams, query: {} }), {
        secrets: [{ name: 'STRIPE_KEY', scope: 'shared' }],
        declared: ['STRIPE_KEY', 'MAIL_KEY'],
        missing: ['MAIL_KEY'],
      });

      const put = (
        name: string,
        query: { readonly scope?: 'shared'; readonly stage?: StageName },
        value: string,
      ) =>
        bob.manage.putSecret({
          params: { app: AppName.make('shop'), name },
          query,
          payload: { value: Redacted.make(value) },
        });
      yield* put('MAIL_KEY', { scope: 'shared' }, 's3cret');
      yield* put('MAIL_KEY', { stage: StageName.make('pr-2') }, 'x');
      assert.deepStrictEqual(set, [
        ['MAIL_KEY', 's3cret', undefined],
        ['MAIL_KEY', 'x', 'pr-2'],
      ]);
      assert.deepStrictEqual((yield* refusal(put('mail-key', {}, 'x')))[0], 'BadRequest');

      const cron = yield* Effect.flip(
        bob.manage.runCron({ params: { app: AppName.make('shop'), name: 'nightly' }, query: {} }),
      );
      assert.deepStrictEqual([cron._tag, cron.message], ['NotFound', 'cron nightly on prod not found']);
    }),
  );

  it.effect('runs an invoke handler for owners and admins, as `Jobs.invoke` does', () =>
    Effect.gen(function* () {
      const invoked: Array<[string, string, unknown]> = [];
      const ops: SeedApp = { ...shop, name: 'ops', repo: 'ada/ops', owners: ['ada'], createdBy: 'ada' };
      const worker = liveDeployment({
        worker: { entry: 'src/worker.ts', timeoutSeconds: 60, memoryMb: 512 },
      });
      const as = yield* setup({
        store: memoryState({
          apps: [shop, ops],
          stages: [prodStage(), prodStage({ stage: 'pr-3', currentDeployment: 'd2' })],
          deployments: [worker, { ...liveDeployment(), id: 'd2', stage: 'pr-3' }],
        }),
        queues: { invokeJob: (app, stage, job) => Effect.sync(() => void invoked.push([app, stage, job])) },
      });
      const bob = as('bob');
      const invoke = (
        client: typeof bob,
        name: string,
        payload?: unknown,
        query: { readonly stage?: StageName } = {},
      ) =>
        client.manage.invokeJob({
          params: { app: AppName.make('shop'), name },
          query,
          payload: payload === undefined ? {} : { payload },
        });

      const ran = yield* invoke(bob, 'import', { store: 'exports', key: 'a.json' });
      assert.strictEqual(ran.invoked, 'import');
      assert.strictEqual(ran.stage, 'prod');
      assert.match(ran.trace, /^[0-9a-f]{32}$/);
      // Exactly the envelope `Jobs.invoke` sends, with the run's trace.
      const job = invokePayload('import', { store: 'exports', key: 'a.json' }, ran.trace);
      assert.deepStrictEqual(invoked, [['shop', 'prod', job]]);
      assert.strictEqual(ran.bytes, jobPayloadBytes(job));

      // No payload, as `Jobs.invoke(name, undefined)`.
      yield* invoke(bob, 'update-webhooks');
      const bare = invoked[1]?.[2] as InvokePayload;
      assert.deepStrictEqual(bare, invokePayload('update-webhooks', undefined, bare.trace ?? ''));

      // A stage whose live deployment has no worker, a name no handler could have, a payload too big.
      const noWorker = yield* Effect.flip(
        invoke(bob, 'import', undefined, { stage: StageName.make('pr-3') }),
      );
      assert.strictEqual(noWorker._tag, 'NotFound');
      assert.match(noWorker.message, /^shop\/pr-3 has no worker/);
      assert.deepStrictEqual((yield* refusal(invoke(bob, 'a/b')))[0], 'BadRequest');
      const big = yield* Effect.flip(invoke(bob, 'import', 'x'.repeat(241 * 1024)));
      assert.deepStrictEqual(
        [big._tag, 'code' in big && big.code, big.message],
        [
          'BadRequest',
          'payload_too_large',
          'the job is 242 KB of JSON as the worker gets it, and a job is at most 240 KB: put a large payload in a store and pass its key',
        ],
      );
      assert.strictEqual(invoked.length, 2);

      // Members' tools: no CI runs, and no one who doesn't own the app (admins do).
      assert.deepStrictEqual(yield* refusal(invoke(as(ciRun('bob/shop')), 'import')), [
        'Forbidden',
        'members_only',
      ]);
      assert.deepStrictEqual(
        yield* refusal(
          bob.manage.invokeJob({
            params: { app: AppName.make('ops'), name: 'import' },
            query: {},
            payload: {},
          }),
        ),
        ['NotFound', 'not_found'],
      );
      yield* invoke(as('ada'), 'import');
    }),
  );

  it.effect('manages the suppression list and resumes sending on stages that send email', () =>
    Effect.gen(function* () {
      const calls: Array<[string, ...unknown[]]> = [];
      const options = (manifest: Partial<ResolvedManifest>): TestServices => ({
        store: memoryState({ apps: [shop], stages: [prodStage()], deployments: [liveDeployment(manifest)] }),
        email: {
          suppressed: (_app, stage, next) =>
            Effect.sync(() => {
              calls.push(['suppressed', stage, next]);
              return {
                items: [{ address: 'a@x.com', reason: 'bounce' as const, since: '2026-11-14T00:00:00.000Z' }],
                next: 'tok-2',
              };
            }),
          unsuppress: (_app, stage, address) =>
            Effect.sync(() => {
              calls.push(['unsuppress', stage, address]);
            }),
          resume: (_app, stage) =>
            stage === 'prod'
              ? Effect.succeed({ status: 'enabled' as const })
              : Effect.fail(new Conflict({ code: 'paused_by_aws', message: 'AWS paused sending' })),
        },
      });

      const without = (yield* setup(options({})))('bob');
      const off = yield* Effect.flip(without.manage.suppressed({ ...shopParams, query: {} }));
      assert.deepStrictEqual(
        [off._tag, off.message],
        [
          'NotFound',
          "shop/prod doesn't send email: its live deployment declares no `email` in plat.config.ts",
        ],
      );

      const bob = (yield* setup(options({ email: { dailyLimit: 200, keepBodies: false } })))('bob');
      assert.deepStrictEqual(yield* bob.manage.suppressed({ ...shopParams, query: { next: 'tok-1' } }), {
        items: [{ address: 'a@x.com', reason: 'bounce', since: '2026-11-14T00:00:00.000Z' }],
        next: 'tok-2',
      });
      const unsuppress = (address: string) =>
        bob.manage.unsuppress({ params: { app: AppName.make('shop'), address }, query: {} });
      yield* unsuppress('a@x.com');
      const invalid = yield* Effect.flip(unsuppress('not-an-address'));
      assert.deepStrictEqual(
        [invalid._tag, invalid.message],
        ['BadRequest', '"not-an-address" is not an email address'],
      );
      assert.deepStrictEqual(yield* bob.manage.resumeEmail({ ...shopParams, query: {} }), {
        status: 'enabled',
      });
      assert.deepStrictEqual(calls, [
        ['suppressed', 'prod', 'tok-1'],
        ['unsuppress', 'prod', 'a@x.com'],
      ]);

      // Previews have no live deployment here, so they don't send email.
      assert.deepStrictEqual(
        yield* refusal(bob.manage.resumeEmail({ ...shopParams, query: { stage: StageName.make('pr-2') } })),
        ['NotFound', 'not_found'],
      );
    }),
  );

  it.effect('says when only AWS can resume a stage’s email', () =>
    Effect.gen(function* () {
      const bob = (yield* setup({
        store: memoryState({
          apps: [shop],
          stages: [prodStage()],
          deployments: [liveDeployment({ email: { dailyLimit: 200, keepBodies: false } })],
        }),
        email: {
          resume: () => Effect.fail(new Conflict({ code: 'paused_by_aws', message: 'AWS paused sending' })),
        },
      }))('bob');
      assert.deepStrictEqual(
        yield* Effect.flip(bob.manage.resumeEmail({ ...shopParams, query: {} })),
        new Conflict({ code: 'paused_by_aws', message: 'AWS paused sending' }),
      );
    }),
  );

  it.effect('lists stores with the public ones, and browses each where its files are', () =>
    Effect.gen(function* () {
      const asked: Array<{ store: string; public: boolean }> = [];
      const bob = (yield* setup({
        store: memoryState({
          apps: [shop],
          stages: [prodStage()],
          deployments: [
            configuredDeployment('d1', { storage: { uploads: {}, snapshots: { public: true } } }),
          ],
        }),
        files: {
          list: (at) =>
            Effect.sync(() => {
              asked.push({ store: at.store, public: at.public });
              return { objects: [] };
            }),
          downloadUrl: (at, key) =>
            Effect.succeed(`https://s3.example/${at.public ? 'public' : 'private'}/${key}`),
        },
      }))('bob');
      assert.deepStrictEqual(yield* bob.manage.storage({ ...shopParams, query: {} }), {
        stores: ['uploads', 'snapshots'],
        public: ['snapshots'],
      });
      yield* bob.manage.storage({ ...shopParams, query: { store: 'snapshots' } });
      yield* bob.manage.storage({ ...shopParams, query: { store: 'uploads' } });
      assert.deepStrictEqual(asked, [
        { store: 'snapshots', public: true },
        { store: 'uploads', public: false },
      ]);
      assert.deepStrictEqual(
        yield* bob.manage.storageUrl({ ...shopParams, query: { store: 'snapshots', key: 'a.json' } }),
        {
          url: 'https://s3.example/public/a.json',
        },
      );
    }),
  );
});

describe('app summary', () => {
  it.effect('carries the parts each live stage declares, and the list carries prod’s alone', () =>
    Effect.gen(function* () {
      const bob = (yield* setup({
        store: memoryState({
          apps: [shop],
          stages: [
            prodStage(),
            prodStage({ stage: 'pr-1', preview: true, currentDeployment: 'd2' }),
            prodStage({ stage: 'pr-2', preview: true, status: 'destroyed', currentDeployment: 'd3' }),
          ],
          deployments: [
            liveDeployment({ db: true }),
            configuredDeployment(
              'd2',
              { web: { server: 'src/server.ts' }, crons: { digest: '0 7 * * *' } },
              'pr-1',
            ),
            configuredDeployment('d3', { web: { server: 'src/server.ts' }, db: true }, 'pr-2'),
          ],
        }),
      }))('bob');
      assert.deepStrictEqual((yield* bob.apps.get(shopParams)).features, { prod: ['db'], 'pr-1': ['jobs'] });
      assert.deepStrictEqual((yield* bob.apps.list())[0]?.features, { prod: ['db'] });
    }),
  );

  it.effect('names prod’s address before anything is deployed, and what’s live once something is', () =>
    Effect.gen(function* () {
      const fresh = (yield* setup({ store: memoryState({ apps: [shop] }) }))('bob');
      const [undeployed] = yield* fresh.apps.list();
      assert.strictEqual(undeployed?.prodHost, 'shop.example.com');
      assert.isUndefined(undeployed?.liveDeployment);

      const bob = (yield* setup({
        store: memoryState({
          apps: [shop],
          stages: [prodStage()],
          // A later deploy that failed is the last one, not the live one.
          deployments: [
            liveDeployment(),
            { ...liveDeployment(), id: 'd2', status: 'failed', createdAt: '2026-11-02T00:00:00.000Z' },
          ],
        }),
      }))('bob');
      const [deployed] = yield* bob.apps.list();
      assert.strictEqual(deployed?.lastDeployment?.id, 'd2');
      assert.strictEqual(deployed?.liveDeployment?.id, 'd1');
      assert.notProperty(deployed?.liveDeployment, 'manifest');
    }),
  );
});
