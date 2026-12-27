import { createHmac } from 'node:crypto';
import { ProvisionedThroughputExceededException } from '@aws-sdk/client-dynamodb';
import { assert, describe, it } from '@effect/vitest';
import {
  type ArtifactFile,
  DEPLOYMENT_HEADER,
  type DeploymentRecord,
  pinnedRoute,
  type RouteRecord,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import type { DeployStageInput, DeployStageResult, RollbackStageInput } from '@ericminassian/platform-engine';
import { Context, Effect, Exit, Fiber, Layer, Option } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { StageAccess } from '../src/access.ts';
import { Artifacts } from '../src/artifacts.ts';
import type { FakeSend } from '../src/aws/clients.ts';
import { memoryDynamo } from '../src/aws/memory.ts';
import { Deployer, DeployFailed, StageEngine } from '../src/deploy.ts';
import { Dns, type Resolver } from '../src/dns.ts';
import { Flags } from '../src/flags.ts';
import { WorkerJobs } from '../src/jobs/call.ts';
import type { DeploymentItem, FlagItem, StageItem } from '../src/records.ts';
import { Removal } from '../src/removal.ts';
import { Apps } from '../src/repos/apps.ts';
import { Deployments } from '../src/repos/deployments.ts';
import { StageFlags } from '../src/repos/stage-flags.ts';
import { Stages } from '../src/repos/stages.ts';
import {
  awsLayer,
  dnsResolver,
  memoryState,
  type SeedApp,
  settingsLayer,
  shop,
  type StateRepos,
  telemetryTable,
  withAccessKey,
} from './support.ts';

const deployment = (id: string, over: Partial<DeploymentItem> = {}): DeploymentItem => ({
  id,
  app: 'shop',
  stage: 'prod',
  status: 'queued',
  actor: 'bob',
  events: [],
  createdAt: '2026-11-01T00:00:00.000Z',
  ...over,
});

const route = (d: string) => ({ v: 1 as const, app: 'shop', stage: 'prod', d, o: 'fn.example' });

const liveStage: StageItem = {
  app: 'shop',
  stage: 'prod',
  host: 'shop.example.com',
  url: 'https://shop.example.com',
  status: 'deploying',
  preview: false,
  currentDeployment: 'd0',
  currentRevision: 'rev0',
  route: route('d0'),
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
};

const deployed: DeployStageResult = {
  bindings: {} as DeployStageResult['bindings'],
  host: 'shop.example.com',
  url: 'https://shop.example.com',
  route: route('d1'),
  webFunction: { name: 'shop--prod', endpointDomain: 'fn.example', revisionId: 'rev1' },
  resources: [],
};

/** The deployer on the state in memory, a scripted engine, and an edge that serves `served`. */
const deployer = (options: {
  readonly deployments: ReadonlyArray<DeploymentItem>;
  readonly stages?: ReadonlyArray<StageItem>;
  readonly manifest?: unknown;
  /** Artifacts that were uploaded (default: server.zip). */
  readonly files?: ReadonlyArray<ArtifactFile>;
  readonly deploy?: StageEngine['Service']['deploy'];
  readonly destroy?: StageEngine['Service']['destroy'];
  readonly rollback?: (input: RollbackStageInput) => void;
  /** The deployment the edge serves: always the same one, or as the test has it at each request. */
  readonly served?: string | (() => string);
  /** Called on each request to the edge. */
  readonly onFetch?: () => void;
  /** Wraps the in-memory state's repositories, e.g. to make some writes fail. */
  readonly repos?: {
    readonly deployments?: (r: Deployments['Service']) => Deployments['Service'];
    readonly stages?: (r: Stages['Service']) => Stages['Service'];
    readonly flags?: (r: StageFlags['Service']) => StageFlags['Service'];
  };
  /** Wraps the in-memory DynamoDB's `send`, e.g. to throttle some calls. */
  readonly ddb?: (send: FakeSend) => FakeSend;
  /** The account's Lambda concurrency limit (default 1,000). */
  readonly accountConcurrency?: number;
  readonly flags?: ReadonlyArray<FlagItem>;
  /** Receives what the deployer writes to the telemetry table (the flags document). */
  readonly telemetryWrites?: Array<Record<string, unknown>>;
  /** The app's record (default: `shop`, registered the usual way). */
  readonly app?: SeedApp;
  /** DNS answers (default: no records). */
  readonly dns?: Partial<Resolver>;
}) =>
  Deployer.layer.pipe(
    Layer.provide([
      Dns.layerWith(dnsResolver(options.dns)).pipe(Layer.provide(settingsLayer())),
      Flags.layer.pipe(Layer.provide([telemetryTable(options.telemetryWrites), settingsLayer()])),
      awsLayer({
        lambda: () => ({
          send: async () => ({
            AccountLimit: { ConcurrentExecutions: options.accountConcurrency ?? 1000 },
          }),
        }),
      }),
      Layer.mock(Artifacts, {
        readText: () =>
          Effect.succeed(
            JSON.stringify({
              manifest: options.manifest ?? { name: 'shop', web: { server: 'src/server.ts' } },
            }),
          ),
        locate: (ref, file) =>
          Effect.succeed(
            (options.files ?? ['server.zip']).includes(file)
              ? Option.some({ bucket: 'artifacts', key: `${ref.deployment}/${file}` })
              : Option.none(),
          ),
      }),
      StageAccess.layer.pipe(
        Layer.provide(settingsLayer()),
        Layer.provideMerge(
          Layer.mock(StageEngine, {
            setStageAccess: (input) => Effect.succeed(withAccessKey(input)),
            deploy:
              options.deploy ??
              ((_input, log) =>
                Effect.sync(() => {
                  log({ level: 'info', msg: 'table shop--prod', resource: 'table shop--prod' });
                  return deployed;
                })),
            destroy: options.destroy ?? (() => Effect.void),
            // The engine answers the route it wrote, which can differ from the target's recorded one.
            rollback: (input) =>
              Effect.sync(() => {
                options.rollback?.(input);
                return { ...input.route, o: 'fn-rolled.example' };
              }),
          }),
        ),
      ),
      FetchHttpClient.layer.pipe(
        Layer.provide(
          Layer.succeed(FetchHttpClient.Fetch, (async () => {
            options.onFetch?.();
            const served = options.served;
            return Response.json({ revision: (typeof served === 'function' ? served() : served) ?? 'd1' });
          }) as unknown as typeof globalThis.fetch),
        ),
      ),
      settingsLayer(),
      Removal.layer.pipe(Layer.provide(Layer.mock(WorkerJobs, {}))),
    ]),
    Layer.provideMerge(
      wrapRepos(
        options.repos ?? {},
        memoryState(
          {
            apps: [options.app ?? shop],
            deployments: options.deployments,
            stages: options.stages ?? [],
            flags: options.flags ?? [],
          },
          memoryDynamo(),
          options.ddb,
        ),
      ),
    ),
  );

/** `state` with some of its repositories wrapped. */
const wrapRepos = (
  wraps: NonNullable<Parameters<typeof deployer>[0]['repos']>,
  state: Layer.Layer<StateRepos>,
) =>
  Layer.effectContext(
    Effect.map(Effect.context<StateRepos>(), (repos) => {
      let wrapped = repos;
      if (wraps.deployments)
        wrapped = Context.add(wrapped, Deployments, wraps.deployments(Context.get(repos, Deployments)));
      if (wraps.stages) wrapped = Context.add(wrapped, Stages, wraps.stages(Context.get(repos, Stages)));
      if (wraps.flags)
        wrapped = Context.add(wrapped, StageFlags, wraps.flags(Context.get(repos, StageFlags)));
      return wrapped;
    }),
  ).pipe(Layer.provide(state));

const supersededBy = (id: string) =>
  `superseded by ${id}, a newer deployment of the stage; this one changed nothing`;

const read = Effect.gen(function* () {
  const deploymentRepo = yield* Deployments;
  const stageRepo = yield* Stages;
  const dep = Option.getOrThrow(yield* deploymentRepo.get('d1'));
  const stage = Option.getOrThrow(yield* stageRepo.get('shop', 'prod'));
  return { dep, stage, messages: dep.events.map((e) => e.msg) };
});

describe('Deployer.run', () => {
  it.effect('deploys, records its progress, and waits for the edge before calling it live', () =>
    Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      const { dep, stage, messages } = yield* read;
      assert.strictEqual(dep.status, 'succeeded');
      assert.strictEqual(dep.url, 'https://shop.example.com');
      assert.strictEqual(dep.revisionId, 'rev1');
      assert.deepStrictEqual(messages, [
        'deploying shop to prod',
        'the server runs in instance mode',
        'table shop--prod',
        'waiting for the edge to serve this deployment',
        'edge is serving this deployment (0.0s after the route write)',
        'live at https://shop.example.com',
      ]);
      assert.deepStrictEqual(
        [
          stage.status,
          stage.currentDeployment,
          stage.previousDeployment,
          stage.previousRevision,
          stage.previousRoute?.d,
        ],
        ['active', 'd1', 'd0', 'rev0', 'd0'],
      );
    }).pipe(Effect.provide(deployer({ deployments: [deployment('d1')], stages: [liveStage] }))),
  );

  describe('an adopted app', () => {
    const adopted: SeedApp = { ...shop, adopted: true };
    const delegated = 'shop.example.com is delegated to other name servers';
    // Its name is still delegated to the account it's moving from.
    const elsewhere = { resolveNs: async () => ['ns-1.awsdns-01.org'] };

    it.effect(
      'goes live in prod without the edge checks while the root zone answers its name elsewhere',
      () => {
        let edgeAsked = 0;
        return Effect.gen(function* () {
          yield* Deployer.use((d) => d.run('d1'));
          const { dep, stage, messages } = yield* read;
          assert.deepStrictEqual(
            [dep.status, dep.url, dep.servedElsewhere, stage.currentDeployment, stage.servedElsewhere],
            ['succeeded', 'https://shop.example.com', delegated, 'd1', delegated],
          );
          assert.deepStrictEqual(messages, [
            'deploying shop to prod',
            'the server runs in instance mode',
            'table shop--prod',
            `live on the platform; shop.example.com is still answered elsewhere (${delegated}), so nothing checks the edge until the name points here`,
            'live at https://shop.example.com',
          ]);
          assert.strictEqual(edgeAsked, 0);
        }).pipe(
          Effect.provide(
            deployer({
              app: adopted,
              dns: elsewhere,
              deployments: [deployment('d1')],
              stages: [liveStage],
              onFetch: () => edgeAsked++,
            }),
          ),
        );
      },
    );

    it.effect('checks the edge again once the name points at it', () =>
      Effect.gen(function* () {
        yield* Deployer.use((d) => d.run('d1'));
        const { dep, stage, messages } = yield* read;
        assert.deepStrictEqual([dep.servedElsewhere, stage.servedElsewhere], [undefined, undefined]);
        assert.include(messages, 'edge is serving this deployment (0.0s after the route write)');
      }).pipe(
        Effect.provide(
          deployer({
            app: adopted,
            // The delegation is gone: the wildcard sends the name to the edge.
            dns: { resolveCname: async () => ['edge.platform.example.com.'] },
            deployments: [deployment('d1')],
            stages: [{ ...liveStage, servedElsewhere: delegated }],
          }),
        ),
      ),
    );

    it.effect('rolls back in prod, saying the name is still answered elsewhere', () =>
      Effect.gen(function* () {
        const live = yield* Deployer.use((d) => d.rollback('shop', 'prod'));
        assert.deepStrictEqual(live, {
          currentDeployment: 'd0',
          url: 'https://shop.example.com',
          servedElsewhere: delegated,
        });
        const stage = Option.getOrThrow(yield* (yield* Stages).get('shop', 'prod'));
        assert.strictEqual(stage.servedElsewhere, delegated);
      }).pipe(
        Effect.provide(
          deployer({
            app: adopted,
            dns: elsewhere,
            deployments: [
              deployment('d0', { status: 'succeeded', route: route('d0') }),
              deployment('d1', { status: 'succeeded', route: route('d1') }),
            ],
            stages: [
              {
                ...liveStage,
                status: 'active',
                currentDeployment: 'd1',
                previousDeployment: 'd0',
                route: route('d1'),
              },
            ],
          }),
        ),
      ),
    );
  });

  it.live('rides out transient failures recording success, since the stage already serves it', () => {
    let throttled = 0;
    return Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      const { dep, stage } = yield* read;
      assert.strictEqual(throttled, 2);
      assert.strictEqual(dep.status, 'succeeded');
      assert.strictEqual(stage.currentDeployment, 'd1');
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [deployment('d1')],
          stages: [liveStage],
          // DynamoDB throttles the write that records success: the client's retry rides it out.
          ddb: (send) => (command, options) => {
            if (JSON.stringify(command.input).includes('"succeeded"') && throttled < 2) {
              throttled++;
              throw new ProvisionedThroughputExceededException({ message: 'rate exceeded', $metadata: {} });
            }
            return send(command, options);
          },
        }),
      ),
    );
  });

  it.effect('records how its plat.config.ts differs from the live one’s', () => {
    const web = { server: 'src/server.ts' };
    const run = (over: Partial<DeploymentItem>, stages: ReadonlyArray<StageItem>) =>
      Effect.gen(function* () {
        yield* Deployer.use((d) => d.run('d1'));
        return (yield* read).dep.changes;
      }).pipe(
        Effect.provide(
          deployer({
            deployments: [
              deployment('d0', {
                status: 'succeeded',
                manifest: parseManifestSync({ name: 'shop', web, secrets: ['API_KEY'], env: { MODE: 'a' } }),
              }),
              deployment('d1', { createdAt: '2026-11-02T00:00:00.000Z', ...over }),
            ],
            stages,
            manifest: { name: 'shop', web, storage: ['covers'], env: { MODE: 'b' } },
          }),
        ),
      );
    return Effect.gen(function* () {
      const changes = yield* run({}, [liveStage]);
      assert.sameDeepMembers(
        (changes ?? []).map((c) => [c.change, c.what, c.name]),
        [
          ['added', 'store', 'covers'],
          ['removed', 'secret', 'API_KEY'],
          ['changed', 'env', 'MODE'],
        ],
      );
      // An environment variable's value isn't said.
      assert.deepStrictEqual(
        changes?.find((c) => c.what === 'env'),
        { change: 'changed', what: 'env', name: 'MODE' },
      );
      // A stage's first deployment replaces nothing.
      const { currentDeployment: _, route: _route, ...fresh } = liveStage;
      assert.isUndefined(yield* run({}, [fresh]));
    });
  });

  it.effect('records a failure, leaving the live deployment in place', () =>
    Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      const { dep, stage, messages } = yield* read;
      assert.deepStrictEqual([dep.status, dep.error], ['failed', 'role policy too large']);
      assert.strictEqual(messages.at(-1), 'role policy too large');
      assert.deepStrictEqual([stage.status, stage.currentDeployment], ['active', 'd0']);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [deployment('d1')],
          stages: [liveStage],
          deploy: () => Effect.fail(new DeployFailed({ message: 'role policy too large' })),
        }),
      ),
    ),
  );

  it.effect('fails a deployment whose plat.config.ts names another app', () =>
    Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      const { dep, stage } = yield* read;
      assert.strictEqual(dep.error, 'plat.config.ts name "blog" does not match app "shop"');
      assert.strictEqual(stage.status, 'failed', 'a stage with nothing live is failed');
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [deployment('d1')],
          stages: [{ ...liveStage, currentDeployment: undefined, route: undefined }],
          manifest: { name: 'blog' },
        }),
      ),
    ),
  );

  it.effect('fails an `auth.account` deployment of an app in an org without a platform admin', () =>
    Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      const { dep } = yield* read;
      assert.strictEqual(dep.status, 'failed');
      // The uploaded manifest.json is what's deployed, whatever the deployment was created with.
      assert.match(dep.error ?? '', /^auth\.account needs shop to belong to an org a platform admin is in/);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [deployment('d1')],
          stages: [liveStage],
          manifest: { name: 'shop', web: { server: 'src/server.ts' }, auth: { account: true } },
          files: ['server.zip'],
        }),
      ),
    ),
  );

  it.effect('deploys `auth.account` for an app a platform admin owns', () =>
    Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      assert.strictEqual((yield* read).dep.status, 'succeeded');
    }).pipe(
      Effect.provide(
        deployer({
          app: { ...shop, owners: ['bob', 'ada'] },
          deployments: [deployment('d1')],
          stages: [liveStage],
          manifest: { name: 'shop', web: { server: 'src/server.ts' }, auth: { account: true } },
          files: ['server.zip'],
        }),
      ),
    ),
  );

  describe('an app whose access protects the stage', () => {
    const inputs: DeployStageInput[] = [];
    const protectedShop: SeedApp = { ...shop, access: { protect: 'all', members: [], emails: [] } };

    it.effect(
      'writes the access key the app calls for, and puts it right if the policy changed meanwhile',
      () =>
        Effect.gen(function* () {
          yield* Deployer.use((d) => d.run('d1'));
          const { dep, stage } = yield* read;
          assert.strictEqual(dep.status, 'succeeded');
          const key = inputs[0]?.accessKey;
          assert.match(key ?? '', /^[A-Za-z0-9_-]{43}$/);
          // The engine here wrote the route without it (as an older policy would have): the deploy's
          // convergence puts the key on once the stage is recorded.
          assert.strictEqual(stage.route?.g, key);
        }).pipe(
          Effect.provide(
            deployer({
              app: protectedShop,
              deployments: [deployment('d1')],
              stages: [liveStage],
              deploy: (input, log) =>
                Effect.sync(() => {
                  inputs.push(input);
                  log({ level: 'info', msg: 'table shop--prod', resource: 'table shop--prod' });
                  return deployed;
                }),
            }),
          ),
        ),
    );

    it.effect('writes none for a stage the app leaves open', () => {
      const seen: DeployStageInput[] = [];
      return Effect.gen(function* () {
        yield* Deployer.use((d) => d.run('d1'));
        assert.strictEqual(seen[0]?.accessKey, null);
        assert.isUndefined((yield* read).stage.route?.g);
      }).pipe(
        Effect.provide(
          deployer({
            app: { ...shop, access: { protect: 'previews', members: [], emails: [] } },
            deployments: [deployment('d1')],
            stages: [liveStage],
            deploy: (input) =>
              Effect.sync(() => {
                seen.push(input);
                return deployed;
              }),
          }),
        ),
      );
    });
  });

  it.effect('fails a deployment whose manifest.json still declares services', () =>
    Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      const { dep } = yield* read;
      assert.strictEqual(dep.status, 'failed');
      assert.match(dep.error ?? '', /services: removed in 0\.5\.0/);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [deployment('d1')],
          stages: [liveStage],
          manifest: {
            name: 'shop',
            web: { server: 'src/server.ts' },
            services: { ais: { entry: 'src/ais.ts' } },
          },
          files: ['server.zip'],
        }),
      ),
    ),
  );

  describe('compute modes', () => {
    /** The engine's answer for a request-mode server. */
    const requestMode = (input: DeployStageInput): DeployStageResult => ({
      ...deployed,
      compute: input.webCompute ?? 'instance',
      ...(input.webCompute === 'request'
        ? {
            webFunction: undefined,
            requestFunction: { name: 'shop--prod--web', urlDomain: 'u.lambda-url.example', version: '7' },
            route: { ...route('d1'), o: 'u.lambda-url.example', c: 'r' as const, k: 'secret' },
          }
        : {}),
    });
    const recording = (inputs: DeployStageInput[]) => (input: DeployStageInput) =>
      Effect.sync(() => {
        inputs.push(input);
        return requestMode(input);
      });

    it.effect('starts a new prod stage in request mode, and records the version', () => {
      const inputs: DeployStageInput[] = [];
      return Effect.gen(function* () {
        yield* Deployer.use((d) => d.run('d1'));
        const { dep, stage, messages } = yield* read;
        assert.strictEqual(inputs[0]?.webCompute, 'request');
        assert.include(messages, 'the server runs in request mode');
        assert.deepStrictEqual([dep.compute, dep.version, dep.revisionId], ['request', '7', undefined]);
        assert.deepStrictEqual([stage.compute, stage.currentRevision], ['request', '7']);
      }).pipe(
        Effect.provide(
          deployer({
            deployments: [deployment('d1', { sdk: '0.4.0' })],
            stages: [{ ...liveStage, currentDeployment: undefined, route: undefined }],
            deploy: recording(inputs),
          }),
        ),
      );
    });

    it.effect(
      'keeps a new stage on a Web Function while the account lacks the concurrency, and says why',
      () => {
        const inputs: DeployStageInput[] = [];
        return Effect.gen(function* () {
          yield* Deployer.use((d) => d.run('d1'));
          const { dep, messages } = yield* read;
          assert.strictEqual(inputs[0]?.webCompute, 'instance');
          assert.strictEqual(dep.compute, 'instance');
          assert.isTrue(messages.some((m) => /Lambda concurrency limit is 10/.test(m)));
        }).pipe(
          Effect.provide(
            deployer({
              deployments: [deployment('d1', { sdk: '0.4.0' })],
              stages: [{ ...liveStage, currentDeployment: undefined, route: undefined }],
              deploy: recording(inputs),
              accountConcurrency: 10,
            }),
          ),
        );
      },
    );

    it.effect('keeps prod in the mode the chooser put it in, and previews on request mode', () => {
      const inputs: DeployStageInput[] = [];
      const run = (stage: StageItem) =>
        Deployer.use((d) => d.run('d1')).pipe(
          Effect.provide(
            deployer({
              deployments: [deployment('d1', { stage: stage.stage, sdk: '0.4.0' })],
              stages: [stage],
              deploy: recording(inputs),
            }),
          ),
        );
      return Effect.gen(function* () {
        yield* run({ ...liveStage, compute: 'instance' });
        yield* run({ ...liveStage, stage: 'pr-3', preview: true, compute: 'instance' });
        assert.deepStrictEqual(
          inputs.map((i) => [i.stage, i.webCompute]),
          [
            ['prod', 'instance'],
            ['pr-3', 'request'],
          ],
        );
      });
    });

    it.effect('runs a build from before request mode as a Web Function, and refuses it per request', () =>
      Effect.gen(function* () {
        const inputs: DeployStageInput[] = [];
        const run = (manifest: unknown) =>
          Effect.gen(function* () {
            yield* Deployer.use((d) => d.run('d1'));
            return (yield* read).dep;
          }).pipe(
            Effect.provide(
              deployer({
                deployments: [deployment('d1', { sdk: '0.3.0' })],
                stages: [{ ...liveStage, currentDeployment: undefined, route: undefined }],
                manifest,
                deploy: recording(inputs),
              }),
            ),
          );
        const auto = yield* run({ name: 'shop', web: { server: 'src/server.ts' } });
        assert.deepStrictEqual([auto.status, inputs[0]?.webCompute], ['succeeded', 'instance']);
        const refused = yield* run({ name: 'shop', web: { server: 'src/server.ts', compute: 'request' } });
        assert.deepStrictEqual(
          [refused.status, refused.error],
          [
            'failed',
            "web.compute is 'request', but this build's @ericminassian/platform is 0.3.0: request mode needs 0.4.0 or later",
          ],
        );
      }),
    );

    it.effect('runs a compute switch in its mode, from the build it switches, and restarts the count', () => {
      const inputs: DeployStageInput[] = [];
      return Effect.gen(function* () {
        yield* Deployer.use((d) => d.run('d1'));
        const { dep, stage } = yield* read;
        assert.strictEqual(dep.status, 'succeeded');
        assert.deepStrictEqual(
          [inputs[0]?.deploymentId, inputs[0]?.webCompute, inputs[0]?.artifacts.server?.key],
          ['d1', 'request', 'd0/server.zip'],
        );
        assert.deepStrictEqual([stage.compute, stage.computeStreak], ['request', undefined]);
      }).pipe(
        Effect.provide(
          deployer({
            deployments: [
              deployment('d1', {
                actor: 'platform',
                sdk: '0.4.0',
                compute: 'request',
                computeSwitchOf: 'd0',
              }),
            ],
            stages: [
              {
                ...liveStage,
                compute: 'instance',
                computeStreak: { to: 'request', days: 3, day: '2026-11-16' },
              },
            ],
            deploy: recording(inputs),
          }),
        ),
      );
    });
  });

  it.effect('hands the engine the route the stage serves, so it needn’t read the route store', () => {
    const inputs: DeployStageInput[] = [];
    const run = (stages: ReadonlyArray<StageItem>) =>
      Deployer.use((d) => d.run('d1')).pipe(
        Effect.provide(
          deployer({
            deployments: [deployment('d1')],
            stages,
            deploy: (input) =>
              Effect.sync(() => {
                inputs.push(input);
                return deployed;
              }),
          }),
        ),
      );
    return Effect.gen(function* () {
      yield* run([liveStage]);
      // A new stage (the API records it as deploying first), and one destroyed earlier.
      yield* run([{ ...liveStage, currentDeployment: undefined, route: undefined }]);
      yield* run([{ ...liveStage, status: 'destroyed', currentDeployment: undefined, route: undefined }]);
      assert.deepStrictEqual(
        inputs.map((i) => i.liveRoute),
        [route('d0'), null, null],
      );
    });
  });

  it.effect('tells the engine which SDK the build has, which decides whether the edge checks sign-in', () => {
    const inputs: DeployStageInput[] = [];
    const run = (sdk?: string) =>
      Deployer.use((d) => d.run('d1')).pipe(
        Effect.provide(
          deployer({
            deployments: [deployment('d1', sdk ? { sdk } : {})],
            stages: [liveStage],
            deploy: (input) =>
              Effect.sync(() => {
                inputs.push(input);
                return deployed;
              }),
          }),
        ),
      );
    return Effect.gen(function* () {
      yield* run('0.13.0');
      yield* run();
      assert.deepStrictEqual(
        inputs.map((i) => i.sdk),
        ['0.13.0', undefined],
      );
    });
  });

  it.effect('checks the edge as soon as the route is written, while the engine cleans up', () => {
    const seen: string[] = [];
    return Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      const { dep, messages } = yield* read;
      assert.deepStrictEqual(seen, [
        'route written',
        'url https://shop.example.com',
        'edge asked',
        'cleaned up',
      ]);
      assert.strictEqual(dep.status, 'succeeded');
      assert.isBelow(
        messages.indexOf('waiting for the edge to serve this deployment'),
        messages.indexOf('deleted old version 3'),
      );
      assert.strictEqual(messages.at(-2), 'edge is serving this deployment (0.0s after the route write)');
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [deployment('d1')],
          stages: [liveStage],
          onFetch: () => seen.push('edge asked'),
          repos: {
            deployments: (r) => ({
              ...r,
              update: (app, id, patch, ifStatus) =>
                Effect.suspend(() => {
                  if (patch.url && !patch.status) seen.push(`url ${patch.url}`);
                  return r.update(app, id, patch, ifStatus);
                }),
            }),
          },
          deploy: (input, log) =>
            Effect.gen(function* () {
              if (input.onRouteWritten) yield* input.onRouteWritten(deployed);
              seen.push('route written');
              // The engine goes on cleaning up; the deployer's check runs meanwhile.
              for (let i = 0; i < 100 && !seen.includes('edge asked'); i++) yield* Effect.yieldNow;
              log({ level: 'info', msg: 'deleted old version 3' });
              seen.push('cleaned up');
              return deployed;
            }),
        }),
      ),
    );
  });

  describe('one deployment of a stage at a time', () => {
    const counting = (calls: string[]) => (input: DeployStageInput) =>
      Effect.sync(() => {
        calls.push(input.deploymentId);
        return { ...deployed, route: route(input.deploymentId) };
      });

    it.effect('gives way to a newer deployment of the stage, changing nothing', () => {
      const calls: string[] = [];
      return Effect.gen(function* () {
        yield* Deployer.use((d) => d.run('d1'));
        const { dep, stage } = yield* read;
        assert.deepStrictEqual(calls, []);
        assert.deepStrictEqual(
          [dep.status, dep.error],
          ['failed', 'superseded by d2, a newer deployment of the stage; this one changed nothing'],
        );
        // The newer one owns the stage.
        assert.deepStrictEqual([stage.status, stage.currentDeployment], ['deploying', 'd0']);
      }).pipe(
        Effect.provide(
          deployer({
            deployments: [deployment('d1'), deployment('d2', { status: 'running' })],
            stages: [liveStage],
            deploy: counting(calls),
          }),
        ),
      );
    });

    it.effect('waits while an earlier one runs, then deploys from what that one left', () => {
      const calls: string[] = [];
      return Effect.gen(function* () {
        const deploymentRepo = yield* Deployments;
        const stageRepo = yield* Stages;
        const run = yield* Deployer.use((d) => d.run('d2')).pipe(Effect.forkChild);
        yield* TestClock.adjust('5 seconds');
        assert.deepStrictEqual(calls, []);
        // The earlier deployment finishes, and leaves the stage on d1.
        yield* deploymentRepo.update('shop', 'd1', { status: 'succeeded' });
        yield* stageRepo.update('shop', 'prod', { currentDeployment: 'd1', route: route('d1') });
        yield* TestClock.adjust('2 seconds');
        yield* Fiber.join(run);
        assert.deepStrictEqual(calls, ['d2']);
        const dep = Option.getOrThrow(yield* deploymentRepo.get('d2'));
        assert.strictEqual(dep.status, 'succeeded');
        assert.include(
          dep.events.map((e) => e.msg),
          'waiting for d1, an earlier deployment of prod, to finish',
        );
        const stage = Option.getOrThrow(yield* stageRepo.get('shop', 'prod'));
        assert.deepStrictEqual([stage.previousDeployment, stage.previousRoute?.d], ['d1', 'd1']);
      }).pipe(
        Effect.provide(
          deployer({
            deployments: [deployment('d1', { status: 'running' }), deployment('d2')],
            stages: [liveStage],
            deploy: counting(calls),
            served: 'd2',
          }),
        ),
      );
    });

    it.effect('gives up on an earlier one that runs for longer than a deploy takes', () =>
      Effect.gen(function* () {
        const deploymentRepo = yield* Deployments;
        const run = yield* Deployer.use((d) => d.run('d2')).pipe(Effect.forkChild);
        yield* TestClock.adjust('6 minutes');
        yield* Fiber.join(run);
        const dep = Option.getOrThrow(yield* deploymentRepo.get('d2'));
        assert.deepStrictEqual(
          [dep.status, dep.error],
          ['failed', 'd1, an earlier deployment of prod, is still running; deploy again once it finishes'],
        );
      }).pipe(
        Effect.provide(
          deployer({
            deployments: [deployment('d1', { status: 'running' }), deployment('d2')],
            stages: [liveStage],
          }),
        ),
      ),
    );
  });

  describe('one deployment of a stage at a time, while the index lags', () => {
    const counting = (calls: string[]) => (input: DeployStageInput) =>
      Effect.sync(() => {
        calls.push(input.deploymentId);
        return { ...deployed, route: route(input.deploymentId) };
      });

    it.effect('waits for an earlier deployment that still reads queued', () => {
      const calls: string[] = [];
      return Effect.gen(function* () {
        const deploymentRepo = yield* Deployments;
        const run = yield* Deployer.use((d) => d.run('d2')).pipe(Effect.forkChild);
        yield* TestClock.adjust('5 seconds');
        assert.deepStrictEqual(calls, []);
        // d1 ran meanwhile, saw d2, and gave way.
        yield* deploymentRepo.update('shop', 'd1', { status: 'failed' });
        yield* TestClock.adjust('2 seconds');
        yield* Fiber.join(run);
        assert.deepStrictEqual(calls, ['d2']);
      }).pipe(
        Effect.provide(
          deployer({
            deployments: [deployment('d1'), deployment('d2')],
            stages: [liveStage],
            deploy: counting(calls),
            served: 'd2',
          }),
        ),
      );
    });

    it.effect('runs one of two deployments started together, the newer, and never both', () => {
      const calls: string[] = [];
      return Effect.gen(function* () {
        const deploymentRepo = yield* Deployments;
        const runs = yield* Effect.forEach(['d1', 'd2'], (id) =>
          Deployer.use((d) => d.run(id)).pipe(Effect.forkChild),
        );
        for (let i = 0; i < 5; i++) yield* TestClock.adjust('2 seconds');
        yield* Fiber.joinAll(runs);
        assert.deepStrictEqual(calls, ['d2']);
        const d1 = Option.getOrThrow(yield* deploymentRepo.get('d1'));
        assert.deepStrictEqual([d1.status, d1.error], ['failed', supersededBy('d2')]);
      }).pipe(
        Effect.provide(
          deployer({
            deployments: [deployment('d1'), deployment('d2')],
            stages: [liveStage],
            deploy: counting(calls),
            served: 'd2',
          }),
        ),
      );
    });
  });

  it.effect('runs a deployment once, however often the job is retried', () =>
    Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      const { dep, stage } = yield* read;
      assert.deepStrictEqual([dep.status, dep.events], ['running', []]);
      assert.strictEqual(stage.status, 'deploying');
    }).pipe(
      Effect.provide(
        deployer({ deployments: [deployment('d1', { status: 'running' })], stages: [liveStage] }),
      ),
    ),
  );
});

