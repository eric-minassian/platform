/**
 * Test doubles for the control plane: settings for a test platform, the
 * state table in memory (the real repositories over in-memory DynamoDB), and
 * the API served through the platform's server wrapper on whatever services a
 * test gives it.
 */
import { toFetchHandler } from '@ericminassian/platform';
import {
  type AlertEvent,
  type AlertRule,
  type CollectionDefinition,
  definePlatformConfig,
  type PlatformConfig,
  type PlatformRuntimeConfig,
  type ResolvedManifest,
  type RouteRecord,
  telemetryKeys,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import {
  Authenticated,
  type CiPrincipal,
  CurrentPrincipal,
  PlatformApi,
  type Principal,
  Unauthenticated,
} from '@ericminassian/platform-core/platform-api';
import type { SetStageAccessInput } from '@ericminassian/platform-engine';
import { PlatformTest, type TelemetryCapture } from '@ericminassian/platform/testing';
import { Clock, Context, Effect, Layer, Option, Predicate, Redacted, Ref, Schema } from 'effect';
import { HttpServer } from 'effect/http';
import { HttpApiTest } from 'effect/http-api';
import { decodeJwt, SignJWT } from 'jose';
import controlPlane from '../plat.config.ts';
import { StageAccess } from '../src/access.ts';
import { Analytics } from '../src/analytics/service.ts';
import { EndUsers } from '../src/api/gate.ts';
import { ApiHandlers, HttpLive } from '../src/api/http.ts';
import { Artifacts } from '../src/artifacts.ts';
import { Tokens } from '../src/auth.ts';
import type { GithubOidcClaims } from '../src/authz.ts';
import { Aws, type ClientName, type FakeCommand, type FakeSend } from '../src/aws/clients.ts';
import { type MemoryDynamo, memoryDynamo } from '../src/aws/memory.ts';
import { AppChannels } from '../src/channels.ts';
import { type GithubAppSettings, Settings } from '../src/config.ts';
import { DataBrowser } from '../src/data.ts';
import { Dns, type Resolver } from '../src/dns.ts';
import { Domains } from '../src/domains.ts';
import { EdgeFloor } from '../src/edge-floor.ts';
import { EmailDomain } from '../src/email-domain.ts';
import { AppEmail } from '../src/email.ts';
import { AppFiles } from '../src/files.ts';
import { Flags } from '../src/flags.ts';
import { GitHub } from '../src/github.ts';
import { Issues } from '../src/issues.ts';
import { WorkerJobs } from '../src/jobs/call.ts';
import { AppQueues } from '../src/jobs/queues.ts';
import { AppRealtime } from '../src/jobs/realtime.ts';
import { Storage } from '../src/layers.ts';
import { Logs } from '../src/logs.ts';
import {
  alertRuleItem,
  type AppItem,
  appItem,
  type DeploymentItem,
  deploymentItems,
  deploymentLogCountKey,
  deploymentLogKey,
  type EdgeFloorItem,
  edgeFloorKey,
  type ExperimentItem,
  experimentItem,
  type FlagItem,
  flagItem,
  type OrgItem,
  orgItem,
  orgsMigration,
  type StageItem,
  stageItem,
} from '../src/records.ts';
import { Removal } from '../src/removal.ts';
import { type RowSchema, TelemetryTable } from '../src/repos/telemetry.ts';
import { AppSecrets } from '../src/secrets.ts';
import { StageEngine } from '../src/stage-engine.ts';
import { reportedRow } from '../src/telemetry/definitions.ts';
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

export const githubApp: GithubAppSettings = { clientId: 'Iv1.test', clientSecret: Redacted.make('secret') };

export const settingsLayer = (overrides: Partial<Settings['Service']> = {}): Layer.Layer<Settings> =>
  Layer.succeed(
    Settings,
    Settings.of({
      platform,
      consoleUrl: 'https://platform.example.com',
      runtime: Effect.succeed(runtime),
      sessionKey: Effect.succeed(
        Redacted.make(new TextEncoder().encode('test-session-key-of-at-least-32-chars')),
      ),
      githubApp: Effect.succeedNone,
      ...overrides,
    }),
  );

/**
 * An app to seed a test with: in the org it names, or with `owners` and no
 * org, in the org the move to orgs would give it (`orgsMigration`: the one
 * owner's personal org), which the state then has.
 */
export type SeedApp = Omit<AppItem, 'org'> & {
  readonly org?: string | undefined;
  readonly owners?: ReadonlyArray<string> | undefined;
};

export interface SeedState {
  readonly apps?: ReadonlyArray<SeedApp>;
  readonly orgs?: ReadonlyArray<OrgItem>;
  readonly stages?: ReadonlyArray<StageItem>;
  readonly deployments?: ReadonlyArray<DeploymentItem>;
  readonly edgeFloor?: EdgeFloorItem;
  readonly flags?: ReadonlyArray<FlagItem>;
  readonly experiments?: ReadonlyArray<ExperimentItem>;
  readonly alertRules?: ReadonlyArray<AlertRule>;
  /** Alert history, kept in the telemetry table. */
  readonly alertEvents?: ReadonlyArray<AlertEvent & { readonly app: string }>;
}

/** The app most tests are about: bob's. */
export const shop: SeedApp = {
  name: 'shop',
  repo: 'bob/shop',
  owners: ['bob'],
  createdBy: 'bob',
  createdAt: '2026-11-01T00:00:00.000Z',
};

export const prodStage = (over: Partial<StageItem> = {}): StageItem => ({
  app: 'shop',
  stage: 'prod',
  host: 'shop.example.com',
  url: 'https://shop.example.com',
  status: 'active',
  preview: false,
  currentDeployment: 'd1',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  route: { v: 1, app: 'shop', stage: 'prod', d: 'd1', o: 'internal.lambda-url.example' },
  up: true,
  ...over,
});

/** The deployment live on shop's prod, with `manifest` fields over an app that declares nothing. */
export const liveDeployment = (manifest: Partial<ResolvedManifest> = {}): DeploymentItem => ({
  id: 'd1',
  app: 'shop',
  stage: 'prod',
  status: 'succeeded',
  actor: 'bob',
  events: [],
  createdAt: '2026-11-01T00:00:00.000Z',
  manifest: {
    name: 'shop',
    listed: true,
    auth: { enabled: false, required: false, account: false, native: [] },
    flags: {},
    db: false,
    queues: {},
    events: [],
    eventOptions: {},
    crons: {},
    storage: [],
    storageOptions: {},
    secrets: [],
    secretDescriptions: {},
    env: {},
    e2ee: false,
    ...manifest,
  },
});

/** A succeeded deployment of shop whose plat.config.ts is `config`. */
export const configuredDeployment = (
  id: string,
  config: Record<string, unknown>,
  stage = 'prod',
): DeploymentItem => ({
  id,
  app: 'shop',
  stage,
  status: 'succeeded',
  actor: 'bob',
  events: [],
  createdAt: '2026-11-01T00:00:00.000Z',
  manifest: parseManifestSync({ name: 'shop', ...config }),
});

/** Shop live on prod with the plat.config.ts `config`. */
export const liveShop = (config: Record<string, unknown> = {}): SeedState => ({
  apps: [shop],
  stages: [prodStage()],
  deployments: [configuredDeployment('d1', config)],
});

/** A GitHub Actions run of `repository`'s main branch. */
export const ciRun = (repository: string): CiPrincipal => ({
  kind: 'ci',
  repository,
  repositoryOwner: repository.split('/')[0]!,
  ref: 'refs/heads/main',
  eventName: 'push',
});

/** Writes `seed` into `db`'s state table as the repositories lay it out. */
export const seedState = (db: MemoryDynamo, seed: SeedState): void => {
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
  const apps = (seed.apps ?? []).map(({ owners: _owners, ...a }): AppItem => ({
    ...a,
    org: a.org ?? orgOf.get(a.name)!,
  }));
  for (const app of apps) {
    const org = orgs.get(app.org);
    if (org && !org.apps.includes(app.name))
      orgs.set(org.name, { ...org, apps: [...org.apps, app.name].toSorted() });
  }
  const table = runtime.stateTable;
  for (const org of orgs.values()) db.put(table, orgItem(org));
  for (const app of apps) db.put(table, appItem(app));
  for (const stage of seed.stages ?? []) db.put(table, stageItem(stage));
  for (const d of seed.deployments ?? []) {
    const [own, ...rest] = deploymentItems(d);
    for (const item of [own!, ...rest]) db.put(table, item);
    // As the deployer appends them: one batch of the log, counted.
    if (d.events.length) {
      db.put(table, { ...deploymentLogKey(d.id, d.events[0]!.ts, '0'), events: d.events });
      db.put(table, { ...deploymentLogCountKey(d.id), entries: d.events.length });
    }
  }
  if (seed.edgeFloor) db.put(table, { ...edgeFloorKey, ...seed.edgeFloor });
  for (const flag of seed.flags ?? []) db.put(table, flagItem(flag));
  for (const x of seed.experiments ?? []) db.put(table, experimentItem(x));
  for (const rule of seed.alertRules ?? []) db.put(table, alertRuleItem(rule));
  for (const { app, ts, ...event } of seed.alertEvents ?? [])
    db.put(runtime.telemetryTable, {
      pk: telemetryKeys.alerts(app, event.stage),
      sk: `${ts}#${event.rule}`,
      ...event,
    });
};

/** Shop's prod says how it defines a collection, as its deployment `rev` reported it. */
export const seedDefinition = (db: MemoryDynamo, def: CollectionDefinition, rev = 'd1'): void => {
  db.put(
    runtime.telemetryTable,
    reportedRow(
      { pk: telemetryKeys.collections('shop', 'prod'), sk: def.name },
      { rev, at: 1, def: JSON.stringify(def) },
      9_999_999_999,
    ),
  );
};

/** Rows as the telemetry table reads them: `items` decoded as `row`. */
export const decodeRows = <A>(row: RowSchema<A>, items: ReadonlyArray<object>): Array<A> =>
  items.map((item) => Schema.decodeSync(row)(item));

/** The state table's repositories. */
export type StateRepos = Layer.Success<typeof Storage>;

/**
 * The state table in memory: the real repositories over an in-memory
 * DynamoDB (`db`, for a test that reads what was written), seeded.
 */
export const memoryState = (
  seed: SeedState = {},
  db: MemoryDynamo = memoryDynamo(),
  /** Wraps its `send`, e.g. to throttle some calls. */
  wrap: (send: FakeSend) => FakeSend = (send) => send,
): Layer.Layer<StateRepos> => {
  seedState(db, seed);
  // Fresh: layers are shared by reference, and each state is its own tables.
  return Layer.fresh(Storage).pipe(Layer.provide([Aws.layerFake({ ddb: wrap(db.send) }), settingsLayer()]));
};

/**
 * The data browser over the tables in `db`: the apps' own, the definitions they reported, and the
 * state's stages (`seedState`), whose live deployment says which definition counts.
 */
export const dataOver = (
  db: MemoryDynamo,
  /** Wraps its `send`, e.g. to write in between a read and its write. */
  wrap: (send: FakeSend) => FakeSend = (send) => send,
): Layer.Layer<DataBrowser> => {
  const aws = Aws.layerFake({ ddb: wrap(db.send) });
  return DataBrowser.layer.pipe(Layer.provide(Layer.fresh(Storage)), Layer.provide([aws, settingsLayer()]));
};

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
      // Platform tokens are signed and checked against the live clock, as on Lambda, whatever the test's is.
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

/** The contract's groups: a test's client reaches every one. */
const GROUPS = [
  'session',
  'public',
  'apps',
  'orgs',
  'stages',
  'deployments',
  'observe',
  'alerts',
  'changes',
  'manage',
  'analytics',
  'flags',
  'admin',
] as const;

/** Who calls: a platform member by login (with their role in `settings`' platform), or a CI run as it is. */
export type Caller = string | CiPrincipal;

/** Who the API's handlers see calling: what `apiTest`'s clients set around each call. */
const TestCaller = Context.Reference<Option.Option<Principal>>('test/TestCaller', {
  defaultValue: () => Option.none(),
});

/** `Authenticated` taking whom the test calls as at their word: signing in is the wire tests'. */
const TestAuthenticated = Layer.succeed(
  Authenticated,
  Authenticated.of((httpEffect) =>
    Effect.gen(function* () {
      const caller = yield* TestCaller;
      if (Option.isNone(caller)) return yield* Unauthenticated.of('the test called as nobody');
      return yield* Effect.provideService(httpEffect, CurrentPrincipal, caller.value);
    }),
  ),
);

/** `client` with each of its calls made as `principal`. */
const callingAs = <C extends object>(client: C, principal: Principal): C =>
  Object.fromEntries(
    Object.entries(client).map(([group, endpoints]) => [
      group,
      Object.fromEntries(
        Object.entries(
          endpoints as Record<string, (...args: ReadonlyArray<unknown>) => Effect.Effect<unknown>>,
        ).map(([name, call]) => [
          name,
          (...args: ReadonlyArray<unknown>) =>
            Effect.provideService(call(...args), TestCaller, Option.some(principal)),
        ]),
      ),
    ]),
  ) as C;

/**
 * The API's handlers in the test's own runtime (`HttpApiTest`): the
 * contract's schemas, middleware and handlers on the given services, with
 * `TestClock` reaching them. `as(caller)` is a typed client whose calls are
 * `caller`'s.
 */
export const apiTest = (services: Layer.Layer<Layer.Success<ReturnType<typeof testServices>>>) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      ApiHandlers.pipe(
        Layer.provide(TestAuthenticated),
        Layer.provideMerge(services),
        Layer.provideMerge(Layer.mergeAll(HttpServer.layerServices, TestAuthenticated)),
      ),
    );
    const client = yield* HttpApiTest.groups(PlatformApi, GROUPS).pipe(Effect.provide(context));
    const { members } = Context.get(context, Settings).platform;
    const principalOf = (caller: Caller): Principal => {
      if (typeof caller !== 'string') return caller;
      const member = members.find((m) => m.github === caller);
      if (!member) throw new Error(`${caller} isn't one of the test platform's members`);
      return { kind: 'member', github: member.github, role: member.role };
    };
    return { as: (caller: Caller) => callingAs(client, principalOf(caller)), context };
  });

