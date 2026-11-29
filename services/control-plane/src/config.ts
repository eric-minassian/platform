/**
 * What the control plane is configured with: `platform.config.ts` (bundled at
 * build time), and the values the foundation keeps in SSM (shared resources,
 * the session key, the GitHub App).
 *
 * The shared resources and the session key are what nearly every request
 * needs, so they're one SSM read, started as the server starts, so a cold
 * start's first request finds it done or under way. Values are kept five
 * minutes, then read again in the background while the kept ones serve: a
 * request only waits for the first read, and a failed read is tried again by
 * the next use.
 */
import { GetParametersByPathCommand, GetParametersCommand } from '@aws-sdk/client-ssm';
import {
  ANALYTICS_RETENTION_DAYS,
  type PlatformConfig,
  type PlatformRuntimeConfig,
  platformNames,
} from '@ericminassian/platform-core';
import { Clock, Config, Context, Deferred, Effect, Exit, Layer, Option, Redacted, type Scope } from 'effect';
import platformConfig from '../../../platform.config.ts';
import { Aws, tryAws } from './aws.ts';

/** GitHub App used for console sign-in and (optionally) error issues. */
export interface GithubAppSettings {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly appId?: string | undefined;
  readonly privateKey?: string | undefined;
}

export class Settings extends Context.Service<
  Settings,
  {
    /** `platform.config.ts`: members, limits, reserved names. */
    readonly platform: PlatformConfig;
    /** Public origin of the console (`https://platform.ericminassian.com`). */
    readonly consoleUrl: string;
    /** Shared resources the foundation created (buckets, tables, KVS, distribution, user pool). */
    readonly runtime: Effect.Effect<PlatformRuntimeConfig>;
    /** HS256 key for platform tokens and console sessions. */
    readonly sessionKey: Effect.Effect<Uint8Array>;
    /** None until the GitHub App is configured (see docs/SETUP.md). */
    readonly githubApp: Effect.Effect<Option.Option<GithubAppSettings>>;
  }
>()('@ericminassian/platform-control-plane/Settings') {
  /**
   * `PLATFORM_RUNTIME_CONFIG` (JSON) and `PLATFORM_SESSION_KEY` override SSM,
   * and `PLATFORM_CONSOLE_URL` the console origin, for local work.
   */
  static readonly layer: Layer.Layer<Settings, never, Aws> = Layer.effect(
    Settings,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const env = yield* Config.all({
        consoleUrl: Config.String('PLATFORM_CONSOLE_URL').pipe(
          Config.withDefault(`https://${platformConfig.consoleHost}`),
        ),
        runtimeConfig: Config.option(Config.String('PLATFORM_RUNTIME_CONFIG')),
        sessionKey: Config.option(Config.Redacted('PLATFORM_SESSION_KEY')),
      }).pipe(Effect.orDie);

      const runtimeName = platformNames.runtimeConfigParameter;
      const sessionKeyName = platformNames.sessionKeyParameter;
      const fromSsm = [
        ...(Option.isNone(env.runtimeConfig) ? [runtimeName] : []),
        ...(Option.isNone(env.sessionKey) ? [sessionKeyName] : []),
      ];

      /** Both values in one read; dies when one is missing or empty, as the foundation always writes them. */
      const loadCore = Effect.gen(function* () {
        const values = new Map<string, string>();
        if (fromSsm.length) {
          const res = yield* tryAws((abortSignal) =>
            aws
              .ssm()
              .send(new GetParametersCommand({ Names: fromSsm, WithDecryption: true }), { abortSignal }),
          ).pipe(Effect.orDie);
          for (const p of res.Parameters ?? []) if (p.Name && p.Value) values.set(p.Name, p.Value);
        }
        const value = (name: string, given: Option.Option<string>) =>
          Option.match(given, {
            onSome: Effect.succeed,
            onNone: () => {
              const v = values.get(name);
              return v ? Effect.succeed(v) : Effect.die(new Error(`${name} is missing or empty`));
            },
          });
        // Written by the foundation deploy (and `plat dev`), which share the
        // `PlatformRuntimeConfig` type with this code.
        const runtime = JSON.parse(yield* value(runtimeName, env.runtimeConfig)) as PlatformRuntimeConfig;
        const key = yield* value(sessionKeyName, Option.map(env.sessionKey, Redacted.value));
        if (key.length < 32) return yield* Effect.die(new Error('the session key is shorter than 32 chars'));
        return { runtime, sessionKey: new TextEncoder().encode(key) };
      });

      const githubApp = Effect.gen(function* () {
        const prefix = platformNames.githubAppParameterPrefix;
        const values: Record<string, string> = {};
        let NextToken: string | undefined;
        do {
          const res = yield* tryAws(() =>
            aws.ssm().send(new GetParametersByPathCommand({ Path: prefix, WithDecryption: true, NextToken })),
          );
          for (const p of res.Parameters ?? []) {
            if (p.Name && p.Value) values[p.Name.slice(prefix.length)] = p.Value;
          }
          NextToken = res.NextToken;
        } while (NextToken);
        if (!values.client_id || !values.client_secret) return Option.none<GithubAppSettings>();
        return Option.some<GithubAppSettings>({
          clientId: values.client_id,
          clientSecret: values.client_secret,
          appId: values.app_id,
          privateKey: values.private_key,
        });
      }).pipe(Effect.orDie);

      const scope = yield* Effect.scope;
      const core = keptFresh(loadCore, KEEP_MS, scope);
      // Under way while the rest of the server starts and its first request arrives.
      yield* core.warm;
      const github = keptFresh(githubApp, KEEP_MS, scope);

      return Settings.of({
        platform: platformConfig,
        consoleUrl: env.consoleUrl,
        runtime: Effect.map(core.get, (c) => c.runtime),
        sessionKey: Effect.map(core.get, (c) => c.sessionKey),
        githubApp: github.get,
      });
    }),
  );
}