describe('recording what the edge serves', () => {
  const routeOf = (stageRepo: Stages['Service']) =>
    Effect.map(stageRepo.get('shop', 'prod'), (s) => {
      const stage = Option.getOrThrow(s);
      return [stage.routePending, stage.route?.d] as const;
    });

  it.effect(
    'marks the stage before the route can change, and records the route the moment it is written',
    () => {
      let stageRepo: Stages['Service'] | undefined;
      const seen: Array<readonly [string | undefined, string | undefined]> = [];
      return Effect.gen(function* () {
        yield* Deployer.use((d) => d.run('d1'));
        assert.deepStrictEqual(seen, [
          ['d1', 'd0'],
          [undefined, 'd1'],
        ]);
        const stage = Option.getOrThrow(yield* (yield* Stages).get('shop', 'prod'));
        assert.deepStrictEqual([stage.routePending, stage.currentDeployment], [undefined, 'd1']);
      }).pipe(
        Effect.provide(
          deployer({
            deployments: [deployment('d1')],
            stages: [liveStage],
            repos: { stages: (r) => (stageRepo = r) },
            deploy: (input) =>
              Effect.gen(function* () {
                seen.push(yield* routeOf(stageRepo!));
                if (input.onRouteWritten) yield* input.onRouteWritten(deployed);
                // The record lands while the engine still cleans up.
                for (let i = 0; i < 100 && seen.length < 2; i++) {
                  const now = yield* routeOf(stageRepo!);
                  if (now[0] === undefined) seen.push(now);
                  else yield* Effect.yieldNow;
                }
                return deployed;
              }),
          }),
        ),
      );
    },
  );

  it.effect('reads the route store after a job that died between writing the route and recording it', () => {
    const inputs: DeployStageInput[] = [];
    return Effect.gen(function* () {
      const deploymentRepo = yield* Deployments;
      // d1 writes the route, then its job dies before the stage records it.
      yield* Deployer.use((d) => d.run('d1'));
      assert.deepStrictEqual(yield* routeOf(yield* Stages), ['d1', 'd0']);
      // The next deployment can't go by the record: the engine reads what the edge serves.
      yield* deploymentRepo.update('shop', 'd2', { status: 'queued' });
      yield* Deployer.use((d) => d.run('d2'));
      assert.isFalse('liveRoute' in inputs[1]!);
      assert.deepStrictEqual(yield* routeOf(yield* Stages), [undefined, 'd2']);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [deployment('d1'), deployment('d2', { status: 'awaiting_upload' })],
          stages: [liveStage],
          served: 'd2',
          repos: {
            stages: (r) => ({
              ...r,
              // The record of d1's route never lands: its job is gone first.
              update: (app, stage, patch) =>
                patch.currentDeployment === 'd1' ? Effect.never : r.update(app, stage, patch),
            }),
          },
          deploy: (input) =>
            Effect.gen(function* () {
              inputs.push(input);
              const result = { ...deployed, route: route(input.deploymentId) };
              if (input.onRouteWritten) yield* input.onRouteWritten(result);
              if (input.deploymentId === 'd1') return yield* Effect.die(new Error('the job died'));
              return result;
            }),
        }),
      ),
    );
  });

  it.effect(
    'rolls back by what the route store says while a write is pending, and records the result',
    () => {
      const inputs: RollbackStageInput[] = [];
      return Effect.gen(function* () {
        yield* Deployer.use((d) => d.rollback('shop', 'prod'));
        assert.isFalse('liveRoute' in inputs[0]!);
        const stage = Option.getOrThrow(yield* (yield* Stages).get('shop', 'prod'));
        assert.deepStrictEqual([stage.routePending, stage.route?.d], [undefined, 'd0']);
      }).pipe(
        Effect.provide(
          deployer({
            deployments: [
              deployment('d0', { status: 'succeeded', route: route('d0'), revisionId: 'rev0' }),
              deployment('d1', { status: 'succeeded', route: route('d1') }),
            ],
            stages: [
              {
                ...liveStage,
                status: 'active',
                currentDeployment: 'd1',
                previousDeployment: 'd0',
                route: route('d1'),
                routePending: 'd2',
              },
            ],
            rollback: (input) => inputs.push(input),
          }),
        ),
      );
    },
  );
});