/** A call the API refused: its error's tag and code (none for a client's own failure). */
export const refusal = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(call), (e) => [
    Predicate.hasProperty(e, '_tag') ? String(e._tag) : undefined,
    Predicate.hasProperty(e, 'code') ? String(e.code) : undefined,
  ]);

/** A test's fake of one AWS client: what its `send` answers. */
export interface FakeClient {
  /** A fake's own `send`, or a real client's with its `send` replaced (to presign). */
  readonly send: (...args: never[]) => unknown;
}

/**
 * AWS clients for a test: each one given answers with its `send`; the rest die
 * when called. The wrapper, retries and command classes are the real ones.
 */
export const awsLayer = (clients: { readonly [K in ClientName]?: () => FakeClient }): Layer.Layer<Aws> =>
  Aws.layerFake(
    Object.fromEntries(
      Object.entries(clients).map(([name, client]) => [
        name,
        (command: FakeCommand, options: Parameters<FakeSend>[1]) =>
          (client().send as FakeSend)(command, options),
      ]),
    ),
  );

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
  readonly store?: Layer.Layer<StateRepos>;
  /** Alert rules and their history (in memory, empty, unless a test gives its own). */
  readonly github?: Partial<GitHub['Service']>;
  readonly telemetry?: Partial<TelemetryQuery['Service']>;
  readonly logs?: Partial<Logs['Service']>;
  /** The data browser: some of its methods, or the real one over a test's tables. */
  readonly data?: Partial<DataBrowser['Service']> | Layer.Layer<DataBrowser>;
  readonly files?: Partial<AppFiles['Service']>;
  readonly channels?: Partial<AppChannels['Service']>;
  readonly domains?: Partial<Domains['Service']>;
  readonly emailDomain?: Partial<EmailDomain['Service']>;
  /** Issues put together from the test's own services, rather than none on every app. */
  readonly issues?: 'assembled';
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
  const store = options.store ?? memoryState();
  const data: Layer.Layer<DataBrowser> =
    options.data && Layer.isLayer(options.data)
      ? (options.data as Layer.Layer<DataBrowser>)
      : Layer.mock(DataBrowser, (options.data ?? {}) as Partial<DataBrowser['Service']>);
  const workerJobs = Layer.mock(WorkerJobs, {
    start: ({ kind, ...payload }) =>
      options.jobs ? Ref.update(options.jobs, (jobs) => [...jobs, { name: kind, payload }]) : Effect.void,
    ...(options.call ? { call: options.call } : {}),
  });
  const services = Layer.mergeAll(
    store,
    tokensLayer,
    Layer.mock(GitHub, {
      login: (token) => Effect.succeed(token),
      exchangeCode: (_app, code) => Effect.succeed(code),
      ...options.github,
    }),
    Dns.layerWith(dnsResolver(options.dns)),
    Layer.mock(TelemetryQuery, options.telemetry ?? {}),
    Layer.mock(Logs, options.logs ?? {}),
    data,
    Layer.mock(AppFiles, options.files ?? {}),
    Layer.mock(AppChannels, options.channels ?? {}),
    Layer.mock(Domains, options.domains ?? {}),
    Layer.mock(EmailDomain, options.emailDomain ?? {}),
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
    // The flags documents go where the test reads them, the rest to the state in memory.
    Flags.layer.pipe(
      Layer.provide(options.telemetryWrites ? telemetryTable(options.telemetryWrites) : store),
      Layer.provide(store),
    ),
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
    workerJobs,
    Removal.layer.pipe(Layer.provide([store, workerJobs])),
  );
  const issues =
    options.issues === 'assembled'
      ? Issues.layer
      : Layer.mock(Issues, { count: () => Effect.succeed({ open: 0, firing: 0, secrets: 0, stages: {} }) });
  return issues.pipe(Layer.provideMerge(services), Layer.provideMerge(settingsLayer(options.settings)));
};

/** The telemetry table over a client whose writes land in `writes` (their `Item`s, or keys of deletes as `{ deleted }`). */
export const telemetryTable = (writes: Array<Record<string, unknown>> = []): Layer.Layer<TelemetryTable> =>
  Layer.fresh(TelemetryTable.layer).pipe(
    Layer.provide([
      awsLayer({
        ddb: () => ({
          send: (command: { input: { Item?: Record<string, unknown>; Key?: Record<string, unknown> } }) => {
            if (command.input.Item) writes.push(command.input.Item);
            else if (command.input.Key) writes.push({ deleted: command.input.Key });
            return {};
          },
        }),
      }),
      settingsLayer(),
    ]),
  );
