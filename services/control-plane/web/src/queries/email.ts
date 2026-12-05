/** A stage's email: its sending status and counts over the window, its suppression list, and the writes on them. */
import { EmailSending, EmailStatsResponse, SuppressedAddress } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Option, Schema } from 'effect';
import { Command, Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { apiWindow, ConsoleTag, followLive, WindowArgs, WindowTag } from './window.ts';

/** The stage's sending status: resuming changes it. */
export const EmailTag = Query.Tag('email');
/** The stage's suppression list: removing an address reads it again from its first page. */
export const SuppressedTag = Query.Tag('email-suppressed');

const stageArgs = { app: AppName, stage: StageName };

export class GetEmail extends Query.Service<GetEmail>()('console/email/GetEmail', {
  args: { ...stageArgs, window: WindowArgs },
  success: EmailStatsResponse,
  error: ApiFailure,
  staleTime: '30 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, WindowTag, EmailTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window }) =>
          call(api.observe.email({ params: { app }, query: { stage, ...apiWindow(window) } })),
    ),
  );
}

const SuppressedPage = Schema.Struct({
  items: Schema.Array(SuppressedAddress),
  next: Schema.optional(Schema.String),
});

export class ListSuppressed extends Query.InfiniteService<ListSuppressed>()('console/email/ListSuppressed', {
  args: stageArgs,
  page: SuppressedPage,
  items: (page) => page.items,
  key: (row) => row.address,
  error: ApiFailure,
  cursor: Schema.String,
  next: (last) => Option.fromNullishOr(last.next),
  staleTime: '1 minute',
  tags: [ConsoleTag, SuppressedTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }, cursor) =>
          call(
            api.manage.suppressed({
              params: { app },
              query: { stage, ...Option.match(cursor, { onNone: () => ({}), onSome: (next) => ({ next }) }) },
            }),
          ),
    ),
  );
}

/** Lets SES send to an address from this stage again. */
export class Unsuppress extends Command.Service<Unsuppress>()('console/email/Unsuppress', {
  args: { ...stageArgs, address: Schema.String },
  success: Schema.Void,
  error: ApiFailure,
  invalidates: () => [SuppressedTag],
  // The row leaves the list as Remove is confirmed; a failure drops the patch, and it's back.
  optimistic: ({ app, stage, address }) => [
    ListSuppressed.patch({ app, stage }, (page) => ({
      ...page,
      items: page.items.filter((r) => r.address !== address),
    })),
  ],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, address }) =>
          Effect.asVoid(call(api.manage.unsuppress({ params: { app, address }, query: { stage } }))),
    ),
  );
}

/** Resumes sending after a pause by the reputation policy or by hand (not one by AWS). */
export class ResumeEmail extends Command.Service<ResumeEmail>()('console/email/ResumeEmail', {
  args: stageArgs,
  success: EmailSending,
  error: ApiFailure,
  invalidates: () => [EmailTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }) =>
          call(api.manage.resumeEmail({ params: { app }, query: { stage } })),
    ),
  );
}
