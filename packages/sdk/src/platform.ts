import { type Config, Layer } from 'effect';
import { Analytics, Flags } from './analytics.ts';
import type { Authentication } from './api.ts';
import { Db } from './db.ts';
import { AuthenticationLayer } from './http.ts';
import { type MemoryOptions, layerMemory as memory, type PlatformMemory } from './memory.ts';
import { RateLimits } from './rate-limit.ts';
import { AuthSessions } from './runtime/auth/index.ts';
import { Bindings, PlatformEnv } from './runtime/bindings.ts';
import { AwsClients } from './runtime/clients.ts';
import { JobDelivery } from './runtime/jobs.ts';
import {
  AppInfo,
  Auth,
  Email,
  Events,
  Jobs,
  Metrics,
  Queues,
  Realtime,
  Secrets,
  Storage,
} from './services.ts';

export {
  type FlagExposure,
  type InvokedJob,
  type MemoryOptions,
  type MemoryUser,
  PlatformMemory as Memory,
  type PublishedEvent,
  type RealtimePublish,
  type RecordedMetric,
  type SentEmail,
  type SentMessage,
  type TrackedEvent,
} from './memory.ts';

/** Every platform service an app can use. */
export type Services =
  | Analytics
  | AppInfo
  | Auth
  | Authentication
  | Db
  | Email
  | Events
  | Flags
  | Jobs
  | Metrics
  | Queues
  | RateLimits
  | Realtime
  | Secrets
  | Storage;

/**
 * What the stage's services stand on: its bindings and environment (read
 * once, failing with a `ConfigError` when they're missing or broken), its AWS
 * clients, its sessions and where its jobs go. The server wrapper and the
 * worker build the same layers, and share one instance of each through the
 * SDK's memo map.
 */
export const infrastructure: Layer.Layer<
  Bindings | PlatformEnv | AwsClients | AuthSessions | JobDelivery,
  Config.ConfigError
> = Layer.mergeAll(AuthSessions.layer, JobDelivery.layer).pipe(
  Layer.provideMerge(AwsClients.layer),
  Layer.provideMerge(Layer.mergeAll(Bindings.layer, PlatformEnv.layer)),
);

/**
 * The stage's real resources, through its bindings. Provide it once, at the
 * entry point; it fails with a `ConfigError` when it's built (the first
 * request, or the worker's first job) if the stage's bindings are missing or
 * broken, rather than on a resource's first use.
 */
export const layer: Layer.Layer<Services, Config.ConfigError> = Layer.mergeAll(
  Analytics.layer,
  AppInfo.layer,
  Db.layer,
  Email.layer,
  Events.layer,
  Flags.layer,
  Jobs.layer,
  Metrics.layer,
  Queues.layer,
  RateLimits.layer,
  Realtime.layer,
  Secrets.layer,
  Storage.layer,
).pipe(
  Layer.provideMerge(AuthenticationLayer.pipe(Layer.provideMerge(Auth.layer))),
  Layer.provide(infrastructure),
);

/**
 * Every service in memory, for unit tests: no emulator, no AWS. `Memory`
 * exposes what was sent (queue messages and email), published (events and
 * realtime), invoked, counted and tracked, and the flags read.
 */
export const layerMemory = (
  options?: MemoryOptions,
): Layer.Layer<Services | PlatformMemory | AuthSessions | JobDelivery> =>
  AuthenticationLayer.pipe(Layer.provideMerge(memory(options)));
