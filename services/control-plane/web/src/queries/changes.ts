/**
 * What needs attention on an app and what changed on it: its issues (errors,
 * firing rules, dead letters, unset secrets, a stage that's down), one of them
 * in full, muting and resolving, and its activity, a page at a time, with the
 * changes that can be put back.
 */
import {
  ActivityEvent,
  ActivityGroup,
  ActivityResponse,
  IssueDetail,
  IssuesResponse,
  UpdateIssueRequest,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer, Option, Schema } from 'effect';
import { Command, Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ErrorsTag } from './observe.ts';
import { ActivityTag, AppsTag, ConsoleTag, IssuesTag } from './window.ts';

/**
 * A stage's issues, or (no `stage`) every stage's: what's open, firing and muted ones among them,
 * or (`closed`) the error groups resolved.
 */
export class ListIssues extends Query.Service<ListIssues>()('console/changes/ListIssues', {
  args: {
    app: AppName,
    stage: Schema.optional(StageName),
    status: Schema.Literals(['open', 'closed']),
  },
  success: IssuesResponse,
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: '30 seconds',
  tags: [ConsoleTag, IssuesTag, ErrorsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, status }) =>
          call(
            api.changes.issues({
              params: { app },
              query: { status, ...(stage === undefined ? {} : { stage }) },
            }),
          ),
    ),
  );
}

/**
 * One issue: what it was made from, what changed shortly before it began, and what calls where it happens.
 */
export class GetIssue extends Query.Service<GetIssue>()('console/changes/GetIssue', {
  args: { app: AppName, stage: StageName, id: Schema.String },
  success: IssueDetail,
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: '30 seconds',
  tags: [ConsoleTag, IssuesTag, ErrorsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, id }) =>
          call(api.changes.issue({ params: { app, id }, query: { stage } })),
    ),
  );
}

/** Mutes an issue or unmutes it; resolves an error group or opens it again. */
export class UpdateIssue extends Command.Service<UpdateIssue>()('console/changes/UpdateIssue', {
  args: { app: AppName, stage: StageName, id: Schema.String, change: UpdateIssueRequest },
  success: IssuesResponse,
  error: ApiFailure,
  invalidates: () => [IssuesTag, ActivityTag, AppsTag, ErrorsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, id, change }) =>
          call(api.changes.updateIssue({ params: { app, id }, query: { stage }, payload: change })),
    ),
  );
}

/**
 * An app's changes, newest first, a page at a time: every stage's or one's, narrowed by what, who and to
 * what.
 */
export class ListActivity extends Query.InfiniteService<ListActivity>()('console/changes/ListActivity', {
  args: {
    app: AppName,
    stage: Schema.optional(StageName),
    group: Schema.optional(ActivityGroup),
    actor: Schema.optional(Schema.String),
    /** An exact target, or everything under one that ends in `/` (`items/`). */
    target: Schema.optional(Schema.String),
  },
  page: ActivityResponse,
  items: (page) => page.events,
  key: (event) => event.id,
  error: ApiFailure,
  cursor: Schema.String,
  next: (last) => Option.fromNullishOr(last.cursor),
  staleTime: '15 seconds',
  tags: [ConsoleTag, ActivityTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, group, actor, target }, cursor) =>
          call(
            api.changes.activity({
              params: { app },
              query: {
                ...(stage === undefined ? {} : { stage }),
                ...(group === undefined ? {} : { group }),
                ...(actor === undefined ? {} : { actor }),
                ...(target === undefined ? {} : { target }),
                ...Option.match(cursor, { onNone: () => ({}), onSome: (c) => ({ cursor: c }) }),
              },
            }),
          ),
    ),
  );
}

/**
 * Puts a change back as it was, while it still is as that change left it; everything on screen reads anew.
 */
export class RevertActivity extends Command.Service<RevertActivity>()('console/changes/RevertActivity', {
  args: { app: AppName, id: Schema.String },
  success: Schema.Array(ActivityEvent),
  error: ApiFailure,
  invalidates: () => [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, id }) =>
          Effect.map(call(api.changes.revertActivity({ params: { app, id } })), (r) => r.events),
    ),
  );
}

export const ChangesLive = Layer.mergeAll(
  ListIssues.layer,
  GetIssue.layer,
  UpdateIssue.layer,
  ListActivity.layer,
  RevertActivity.layer,
);
