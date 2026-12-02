import type { PlatformRuntimeConfig, RealtimeEdgeEntry, RouteRecord } from '@ericminassian/platform-core';
/**
 * The engine as the control plane's jobs and the API call it, and how its
 * failures read.
 */
import type {
  DeployStageInput,
  DeployStageResult,
  DestroyStageInput,
  EngineError,
  EngineLogEntry,
  ExpireStorageInput,
  RollbackStageInput,
  SetStageAccessInput,
  StageEngineService,
} from '@ericminassian/platform-engine';
import { Context, Effect, Layer, Logger, Option, Schema } from 'effect';

/** A deployment step that can't go on; `message` lands in the deployment's record. */
export class DeployFailed extends Schema.TaggedError<DeployFailed, { readonly brand: unique symbol }>()(
  'DeployFailed',
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

/**
 * The engine module, imported on first use: it and the AWS clients it brings are ~2.4 MB, which
 * the console's server (this file is in its imports, through the realtime job) would otherwise
 * load on every cold start, and only the worker's jobs run it.
 */
const loadEngine = Effect.promise(() => import('@ericminassian/platform-engine'));

/**
 * The engine on AWS in `region`. Its progress lines go to `log` (a deployment's events, which log
 * them in turn) and nowhere else; without `log` they're dropped, as the calls that pass none
 * (rollbacks, access, storage expiry) always have.
 */
const engineLayer = (region: string, log: ((entry: EngineLogEntry) => void) | undefined) =>
  Layer.unwrap(
    Effect.map(loadEngine, ({ StageEngine, engineLogger }) =>
      Layer.mergeAll(StageEngine.layerAws({ region }), Logger.layer(log ? [engineLogger(log)] : [])),
    ),
  );

/**
 * Runs `use` on the engine in `region`, in the caller's fiber: interrupting it (a deployment that
 * gives way, a job that times out) stops the engine and aborts its AWS calls in flight. What the
 * engine refuses or AWS fails becomes `DeployFailed`, with the engine's message; a bug stays a
 * defect.
 */
const withEngine = <A>(
  region: string,
  use: (engine: StageEngineService) => Effect.Effect<A, EngineError>,
  log?: (entry: EngineLogEntry) => void,
): Effect.Effect<A, DeployFailed> =>
  Effect.flatMap(loadEngine, ({ StageEngine }) => StageEngine.use(use)).pipe(
    Effect.provide(engineLayer(region, log)),
    Effect.mapError((cause) => new DeployFailed({ message: cause.message, cause })),
  );

/** The engine (shared with the CLI and the foundation). */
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
      deploy: (input, log) => withEngine(input.platform.region, (engine) => engine.deployStage(input), log),
      rollback: (input) => withEngine(input.platform.region, (engine) => engine.rollbackStage(input)),
      destroy: (input, log) => withEngine(input.platform.region, (engine) => engine.destroyStage(input), log),
      ensureRealtime: (platform, log) =>
        withEngine(platform.region, (engine) => engine.ensureRealtimePlatform(platform), log).pipe(
          Effect.map(Option.fromUndefinedOr),
        ),
      expireStorage: (input) => withEngine(input.platform.region, (engine) => engine.expireStorage(input)),
      setStageAccess: (input) => withEngine(input.platform.region, (engine) => engine.setStageAccess(input)),
    }),
  );
}
