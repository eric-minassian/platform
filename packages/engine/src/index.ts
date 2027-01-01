/**
 * @ericminassian/platform-engine — provisions and deploys platform stages
 * with direct AWS SDK calls. No CloudFormation, no state file: resources have
 * deterministic names (`names` in core) and `platform:*` tags, so the engine
 * can always rediscover what it owns. Every driver is idempotent ("ensure").
 *
 * The same engine runs in three places:
 *  - the control plane's deployer (real AWS), through the `StageEngine` service,
 *  - `plat dev` / `plat test` (AWS Emulator, `webMode: 'external'`),
 *  - `foundation/`, which deploys the control plane itself (the platform's
 *    shared resources around it are a CDK stack, not engine resources).
 *
 * CONTRACT: the exported names and types below are used by the CLI, the
 * control plane and the foundation. Keep them stable.
 */

import {
  hostRecords,
  type Bindings,
  type PlatformRuntimeConfig,
  type RealtimeEdgeEntry,
  type ResolvedManifest,
  type RouteRecord,
  type WebCompute,
} from '@ericminassian/platform-core';
import { Context, Effect, Layer, Logger, ManagedRuntime, References } from 'effect';
import { toStringUnknown } from 'effect/Inspectable';
import { Aws, type AwsCredentials, type EmulatorTarget } from './aws.ts';
import { ensureRealtimePlatform } from './drivers/appsync.ts';
import { convergeLoginStyles } from './drivers/cognito.ts';
import { ensureHostRecords, syncPlatformEntry } from './drivers/kvs.ts';
import { putObject } from './drivers/s3.ts';
import type { AwsError, EngineError } from './errors.ts';
import { ensureLocal } from './local.ts';
import { loginBranding } from './login-branding.ts';
import {
  deployStage,
  destroyStage,
  expireStorage,
  listStageResources,
  rollbackStage,
  setStageAccess,
} from './stage.ts';

export { type AgentFile, agentBundle } from './agent-bundle.ts';
export {
  Aws,
  type AwsCall,
  type AwsClients,
  type AwsCommand,
  type AwsCredentials,
  type AwsService,
  type AwsTestOptions,
  type ClientName,
  type EmulatorTarget,
  send,
} from './aws.ts';
export * from './drivers/index.ts';
export * from './emulator.ts';
export {
  AlreadyExists,
  AwsError,
  AwsErrorReason,
  Conflict,
  DeployRejected,
  type EngineError,
  ignoreNotFound,
  isReason,
  NotFound,
  NotImplemented,
  Other,
  ResourceFailed,
  RolePropagation,
  Throttled,
} from './errors.ts';
export * as policies from './policy.ts';
export { hostFor, LOCAL_VAULT_PATH, vaultUrlFor } from './stage.ts';
export { cacheControlFor, contentTypeFor } from './static.ts';
export type { PolicyDocument, PolicyStatement } from './util.ts';
export { backoff, platformTags, POLL, RETRY, ROLE_PROPAGATION, stageTags, waitFor } from './util.ts';

export interface S3Location {
  bucket: string;
  key: string;
  versionId?: string;
}

