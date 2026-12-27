/**
 * What changed on an app and who changed it. Every endpoint that changes something records one event
 * (the telemetry table's `ac#` rows, kept `ACTIVITY_DAYS`); deployments are read from their own
 * records, so an app's activity starts with its first deploy.
 */
import { Schema } from 'effect';

export const ACTIVITY_DAYS = 400;

/** Every kind of change, by the group the console filters it under. */
export const ACTIVITY_GROUPS = {
  deploys: ['deploy', 'rollback', 'stage.destroy'],
  flags: ['flag.update', 'flag.remove', 'experiment.start', 'experiment.stop'],
  data: ['data.insert', 'data.update', 'data.delete'],
  files: ['storage.put', 'storage.delete'],
  jobs: ['job.send', 'job.invoke', 'cron.run', 'dead.redrive', 'dead.discard'],
  alerts: ['alert.create', 'alert.update', 'alert.remove', 'issue.mute', 'issue.resolve', 'issue.reopen'],
  secrets: ['secret.set', 'secret.remove'],
  access: ['access.update', 'access.rotate', 'access.token'],
  settings: [
    'app.create',
    'app.update',
    'email.pause',
    'email.resume',
    'email.suppress',
    'email.unsuppress',
    'realtime.publish',
  ],
} as const;
export type ActivityGroup = keyof typeof ACTIVITY_GROUPS;
export const ActivityGroup = Schema.Literals(
  Object.keys(ACTIVITY_GROUPS) as [ActivityGroup, ...ActivityGroup[]],
);

const kinds = Object.values(ACTIVITY_GROUPS).flat();
export type ActivityKind = (typeof kinds)[number];
export const ActivityKind = Schema.Literals(kinds as [ActivityKind, ...ActivityKind[]]);

/**
 * One field a change touched: `prefs.digest` from `daily` to `off`. Absent sides: it wasn't there, or it's
 * gone.
 */
export const ActivityChange = Schema.Struct({
  path: Schema.String,
  before: Schema.optional(Schema.Unknown),
  after: Schema.optional(Schema.Unknown),
});
export type ActivityChange = typeof ActivityChange.Type;

/** Changes larger than this (as JSON) keep their paths but not their values, and can't be reverted. */
export const ACTIVITY_CHANGES_MAX_CHARS = 8_000;

export const ActivityEvent = Schema.Struct({
  id: Schema.String,
  /** ISO 8601. */
  ts: Schema.String,
  app: Schema.String,
  /** Absent for a change to the app itself. */
  stage: Schema.optional(Schema.String),
  /** A GitHub username, `ci:<repo>`, or `platform`. */
  actor: Schema.String,
  kind: ActivityKind,
  /** What it changed: a flag, a secret, `items/itm_1`, `covers/items/a.webp`, a queue, a rule's name. */
  target: Schema.optional(Schema.String),
  /** How many, when more than one (files, documents, dead letters). */
  count: Schema.optional(Schema.Finite),
  changes: Schema.optional(Schema.Array(ActivityChange)),
  /** A deployment's message, a deleted file's size: what `target` and `changes` don't say. */
  note: Schema.optional(Schema.String),
  /** The deployment a deploy or rollback made live, its commit and how it ended. */
  deployment: Schema.optional(Schema.String),
  commit: Schema.optional(Schema.String),
  failed: Schema.optional(Schema.Boolean),
  /** The run a send, invoke or cron run started. */
  trace: Schema.optional(Schema.String),
  /** When a token it made stops working (an access token). */
  expiresAt: Schema.optional(Schema.String),
  /** Whether it can still be put back as it was, or already has been. */
  revert: Schema.optional(Schema.Literals(['available', 'reverted'])),
  revertOf: Schema.optional(Schema.String),
});
export type ActivityEvent = typeof ActivityEvent.Type;

export const ActivityResponse = Schema.Struct({
  /** Newest first. */
  events: Schema.Array(ActivityEvent),
  cursor: Schema.optional(Schema.String),
});
export type ActivityResponse = typeof ActivityResponse.Type;