describe('pinned deployments', () => {
  const key = 'stage-pin-key';
  const keyed = (d: string, over: Partial<RouteRecord> = {}): RouteRecord => ({
    ...route(d),
    s: `shop/prod/${d}`,
    spa: 1,
    pk: key,
    ...over,
  });
  // The new build is on the endpoint the live route doesn't use: its route differs only in its build.
  const next = pinnedRoute(keyed('d0'), 'd1', 'fn-b.example');
  const pinnedStage: StageItem = { ...liveStage, route: keyed('d0') };
  const engineWrites = (written: RouteRecord) => (input: DeployStageInput) =>
    Effect.gen(function* () {
      const result = { ...deployed, route: written };
      if (input.onRouteWritten) yield* input.onRouteWritten(result);
      return result;
    });

  it.effect('calls a deployment that changed only its build done before the edge serves it', () => {
    let edge = 'd0';
    return Effect.gen(function* () {
      const deploymentRepo = yield* Deployments;
      const run = yield* Deployer.use((d) => d.run('d1')).pipe(Effect.forkChild);
      // Signing the pin is real work (Web Crypto), which the test clock doesn't move: wait for it.
      for (let i = 0; i < 2_000; i++) {
        const dep = Option.getOrThrow(yield* deploymentRepo.get('d1'));
        if (dep.status === 'succeeded') break;
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
      }
      const { dep, messages } = yield* read;
      assert.strictEqual(dep.status, 'succeeded');
      assert.isUndefined(dep.servedAt);
      assert.include(
        messages,
        `serving this deployment to requests with its ${DEPLOYMENT_HEADER} header; the public route reaches the edge in the background`,
      );
      assert.notInclude(messages, 'waiting for the edge to serve this deployment');
      assert.strictEqual(messages.at(-1), 'live at https://shop.example.com as each edge picks up the route');
      // Signed with the route's key for the new build's server, for an hour.
      const [pinnedId, expires, ...rest] = dep.pin!.split('.');
      const signature = rest.pop()!;
      assert.deepStrictEqual([pinnedId, Number(expires), rest.join('.')], ['d1', 3600, 'fn-b.example']);
      assert.strictEqual(
        signature,
        createHmac('sha256', key)
          .update(dep.pin!.slice(0, dep.pin!.lastIndexOf('.')))
          .digest('base64url'),
      );

      // The deployer keeps checking the public route, and records when the edge serves it.
      yield* TestClock.adjust('5 seconds');
      edge = 'd1';
      yield* TestClock.adjust('1 second');
      yield* Fiber.join(run);
      const after = yield* read;
      assert.strictEqual(after.dep.servedAt, '1970-01-01T00:00:06.000Z');
      assert.strictEqual(
        after.messages.at(-1),
        'edge is serving this deployment (6.0s after the route write)',
      );
      assert.strictEqual(after.stage.route?.d, 'd1');
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [deployment('d1')],
          stages: [pinnedStage],
          served: () => edge,
          deploy: (input, log) =>
            Effect.gen(function* () {
              yield* engineWrites(next)(input);
              log({ level: 'info', msg: 'table shop--prod', resource: 'table shop--prod' });
              return { ...deployed, route: next };
            }),
        }),
      ),
    );
  });

  it.effect('records the pin with the URL, the moment the route is written', () => {
    const urls: Array<Patch> = [];
    type Patch = { url?: string; pin?: string };
    return Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      assert.lengthOf(urls, 1);
      assert.match(urls[0]!.pin ?? '', /^d1\.3600\.fn-b\.example\.[A-Za-z0-9_-]{43}$/);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [deployment('d1')],
          stages: [pinnedStage],
          deploy: engineWrites(next),
          repos: {
            deployments: (r) => ({
              ...r,
              update: (app, id, patch, ifStatus) =>
                Effect.suspend(() => {
                  if (patch.url && !patch.status) urls.push({ url: patch.url, pin: patch.pin });
                  return r.update(app, id, patch, ifStatus);
                }),
            }),
          },
        }),
      ),
    );
  });

  it.effect('waits for the edge, with no pin, whenever a pinned request could be served otherwise', () => {
    const cases: Array<[string, StageItem, RouteRecord]> = [
      ['a first deploy', { ...liveStage, currentDeployment: undefined, route: undefined }, next],
      ['a routing change', pinnedStage, { ...next, r: ['/api/', '/rpc/'] }],
      ['a compute switch', pinnedStage, { ...next, c: 'r', k: 'secret' }],
      ['a route before the pin key', { ...liveStage, route: keyed('d0', { pk: undefined }) }, next],
      [
        'edges may still hold an older route',
        { ...pinnedStage, previousRoute: keyed('dz', { spa: 0 }) },
        next,
      ],
      ['a route write pending', { ...pinnedStage, routePending: 'dx' }, next],
    ];
    return Effect.forEach(
      cases,
      ([what, stage, written]) =>
        Effect.gen(function* () {
          yield* Deployer.use((d) => d.run('d1'));
          const { dep, messages } = yield* read;
          assert.strictEqual(dep.status, 'succeeded', what);
          assert.isUndefined(dep.pin, what);
          assert.strictEqual(dep.servedAt, '1970-01-01T00:00:00.000Z', what);
          assert.include(messages, 'waiting for the edge to serve this deployment', what);
          assert.strictEqual(messages.at(-1), 'live at https://shop.example.com', what);
        }).pipe(
          Effect.provide(
            deployer({ deployments: [deployment('d1')], stages: [stage], deploy: engineWrites(written) }),
          ),
        ),
      { discard: true },
    );
  });

  it.effect('signs no pin while an adopted name is answered elsewhere, and leaves nothing watching', () => {
    let edgeAsked = 0;
    const delegated = 'shop.example.com is delegated to other name servers';
    return Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      const { dep, stage, messages } = yield* read;
      // A pinned request would reach the distribution that answers the name, not the platform's.
      assert.deepStrictEqual(
        [dep.status, dep.pin, dep.servedAt, dep.servedElsewhere, stage.servedElsewhere],
        ['succeeded', undefined, undefined, delegated, delegated],
      );
      assert.notInclude(
        messages,
        `serving this deployment to requests with its ${DEPLOYMENT_HEADER} header; the public route reaches the edge in the background`,
      );
      assert.strictEqual(messages.at(-1), 'live at https://shop.example.com');
      assert.strictEqual(edgeAsked, 0);
    }).pipe(
      Effect.provide(
        deployer({
          app: { ...shop, adopted: true },
          dns: { resolveNs: async () => ['ns-1.awsdns-01.org'] },
          deployments: [deployment('d1')],
          stages: [pinnedStage],
          deploy: engineWrites(next),
          onFetch: () => edgeAsked++,
        }),
      ),
    );
  });

  it.effect('makes the next deployment wait until the edge serves a pinned one', () => {
    const calls: string[] = [];
    return Effect.gen(function* () {
      const deploymentRepo = yield* Deployments;
      const run = yield* Deployer.use((d) => d.run('d2')).pipe(Effect.forkChild);
      yield* TestClock.adjust('10 seconds');
      // d1's route may not be at every edge yet: d2's server would replace the one they serve.
      assert.deepStrictEqual(calls, []);
      yield* deploymentRepo.update('shop', 'd1', { servedAt: '1970-01-01T00:00:10.000Z' });
      yield* TestClock.adjust('2 seconds');
      yield* Fiber.join(run);
      assert.deepStrictEqual(calls, ['d2']);
      const dep = Option.getOrThrow(yield* deploymentRepo.get('d2'));
      assert.include(
        dep.events.map((e) => e.msg),
        'waiting for the edge to serve d1, an earlier deployment of prod',
      );
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [
            deployment('d1', {
              status: 'succeeded',
              pin: 'd1.3600..sig',
              finishedAt: '1970-01-01T00:00:00.000Z',
            }),
            deployment('d2'),
          ],
          stages: [{ ...pinnedStage, currentDeployment: 'd1', route: next }],
          served: 'd2',
          deploy: (input) =>
            Effect.sync(() => {
              calls.push(input.deploymentId);
              return { ...deployed, route: pinnedRoute(next, input.deploymentId, 'fn.example') };
            }),
        }),
      ),
    );
  });

  it.effect('stops waiting on a pinned one once the deployer would have stopped looking for it', () => {
    const calls: string[] = [];
    return Effect.gen(function* () {
      yield* TestClock.adjust('181 seconds');
      yield* Deployer.use((d) => d.run('d2'));
      assert.deepStrictEqual(calls, ['d2']);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [
            deployment('d1', {
              status: 'succeeded',
              pin: 'd1.3600..sig',
              finishedAt: '1970-01-01T00:00:00.000Z',
            }),
            deployment('d2'),
          ],
          stages: [{ ...pinnedStage, currentDeployment: 'd1', route: next }],
          served: 'd2',
          deploy: (input) =>
            Effect.sync(() => {
              calls.push(input.deploymentId);
              return { ...deployed, route: pinnedRoute(next, input.deploymentId, 'fn.example') };
            }),
        }),
      ),
    );
  });
});