export interface DeployStageInput {
  manifest: ResolvedManifest;
  stage: string;
  deploymentId: string;
  platform: PlatformRuntimeConfig;
  /** Uploaded build artifacts (zips) in the artifacts bucket. */
  artifacts: { server?: S3Location; worker?: S3Location; static?: S3Location };
  /**
   * `function`: create/update the Lambda Web Function + route record (AWS).
   * `external`: skip both; `plat dev` runs the server process itself because
   * the emulator does not serve Web Function endpoints yet.
   */
  webMode?: 'function' | 'external';
  /**
   * How the server runs with `webMode: 'function'` (core `webComputeFor`
   * decides it): `instance`, a Lambda Web Function (the default), or
   * `request`, a Lambda function per request behind function URLs. A deploy
   * builds only this one; the stage keeps the other mode's (it costs nothing
   * idle) until the manifest drops `web.server` or the stage is destroyed.
   */
  webCompute?: WebCompute;
  /**
   * The `@ericminassian/platform` version the bundles were built with. An
   * `auth.required` stage's route carries its edge session key only for a
   * build whose server sets the cookie (core `supportsEdgeSession`).
   */
  sdk?: string;
  /** Use this role instead of creating the per-stage role (the control plane runs privileged). */
  roleArn?: string;
  /**
   * The route the stage serves now, when the caller keeps it (the control
   * plane records every route it writes on the stage): `null` for a stage
   * without one. Absent, the engine reads it from the route store, which
   * bills the read.
   */
  liveRoute?: RouteRecord | null;
  /**
   * The stage's access key (`RouteRecord.g`, core access.ts): a key while
   * the app's access protects the stage, `null` while it doesn't. Absent, the
   * live route's stays.
   */
  accessKey?: string | null;
  /**
   * Run once the new route is written, before the old builds are cleaned
   * up, with what `deployStage` will return: from here on edges pick the
   * deployment up, so the caller can start checking that they serve it.
   * Nothing after the route write can fail the deploy, so it can't fail
   * either.
   */
  onRouteWritten?: (result: DeployStageResult) => Effect.Effect<void>;
  /** Extra environment variables for web + worker (merged over manifest `env`). */
  extraEnv?: Record<string, string>;
  logRetentionDays?: number;
  /**
   * Days the stage's browser log group keeps analytics' raw lines
   * (platform.config.ts `telemetry.analyticsRetentionDays`). Default
   * `ANALYTICS_RETENTION_DAYS` for prod or other stages.
   */
  analyticsRetentionDays?: number;
}

export interface ResourceRef {
  /** `role`, `table`, `queue`, `bus`, `rule`, `schedule-group`, `schedule`, `log-group`, `web-function`, `function` (worker, a handler's own, or the request-mode server), `esm`, `user-pool-client`, `channel-namespace`, `email-tenant`, `configuration-set`, `route`, `static` */
  type: string;
  name: string;
  arn?: string;
}

export interface DeployStageResult {
  bindings: Bindings;
  host: string;
  url: string;
  route?: RouteRecord;
  /**
   * The response headers the route's pieces hold (`edgeResponseHeaders`): what
   * a rollback to this deployment writes back. Absent without any.
   */
  responseHeaders?: Record<string, string>;
  /** How the server runs, when the stage has one. */
  compute?: WebCompute;
  /** The server in instance mode. */
  webFunction?: { name: string; endpointDomain: string; revisionId: string };
  /** The server in request mode: the version this deploy published, behind `urlDomain`. */
  requestFunction?: { name: string; urlDomain: string; version: string };
  workerFunction?: { name: string; arn: string };
  resources: ResourceRef[];
}

export interface RollbackStageInput {
  app: string;
  stage: string;
  platform: PlatformRuntimeConfig;
  /**
   * Route record of the deployment to go back to, in its compute mode. The
   * engine picks the endpoint or function URL (`o`) itself.
   */
  route: RouteRecord;
  /** That deployment's Web Function revision (instance mode). */
  revisionId?: string;
  /** That deployment's function version (request mode). */
  version?: string;
  /** The route the stage serves now, as `DeployStageInput.liveRoute`. */
  liveRoute?: RouteRecord | null;
  /**
   * The stage's access key, as `DeployStageInput.accessKey`: the one in force
   * now, never the one recorded with the deployment gone back to.
   */
  accessKey?: string | null;
  /** That deployment's `DeployStageResult.responseHeaders`; absent, the defaults alone. */
  responseHeaders?: Record<string, string>;
  /**
   * That deployment's `web.reservedConcurrency`, reserved for the server
   * when it runs in request mode (`null`: none). Absent, the reservation is
   * left as it is. Rolling back to instance mode releases it.
   */
  reservedConcurrency?: number | null;
}

export interface SetStageAccessInput {
  app: string;
  stage: string;
  platform: PlatformRuntimeConfig;
  /** The access key to put on the stage's route (`RouteRecord.g`), or `null` to open it to everyone. */
  accessKey: string | null;
  /** The route the stage serves now, as `DeployStageInput.liveRoute`. */
  liveRoute?: RouteRecord | null;
}

