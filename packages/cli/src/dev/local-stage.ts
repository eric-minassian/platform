import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { PutParameterCommand } from '@aws-sdk/client-ssm';
import { NodeServices } from '@effect/platform-node';
import {
  type Bindings,
  encodeBindings,
  names,
  newDeploymentId,
  type PlatformRuntimeConfig,
  type ResolvedManifest,
} from '@ericminassian/platform-core';
import {
  acquireEmulator,
  Aws,
  AwsError,
  type DeployStageResult,
  type EmulatorConnection,
  type EngineLogEntry,
  emulatorChildEnv,
  engineLogger,
  send,
  StageEngine,
} from '@ericminassian/platform-engine';
import { Cause, type Context, Effect, Exit, Layer, Logger, Scope } from 'effect';
import { bundleWorker, zipBundle } from '../build.ts';
import { CliError } from '../util/output.ts';
import { type LocalRealtime, localRealtime, type PublicFiles, type StoredFile } from './router.ts';

/**
 * A stage running inside a private AWS Emulator: shared platform resources
 * (`ensureLocalPlatform`) plus this app's resources, created by the same
 * engine that deploys to AWS. The web server runs outside the emulator
 * (`webMode: 'external'`) because the emulator doesn't serve Web Function
 * endpoints yet.
 */
export interface LocalStage {
  conn: EmulatorConnection;
  platform: PlatformRuntimeConfig;
  result: DeployStageResult;
  bindings: Bindings;
  deploymentId: string;
  stage: string;
  /** Present when the manifest declares `realtime`: what the local router serves for it. */
  realtime?: LocalRealtime;
  /** Present when the manifest has public stores: their files in the emulator, for the local router. */
  publicFiles?: PublicFiles;
  /** The engine and the AWS clients on this stage's emulator, for `plat dev`'s own calls. */
  services: Context.Context<Aws | StageEngine>;
}

export interface StartLocalStageOptions {
  root: string;
  manifest: ResolvedManifest;
  stage: 'local' | 'test';
  /** Public port of the local router (used in URLs, auth redirects). */
  port: number;
  /** Every declared flag's value for the run (`plat dev --flag`): the SDK reads these instead of the table. */
  flags?: Record<string, boolean | string>;
  log?: (e: EngineLogEntry) => void;
  onEmulatorLog?: (line: string) => void;
}

/**
 * The stage for as long as the current scope: a fresh emulator (stopped with
 * the scope, whatever ends it), the local platform in it, and the app
 * deployed there.
 */
export const acquireLocalStage = Effect.fn('acquireLocalStage')(function* (opts: StartLocalStageOptions) {
  const conn = yield* acquireEmulator({ port: 0, idleTimeoutSeconds: 6 * 3600, onLog: opts.onEmulatorLog });
  const services = yield* Layer.build(
    Layer.mergeAll(StageEngine.layerEmulator(conn), Logger.layer(opts.log ? [engineLogger(opts.log)] : [])),
  );
  return yield* Effect.gen(function* () {
    const engine = yield* StageEngine;
    const platform = yield* engine.ensureLocalPlatform({ port: opts.port, jwksBaseUrl: conn.endpoint });
    const deploymentId = newDeploymentId();
    const worker = opts.manifest.worker
      ? yield* uploadWorker(platform, opts.root, opts.manifest, opts.stage, deploymentId)
      : undefined;
    const deployed = yield* engine.deployStage({
      manifest: opts.manifest,
      stage: opts.stage,
      deploymentId,
      platform,
      artifacts: worker ? { worker } : {},
      webMode: 'external',
      logRetentionDays: 1,
    });
    const result =
      deployed.bindings.flags && opts.flags
        ? {
            ...deployed,
            bindings: { ...deployed.bindings, flags: { ...deployed.bindings.flags, local: opts.flags } },
          }
        : deployed;
    yield* seedSecrets(result.bindings, opts.root);
    const realtime = yield* setUpRealtime(platform, opts.manifest, result.bindings);
    const stage: LocalStage = {
      conn,
      platform,
      result,
      bindings: result.bindings,
      deploymentId,
      stage: opts.stage,
      ...(realtime ? { realtime } : {}),
      ...(result.bindings.storage?.public?.length
        ? { publicFiles: emulatorFiles(services, result.bindings.storage.bucket) }
        : {}),
      services,
    };
    return stage;
  }).pipe(Effect.provide(services));
});

/**
 * `acquireLocalStage` outside a scope (`plat test`, the integration tests):
 * `stop` ends it. A failed start leaves nothing running.
 */
