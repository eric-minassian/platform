import { Layer } from 'effect';
import { Analytics, Flags } from './analytics.ts';
import type { Authentication } from './api.ts';
import { Db } from './db.ts';
import { AuthenticationLayer } from './http.ts';
import { type MemoryOptions, layerMemory as memory, type PlatformMemory } from './memory.ts';
import { RateLimits } from './rate-limit.ts';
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

/** The stage's real resources, through its bindings. Provide it once, at the entry point. */
export const layer: Layer.Layer<Services> = Layer.mergeAll(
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
).pipe(Layer.provideMerge(AuthenticationLayer.pipe(Layer.provideMerge(Auth.layer))));

/**
 * Every service in memory, for unit tests: no emulator, no AWS. `Memory`
 * exposes what was sent (queue messages and email), published (events and
 * realtime), invoked, counted and tracked, and the flags read.
 */
export const layerMemory = (options?: MemoryOptions): Layer.Layer<Services | PlatformMemory> =>
  AuthenticationLayer.pipe(Layer.provideMerge(memory(options)));