export interface DestroyStageInput {
  app: string;
  stage: string;
  platform: PlatformRuntimeConfig;
  /** The route the stage serves now, as recorded: its response header pieces (`h`) go with it. */
  liveRoute?: RouteRecord | null;
  /** Keep the table and storage objects (default false; prod should pass true). */
  keepData?: boolean;
}

export interface ExpireStorageInput {
  app: string;
  stage: string;
  platform: PlatformRuntimeConfig;
  /** The live deployment's: its stores' `expireAfterDays` and where their files are. */
  manifest: Pick<ResolvedManifest, 'storage' | 'storageOptions'>;
  /** Default: the current time. */
  now?: Date;
}

/** What `plat dev` gets ready inside a fresh emulator (`ensureLocalPlatform`). */
export interface LocalPlatformOptions {
  domain?: string;
  port: number;
  jwksBaseUrl: string;
}

/** The engine, for Effect callers: the control plane, `plat dev` and the foundation's deploy. */
export interface StageEngineService {
  readonly region: string;
  readonly target: 'aws' | 'emulator';
  readonly accountId: Effect.Effect<string, AwsError>;
  deployStage(input: DeployStageInput): Effect.Effect<DeployStageResult, EngineError>;
  /** Returns the route record it wrote. */
  rollbackStage(input: RollbackStageInput): Effect.Effect<RouteRecord, EngineError>;
  destroyStage(input: DestroyStageInput): Effect.Effect<void, EngineError>;
  /**
   * Put an access key on the stage's live route, or take it off (one route
   * store write, none when it's already so). Returns the route as it is now:
   * undefined for a stage with no route.
   */
  setStageAccess(input: SetStageAccessInput): Effect.Effect<RouteRecord | undefined, EngineError>;
  /**
   * Delete the files of the stage's stores that set `expireAfterDays` and
   * weren't written for that many days. Answers how many, by store. The
   * control plane runs it daily for every live stage.
   */
  expireStorage(input: ExpireStorageInput): Effect.Effect<Record<string, number>, EngineError>;
  /** Everything the engine owns for a stage (found by name + tags). */
  listStageResources(app: string, stage: string): Effect.Effect<ResourceRef[], EngineError>;
  /** Upload a local file/buffer into the artifacts bucket (used by `plat dev`). */
  putArtifact(
    platform: PlatformRuntimeConfig,
    key: string,
    body: Uint8Array,
  ): Effect.Effect<S3Location, AwsError>;
  /**
   * Keep realtime usable platform-wide: the public subscribe key exists and is far from expiry,
   * and the router's realtime entry is current (written only when the platform has a route
   * store). Returns that entry, or undefined when the platform has no realtime API. The control
   * plane runs it nightly; `plat dev` serves the entry from its local router.
   */
  ensureRealtimePlatform(
    platform: PlatformRuntimeConfig,
  ): Effect.Effect<RealtimeEdgeEntry | undefined, EngineError>;
  /**
   * Make the route store's entries for platform.config.ts `hosts` match them (`hostRecords` in
   * core), removing the entries of hosts no longer there. Returns the hosts it changed; nothing
   * on a platform without a route store. The store is read only when the hosts changed since the
   * last call or a week has passed.
   */
  ensureHosts(platform: PlatformRuntimeConfig): Effect.Effect<string[], EngineError>;
  /**
   * Put every app client in the user pool on the platform's managed login style, and delete the
   * styles nothing shows any more. Stage deploys do it for their own client, so this is for a
   * style that changed: the foundation's deploy runs it once the control plane, whose engine
   * styles clients from then on, has the new one. Nothing on the emulator, or without a pool.
   */
  convergeLoginStyles(
    platform: PlatformRuntimeConfig,
  ): Effect.Effect<{ moved: number; deleted: number }, EngineError>;
  /**
   * Shared resources `plat dev` needs inside a fresh emulator (buckets, tables,
   * user pool, realtime API, mail domain) and the matching runtime config
   * (`target: 'emulator'`).
   */
  ensureLocalPlatform(options: LocalPlatformOptions): Effect.Effect<PlatformRuntimeConfig, EngineError>;
}

