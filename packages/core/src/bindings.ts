/**
 * Bindings: how the engine tells the runtime SDK where an app's resources are.
 * Serialized as JSON into the `PLATFORM_BINDINGS` environment variable of the
 * Web Function and the worker. Event Function env vars are capped at 4 KB in
 * total, so keep this compact (names, not policies).
 *
 * Decoding ignores fields it doesn't know, so an SDK reads bindings written by
 * a newer engine.
 */
import { Schema } from 'effect';

export const BINDINGS_ENV = 'PLATFORM_BINDINGS';

/**
 * Where jobs go and how often they're tried. Handlers are keyed `kind:name`
 * (`handlerKey`); only what differs from the default is listed, since Lambda
 * caps a function's environment at 4 KB.
 */
export const JobBindings = Schema.Struct({
  /** Declared queues. */
  queues: Schema.Array(Schema.String),
  /** Handlers that run in a function of their own, by key: its name. The rest run on `worker`. */
  fns: Schema.Record(Schema.String, Schema.String),
  /** Handlers whose attempts aren't their kind's `DEFAULT_ATTEMPTS`, by key. */
  attempts: Schema.Record(Schema.String, Schema.Finite),
  /** The stage's dead-letter queue's URL (`names.deadLetters`). */
  dead: Schema.String,
  /** The stage's schedule group, where retries and delayed sends are one-shot schedules. */
  group: Schema.String,
  /** The role Scheduler invokes them as: the stage's own. */
  role: Schema.String,
  /**
   * Handlers whose payloads stay out of the log (`logPayload: false`), by key, and `invoke` for every
   * direct job. Absent on stages deployed before there was a say, where none is written.
   */
  unlogged: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type JobBindings = typeof JobBindings.Type;

export const AuthBindings = Schema.Struct({
  /** `cognito` in AWS; `local` under `plat dev` (local sign-in page, emulator Cognito). */
  mode: Schema.Literals(['cognito', 'local']),
  userPoolId: Schema.String,
  clientId: Schema.String,
  /** Token issuer (`https://cognito-idp.<region>.amazonaws.com/<pool>`). */
  issuer: Schema.String,
  /** Where to fetch signing keys; the emulator serves them on its own endpoint. */
  jwksUri: Schema.String,
  /** Hosted login origin, e.g. `https://login.platform.ericminassian.com`. */
  loginUrl: Schema.String,
  required: Schema.Boolean,
  /** `auth.account`: the account routes are on, and sign-ins request `ACCOUNT_SCOPE`. */
  account: Schema.optionalKey(Schema.Boolean),
  /** `auth.native.callbacks` as the stage's client lists them (paths made https URLs on its host). */
  native: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The platform's domain (`ericminassian.com`): an authenticator app's issuer for the shared account. */
  domain: Schema.optionalKey(Schema.String),
});
export type AuthBindings = typeof AuthBindings.Type;

/** The shared storage bucket: a private store is `prefix + <name>/`, a public one `publicPrefix + <name>/`. */
export const StorageBindings = Schema.Struct({
  bucket: Schema.String,
  prefix: Schema.String,
  /** Every store's name. */
  stores: Schema.Array(Schema.String),
  /** The stores the edge serves at `STORAGE_PATH` (absent on stages deployed before there were any). */
  public: Schema.optionalKey(Schema.Array(Schema.String)),
  publicPrefix: Schema.optionalKey(Schema.String),
});
export type StorageBindings = typeof StorageBindings.Type;

export const RealtimeBindings = Schema.Struct({
  /** The stage's channel namespace. */
  namespace: Schema.String,
  /** AppSync's HTTP publish endpoint (`https://<domain>/event`; `http://127.0.0.1:<port>/event` locally). */
  publishUrl: Schema.String,
  subscribe: Schema.Literals(['public', 'signed-in']),
  /** Declared channel patterns (`board`, `boards/*`): the SDK publishes only to these. */
  channels: Schema.Array(Schema.String),
});
export type RealtimeBindings = typeof RealtimeBindings.Type;

export const EmailBindings = Schema.Struct({
  /** `ses` when deployed; `local` under `plat dev` / `plat test`, where the CLI captures mail and nothing is sent. */
  mode: Schema.Literals(['ses', 'local']),
  /** The stage's address, e.g. `todo@mail.platform.ericminassian.com`. */
  from: Schema.String,
  /** Display name (`email.name`). */
  name: Schema.optionalKey(Schema.String),
  /** SES tenant and configuration set (both `names.emailTenant`). */
  tenant: Schema.String,
  /** Recipients per UTC day. */
  dailyLimit: Schema.Finite,
  /** Table holding the stage's usage rows (the platform's telemetry table; `telemetryKeys.email`). */
  usageTable: Schema.String,
  /** `email.keepBodies`: the bucket each message's body is kept in, at `names.emailBodyKey`. */
  bodies: Schema.optionalKey(Schema.String),
});
export type EmailBindings = typeof EmailBindings.Type;

export const AnalyticsBindings = Schema.Struct({
  /** The agent's script path (`agentPath`): server-rendered HTML gets the same tag the deploy puts in static pages. */
  agent: Schema.String,
  /** Share of sessions recorded for replay (absent: none). */
  replay: Schema.optionalKey(Schema.Finite),
  /**
   * The replay recorder's script path, which the agent loads, when the stage
   * records sessions: a CSP names both scripts (`headerNeeds`).
   */
  recorder: Schema.optionalKey(Schema.String),
  /** `e2ee`: replays record no text, since pages show what the vault's keys open. */
  maskText: Schema.optionalKey(Schema.Boolean),
});
export type AnalyticsBindings = typeof AnalyticsBindings.Type;

export const FlagsBindings = Schema.Struct({
  /** Table holding the stage's `FlagsDocument` (the platform's telemetry table; `telemetryKeys.flags`). */
  table: Schema.String,
  /** Under `plat dev`: fixed values (`plat dev --flag name=value`), and no table read. */
  local: Schema.optionalKey(Schema.Record(Schema.String, Schema.Union([Schema.Boolean, Schema.String]))),
});
export type FlagsBindings = typeof FlagsBindings.Type;

export const Bindings = Schema.Struct({
  /** 2 since jobs were pushed (SDK 0.4.0): `queues` gave way to `jobs`. */
  v: Schema.Literal(2),
  app: Schema.String,
  stage: Schema.String,
  /** Public hostname, e.g. `foo.ericminassian.com` or `foo.localhost:3000`. */
  host: Schema.String,
  /** Public origin, e.g. `https://foo.ericminassian.com`. */
  url: Schema.String,
  /** Deployment id currently running. */
  revision: Schema.String,
  region: Schema.String,
  /** Account id, so the SDK can build ARNs from the names below. */
  account: Schema.String,
  /** DynamoDB table backing `db` (present when `db: true`). */
  table: Schema.optionalKey(Schema.String),
  /** Queues, events and crons (present when the stage has a worker). */
  jobs: Schema.optionalKey(JobBindings),
  bus: Schema.optionalKey(Schema.Struct({ name: Schema.String, arn: Schema.String })),
  storage: Schema.optionalKey(StorageBindings),
  secrets: Schema.Struct({
    path: Schema.String,
    sharedPath: Schema.String,
    names: Schema.Array(Schema.String),
  }),
  auth: Schema.optionalKey(AuthBindings),
  realtime: Schema.optionalKey(RealtimeBindings),
  email: Schema.optionalKey(EmailBindings),
  /** Worker function name: direct `invoke` jobs, and every handler not in `jobs.fns`. */
  worker: Schema.optionalKey(Schema.String),
  analytics: Schema.optionalKey(AnalyticsBindings),
  /** Present when the app declares `flags`. */
  flags: Schema.optionalKey(FlagsBindings),
  /** `e2ee`: the vault's origin (`https://vault.<domain>`; `plat dev`'s stand-in locally). */
  e2ee: Schema.optionalKey(Schema.Struct({ vault: Schema.String })),
  /**
   * The stage's secret (32 random bytes, base64url), kept in SSM at
   * `names.stageKeyParameter`. The SDK derives a key per purpose from it, e.g.
   * to seal `db` query cursors. Absent on stages deployed before it existed.
   */
  stageKey: Schema.optionalKey(Schema.String),
});
export type Bindings = typeof Bindings.Type;

/** `PLATFORM_BINDINGS` as the environment holds it: JSON of `Bindings`. */
export const BindingsFromJson = Schema.fromJsonString(Bindings);

export function encodeBindings(b: Bindings): string {
  return JSON.stringify(b);
}

/** Bindings from `PLATFORM_BINDINGS`; throws naming what's missing or wrong. */
export function decodeBindings(raw: string | undefined): Bindings {
  if (!raw) {
    throw new Error(
      `${BINDINGS_ENV} is not set. This code must run on the platform (deployed, or under \`plat dev\` / \`plat test\`).`,
    );
  }
  return Schema.decodeUnknownSync(BindingsFromJson)(raw);
}