export async function startLocalStage(
  opts: StartLocalStageOptions,
): Promise<LocalStage & { stop(): Promise<void> }> {
  const scope = Scope.makeUnsafe();
  const exit = await Effect.runPromiseExit(
    acquireLocalStage(opts).pipe(Scope.provide(scope), Effect.provide(NodeServices.layer)),
  );
  if (Exit.isFailure(exit)) {
    await Effect.runPromise(Scope.close(scope, exit));
    throw Cause.squash(exit.cause);
  }
  return { ...exit.value, stop: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

/** Runs `effect` on `stage`'s emulator, for callers outside Effect (HTTP handlers). */
export const runOn = <A, E>(
  stage: Pick<LocalStage, 'services'>,
  effect: Effect.Effect<A, E, Aws | StageEngine>,
) => Effect.runPromiseWith(stage.services)(effect);

/**
 * The realtime the local router serves: the emulator's Event API (with its
 * subscribe key) as the edge would read it from the route store, and the
 * stage's namespace from its bindings.
 */
const setUpRealtime = Effect.fnUntraced(function* (
  platform: PlatformRuntimeConfig,
  manifest: ResolvedManifest,
  bindings: Bindings,
) {
  if (!manifest.realtime) return undefined;
  const entry = yield* StageEngine.use((engine) => engine.ensureRealtimePlatform(platform));
  if (!entry || !bindings.realtime) {
    return yield* new CliError('the AWS Emulator has no Event API for realtime', {
      hint: 'upgrade @ericminassian/plat and the AWS Emulator',
    });
  }
  return localRealtime(entry, {
    namespace: bindings.realtime.namespace,
    subscribe: bindings.realtime.subscribe,
  });
});

/** Public stores' files from the emulator's S3, as the edge reads them from the storage bucket. */
function emulatorFiles(services: Context.Context<Aws | StageEngine>, bucket: string): PublicFiles {
  return (key, { range, ifNoneMatch }) =>
    runOn(
      { services },
      send(
        's3',
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ...(range ? { Range: range } : {}),
          ...(ifNoneMatch ? { IfNoneMatch: ifNoneMatch } : {}),
        }),
      ).pipe(
        Effect.map((out): StoredFile => {
          const file: StoredFile = {
            status: out.ContentRange ? 206 : 200,
            headers: {
              ...(out.ContentType ? { contentType: out.ContentType } : {}),
              ...(out.CacheControl ? { cacheControl: out.CacheControl } : {}),
              ...(out.ContentLength !== undefined ? { contentLength: out.ContentLength } : {}),
              ...(out.ContentRange ? { contentRange: out.ContentRange } : {}),
              ...(out.ETag ? { etag: out.ETag } : {}),
              ...(out.LastModified ? { lastModified: out.LastModified } : {}),
            },
          };
          return out.Body instanceof Readable ? { ...file, body: out.Body } : file;
        }),
        Effect.catchIf(
          (e: AwsError) => e.status === 304,
          () => Effect.succeed<StoredFile>({ status: 304, headers: {} }),
        ),
        Effect.catchReason('AwsError', 'NotFound', () => Effect.undefined),
      ),
    );
}

/** The worker bundled and uploaded to the emulator's artifacts bucket, as `plat build` and CI would. */
export const uploadWorker = Effect.fnUntraced(function* (
  platform: PlatformRuntimeConfig,
  root: string,
  manifest: ResolvedManifest,
  stage: string,
  deploymentId: string,
) {
  const dir = yield* Effect.tryPromise({
    try: () => bundleWorker(root, manifest, join(root, '.plat', stage, 'worker'), { minify: false }),
    catch: (cause) =>
      new CliError(`could not bundle the worker: ${cause instanceof Error ? cause.message : String(cause)}`),
  });
  const zip = zipBundle(dir);
  return yield* StageEngine.use((engine) =>
    engine.putArtifact(platform, names.artifactKey(manifest.name, stage, deploymentId, 'worker.zip'), zip),
  );
});

/** Environment for the local web server, worker tests and `plat test`. */
export function localEnv(
  stage: Pick<LocalStage, 'conn' | 'bindings'>,
  manifest: ResolvedManifest,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  return {
    ...emulatorChildEnv(stage.conn),
    ...manifest.env,
    PLATFORM_BINDINGS: encodeBindings(stage.bindings),
    PLATFORM_LOCAL: '1',
    ...extra,
  };
}

/**
 * `.env.local` (KEY=VALUE, not committed) → SecureString parameters, so
 * `secrets.get()` works locally exactly as deployed. Only names declared in
 * plat.config.ts are loaded.
 */
const seedSecrets = Effect.fnUntraced(function* (bindings: Bindings, root: string) {
  const values = readDotEnv(join(root, '.env.local'));
  const declared = new Set(bindings.secrets.names);
  for (const [name, value] of Object.entries(values).filter(([k]) => declared.has(k))) {
    yield* send(
      'ssm',
      new PutParameterCommand({
        Name: `${bindings.secrets.path}${name}`,
        Value: value,
        Type: 'SecureString',
        Overwrite: true,
      }),
    ).pipe(
      Effect.mapError(
        (e) => new CliError(`could not load .env.local secrets into the emulator: ${e.message}`),
      ),
    );
  }
});

export function readDotEnv(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m) continue;
    let v = m[2]!;
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]!] = v;
  }
  return out;
}