export class StageEngine extends Context.Service<StageEngine, StageEngineService>()(
  '@ericminassian/platform-engine/StageEngine',
) {
  /** On the `Aws` in context. */
  static readonly layer: Layer.Layer<StageEngine, never, Aws> = Layer.effect(
    StageEngine,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const withAws = Effect.provideService(Aws, aws);
      return StageEngine.of({
        region: aws.region,
        target: aws.target,
        accountId: aws.accountId,
        deployStage: (input) => withAws(deployStage(input)),
        rollbackStage: (input) => withAws(rollbackStage(input)),
        destroyStage: (input) => withAws(destroyStage(input)),
        setStageAccess: (input) => withAws(setStageAccess(input)),
        expireStorage: (input) => withAws(expireStorage(input)),
        listStageResources: (app, stage) => withAws(listStageResources(app, stage)),
        putArtifact: (platform, key, body) =>
          withAws(putObject({ bucket: platform.artifactsBucket, key, body })),
        ensureRealtimePlatform: (platform) => withAws(ensureRealtimePlatform(platform)),
        ensureHosts: (platform) => withAws(ensureHosts(platform)),
        convergeLoginStyles: ({ userPoolId, domain }) =>
          aws.target === 'aws' && userPoolId
            ? withAws(convergeLoginStyles(userPoolId, loginBranding({ domain })))
            : Effect.succeed({ moved: 0, deleted: 0 }),
        ensureLocalPlatform: (options) => withAws(ensureLocal(options)),
      });
    }),
  );

  /** On AWS, with `credentials` or the SDK's default chain. Drivers can use the `Aws` it brings too. */
  static layerAws(options: {
    region: string;
    credentials?: AwsCredentials | undefined;
  }): Layer.Layer<StageEngine | Aws> {
    return StageEngine.layer.pipe(Layer.provideMerge(Aws.layer(options)));
  }

  /** On the AWS Emulator (endpoint, CA, its credentials, compat shims). */
  static layerEmulator(target: EmulatorTarget, credentials?: AwsCredentials): Layer.Layer<StageEngine | Aws> {
    return StageEngine.layer.pipe(Layer.provideMerge(Aws.layerEmulator(target, credentials)));
  }
}

const ensureHosts = Effect.fn('ensureHosts')(function* (platform: PlatformRuntimeConfig) {
  const kvsArn = platform.kvsArn;
  if (!kvsArn) return [];
  const records = hostRecords(platform.hosts, platform.domain);
  let changed: string[] = [];
  // Listing the store is billed per page: skipped while the hosts are what was last written.
  yield* syncPlatformEntry(
    { kvsArn, entry: 'hosts', content: JSON.stringify(records) },
    Effect.map(ensureHostRecords(kvsArn, records), (hosts) => {
      changed = hosts;
    }),
  );
  return changed;
});

// ------------------------------------------------------------------ progress

export interface EngineLogEntry {
  level: 'info' | 'warn' | 'error';
  msg: string;
  /** e.g. `table foo--prod`. */
  resource?: string;
}

const LEVELS: Partial<Record<string, EngineLogEntry['level']>> = {
  Info: 'info',
  Warn: 'warn',
  Error: 'error',
  Fatal: 'error',
};

/**
 * A Logger that hands each of the engine's progress lines (info and up) to
 * `sink` as an `EngineLogEntry`, with the `resource` its driver annotated:
 * how the control plane records a deployment's events and `plat dev` prints
 * its own.
 */
export const engineLogger = (sink: (entry: EngineLogEntry) => void): Logger.Logger<unknown, void> =>
  Logger.make(({ logLevel, message, fiber }) => {
    const level = LEVELS[logLevel];
    if (!level) return;
    const parts = Array.isArray(message) ? message : [message];
    const msg = parts.map((m) => (typeof m === 'string' ? m : toStringUnknown(m))).join(' ');
    const resource = fiber.getRef(References.CurrentLogAnnotations).resource;
    sink({ level, msg, ...(typeof resource === 'string' ? { resource } : {}) });
  });

// ------------------------------------------------------------------ promises

