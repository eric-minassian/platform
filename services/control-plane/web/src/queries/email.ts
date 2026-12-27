/**
 * A stage's email: what it sent and each message's body, its sending status and counts over the
 * window, its suppression list, the domain it sends from, and the writes on them.
 */
import {
  EmailBodyResponse,
  EmailDomainResponse,
  EmailEventType,
  EmailSending,
  EmailStatsResponse,
  SentEmail,
  SuppressedAddress,
} from '@ericminassian/platform-core';
import { Effect, Layer, Option, Schema } from 'effect';
import { Command, Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ActivityTag, apiWindow, ConsoleTag, followLive, stageArgs, WindowArgs } from './window.ts';

/** The stage's sending status: pausing and resuming change it. */
export const EmailTag = Query.Tag('email');
/** The stage's suppression list: removing an address reads it again from its first page. */
export const SuppressedTag = Query.Tag('email-suppressed');

export class GetEmail extends Query.Service<GetEmail>()('console/email/GetEmail', {
  args: { ...stageArgs, window: WindowArgs },
  success: EmailStatsResponse,
  error: ApiFailure,
  staleTime: '30 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, EmailTag],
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

const MessagesPage = Schema.Struct({
  messages: Schema.Array(SentEmail),
  cursor: Schema.optional(Schema.String),
  /** What it answers (`messagesAsked`): held rows of another filter are on their way out. */
  asked: Schema.String,
});

const MESSAGES_PAGE = 50;

export const messagesAsked = (args: {
  readonly to?: string | undefined;
  readonly status?: EmailEventType | undefined;
}): string => JSON.stringify([args.to ?? '', args.status]);

/**
 * What the stage sent over the last 30 days, newest first, a page at a time. Its events come in for a while.
 */
export class ListMessages extends Query.InfiniteService<ListMessages>()('console/email/ListMessages', {
  args: {
    ...stageArgs,
    /** Part of the recipient's address. */
    to: Schema.optional(Schema.String),
    status: Schema.optional(EmailEventType),
  },
  page: MessagesPage,
  items: (page) => page.messages,
  key: (message) => message.id,
  error: ApiFailure,
  cursor: Schema.String,
  next: (last) => Option.fromNullishOr(last.cursor),
  staleTime: '30 seconds',
  refetchInterval: '30 seconds',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, to, status }, cursor) =>
          Effect.map(
            call(
              api.manage.emailMessages({
                params: { app },
                query: {
                  stage,
                  ...(to === undefined || to === '' ? {} : { to }),
                  ...(status === undefined ? {} : { status }),
                  ...Option.match(cursor, { onNone: () => ({}), onSome: (next) => ({ cursor: next }) }),
                  limit: MESSAGES_PAGE,
                },
              }),
            ),
            (page) => ({ ...page, asked: messagesAsked({ to, status }) }),
          ),
    ),
  );
}

/** A message's body as it was sent, where the app keeps them. It doesn't change. */
export class GetEmailBody extends Query.Service<GetEmailBody>()('console/email/GetEmailBody', {
  args: { ...stageArgs, id: Schema.String },
  success: EmailBodyResponse,
  error: ApiFailure,
  staleTime: 'Infinity',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, id }) =>
          call(api.manage.emailBody({ params: { app, id }, query: { stage } })),
    ),
  );
}

/** The domain the stage sends from, and its DNS records as of now: each read is a check. */
export class GetEmailDomain extends Query.Service<GetEmailDomain>()('console/email/GetEmailDomain', {
  args: stageArgs,
  success: EmailDomainResponse,
  error: ApiFailure,
  staleTime: '1 minute',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }) =>
          call(api.observe.emailDomain({ params: { app }, query: { stage } })),
    ),
  );
}

/** Checks the domain's records again. */
export class CheckEmailDomain extends Command.Service<CheckEmailDomain>()('console/email/CheckEmailDomain', {
  invalidates: () => [GetEmailDomain],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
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

/** Stops SES sending to an address from this stage. */
export class Suppress extends Command.Service<Suppress>()('console/email/Suppress', {
  args: { ...stageArgs, address: Schema.String, reason: SuppressedAddress.fields.reason },
  success: SuppressedAddress,
  error: ApiFailure,
  invalidates: () => [SuppressedTag, ActivityTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, address, reason }) =>
          call(api.manage.suppress({ params: { app }, query: { stage }, payload: { address, reason } })),
    ),
  );
}

/** Lets SES send to an address from this stage again. */
export class Unsuppress extends Command.Service<Unsuppress>()('console/email/Unsuppress', {
  args: { ...stageArgs, address: Schema.String },
  success: Schema.Void,
  error: ApiFailure,
  invalidates: () => [SuppressedTag, ActivityTag],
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

/** Stops the stage sending until someone resumes it. */
export class PauseEmail extends Command.Service<PauseEmail>()('console/email/PauseEmail', {
  args: stageArgs,
  success: EmailSending,
  error: ApiFailure,
  invalidates: () => [EmailTag, ActivityTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }) =>
          call(api.manage.pauseEmail({ params: { app }, query: { stage } })),
    ),
  );
}

/** Resumes sending after a pause by the reputation policy or by hand (not one by AWS). */
export class ResumeEmail extends Command.Service<ResumeEmail>()('console/email/ResumeEmail', {
  args: stageArgs,
  success: EmailSending,
  error: ApiFailure,
  invalidates: () => [EmailTag, ActivityTag],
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

export const EmailLive = Layer.mergeAll(
  GetEmail.layer,
  ListMessages.layer,
  GetEmailBody.layer,
  GetEmailDomain.layer,
  CheckEmailDomain.layer,
  ListSuppressed.layer,
  Suppress.layer,
  Unsuppress.layer,
  PauseEmail.layer,
  ResumeEmail.layer,
);