describe('Deployer.rollback', () => {
  const previous = deployment('d0', {
    status: 'succeeded',
    route: route('d0'),
    revisionId: 'rev0',
    url: 'https://shop.example.com',
  });

  it.effect('points the stage back at the previous deployment', () =>
    Effect.gen(function* () {
      const live = yield* Deployer.use((d) => d.rollback('shop', 'prod'));
      assert.deepStrictEqual(live, { currentDeployment: 'd0', url: 'https://shop.example.com' });
      const deploymentRepo = yield* Deployments;
      const stageRepo = yield* Stages;
      const stage = Option.getOrThrow(yield* stageRepo.get('shop', 'prod'));
      assert.deepStrictEqual(
        [
          stage.currentDeployment,
          stage.previousDeployment,
          stage.currentRevision,
          stage.route?.d,
          stage.route?.o,
        ],
        ['d0', 'd1', 'rev0', 'd0', 'fn-rolled.example'],
      );
      const rolledBack = Option.getOrThrow(yield* deploymentRepo.get('d1'));
      assert.strictEqual(rolledBack.status, 'rolled_back' satisfies DeploymentRecord['status']);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [previous, deployment('d1', { status: 'succeeded', route: route('d1') })],
          stages: [
            {
              ...liveStage,
              status: 'active',
              currentDeployment: 'd1',
              previousDeployment: 'd0',
              route: route('d1'),
            },
          ],
        }),
      ),
    ),
  );

  it.effect('goes forward again to one rolled back, which is no rollback of the one it leaves', () =>
    Effect.gen(function* () {
      const statuses = Effect.gen(function* () {
        const deploymentRepo = yield* Deployments;
        return yield* Effect.forEach(['d0', 'd1'], (id) =>
          Effect.map(deploymentRepo.get(id), (d) => Option.getOrThrow(d).status),
        );
      });
      const switches = Effect.gen(function* () {
        const deploymentRepo = yield* Deployments;
        return yield* Effect.forEach(['d0', 'd1'], (id) =>
          Effect.map(deploymentRepo.get(id), (d) =>
            Option.getOrThrow(d).switchedTo?.map(({ by, from }) => [from, by]),
          ),
        );
      });
      yield* Deployer.use((d) => d.rollback('shop', 'prod', undefined, 'bob'));
      assert.deepStrictEqual(yield* statuses, ['succeeded', 'rolled_back']);
      assert.deepStrictEqual(yield* switches, [[['d1', 'bob']], undefined]);
      const live = yield* Deployer.use((d) => d.rollback('shop', 'prod', 'd1', 'ada'));
      assert.strictEqual(live.currentDeployment, 'd1');
      assert.deepStrictEqual(yield* statuses, ['succeeded', 'succeeded']);
      // Each says when it was switched to, by whom, and what it took over from.
      assert.deepStrictEqual(yield* switches, [[['d1', 'bob']], [['d0', 'ada']]]);
      yield* Deployer.use((d) => d.rollback('shop', 'prod', 'd0'));
      assert.deepStrictEqual((yield* switches)[0], [
        ['d1', 'bob'],
        ['d1', undefined],
      ]);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [previous, deployment('d1', { status: 'succeeded', route: route('d1') })],
          stages: [
            {
              ...liveStage,
              status: 'active',
              currentDeployment: 'd1',
              previousDeployment: 'd0',
              route: route('d1'),
            },
          ],
        }),
      ),
    ),
  );

  it.effect('records a deployment’s response headers, and hands them to a rollback to it', () => {
    const inputs: RollbackStageInput[] = [];
    const headers = { 'permissions-policy': 'camera=()' };
    return Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      const deploymentRepo = yield* Deployments;
      const stageRepo = yield* Stages;
      assert.deepStrictEqual(Option.getOrThrow(yield* deploymentRepo.get('d1')).responseHeaders, headers);
      // A later deployment without any goes live; rolling back brings d1's back.
      yield* stageRepo.update('shop', 'prod', { currentDeployment: 'd9', previousDeployment: 'd1' });
      yield* Deployer.use((d) => d.rollback('shop', 'prod'));
      assert.deepStrictEqual(inputs[0]?.responseHeaders, headers);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [deployment('d1'), deployment('d9', { status: 'succeeded', route: route('d9') })],
          stages: [liveStage],
          deploy: () => Effect.succeed({ ...deployed, responseHeaders: headers }),
          rollback: (input) => inputs.push(input),
        }),
      ),
    );
  });

  it.effect('restores the target’s compute mode, with its version', () => {
    const inputs: RollbackStageInput[] = [];
    const requestRoute = { ...route('d0'), o: 'u.lambda-url.example', c: 'r' as const, k: 'secret' };
    return Effect.gen(function* () {
      yield* Deployer.use((d) => d.rollback('shop', 'prod'));
      assert.deepStrictEqual(
        [inputs[0]?.version, inputs[0]?.revisionId, inputs[0]?.route.c],
        ['4', undefined, 'r'],
      );
      // What the stage serves now, as recorded: the engine needn't read the route store.
      assert.deepStrictEqual(inputs[0]?.liveRoute, route('d0'));
      const stage = Option.getOrThrow(yield* (yield* Stages).get('shop', 'prod'));
      assert.deepStrictEqual(
        [stage.compute, stage.currentRevision, stage.computeStreak],
        ['request', '4', undefined],
      );
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [
            deployment('d0', { status: 'succeeded', route: requestRoute, version: '4', compute: 'request' }),
            deployment('d1', { status: 'succeeded', route: route('d1'), compute: 'instance' }),
          ],
          stages: [
            {
              ...liveStage,
              status: 'active',
              currentDeployment: 'd1',
              previousDeployment: 'd0',
              compute: 'instance',
              computeStreak: { to: 'request', days: 1, day: '2026-11-16' },
            },
          ],
          rollback: (input) => inputs.push(input),
        }),
      ),
    );
  });

  it.effect('hands the engine the target’s reserved concurrency when its manifest is known', () => {
    const inputs: RollbackStageInput[] = [];
    const stage = {
      ...liveStage,
      status: 'active' as const,
      currentDeployment: 'd1',
      previousDeployment: 'd0',
    };
    const run = (manifest: DeploymentItem['manifest']) =>
      Deployer.use((d) => d.rollback('shop', 'prod')).pipe(
        Effect.provide(
          deployer({
            deployments: [
              { ...previous, ...(manifest ? { manifest } : {}) },
              deployment('d1', { status: 'succeeded', route: route('d1') }),
            ],
            stages: [stage],
            rollback: (input) => inputs.push(input),
          }),
        ),
      );
    const web = { server: 'src/server.ts', compute: 'request' as const };
    return Effect.gen(function* () {
      yield* run(parseManifestSync({ name: 'shop', web: { ...web, reservedConcurrency: 50 } }));
      yield* run(parseManifestSync({ name: 'shop', web }));
      yield* run(undefined);
      assert.deepStrictEqual(
        inputs.map((i) => ('reservedConcurrency' in i ? i.reservedConcurrency : 'absent')),
        [50, null, 'absent'],
      );
    });
  });

  it.effect('refuses what it cannot roll back to', () =>
    Effect.gen(function* () {
      const refusal = (to?: string) =>
        Deployer.use((d) => d.rollback('shop', 'prod', to)).pipe(
          Effect.flip,
          Effect.map((e) => e.message),
        );
      assert.strictEqual(yield* refusal(), 'shop/prod has no previous deployment to roll back to');
      assert.strictEqual(yield* refusal('d0'), 'd0 is already live');
      assert.strictEqual(yield* refusal('d9'), 'deployment d9 is not part of shop/prod');
      const exit = yield* Effect.exit(Deployer.use((d) => d.rollback('shop', 'pr-1')));
      assert.isTrue(Exit.isFailure(exit));
    }).pipe(
      Effect.provide(deployer({ deployments: [previous], stages: [{ ...liveStage, status: 'active' }] })),
    ),
  );
});

