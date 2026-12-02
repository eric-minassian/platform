import type { S3Client } from '@aws-sdk/client-s3';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
/**
 * Test doubles for the control plane: settings for a test platform, an
 * in-memory `Store` that behaves like the DynamoDB one, and the API served
 * through the platform's server wrapper on whatever services a test gives it.
 */
import { toFetchHandler } from '@ericminassian/platform';
import {
  definePlatformConfig,
  type PlatformConfig,
  type PlatformRuntimeConfig,
  type RouteRecord,
} from '@ericminassian/platform-core';
import type { SetStageAccessInput } from '@ericminassian/platform-engine';
import { PlatformTest, type TelemetryCapture } from '@ericminassian/platform/testing';
import { Clock, DateTime, Effect, Layer, Option, Ref } from 'effect';
import { decodeJwt, SignJWT } from 'jose';
import { vi } from 'vitest';
import controlPlane from '../plat.config.ts';
import { StageAccess } from '../src/access.ts';
import { AlertRules } from '../src/alerts/rules.ts';
import { Analytics } from '../src/analytics/service.ts';
import { EndUsers } from '../src/api/gate.ts';
import { HttpLive } from '../src/api/http.ts';
import { Artifacts } from '../src/artifacts.ts';
import { Tokens } from '../src/auth.ts';
import type { GithubOidcClaims } from '../src/authz.ts';
import { Aws } from '../src/aws.ts';
import { type GithubAppSettings, Settings } from '../src/config.ts';
import { DataBrowser } from '../src/data.ts';
import { Dns, type Resolver } from '../src/dns.ts';
import { EdgeFloor } from '../src/edge-floor.ts';
import { AppEmail } from '../src/email.ts';
import { Flags } from '../src/flags.ts';
import { GitHub } from '../src/github.ts';
import { WorkerJobs } from '../src/jobs/call.ts';
import { AppQueues } from '../src/jobs/queues.ts';
import { AppRealtime } from '../src/jobs/realtime.ts';
import { Logs } from '../src/logs.ts';
import { orgsMigration } from '../src/records.ts';
import { AppSecrets } from '../src/secrets.ts';
import { StageEngine } from '../src/stage-engine.ts';
import {
  AlreadyExists,
  type AppItem,
  type DeploymentItem,
  type EdgeFloorItem,
  type ExperimentItem,
  type FlagItem,
  type OrgItem,
  OrgGone,
  type Patch,
  type StageItem,
  Store,
} from '../src/store.ts';
import { TelemetryQuery } from '../src/telemetry/query.ts';

export const platform: PlatformConfig = definePlatformConfig({
  domain: 'example.com',
  region: 'us-east-1',
  zone: 'platform.example.com',
  consoleHost: 'platform.example.com',
  edgeHost: 'edge.platform.example.com',
  loginHost: 'login.platform.example.com',
  github: { owner: 'owner', repo: 'platform', ownerId: 1, repoId: 2 },
  members: [
    { github: 'ada', role: 'admin' },
    { github: 'bob', role: 'member' },
  ],
  reservedAppNames: ['www'],
  previewTtlDays: 7,
  limits: { appsPerMember: 2, stagesPerApp: 3, emailsPerDay: 2000 },
  telemetry: { logRetentionDays: { prod: 30, other: 7 } },
});

export const runtime: PlatformRuntimeConfig = {
  v: 1,
  target: 'aws',
  accountId: '000000000000',
  region: 'us-east-1',
  domain: 'example.com',
  publicScheme: 'https',
  artifactsBucket: 'artifacts',
  sitesBucket: 'sites',
  storageBucket: 'storage',
  stateTable: 'platform',
  telemetryTable: 'platform-telemetry',
};

export const githubApp: GithubAppSettings = { clientId: 'Iv1.test', clientSecret: 'secret' };