const KEEP_MS = 5 * 60_000;

/**
 * `load`'s value, read on first use (or `warm`) and kept: past `keepMs` it is
 * read again in the background while the kept value still answers. Reads
 * run in `scope`, not in the request that started them. One read at a time;
 * a failed first read fails the uses waiting on it and is tried again by the
 * next, and a failed refresh keeps the value for the next use to try again.
 */
export function keptFresh<A>(
  load: Effect.Effect<A>,
  keepMs: number,
  scope: Scope.Scope,
): { readonly get: Effect.Effect<A>; readonly warm: Effect.Effect<void> } {
  let kept: { readonly value: A; readonly at: number } | undefined;
  let reading: Deferred.Deferred<A> | undefined;
  // Synchronous from the check to the fork, so two uses never start two reads.
  const read = Effect.suspend(() => {
    if (reading) return Effect.succeed(reading);
    const done = Deferred.makeUnsafe<A>();
    reading = done;
    const run = Effect.exit(load).pipe(
      Effect.flatMap((exit) =>
        Effect.map(Clock.currentTimeMillis, (at) => {
          if (Exit.isSuccess(exit)) kept = { value: exit.value, at };
          reading = undefined;
          Deferred.doneUnsafe(done, exit);
        }),
      ),
    );
    return Effect.as(Effect.forkIn(run, scope), done);
  });
  const get = Effect.gen(function* () {
    if (!kept) return yield* Deferred.await(yield* read);
    if ((yield* Clock.currentTimeMillis) - kept.at > keepMs) yield* read;
    return kept.value;
  });
  return { get, warm: Effect.asVoid(read) };
}

/** CloudWatch log retention for a stage's log groups. */
export function logRetentionDays(platform: PlatformConfig, stage: string): number {
  return stage === 'prod'
    ? platform.telemetry.logRetentionDays.prod
    : platform.telemetry.logRetentionDays.other;
}

/** CloudWatch log retention for a stage's browser log group (analytics' raw lines). */
export function analyticsRetentionDays(platform: PlatformConfig, stage: string): number {
  const days = platform.telemetry.analyticsRetentionDays ?? ANALYTICS_RETENTION_DAYS;
  return stage === 'prod' ? days.prod : days.other;
}
