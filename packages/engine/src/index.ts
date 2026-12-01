/**
 * @ericminassian/platform-engine — provisions and deploys platform stages
 * with direct AWS SDK calls. No CloudFormation, no state file: resources have
 * deterministic names (`names` in core) and `platform:*` tags, so the engine
 * can always rediscover what it owns. Every driver is idempotent ("ensure").
 *
 * The same engine runs in three places:
 *  - the control plane's deployer (real AWS),
 *  - `plat dev` / `plat test` (AWS Emulator, `webMode: 'external'`),
 *  - `foundation/`, which deploys the control plane itself (the platform's
 *    shared resources around it are a CDK stack, not engine resources).
 *
 * CONTRACT: the exported names and types below are used by the CLI, the
 * control plane and the foundation. Keep them stable.
 */

import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import {
  type Bindings,
  hostRecords,
  type PlatformRuntimeConfig,
  type RealtimeEdgeEntry,
  type ResolvedManifest,
  type RouteRecord,
  type WebCompute,
} from '@ericminassian/platform-core';
import { createClients } from './clients.ts';
import { ensureRealtimePlatform } from './drivers/appsync.ts';
import { ensureHostRecords, syncPlatformEntry } from './drivers/kvs.ts';
import { putObject } from './drivers/s3.ts';
import { ensureLocal } from './local.ts';
import {
  deployStage,
  destroyStage,
  expireStorage,
  listStageResources,
  rollbackStage,
  setStageAccess,
} from './stage.ts';
import type { EngineContext } from './util.ts';

export { type AgentFile, agentBundle } from './agent-bundle.ts';
export type { AwsClients } from './clients.ts';
export * from './drivers/index.ts';
export * from './emulator.ts';
export * as policies from './policy.ts';
export { hostFor } from './stage.ts';
export { cacheControlFor, contentTypeFor } from './static.ts';
export type { EngineContext, PolicyDocument, PolicyStatement } from './util.ts';
export { errorName, isNotFound, isNotImplemented, platformTags, retry, stageTags, waitFor } from './util.ts';

export interface EngineLogEntry {
  level: 'info' | 'warn' | 'error';
  msg: string;
  /** e.g. `table foo--prod`. */
  resource?: string;
}

export interface EngineOptions {
  region: string;
  /** Target the AWS Emulator instead of AWS (endpoint, CA, static credentials + compat shims). */
  emulator?: {
    endpoint: string;
    caFile: string;
    credentials: { accessKeyId: string; secretAccessKey: string };
  };
  /** Explicit credentials; default is the AWS SDK default chain. */
  credentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
  log?: (e: EngineLogEntry) => void;
}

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
   * Called once the new route is written, before the old builds are cleaned
   * up, with what `deployStage` will return: from here on edges pick the
   * deployment up, so the caller can start checking that they serve it.
   * Nothing after the route write can fail the deploy.
   */
  onRouteWritten?: (result: DeployStageResult) => void;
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

export interface Engine {
  readonly region: string;
  readonly target: 'aws' | 'emulator';
  accountId(): Promise<string>;
  deployStage(input: DeployStageInput): Promise<DeployStageResult>;
  /** Returns the route record it wrote. */
  rollbackStage(input: RollbackStageInput): Promise<RouteRecord>;
  destroyStage(input: DestroyStageInput): Promise<void>;
  /**
   * Put an access key on the stage's live route, or take it off (one route
   * store write, none when it's already so). Returns the route as it is now:
   * undefined for a stage with no route.
   */
  setStageAccess(input: SetStageAccessInput): Promise<RouteRecord | undefined>;
  /**
   * Delete the files of the stage's stores that set `expireAfterDays` and
   * weren't written for that many days. Answers how many, by store. The
   * control plane runs it daily for every live stage.
   */
  expireStorage(input: ExpireStorageInput): Promise<Record<string, number>>;
  /** Everything the engine owns for a stage (found by name + tags). */
  listStageResources(app: string, stage: string): Promise<ResourceRef[]>;
  /** Upload a local file/buffer into the artifacts bucket (used by `plat dev`). */
  putArtifact(platform: PlatformRuntimeConfig, key: string, body: Uint8Array): Promise<S3Location>;
  /**
   * Keep realtime usable platform-wide: the public subscribe key exists and is far from expiry,
   * and the router's realtime entry is current (written only when the platform has a route
   * store). Returns that entry, or undefined when the platform has no realtime API. The control
   * plane runs it nightly; `plat dev` serves the entry from its local router.
   */
  ensureRealtimePlatform(platform: PlatformRuntimeConfig): Promise<RealtimeEdgeEntry | undefined>;
  /**
   * Make the route store's entries for platform.config.ts `hosts` match them (`hostRecords` in
   * core), removing the entries of hosts no longer there. Returns the hosts it changed; nothing
   * on a platform without a route store. The store is read only when the hosts changed since the
   * last call or a week has passed.
   */
  ensureHosts(platform: PlatformRuntimeConfig): Promise<string[]>;
}

export function createEngine(opts: EngineOptions): Engine {
  const ctx = createContext(opts);
  const engine: Engine = {
    region: opts.region,
    target: ctx.target,
    accountId: () => ctx.accountId(),
    deployStage: (input) => deployStage(ctx, input),
    rollbackStage: (input) => rollbackStage(ctx, input),
    destroyStage: (input) => destroyStage(ctx, input),
    setStageAccess: (input) => setStageAccess(ctx, input),
    expireStorage: (input) => expireStorage(ctx, input),
    listStageResources: (app, stage) => listStageResources(ctx, app, stage),
    putArtifact: (platform, key, body) => putObject(ctx, { bucket: platform.artifactsBucket, key, body }),
    ensureRealtimePlatform: (platform) => ensureRealtimePlatform(ctx, platform),
    ensureHosts: async (platform) => {
      const kvsArn = platform.kvsArn;
      if (!kvsArn) return [];
      const records = hostRecords(platform.hosts, platform.domain);
      let changed: string[] = [];
      // Listing the store is billed per page: skipped while the hosts are what was last written.
      await syncPlatformEntry(ctx, { kvsArn, entry: 'hosts', content: JSON.stringify(records) }, async () => {
        changed = await ensureHostRecords(ctx, kvsArn, records);
      });
      return changed;
    },
  };
  contexts.set(engine, ctx);
  return engine;
}

const contexts = new WeakMap<Engine, EngineContext>();

/** Driver-level access (clients, logger) for advanced callers such as `foundation/`. */
export function engineContext(engine: Engine): EngineContext {
  const ctx = contexts.get(engine);
  if (!ctx) throw new Error('not an engine created by createEngine');
  return ctx;
}

function createContext(opts: EngineOptions): EngineContext {
  const clients = createClients(opts);
  const target = opts.emulator ? 'emulator' : 'aws';
  let account: Promise<string> | undefined;
  return {
    clients,
    region: opts.region,
    target,
    log: (level, msg, resource) => opts.log?.({ level, msg, ...(resource ? { resource } : {}) }),
    accountId: () => {
      account ??= clients.sts.send(new GetCallerIdentityCommand({})).then((r) => r.Account!);
      return account;
    },
  };
}

/**
 * Shared resources `plat dev` needs inside a fresh emulator (buckets, tables,
 * user pool, realtime API, mail domain) and the matching runtime config
 * (`target: 'emulator'`).
 */
export async function ensureLocalPlatform(
  engine: Engine,
  opts: { domain?: string; port: number; jwksBaseUrl: string },
): Promise<PlatformRuntimeConfig> {
  return ensureLocal(engineContext(engine), opts);
}