export const settingsLayer = (overrides: Partial<Settings['Service']> = {}): Layer.Layer<Settings> =>
  Layer.succeed(
    Settings,
    Settings.of({
      platform,
      consoleUrl: 'https://platform.example.com',
      runtime: Effect.succeed(runtime),
      sessionKey: Effect.succeed(new TextEncoder().encode('test-session-key-of-at-least-32-chars')),
      githubApp: Effect.succeedNone,
      ...overrides,
    }),
  );

/** Applies a patch the way `UpdateExpression` does: `undefined` removes the attribute. */
const patched = <T extends object>(item: T, patch: Patch<T>): T => {
  const next: Record<string, unknown> = { ...(item as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete next[k];
    else next[k] = v;
  }
  return next as T;
};

/**
 * An app to seed a test with: in the org it names, or with `owners` and no
 * org, in the org the move to orgs would give it (`orgsMigration`: the one
 * owner's personal org), which the store then has.
 */
export type SeedApp = Omit<AppItem, 'org'> & {
  readonly org?: string | undefined;
  readonly owners?: ReadonlyArray<string> | undefined;
};

/** The state table in memory. */
export const memoryStore = (
  seed: {
    readonly apps?: ReadonlyArray<SeedApp>;
    readonly orgs?: ReadonlyArray<OrgItem>;
    readonly stages?: ReadonlyArray<StageItem>;
    readonly deployments?: ReadonlyArray<DeploymentItem>;
    readonly edgeFloor?: EdgeFloorItem;
    readonly flags?: ReadonlyArray<FlagItem>;
    readonly experiments?: ReadonlyArray<ExperimentItem>;
  } = {},
): Layer.Layer<Store> =>
  Layer.sync(Store, () => {
    const orgs = new Map((seed.orgs ?? []).map((o) => [o.name, o]));
    const plan = orgsMigration(seed.apps ?? []);
    for (const o of plan.orgs) {
      const had = orgs.get(o.name);
      const members = [
        ...(had?.members ?? []),
        ...o.owners
          .filter((github) => !had?.members.some((m) => m.github === github))
          .map((github) => ({ github, role: 'owner' as const, addedAt: 'x', addedBy: 'platform' })),
      ];
      orgs.set(o.name, {
        name: o.name,
        apps: [],
        createdBy: 'platform',
        createdAt: 'x',
        version: 1,
        ...had,
        members,
      });
    }
    const orgOf = new Map(plan.moves.map((m) => [m.app, m.org]));
    const apps = new Map<string, AppItem>(
      (seed.apps ?? []).map(({ owners: _owners, ...a }) => [
        a.name,
        { ...a, org: a.org ?? orgOf.get(a.name)! },
      ]),
    );
    const withApp = (name: string, app: string, op: 'add' | 'delete') => {
      const org = orgs.get(name);
      if (!org) return;
      const rest = org.apps.filter((a) => a !== app);
      orgs.set(name, { ...org, apps: (op === 'add' ? [...rest, app] : rest).toSorted() });
    };
    for (const app of apps.values()) withApp(app.org, app.name, 'add');
    const stages = new Map((seed.stages ?? []).map((s) => [`${s.app}#${s.stage}`, s]));
    const deployments = new Map((seed.deployments ?? []).map((d) => [d.id, d]));
    const flagKey = (app: string, stage: string, name: string) => `${app}#${stage}#${name}`;
    const flags = new Map((seed.flags ?? []).map((f) => [flagKey(f.app, f.stage, f.name), f]));
    const experiments = new Map((seed.experiments ?? []).map((x) => [`${x.app}#${x.stage}#${x.id}`, x]));
    let edgeFloor = seed.edgeFloor;
    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
    const required = <A>(value: A | undefined, what: string) =>
      value === undefined ? Effect.die(new Error(`${what} does not exist`)) : Effect.succeed(value);

    return Store.of({
      getApp: (name) => Effect.sync(() => Option.fromNullishOr(apps.get(name))),
      listApps: Effect.sync(() => [...apps.values()]),
      createApp: (app) =>
        apps.has(app.name)
          ? Effect.fail(new AlreadyExists())
          : !orgs.has(app.org)
            ? Effect.fail(new OrgGone())
            : Effect.sync(() => {
                apps.set(app.name, app);
                withApp(app.org, app.name, 'add');
              }),
      updateApp: (name, patch) =>
        Effect.map(required(apps.get(name), `app ${name}`), (app) => {
          const next: AppItem = { ...patched(app, patch), name: app.name, org: app.org };
          apps.set(name, next);
          return next;
        }),
      moveApp: (name, from, to) =>
        Effect.sync(() => {
          const app = apps.get(name);
          if (app?.org !== from || !orgs.has(to)) return false;
          apps.set(name, { ...app, org: to });
          withApp(from, name, 'delete');
          withApp(to, name, 'add');
          return true;
        }),
      deleteApp: (app) =>
        Effect.sync(() => {
          apps.delete(app.name);
          withApp(app.org, app.name, 'delete');
        }),
      getOrg: (name) => Effect.sync(() => Option.fromNullishOr(orgs.get(name))),
      listOrgs: Effect.sync(() => [...orgs.values()]),
      createOrg: (org) =>
        orgs.has(org.name)
          ? Effect.fail(new AlreadyExists())
          : Effect.sync(() => {
              orgs.set(org.name, org);
            }),
      updateOrg: (name, ifVersion, patch) =>
        Effect.sync(() => {
          const org = orgs.get(name);
          if (org?.version !== ifVersion) return Option.none();
          const next = patched(org, { ...patch, version: ifVersion + 1 });
          orgs.set(name, next);
          return Option.some(next);
        }),
      deleteOrg: (name, ifVersion) =>
        Effect.sync(() => {
          const org = orgs.get(name);
          if (org?.version !== ifVersion || org.apps.length) return false;
          orgs.delete(name);
          return true;
        }),
      getStage: (app, stage) => Effect.sync(() => Option.fromNullishOr(stages.get(`${app}#${stage}`))),
      listStages: (app) => Effect.sync(() => [...stages.values()].filter((s) => s.app === app)),
      listAllStages: Effect.sync(() => [...stages.values()]),
      putStage: (stage) =>
        Effect.sync(() => {
          stages.set(`${stage.app}#${stage.stage}`, stage);
        }),
      updateStage: (app, stage, patch) =>
        Effect.gen(function* () {
          const key = `${app}#${stage}`;
          const next = patched(yield* required(stages.get(key), `stage ${key}`), {
            ...patch,
            updatedAt: yield* nowIso,
          });
          stages.set(key, next);
          return next;
        }),
      claimRoute: (app, stage, token) =>
        Effect.sync(() => {
          const key = `${app}#${stage}`;
          const current = stages.get(key);
          if (!current || current.routePending || current.status !== 'active') return Option.none();
          const next = { ...current, routePending: token };
          stages.set(key, next);
          return Option.some(next);
        }),
      releaseRoute: (app, stage, token, route) =>
        Effect.gen(function* () {
          const key = `${app}#${stage}`;
          const current = stages.get(key);
          if (current?.routePending !== token) return false;
          const { routePending: _p, ...rest } = current;
          stages.set(key, { ...rest, ...(route ? { route } : {}), updatedAt: yield* nowIso });
          return true;
        }),
      createDeployment: (deployment) =>
        Effect.sync(() => {
          deployments.set(deployment.id, deployment);
        }),
      getDeployment: (id) => Effect.sync(() => Option.fromNullishOr(deployments.get(id))),
      getAppDeployment: (app, id) =>
        Effect.sync(() =>
          Option.map(
            Option.filter(Option.fromNullishOr(deployments.get(id)), (d) => d.app === app),
            ({ events: _events, ...d }) => d,
          ),
        ),
      // As the table's lists: without manifests or event logs.
      listDeployments: (app, limit = 50, stage) =>
        Effect.sync(() =>
          [...deployments.values()]
            .filter((d) => d.app === app && (stage === undefined || d.stage === stage))
            .toSorted((a, b) => b.id.localeCompare(a.id))
            .slice(0, limit)
            .map(({ events: _events, manifest: _manifest, ...d }) => d),
        ),
      updateDeployment: (_app, id, patch, ifStatus) =>
        Effect.sync(() => {
          const current = deployments.get(id);
          if (!current || (ifStatus && current.status !== ifStatus)) return false;
          deployments.set(id, patched(current, patch));
          return true;
        }),
      appendDeploymentEvents: (_app, id, events) =>
        Effect.sync(() => {
          const current = deployments.get(id);
          if (current)
            deployments.set(id, { ...current, events: [...current.events, ...events].slice(0, 500) });
        }),
      migrateDeployments: Effect.succeed({ moved: 0, waiting: 0 }),
      getEdgeFloor: Effect.sync(() => Option.fromNullishOr(edgeFloor)),
      setEdgeFloor: (item) =>
        Effect.sync(() => {
          if (edgeFloor?.on === item.on) return false;
          edgeFloor = item;
          return true;
        }),
      listFlags: (app, stage) =>
        Effect.sync(() =>
          [...flags.values()]
            .filter((f) => f.app === app && f.stage === stage)
            .toSorted((a, b) => a.name.localeCompare(b.name)),
        ),
      getFlag: (app, stage, name) =>
        Effect.sync(() => Option.fromNullishOr(flags.get(flagKey(app, stage, name)))),
      putFlag: (flag, ifUpdatedAt) =>
        Effect.sync(() => {
          const key = flagKey(flag.app, flag.stage, flag.name);
          if (flags.get(key)?.updatedAt !== ifUpdatedAt) return false;
          flags.set(key, flag);
          return true;
        }),
      deleteFlag: (app, stage, name) =>
        Effect.sync(() => {
          flags.delete(flagKey(app, stage, name));
        }),
      listExperiments: (app, stage) =>
        Effect.sync(() =>
          [...experiments.values()]
            .filter((x) => x.app === app && x.stage === stage)
            .toSorted((a, b) => b.id.localeCompare(a.id)),
        ),
      getExperiment: (app, stage, id) =>
        Effect.sync(() => Option.fromNullishOr(experiments.get(`${app}#${stage}#${id}`))),
      putExperiment: (x) =>
        Effect.sync(() => {
          experiments.set(`${x.app}#${x.stage}#${x.id}`, x);
        }),
      deleteExperiment: (app, stage, id) =>
        Effect.sync(() => {
          experiments.delete(`${app}#${stage}#${id}`);
        }),
    });
  });

/**
 * `Tokens` with real platform tokens, but GitHub Actions OIDC tokens taken at
 * their word: tests can't get GitHub to sign one, and the claims are what the
 * rules read.
 */
export const tokensLayer: Layer.Layer<Tokens, never, Settings> = Layer.effect(
  Tokens,
  Effect.gen(function* () {
    const real = yield* Tokens;
    return Tokens.of({
      ...real,
      verifyGithubOidc: (token) => Effect.sync(() => decodeJwt(token) as GithubOidcClaims),
    });
  }),
).pipe(Layer.provide(Tokens.layer));

/** A GitHub Actions OIDC token as far as `Authenticated` can tell (see `tokensLayer`). */
export const ciToken = (claims: GithubOidcClaims) =>
  Effect.promise(() =>
    new SignJWT({ ...claims })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('https://token.actions.githubusercontent.com')
      .sign(new TextEncoder().encode('not-github-but-the-test-does-not-check')),
  );

/**
 * The API on the given services, behind the platform's server wrapper (as on
 * Lambda), answering requests for `https://platform.example.com`, its request
 * telemetry written to `options.telemetry` when given.
 */
export const api = (
  services: Layer.Layer<Layer.Success<ReturnType<typeof testServices>>>,
  options: { readonly telemetry?: TelemetryCapture } = {},
) =>
  Effect.gen(function* () {
    const handler = toFetchHandler(HttpLive.pipe(Layer.provide(services)), { app: controlPlane });
    const { fetch } = yield* PlatformTest.fetch(handler, {
      bindings: { app: 'platform', stage: 'prod' },
      ...(options.telemetry && { telemetry: options.telemetry }),
    }).pipe(
      // The handler reads the live clock (which `wallClockAt` sets), as on Lambda, whatever the test's is.
      Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
    );
    return (path: string, init?: RequestInit & { readonly json?: unknown }) => {
      const { json, ...rest } = init ?? {};
      const headers = new Headers(rest.headers);
      if (json !== undefined) headers.set('content-type', 'application/json');
      return Effect.promise(() =>
        fetch(
          new Request(`https://platform.example.com${path}`, {
            ...rest,
            headers,
            ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
          }),
        ),
      );
    };
  });

/**
 * The wall clock reads `ms` until the test's scope closes. `api`'s handler runs on the live
 * clock, which `TestClock` doesn't reach.
 */
export const wallClockAt = (ms: number) =>
  Effect.acquireRelease(
    Effect.sync(() => vi.useFakeTimers({ now: ms, toFake: ['Date'] })),
    () => Effect.sync(() => vi.useRealTimers()),
  );

/**
 * AWS clients for a test: the ones given, and clients that fail loudly for the rest. A test's
 * `s3`, when it's a real client (with a fake `send`), also presigns.
 */
export const awsLayer = (clients: Partial<Aws['Service']>): Layer.Layer<Aws> => {
  const missing = (name: string) => () => {
    throw new Error(`the test gave no ${name} client`);
  };
  const { s3 } = clients;
  return Layer.succeed(
    Aws,
    Aws.of({
      ddb: missing('ddb'),
      s3: missing('s3'),
      s3Client: s3 ? async () => s3() as S3Client : missing('s3Client'),
      ssm: missing('ssm'),
      lambda: missing('lambda'),
      sqs: missing('sqs'),
      scheduler: missing('scheduler'),
      sns: missing('sns'),
      logs: missing('logs'),
      cloudwatch: missing('cloudwatch'),
      sesv2: missing('sesv2'),
      ce: missing('ce'),
      wafv2: missing('wafv2'),
      cloudfront: missing('cloudfront'),
      ...clients,
    }),
  );
};

/** The engine's `setStageAccess` on a route as given (`liveRoute`): its access key put on or taken off. */
export const withAccessKey = (input: SetStageAccessInput): RouteRecord | undefined => {
  if (!input.liveRoute) return undefined;
  const { g: _g, ...rest } = input.liveRoute;
  return input.accessKey ? { ...rest, g: input.accessKey } : rest;
};

export interface TestServices {
  /** Records the routes access changes write (`StageEngine.setStageAccess`). */
  readonly routeWrites?: Array<SetStageAccessInput>;
  /** Who is signed in to the shared user pool on the console's host, by verified address. */
  readonly endUser?: () => string | undefined;
  readonly settings?: Partial<Settings['Service']>;
  readonly store?: Layer.Layer<Store>;
  /** Alert rules and their history (in memory, empty, unless a test gives its own). */
  readonly alerts?: Layer.Layer<AlertRules>;
  readonly github?: Partial<GitHub['Service']>;
  readonly telemetry?: Partial<TelemetryQuery['Service']>;
  readonly logs?: Partial<Logs['Service']>;
  readonly data?: Partial<DataBrowser['Service']>;
  readonly secrets?: Partial<AppSecrets['Service']>;
  readonly queues?: Partial<AppQueues['Service']>;
  readonly realtime?: Partial<AppRealtime['Service']>;
  readonly email?: Partial<AppEmail['Service']>;
  readonly edge?: Partial<EdgeFloor['Service']>;
  readonly artifacts?: Partial<Artifacts['Service']>;
  readonly analytics?: Partial<Analytics['Service']>;
  /** Receives the items written to the telemetry table: the stages' flags documents. */
  readonly telemetryWrites?: Array<Record<string, unknown>>;
  /** What a synchronous worker job (`call`) answers. */
  readonly call?: WorkerJobs['Service']['call'];
  /** Records the jobs the API runs on the worker. */
  readonly jobs?: Ref.Ref<ReadonlyArray<{ readonly name: string; readonly payload: unknown }>>;
  /** DNS answers; every lookup finds nothing (every name is free) unless a test says otherwise. */
  readonly dns?: Partial<Resolver>;
}

const noRecord = () => Promise.reject(Object.assign(new Error('no data'), { code: 'ENODATA' }));

/** A resolver that finds nothing but what `answers` gives. */
export const dnsResolver = (answers: Partial<Resolver> = {}): Resolver => ({
  resolveNs: noRecord,
  resolveCname: noRecord,
  resolve4: noRecord,
  ...answers,
});

/**
 * Every service the API calls. GitHub accepts any token as its own login,
 * every hostname is free, and services a test doesn't describe fail loudly
 * when called.
 */
export const testServices = (options: TestServices = {}) => {
  const store = options.store ?? memoryStore();
  return Layer.mergeAll(
    store,
    options.alerts ?? AlertRules.memory(),
    tokensLayer,
    Layer.mock(GitHub, {
      login: (token) => Effect.succeed(token),
      exchangeCode: (_app, code) => Effect.succeed(code),
      ...options.github,
    }),
    Dns.layerWith(dnsResolver(options.dns)),
    Layer.mock(TelemetryQuery, options.telemetry ?? {}),
    Layer.mock(Logs, options.logs ?? {}),
    Layer.mock(DataBrowser, options.data ?? {}),
    Layer.mock(AppSecrets, options.secrets ?? {}),
    Layer.mock(AppQueues, options.queues ?? {}),
    Layer.mock(AppRealtime, options.realtime ?? {}),
    Layer.mock(AppEmail, options.email ?? {}),
    Layer.mock(EdgeFloor, options.edge ?? {}),
    Layer.mock(Artifacts, options.artifacts ?? {}),
    Layer.mock(Analytics, {
      exposures: () => Effect.succeed(new Map()),
      ...options.analytics,
    }),
    Flags.layer.pipe(Layer.provide([store, telemetryTable(options.telemetryWrites)])),
    StageAccess.layer.pipe(
      Layer.provide([
        store,
        Layer.mock(StageEngine, {
          setStageAccess: (input) =>
            Effect.sync(() => {
              options.routeWrites?.push(input);
              return withAccessKey(input);
            }),
        }),
      ]),
    ),
    Layer.succeed(
      EndUsers,
      EndUsers.of({ email: Effect.sync(() => Option.fromNullishOr(options.endUser?.())) }),
    ),
    Layer.mock(WorkerJobs, {
      start: ({ kind, ...payload }) =>
        options.jobs ? Ref.update(options.jobs, (jobs) => [...jobs, { name: kind, payload }]) : Effect.void,
      ...(options.call ? { call: options.call } : {}),
    }),
  ).pipe(Layer.provideMerge(settingsLayer(options.settings)));
};

/** A DynamoDB client whose writes land in `writes` (their `Item`s, or keys of deletes as `{ deleted }`). */
export const telemetryTable = (writes: Array<Record<string, unknown>> = []) =>
  awsLayer({
    ddb: () =>
      ({
        send: async (command: {
          input: { Item?: Record<string, unknown>; Key?: Record<string, unknown> };
        }) => {
          if (command.input.Item) writes.push(command.input.Item);
          else if (command.input.Key) writes.push({ deleted: command.input.Key });
          return {};
        },
      }) as unknown as DynamoDBDocumentClient,
  });
