/**
 * The platform in memory, for unit tests: every service's `layerMemory`,
 * built together so they share one `PlatformMemory`.
 */
import { Layer } from 'effect';
import { Analytics, Flags } from './analytics.ts';
import { Db } from './db.ts';
import { RateLimits } from './rate-limit.ts';
import type { AuthSessions } from './runtime/auth/index.ts';
import { JobDelivery } from './runtime/jobs.ts';
import { PlatformMemory } from './runtime/memory-log.ts';
import type { MemoryEmailOptions, MemoryUser } from './runtime/memory.ts';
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
  PlatformMemory,
  type PublishedEvent,
  type RealtimePublish,
  type RecordedMetric,
  type SentEmail,
  type SentMessage,
  type TrackedEvent,
} from './runtime/memory-log.ts';
export type { MemoryUser } from './runtime/memory.ts';

export interface MemoryOptions {
  /**
   * Users `Auth` recognizes. A request is signed in as the user whose `id` it
   * sends as a bearer token (`Authorization: Bearer <id>`). The account
   * routes (`/__platform/auth/account…`) answer for them through the server
   * wrapper (`PlatformTest.client`): the authenticator app takes the codes
   * `totpCode(secret)` gives (from the testing module), and turning it on or
   * off changes the user's `mfa` at once, as the deployed routes do.
   */
  readonly users?: ReadonlyArray<MemoryUser>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly app?: Partial<AppInfo['Service']>;
  /**
   * The app's `realtime.channels` patterns. With them, `Realtime` rejects
   * undeclared channels like the deployed app does; without them it only
   * checks that channel names are well formed.
   */
  readonly realtime?: { readonly channels: ReadonlyArray<string> };
  /**
   * How `Email` behaves: `dailyLimit` caps recipients per UTC day (by the
   * effect `Clock`; unlimited by default), and `paused` refuses every send,
   * as SES does for a paused stage. Both fail with `EmailNotSent`.
   */
  readonly email?: MemoryEmailOptions;
  /**
   * What `Flags.get` reads, by flag: `true`/`false`, or a variant. Reading a
   * flag not given here is a defect naming it.
   */
  readonly flags?: Readonly<Record<string, boolean | string>>;
}

/**
 * Every platform service in memory, plus `PlatformMemory`: each service's own
 * `layerMemory`, sharing one log and one `AppInfo`. Each build starts empty,
 * even inside another's.
 */
export const layerMemory = (
  options: MemoryOptions = {},
): Layer.Layer<
  | Analytics
  | AppInfo
  | Auth
  | AuthSessions
  | Db
  | JobDelivery
  | Email
  | Events
  | Flags
  | Jobs
  | Metrics
  | Queues
  | RateLimits
  | Realtime
  | Secrets
  | Storage
  | PlatformMemory
> => {
  const app = AppInfo.layerMemory(options.app);
  const users = options.users ?? [];
  return Layer.fresh(
    Layer.mergeAll(
      app,
      Auth.layerMemory({ users }),
      Analytics.layerMemory({ users }),
      Flags.layerMemory({ users, ...(options.flags && { flags: options.flags }) }),
      Db.layerMemory(),
      Email.layerMemory(options.email).pipe(Layer.provide(app)),
      Events.layerMemory,
      Jobs.layerMemory,
      JobDelivery.layerMemory,
      Metrics.layerMemory,
      Queues.layerMemory,
      RateLimits.layerMemory(),
      Realtime.layerMemory(options.realtime),
      Secrets.layerMemory(options.secrets ? { secrets: options.secrets } : {}),
      Storage.layerMemory.pipe(Layer.provide(app)),
      PlatformMemory.layer,
    ),
  );
};
