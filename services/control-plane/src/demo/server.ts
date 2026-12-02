/**
 * A demo of the control plane API for working on the console without AWS:
 * `pnpm web:demo` serves it on http://127.0.0.1:8787, signed in as an admin,
 * and the console's dev server (`pnpm web:dev`) proxies to it. Also what
 * `pnpm web:shots` photographs, so screenshots never show real data.
 *
 * It is the real API: its routes and handlers (`HttpRoutes`) and the services
 * they call over the repositories (`ApiDomainNoDeps`), over the demo's tables
 * in memory (`state.ts`), telemetry generated from `data.ts`'s functions of
 * time (`telemetry.ts`) and the demo's own logs, analytics, queues and the
 * rest (`services.ts`). Orgs, access, flags, experiments, alert rules and
 * triage change in memory, by the API's own rules; what would deploy, destroy
 * or sign in the CLI is refused.
 */
import { toFetchHandler } from '@ericminassian/platform';
import {
  BINDINGS_ENV,
  type Bindings,
  names,
  platformNames,
  type PlatformRuntimeConfig,
} from '@ericminassian/platform-core';
import { Authenticated, CurrentPrincipal, PlatformApi } from '@ericminassian/platform-core/platform-api';
import { startServer } from '@ericminassian/platform/server';
import { Clock, Effect, Layer, Redacted, Ref } from 'effect';
import { FetchHttpClient, HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import controlPlane from '../../plat.config.ts';
import { AlertEvaluator } from '../alerts/evaluator.ts';
import { HttpRoutes } from '../api/http.ts';
import { Aws } from '../aws/clients.ts';
import { memoryDynamo } from '../aws/memory.ts';
import { Settings } from '../config.ts';
import { Dns } from '../dns.ts';
import { ApiDomainNoDeps, RepositoriesNoDeps } from '../layers.ts';
import { StateTable } from '../repos/state.ts';
import { TelemetryTable } from '../repos/telemetry.ts';
import { replayChunk } from './analytics.ts';
import { findApp, T0 } from './data.ts';
import { currentCaller, DEMO_PLATFORM } from './orgs.ts';
import {
  DemoAnalytics,
  DemoData,
  DemoEdgeFloor,
  DemoEmail,
  DemoEndUsers,
  DemoGitHub,
  DemoLogs,
  DemoQueues,
  DemoRealtime,
  DemoSecrets,
  DemoStageEngine,
  DemoWorkerJobs,
} from './services.ts';
import { DEMO_TABLES, seedDemo } from './state.ts';
import { DemoTelemetryTable } from './telemetry.ts';

const MIN = 60_000;
const DAY = 86_400_000;

/** The demo's tables, in memory: seeded as it starts, and again by `resetDemo`. */
export const demoTables = memoryDynamo();
seedDemo(demoTables, Date.now());

/** The shared resources the foundation would have made, by the names the demo's tables have. */
const DEMO_RUNTIME: PlatformRuntimeConfig = {
  v: 1,
  target: 'aws',
  accountId: '000000000000',
  region: DEMO_PLATFORM.region,
  domain: DEMO_PLATFORM.domain,
  publicScheme: 'https',
  artifactsBucket: 'platform-artifacts',
  sitesBucket: 'platform-sites',
  storageBucket: 'platform-storage',
  stateTable: DEMO_TABLES.state,
  telemetryTable: DEMO_TABLES.telemetry,
};

const DemoSettings = Layer.succeed(
  Settings,
  Settings.of({
    platform: DEMO_PLATFORM,
    consoleUrl: `https://${DEMO_PLATFORM.consoleHost}`,
    runtime: Effect.succeed(DEMO_RUNTIME),
    // Keys the demo's own sessions and stages' access keys; nothing it signs leaves the demo.
    sessionKey: Effect.succeed(
      Redacted.make(new TextEncoder().encode('the demo signs with this key, only itself')),
    ),
    githubApp: Effect.succeedNone,
  }),
);

/**
 * AWS as the demo has it: its tables in memory, the router's access log
 * counting since the apps were made, and alert notifications sent nowhere.
 */
const DemoAws = Aws.layerFake({
  ddb: demoTables.send,
  logs: (command) => {
    if (command.constructor.name !== 'DescribeLogGroupsCommand')
      throw new Error(`the demo reads no CloudWatch Logs with ${command.constructor.name}`);
    return { logGroups: [{ logGroupName: platformNames.edgeLogGroup, creationTime: T0 - 60 * DAY }] };
  },
  sns: () => ({}),
});

/** Both tables in memory, telemetry generated under the in-memory one, and every repository over them. */
const DemoStorage = RepositoriesNoDeps.pipe(
  Layer.provideMerge(
    Layer.mergeAll(StateTable.layer, DemoTelemetryTable.pipe(Layer.provide(TelemetryTable.layer))),
  ),
);

/** The services the demo has its own of (`ApiAdaptersNoDeps` on AWS). */
const DemoAdapters = Layer.mergeAll(
  DemoLogs,
  DemoEdgeFloor,
  DemoEmail,
  DemoEndUsers,
  DemoGitHub,
  DemoRealtime,
  DemoData,
  DemoSecrets,
  DemoStageEngine,
  DemoWorkerJobs,
  DemoAnalytics,
  DemoQueues,
  // Nothing is ever looked up: only a new app's hosts are, and the demo makes none.
  Dns.layerWith({
    resolveNs: () => Promise.resolve([]),
    resolveCname: () => Promise.resolve([]),
    resolve4: () => Promise.resolve([]),
  }),
);

/** Everyone is the demo admin (or whom a test signed in as, `signInAs`). */
const DemoAuthenticated = Layer.succeed(
  Authenticated,
  Authenticated.of((httpEffect) =>
    Effect.suspend(() => Effect.provideService(httpEffect, CurrentPrincipal, currentCaller())),
  ),
);

/** What the demo refuses, by endpoint, and what it says it doesn't do. */
const REFUSED: ReadonlyArray<readonly [group: string, endpoint: string, what: string]> = [
  ['session', 'cliLogin', 'sign in the CLI'],
  ['apps', 'create', 'create apps'],
  ['apps', 'remove', 'remove apps'],
  ['stages', 'destroy', 'destroy stages'],
  ['stages', 'rollback', 'roll back stages'],
  ['deployments', 'create', 'deploy'],
  ['deployments', 'start', 'deploy'],
];

/** Each refused endpoint's method and path (`/v1/apps/:app` as a pattern), with its refusal. */
const refusals = REFUSED.map(([group, endpoint, what]) => {
  const e = (
    PlatformApi.groups as Record<string, { endpoints: Record<string, { method: string; path: string }> }>
  )[group]!.endpoints[endpoint]!;
  const pattern = new RegExp(`^${e.path.replace(/:[^/]+/g, '[^/]+')}$`);
  return { method: e.method, pattern, message: `The demo API doesn't ${what}.` };
});

/**
 * Before every request: refuses what the demo doesn't do, as the API's
 * conflicts read, and checks the alert rules once a minute, as the worker's
 * evaluator would every minute (`seedDemo` checked them up to its start).
 */
const DemoRequests = HttpRouter.middleware(
  Effect.gen(function* () {
    const evaluator = yield* AlertEvaluator;
    const checked = yield* Ref.make(Math.floor(Date.now() / MIN) * MIN);
    const checkRules = Effect.gen(function* () {
      const minute = Math.floor((yield* Clock.currentTimeMillis) / MIN) * MIN;
      const due = yield* Ref.modify(checked, (last) => [minute > last, Math.max(last, minute)] as const);
      if (due)
        yield* evaluator.run.pipe(
          Effect.catchCause((cause) => Effect.logWarning('the demo could not check its rules', cause)),
        );
    });
    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const path = new URL(request.url, 'http://demo').pathname;
        const refusal = refusals.find((r) => r.method === request.method && r.pattern.test(path));
        if (refusal)
          return HttpServerResponse.jsonUnsafe(
            { error: { code: 'demo', message: refusal.message } },
            { status: 409 },
          );
        yield* checkRules;
        return yield* httpEffect;
      });
  }),
  { global: true },
);

