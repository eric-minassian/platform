/**
 * What needs someone's attention on an app, in one list: error groups that are open, alert rules
 * that are firing, jobs in the dead-letter queue, secrets the live deployment declares and nothing
 * sets, and a stage that's down. Each is read from where it lives; only muting is stored here.
 */
import { Schema } from 'effect';
import { ActivityEvent } from './activity.ts';
import { DeadLetterItem, DeploymentRecord, ErrorGroup } from './api.ts';
import { AlertRule } from './explore.ts';
import { Use } from './uses.ts';

export const IssueKind = Schema.Literals(['error', 'alert', 'dead', 'secret', 'down']);
export type IssueKind = typeof IssueKind.Type;

export const IssueStatus = Schema.Literals(['firing', 'open', 'muted', 'resolved']);
export type IssueStatus = typeof IssueStatus.Type;

export const IssueMute = Schema.Struct({
  by: Schema.String,
  at: Schema.String,
  /** Absent: until someone unmutes it. */
  until: Schema.optional(Schema.String),
});
export type IssueMute = typeof IssueMute.Type;

/**
 * What closed an issue: someone resolved the error, the rule or the stage recovered, the dead letters
 * were redriven or discarded, the secret was set.
 */
export const IssueResolution = Schema.Struct({
  at: Schema.String,
  /** Who did it; absent for one that recovered by itself. */
  by: Schema.optional(Schema.String),
  how: Schema.Literals(['resolved', 'recovered', 'redriven', 'discarded', 'set']),
});
export type IssueResolution = typeof IssueResolution.Type;

/** How long an issue that closed is still told of, unless it's an error group, which is while it's kept. */
export const ISSUE_RESOLVED_DAYS = 14;

export const Issue = Schema.Struct({
  /**
   * Unique on its stage: `err:<fingerprint>`, `alert:<rule>`, `dead:<kind>:<job>`, `secret:<NAME>`, `down`.
   */
  id: Schema.String,
  kind: IssueKind,
  stage: Schema.String,
  status: IssueStatus,
  /**
   * The error (`TypeError: …`), the rule's name, the job's, the secret's; the host of a stage that's down.
   */
  title: Schema.String,
  /**
   * What is known of it, in a line: what a rule measured and the call that fails there, the app's own
   * frame an error was thrown in, a dead letter's error, where else a secret is set.
   */
  message: Schema.optional(Schema.String),
  /**
   * Where it happens: a node of the map (`nodeId`), `page:<path>` for an error in the browser, or `route`
   * for a rule over every request.
   */
  where: Schema.optional(Schema.String),
  firstSeen: Schema.optional(Schema.String),
  lastSeen: Schema.optional(Schema.String),
  /** Events, or dead letters; what a firing rule counts, over its `trend`'s day. */
  count: Schema.optional(Schema.Finite),
  /** What `count` counts, where that isn't events or dead letters, agreeing with it: `failed runs`. */
  noun: Schema.optional(Schema.String),
  /** Its events in each of the last 24 hours, oldest first; a firing rule's value in each. */
  trend: Schema.optional(Schema.Array(Schema.Finite)),
  mute: Schema.optional(IssueMute),
  /** When and how a resolved one was, where that's known. */
  resolved: Schema.optional(IssueResolution),
});
export type Issue = typeof Issue.Type;

export const IssuesResponse = Schema.Struct({ issues: Schema.Array(Issue) });
export type IssuesResponse = typeof IssuesResponse.Type;

/** A change made shortly before an issue began, latest first: what to look at. */
export const IssueSuspect = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('deploy'),
    deployment: DeploymentRecord,
    /** Minutes from it going live to the issue's first event. */
    minutes: Schema.Finite,
  }),
  Schema.Struct({ kind: Schema.Literal('change'), event: ActivityEvent, minutes: Schema.Finite }),
]);
export type IssueSuspect = typeof IssueSuspect.Type;

export const IssueDetail = Schema.Struct({
  issue: Issue,
  /** What it was made from, by its kind. */
  error: Schema.optional(ErrorGroup),
  rule: Schema.optional(AlertRule),
  deadLetters: Schema.optional(Schema.Array(DeadLetterItem)),
  suspects: Schema.Array(IssueSuspect),
  /** Calls into and out of `where` over the last 24 hours. */
  uses: Schema.Array(Use),
});
export type IssueDetail = typeof IssueDetail.Type;

export const UpdateIssueRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal('mute'),
    /** ISO 8601; absent: until it's unmuted. A muted rule still evaluates, but notifies no one. */
    until: Schema.optional(Schema.String),
  }),
  Schema.Struct({ action: Schema.Literal('unmute') }),
  /** Error groups only: the others resolve when their cause is gone. */
  Schema.Struct({ action: Schema.Literals(['resolve', 'reopen']) }),
]);
export type UpdateIssueRequest = typeof UpdateIssueRequest.Type;
