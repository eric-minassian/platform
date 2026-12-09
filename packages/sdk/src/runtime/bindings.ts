import {
  BINDINGS_ENV,
  BindingsFromJson,
  type Bindings as StageBindings,
  DEV_STORAGE_RELAY_ENV,
  LOCAL_MAIL_URL_ENV,
} from '@ericminassian/platform-core';
import { Config, Context, Layer } from 'effect';

/**
 * The stage's bindings (`PLATFORM_BINDINGS`, written by the engine): where
 * its resources are. Decoded once, when the layer is built, so a stage with
 * missing or broken bindings fails at startup with a `ConfigError` instead
 * of on its first use of a resource.
 */
export class Bindings extends Context.Service<Bindings, StageBindings>()('@ericminassian/platform/Bindings') {
  static readonly layer: Layer.Layer<Bindings, Config.ConfigError> = Layer.effect(
    Bindings,
    Config.schema(BindingsFromJson, BINDINGS_ENV),
  );
}

/** Where `plat dev` / `plat test` run jobs: the CLI's local worker. */
export const LOCAL_WORKER_URL_ENV = 'PLATFORM_LOCAL_WORKER_URL';

/**
 * The rest of the process environment the SDK reads, once, when the layer is
 * built. Everything here is set by `plat dev` / `plat test` or Lambda;
 * deployed functions leave most of it unset.
 */
export class PlatformEnv extends Context.Service<
  PlatformEnv,
  {
    /** `AWS_ENDPOINT_URL`: the AWS Emulator under `plat dev` / `plat test`, where every client points. */
    readonly endpoint: string | undefined;
    /** `AWS_REGION`, for code that has no bindings to say. */
    readonly region: string;
    /** `PLATFORM_LOCAL`: under `plat dev` / `plat test`. */
    readonly local: boolean;
    /** `PLATFORM_LOG_PRETTY`: telemetry printed for people (`plat dev`), every span written. */
    readonly pretty: boolean;
    /** Where `plat dev` / `plat test` run jobs: the CLI's local worker. */
    readonly localWorkerUrl: string | undefined;
    /** The CLI's local inbox, which takes mail under `plat dev` / `plat test`. */
    readonly localMailUrl: string | undefined;
    /** `plat dev`'s router relays presigned storage requests to the emulator. */
    readonly storageRelay: boolean;
  }
>()('@ericminassian/platform/PlatformEnv') {
  static readonly layer: Layer.Layer<PlatformEnv, Config.ConfigError> = Layer.effect(
    PlatformEnv,
    Config.all({
      endpoint: Config.String('AWS_ENDPOINT_URL').pipe(Config.withDefault(undefined)),
      region: Config.String('AWS_REGION').pipe(
        Config.orElse(() => Config.String('AWS_DEFAULT_REGION')),
        Config.withDefault('us-east-1'),
      ),
      local: Config.Boolean('PLATFORM_LOCAL').pipe(Config.withDefault(false)),
      pretty: Config.Boolean('PLATFORM_LOG_PRETTY').pipe(Config.withDefault(false)),
      localWorkerUrl: Config.String(LOCAL_WORKER_URL_ENV).pipe(Config.withDefault(undefined)),
      localMailUrl: Config.String(LOCAL_MAIL_URL_ENV).pipe(Config.withDefault(undefined)),
      storageRelay: Config.String(DEV_STORAGE_RELAY_ENV).pipe(
        Config.map((v) => v !== ''),
        Config.withDefault(false),
      ),
    }),
  );

  /** What a process with none of it set reads: deployed, not under `plat dev`. */
  static readonly deployed: PlatformEnv['Service'] = {
    endpoint: undefined,
    region: 'us-east-1',
    local: false,
    pretty: false,
    localWorkerUrl: undefined,
    localMailUrl: undefined,
    storageRelay: false,
  };

  static readonly layerTest = (env: Partial<PlatformEnv['Service']> = {}): Layer.Layer<PlatformEnv> =>
    Layer.succeed(PlatformEnv, { ...PlatformEnv.deployed, ...env });
}