/** A demo replay chunk: rrweb events, as a browser reads one from the replay bucket. */
const ReplayChunks = HttpRouter.add(
  'GET',
  '/v1/demo/replay/:app/:stage/:sid/:seq',
  Effect.gen(function* () {
    const p = yield* HttpRouter.params;
    const app = findApp(p.app ?? '');
    const bytes = app ? replayChunk(app, p.sid ?? '', Number(p.seq)) : undefined;
    if (!bytes) return HttpServerResponse.text('no such chunk', { status: 404 });
    return HttpServerResponse.uint8Array(bytes, {
      contentType: 'application/json',
      headers: { 'cache-control': 'private, max-age=3600' },
    });
  }),
);

/** The API's domain services over the demo's adapters, storage and settings. */
const DemoServices = ApiDomainNoDeps.pipe(
  Layer.provideMerge(DemoAdapters),
  Layer.provideMerge(DemoStorage),
  Layer.provideMerge(Layer.mergeAll(DemoSettings, DemoAws, FetchHttpClient.layer)),
);

export const DemoLive = Layer.mergeAll(HttpRoutes, ReplayChunks, DemoRequests).pipe(
  Layer.provide(DemoAuthenticated),
  Layer.provide(AlertEvaluator.layer),
  Layer.provideMerge(DemoServices),
);

if (import.meta.main) {
  const port = process.env.PORT ?? '8787';
  process.env.PORT = port;
  process.env[BINDINGS_ENV] ??= JSON.stringify({
    v: 2,
    app: 'platform',
    stage: 'demo',
    host: `127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}`,
    revision: 'demo',
    region: 'us-east-1',
    account: '000000000000',
    secrets: {
      path: names.secretsPath('platform', 'demo'),
      sharedPath: names.sharedSecretsPath('platform'),
      names: [],
    },
  } satisfies Bindings);
  await startServer(toFetchHandler(DemoLive, { app: controlPlane }));
  console.log(`demo API on http://127.0.0.1:${port} (sample data; run \`pnpm web:dev\` for the console)`);
}
