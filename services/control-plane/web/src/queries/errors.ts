/**
 * Reads and writes of a stage's error groups beyond the list (`ListErrors`):
 * every group's events over a window, one group's occurrences, triaging a
 * group, and the session a page's error happened in.
 */
import {
  ErrorOccurrencesResponse,
  ErrorStatus,
  ErrorsOccurrencesResponse,
  QueryResolution,
  SessionResponse,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Clock, Effect, Schema } from 'effect';
import { Command, Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ErrorsTag } from './observe.ts';
import { apiWindow, ConsoleTag, followLive, WindowArgs, WindowTag } from './window.ts';

export const OccurrencesRead = Schema.Struct({ at: Schema.Finite, value: ErrorOccurrencesResponse });
export type OccurrencesRead = typeof OccurrencesRead.Type;

/**
 * An error group's events over the window, by bucket and by the deployment they hit, with when they
 * were read: a moving window ends then, and the bucket it falls in is still counting.
 */
export class GetErrorOccurrences extends Query.Service<GetErrorOccurrences>()(
  'console/errors/GetErrorOccurrences',
  {
    args: {
      app: AppName,
      stage: StageName,
      fingerprint: Schema.String,
      window: WindowArgs,
      res: Schema.optional(QueryResolution),
    },
    success: OccurrencesRead,
    error: ApiFailure,
    staleTime: '1 minute',
    refetchInterval: followLive,
    tags: [ConsoleTag, WindowTag, ErrorsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, fingerprint, window, res }) =>
          Effect.zipWith(
            Clock.currentTimeMillis,
            call(
              api.observe.errorOccurrences({
                params: { app, fingerprint },
                query: { stage, ...apiWindow(window), ...(res === undefined ? {} : { res }) },
              }),
            ),
            (at, value) => ({ at, value }),
          ),
    ),
  );
}

export const ErrorsOccurrencesRead = Schema.Struct({ at: Schema.Finite, value: ErrorsOccurrencesResponse });
export type ErrorsOccurrencesRead = typeof ErrorsOccurrencesRead.Type;

/**
 * Every error group's events over the window, by bucket, with when they were read: one Logs
 * Insights query for the whole list, whichever groups it shows. Triage changes no count, so it
 * doesn't read them again.
 */
export class ListErrorOccurrences extends Query.Service<ListErrorOccurrences>()(
  'console/errors/ListErrorOccurrences',
  {
    args: { app: AppName, stage: StageName, window: WindowArgs, res: Schema.optional(QueryResolution) },
    success: ErrorsOccurrencesRead,
    error: ApiFailure,
    staleTime: '1 minute',
    refetchInterval: followLive,
    tags: [ConsoleTag, WindowTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, res }) =>
          Effect.zipWith(
            Clock.currentTimeMillis,
            call(
              api.observe.errorsOccurrences({
                params: { app },
                query: { stage, ...apiWindow(window), ...(res === undefined ? {} : { res }) },
              }),
            ),
            (at, value) => ({ at, value }),
          ),
    ),
  );
}

/** Marks a group resolved or ignored, or opens it again; every list of errors reads anew. */
export class SetErrorStatus extends Command.Service<SetErrorStatus>()('console/errors/SetErrorStatus', {
  args: { app: AppName, stage: StageName, fingerprint: Schema.String, status: ErrorStatus },
  success: Schema.Struct({ status: ErrorStatus }),
  error: ApiFailure,
  invalidates: () => [ErrorsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, fingerprint, status }) =>
          call(
            api.observe.updateError({ params: { app, fingerprint }, query: { stage }, payload: { status } }),
          ),
    ),
  );
}

/** A session read between `from` and `to` (epoch ms), which must cover its start: its summary and moments. */
export class GetErrorSession extends Query.Service<GetErrorSession>()('console/errors/GetErrorSession', {
  args: { app: AppName, stage: StageName, sid: Schema.String, from: Schema.Finite, to: Schema.Finite },
  success: SessionResponse,
  error: ApiFailure,
  staleTime: '1 minute',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, sid, from, to }) =>
          call(
            api.analytics.session({
              params: { app, sid },
              query: { stage, from: String(from), to: String(to) },
            }),
          ),
    ),
  );
}