describe('flags across deploys', () => {
  const rule = (name: string, over: Partial<FlagItem['state']> = {}): FlagItem => ({
    app: 'shop',
    stage: 'prod',
    name,
    state: { enabled: true, rollout: 30, salt: 'old', ...over },
    updatedAt: '2026-11-01T00:00:00.000Z',
    updatedBy: 'bob',
  });
  const manifest = {
    name: 'shop',
    web: { server: 'src/server.ts' },
    analytics: true,
    flags: { 'new-board': {}, pricing: { variants: ['control', 'cheap'] } },
  };
  const documentOf = (writes: ReadonlyArray<Record<string, unknown>>) => {
    const doc = writes.findLast((w) => w.pk === 'flags#shop#prod')?.doc;
    return typeof doc === 'string'
      ? (JSON.parse(doc) as { flags: Record<string, { enabled: boolean; variants?: string[] }> })
      : undefined;
  };
  const flagsIn = (writes: ReadonlyArray<Record<string, unknown>>) =>
    Object.keys(documentOf(writes)?.flags ?? {}).toSorted();
  /** A recorded deployment's manifest declaring `flags`. */
  const declaring = (flags: Record<string, object>) =>
    ({
      name: 'shop',
      listed: true,
      auth: { enabled: false, required: false },
      db: false,
      queues: {},
      events: [],
      eventOptions: {},
      crons: {},
      storage: [],
      storageOptions: {},
      secrets: [],
      env: {},
      analytics: { events: [], replay: 0 },
      flags,
    }) as unknown as DeploymentItem['manifest'];
  const live = deployment('d0', {
    status: 'succeeded',
    route: route('d0'),
    manifest: declaring({ 'old-board': {}, pricing: {} }),
  });

  it.effect('writes both deployments’ flags before the route moves, and the new one’s after it', () => {
    const writes: Array<Record<string, unknown>> = [];
    let atFlip: ReturnType<typeof documentOf>;
    return Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      assert.strictEqual((yield* read).dep.status, 'succeeded');
      // While the old code serves, it keeps `old-board` and `pricing` as it knows it; the new
      // code finds `new-board`.
      assert.deepStrictEqual(Object.keys(atFlip?.flags ?? {}).toSorted(), [
        'new-board',
        'old-board',
        'pricing',
      ]);
      assert.isUndefined(atFlip?.flags.pricing?.variants);
      // Once the new code is live: its flags, `pricing` with its variants now.
      assert.deepStrictEqual(flagsIn(writes), ['new-board', 'pricing']);
      assert.deepStrictEqual(documentOf(writes)?.flags.pricing?.variants, ['control', 'cheap']);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [live, deployment('d1')],
          stages: [liveStage],
          manifest,
          telemetryWrites: writes,
          deploy: () =>
            Effect.sync(() => {
              atFlip = documentOf(writes);
              return deployed;
            }),
        }),
      ),
    );
  });

  it.effect('fails a deployment before anything changes when the flags can’t be written first', () => {
    let engineCalls = 0;
    return Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      const { dep, stage } = yield* read;
      assert.strictEqual(engineCalls, 0);
      assert.strictEqual(dep.status, 'failed');
      assert.match(dep.error ?? '', /^could not write the stage's flags, so nothing changed/);
      assert.deepStrictEqual([stage.status, stage.currentDeployment], ['active', 'd0']);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [live, deployment('d1')],
          stages: [liveStage],
          manifest,
          deploy: () => Effect.sync(() => (engineCalls++, deployed)),
          repos: { flags: (r) => ({ ...r, list: () => Effect.die(new Error('throttled')) }) },
        }),
      ),
    );
  });

  it.effect('writes nothing for an app that declares no flags', () => {
    const writes: Array<Record<string, unknown>> = [];
    return Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      assert.strictEqual((yield* read).dep.status, 'succeeded');
      assert.deepStrictEqual(writes, []);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [
            deployment('d0', { status: 'succeeded', route: route('d0'), manifest: declaring({}) }),
            deployment('d1'),
          ],
          stages: [liveStage],
          telemetryWrites: writes,
        }),
      ),
    );
  });

  it.effect(
    'gives new flags rules, brings variants up to date, and writes the document of declared flags',
    () => {
      const writes: Array<Record<string, unknown>> = [];
      return Effect.gen(function* () {
        yield* Deployer.use((d) => d.run('d1'));
        const { dep, messages } = yield* read;
        assert.strictEqual(dep.status, 'succeeded');
        assert.include(messages, "new flags, off until they're turned on: new-board");
        const rules = yield* (yield* StageFlags).list('shop', 'prod');
        const byName = Object.fromEntries(rules.map((r) => [r.name, r]));
        // A new flag is off, with a salt of its own; one the deployment dropped keeps its rules.
        assert.deepStrictEqual(
          [
            byName['new-board']?.state.enabled,
            byName['new-board']?.state.rollout,
            byName['new-board']?.updatedBy,
          ],
          [false, 0, 'bob'],
        );
        assert.match(byName['new-board']?.state.salt ?? '', /^[0-9a-f]{16}$/);
        assert.deepStrictEqual(byName.pricing?.state.variants, ['control', 'cheap']);
        assert.strictEqual(byName.pricing?.state.serve, undefined);
        assert.strictEqual(byName.retired?.state.enabled, true);
        assert.deepStrictEqual(Object.keys(documentOf(writes)?.flags ?? {}).toSorted(), [
          'new-board',
          'pricing',
        ]);
      }).pipe(
        Effect.provide(
          deployer({
            deployments: [deployment('d1')],
            stages: [liveStage],
            manifest,
            telemetryWrites: writes,
            // `pricing` was an on/off flag serving `true`; `retired` is no longer declared.
            flags: [rule('pricing', { serve: 'true' }), rule('retired')],
          }),
        ),
      );
    },
  );

  it.effect('warns, and still succeeds, when the flags can’t be narrowed after: the deploy is live', () => {
    let flipped = false;
    return Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      const { dep, messages } = yield* read;
      assert.strictEqual(dep.status, 'succeeded');
      assert.isTrue(messages.some((m) => m.startsWith("could not update the stage's flags")));
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [deployment('d1')],
          stages: [liveStage],
          manifest,
          deploy: () => Effect.sync(() => ((flipped = true), deployed)),
          repos: {
            flags: (r) => ({
              ...r,
              list: (app, stage) => (flipped ? Effect.die(new Error('throttled')) : r.list(app, stage)),
            }),
          },
        }),
      ),
    );
  });

  it.effect('follows a rollback to the flags of the deployment it brings back', () => {
    const writes: Array<Record<string, unknown>> = [];
    let atRouteWrite: string[] = [];
    return Effect.gen(function* () {
      yield* Deployer.use((d) => d.rollback('shop', 'prod'));
      // Both deployments' flags while the route moves, then the one brought back's.
      assert.deepStrictEqual(atRouteWrite, ['new-board', 'old-board']);
      assert.deepStrictEqual(flagsIn(writes), ['old-board']);
      const rules = yield* (yield* StageFlags).list('shop', 'prod');
      assert.deepStrictEqual(rules.map((r) => r.name).toSorted(), ['new-board', 'old-board']);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [
            deployment('d0', {
              status: 'succeeded',
              route: route('d0'),
              manifest: declaring({ 'old-board': {} }),
            }),
            deployment('d1', {
              status: 'succeeded',
              route: route('d1'),
              manifest: declaring({ 'new-board': {} }),
            }),
          ],
          stages: [{ ...liveStage, status: 'active', currentDeployment: 'd1', previousDeployment: 'd0' }],
          flags: [rule('new-board')],
          telemetryWrites: writes,
          rollback: () => {
            atRouteWrite = flagsIn(writes);
          },
        }),
      ),
    );
  });

  it.effect(
    'still rolls back when the flags can’t be written first: undoing a bad deploy comes first',
    () => {
      let routeWrites = 0;
      return Effect.gen(function* () {
        yield* Deployer.use((d) => d.rollback('shop', 'prod'));
        assert.strictEqual(routeWrites, 1);
        const stage = Option.getOrThrow(yield* (yield* Stages).get('shop', 'prod'));
        assert.strictEqual(stage.currentDeployment, 'd0');
      }).pipe(
        Effect.provide(
          deployer({
            deployments: [
              live,
              deployment('d1', {
                status: 'succeeded',
                route: route('d1'),
                manifest: declaring({ 'new-board': {} }),
              }),
            ],
            stages: [{ ...liveStage, status: 'active', currentDeployment: 'd1', previousDeployment: 'd0' }],
            rollback: () => {
              routeWrites++;
            },
            repos: { flags: (r) => ({ ...r, list: () => Effect.die(new Error('throttled')) }) },
          }),
        ),
      );
    },
  );

  it.effect('still marks a preview destroyed when its flags can’t be deleted', () =>
    Effect.gen(function* () {
      yield* Deployer.use((d) => d.destroy('shop', 'pr-7'));
      const stage = Option.getOrThrow(yield* (yield* Stages).get('shop', 'pr-7'));
      assert.strictEqual(stage.status, 'destroyed');
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [],
          stages: [{ ...liveStage, stage: 'pr-7', preview: true }],
          flags: [{ ...rule('new-board'), stage: 'pr-7' }],
          repos: { flags: (r) => ({ ...r, list: () => Effect.die(new Error('throttled')) }) },
        }),
      ),
    ),
  );

  it.effect('deletes a destroyed preview’s rules, experiments and document; prod keeps them', () => {
    const writes: Array<Record<string, unknown>> = [];
    return Effect.gen(function* () {
      yield* Deployer.use((d) => d.destroy('shop', 'pr-7'));
      yield* Deployer.use((d) => d.destroy('shop', 'prod'));
      const flagRepo = yield* StageFlags;
      assert.deepStrictEqual(yield* flagRepo.list('shop', 'pr-7'), []);
      assert.strictEqual((yield* flagRepo.list('shop', 'prod')).length, 1);
      assert.deepStrictEqual(writes, [{ deleted: { pk: 'flags#shop#pr-7', sk: 'rules' } }]);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [],
          stages: [liveStage, { ...liveStage, stage: 'pr-7', preview: true }],
          flags: [rule('new-board'), { ...rule('new-board'), stage: 'pr-7' }],
          telemetryWrites: writes,
        }),
      ),
    );
  });
});