export interface EngineOptions {
  region: string;
  /** Target the AWS Emulator instead of AWS (endpoint, CA, static credentials + compat shims). */
  emulator?: {
    endpoint: string;
    caFile: string;
    credentials: { accessKeyId: string; secretAccessKey: string };
  };
  /** Explicit credentials; default is the AWS SDK default chain. */
  credentials?: AwsCredentials;
  log?: (e: EngineLogEntry) => void;
}

/** `DeployStageInput` for promise callers: `onRouteWritten` is a plain callback. */
export interface EngineDeployStageInput extends Omit<DeployStageInput, 'onRouteWritten'> {
  onRouteWritten?: (result: DeployStageResult) => void;
}

/** The engine for promise callers (`createEngine`). */
export interface Engine {
  readonly region: string;
  readonly target: 'aws' | 'emulator';
  accountId(): Promise<string>;
  deployStage(input: EngineDeployStageInput): Promise<DeployStageResult>;
  rollbackStage(input: RollbackStageInput): Promise<RouteRecord>;
  destroyStage(input: DestroyStageInput): Promise<void>;
  setStageAccess(input: SetStageAccessInput): Promise<RouteRecord | undefined>;
  expireStorage(input: ExpireStorageInput): Promise<Record<string, number>>;
  listStageResources(app: string, stage: string): Promise<ResourceRef[]>;
  putArtifact(platform: PlatformRuntimeConfig, key: string, body: Uint8Array): Promise<S3Location>;
  ensureRealtimePlatform(platform: PlatformRuntimeConfig): Promise<RealtimeEdgeEntry | undefined>;
  ensureHosts(platform: PlatformRuntimeConfig): Promise<string[]>;
  ensureLocalPlatform(options: LocalPlatformOptions): Promise<PlatformRuntimeConfig>;
  /** Closes the engine's clients (their sockets). */
  dispose(): Promise<void>;
}

/**
 * The `StageEngine` behind promises, for callers outside Effect (the SDK's
 * integration tests). A failure rejects with the engine's typed error
 * (`AwsError`, `DeployRejected`, `ResourceFailed`), whose `message` is what
 * the old engine threw.
 */
export function createEngine(opts: EngineOptions): Engine {
  const engine = opts.emulator
    ? StageEngine.layerEmulator({ ...opts.emulator, region: opts.region }, opts.credentials)
    : StageEngine.layerAws({ region: opts.region, credentials: opts.credentials });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(engine, Logger.layer(opts.log ? [engineLogger(opts.log)] : [])),
  );
  const run = <A>(use: (engine: StageEngineService) => Effect.Effect<A, EngineError>) =>
    runtime.runPromise(StageEngine.use(use));
  return {
    region: opts.region,
    target: opts.emulator ? 'emulator' : 'aws',
    accountId: () => run((e) => e.accountId),
    deployStage: ({ onRouteWritten, ...input }) =>
      run((e) =>
        e.deployStage({
          ...input,
          ...(onRouteWritten
            ? { onRouteWritten: (result) => Effect.sync(() => onRouteWritten(result)) }
            : {}),
        }),
      ),
    rollbackStage: (input) => run((e) => e.rollbackStage(input)),
    destroyStage: (input) => run((e) => e.destroyStage(input)),
    setStageAccess: (input) => run((e) => e.setStageAccess(input)),
    expireStorage: (input) => run((e) => e.expireStorage(input)),
    listStageResources: (app, stage) => run((e) => e.listStageResources(app, stage)),
    putArtifact: (platform, key, body) => run((e) => e.putArtifact(platform, key, body)),
    ensureRealtimePlatform: (platform) => run((e) => e.ensureRealtimePlatform(platform)),
    ensureHosts: (platform) => run((e) => e.ensureHosts(platform)),
    ensureLocalPlatform: (options) => run((e) => e.ensureLocalPlatform(options)),
    dispose: () => runtime.dispose(),
  };
}

/**
 * Shared resources `plat dev` needs inside a fresh emulator (buckets, tables,
 * user pool, realtime API, mail domain) and the matching runtime config
 * (`target: 'emulator'`).
 */
export function ensureLocalPlatform(
  engine: Engine,
  opts: LocalPlatformOptions,
): Promise<PlatformRuntimeConfig> {
  return engine.ensureLocalPlatform(opts);
}
