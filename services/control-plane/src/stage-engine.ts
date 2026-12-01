import type { PlatformRuntimeConfig, RealtimeEdgeEntry, RouteRecord } from '@ericminassian/platform-core';
/**
 * The engine (promise-based, shared with the CLI and the foundation) as the
 * control plane's jobs and the API call it, and how its failures read.
 */
import type {
  createEngine,
  DeployStageInput,
  DeployStageResult,
  DestroyStageInput,
  EngineLogEntry,
  ExpireStorageInput,
  RollbackStageInput,
  SetStageAccessInput,
} from '@ericminassian/platform-engine';
import { Context, Effect, Layer, Option, Schema } from 'effect';

/** A deployment step that can't go on; `message` lands in the deployment's record. */
export class DeployFailed extends Schema.TaggedError<DeployFailed, { readonly brand: unique symbol }>()(
  'DeployFailed',
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const engineFailed = (cause: unknown) =>
  new DeployFailed({ message: cause instanceof Error ? cause.message : String(cause), cause });

/**
 * Runs `use` on an engine for `region`. The engine is imported on first use: it and the AWS
 * clients it brings are ~2.4 MB, which the console's server (this file is in its imports, through
 * the realtime job) would otherwise load on every cold start, and only the worker's jobs run it.
 */
const withEngine = <A>(
  options: Parameters<typeof createEngine>[0],
  use: (engine: ReturnType<typeof createEngine>) => Promise<A>,
): Effect.Effect<A, DeployFailed> =>
  Effect.tryPromise({
    try: async () => use((await import('@ericminassian/platform-engine')).createEngine(options)),
    catch: engineFailed,
  });

/** The engine (promise-based, shared with the CLI and the foundation). */
export class StageEngine extends Context.Service<
  StageEngine,
  {
    deploy(
      input: DeployStageInput,
      log: (entry: EngineLogEntry) => void,
    ): Effect.Effect<DeployStageResult, DeployFailed>;
    /** Points the stage at an earlier deployment; answers the route it now has. */
    rollback(input: RollbackStageInput): Effect.Effect<RouteRecord, DeployFailed>;
    destroy(
      input: DestroyStageInput,
      log: (entry: EngineLogEntry) => void,
    ): Effect.Effect<void, DeployFailed>;
    /**
     * Makes sure realtime's public API key exists and lasts another year, and
     * that the router's realtime entry is current. None without an Event API.
     */
    ensureRealtime(
      platform: PlatformRuntimeConfig,
      log: (entry: EngineLogEntry) => void,
    ): Effect.Effect<Option.Option<RealtimeEdgeEntry>, DeployFailed>;
    /** Deletes files their store's `expireAfterDays` no longer keeps; answers how many, by store. */
    expireStorage(input: ExpireStorageInput): Effect.Effect<Record<string, number>, DeployFailed>;
    /** Puts an access key on the stage's live route, or takes it off; answers the route as it is now. */
    setStageAccess(input: SetStageAccessInput): Effect.Effect<RouteRecord | undefined, DeployFailed>;
  }
>()('@ericminassian/platform-control-plane/StageEngine') {
  static readonly layer: Layer.Layer<StageEngine> = Layer.sync(StageEngine, () =>
    StageEngine.of({
      deploy: (input, log) =>
        withEngine({ region: input.platform.region, log }, (engine) => engine.deployStage(input)),
      rollback: (input) =>
        withEngine({ region: input.platform.region }, (engine) => engine.rollbackStage(input)),
      destroy: (input, log) =>
        withEngine({ region: input.platform.region, log }, (engine) => engine.destroyStage(input)),
      ensureRealtime: (platform, log) =>
        withEngine({ region: platform.region, log }, (engine) =>
          engine.ensureRealtimePlatform(platform),
        ).pipe(Effect.map(Option.fromUndefinedOr)),
      expireStorage: (input) =>
        withEngine({ region: input.platform.region }, (engine) => engine.expireStorage(input)),
      setStageAccess: (input) =>
        withEngine({ region: input.platform.region }, (engine) => engine.setStageAccess(input)),
    }),
  );
}