describe('an app being deleted', () => {
  const deleting = { ...shop, deleting: { at: '2026-12-10T12:00:00.000Z', by: 'bob' } };
  const going = { ...liveStage, status: 'destroying' as const };
  const preview = { ...going, stage: 'pr-7', preview: true };
  const app = Apps.use((apps) => Effect.map(apps.get('shop'), Option.getOrUndefined));

  it.effect('goes with the last of its stages', () =>
    Effect.gen(function* () {
      yield* Deployer.use((d) => d.destroy('shop', 'pr-7'));
      assert.isDefined(yield* app);
      yield* Deployer.use((d) => d.destroy('shop', 'prod'));
      assert.isUndefined(yield* app);
    }).pipe(Effect.provide(deployer({ deployments: [], app: deleting, stages: [going, preview] }))),
  );

  it.effect('stays when one can’t be destroyed, which says why', () =>
    Effect.gen(function* () {
      yield* Deployer.use((d) => d.destroy('shop', 'pr-7'));
      const failed = yield* Effect.flip(Deployer.use((d) => d.destroy('shop', 'prod')));
      assert.strictEqual(failed.message, 'the table is being backed up');
      const { stage } = yield* read;
      assert.deepInclude(stage, { status: 'failed', destroyError: 'the table is being backed up' });
      assert.deepStrictEqual((yield* app)?.deleting, deleting.deleting);
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [deployment('d1')],
          app: deleting,
          stages: [going, preview],
          destroy: ({ stage }) =>
            stage === 'prod'
              ? Effect.fail(new DeployFailed({ message: 'the table is being backed up' }))
              : Effect.void,
        }),
      ),
    ),
  );

  it.effect('takes no deployment that was started before, whose stage is the destroy’s', () =>
    Effect.gen(function* () {
      yield* Deployer.use((d) => d.run('d1'));
      const { dep, stage } = yield* read;
      assert.deepInclude(dep, { status: 'failed', error: 'shop is being deleted' });
      assert.strictEqual(stage.status, 'destroying');
    }).pipe(
      Effect.provide(
        deployer({
          deployments: [deployment('d1')],
          app: deleting,
          stages: [going],
          deploy: () => Effect.die(new Error('deployed')),
        }),
      ),
    ),
  );
});
