/**
 * Reads of a stage's browser sessions: the newest in the window, one
 * session's timeline, and a recorded one's replay chunks. A session's reads
 * take the range that covers it (`SessionWindow`), as the API needs.
 */
import {
  ReplayResponse,
  SessionFilters,
  SessionResponse,
  SessionsResponse,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { AnalyticsTag } from './analytics.ts';
import { apiWindow, ConsoleTag, followLive, WindowArgs, WindowTag } from './window.ts';

/** Sessions one read lists (the API's most). */
export const SESSIONS_LIMIT = 100;

/** Whether the filters pick anything; none is one entry, whether a page passes `{}` or nothing. */
export const hasSessionFilters = (f: SessionFilters | undefined): f is SessionFilters =>
  f !== undefined && Object.values(f).some((v) => v !== undefined && v !== '' && v !== false);

/** The newest sessions in the window that match the filters (Logs Insights). */
export class ListSessions extends Query.Service<ListSessions>()('console/sessions/ListSessions', {
  args: { app: AppName, stage: StageName, window: WindowArgs, f: Schema.optional(SessionFilters) },
  success: SessionsResponse,
  error: ApiFailure,
  staleTime: '1 minute',
  refetchInterval: followLive,
  tags: [ConsoleTag, WindowTag, AnalyticsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, f }) =>
          call(
            api.analytics.sessions({
              params: { app },
              query: {
                stage,
                ...apiWindow(window),
                ...(hasSessionFilters(f) ? { f } : {}),
                limit: SESSIONS_LIMIT,
              },
            }),
          ),
    ),
  );
}

/** A session's range: epoch ms that cover it. */
export const SessionWindow = { from: Schema.Finite, to: Schema.Finite };

const session = { app: AppName, stage: StageName, sid: Schema.String, ...SessionWindow };

/** A session's lines in order: its browser's and the server requests its pages made. */
export class GetSession extends Query.Service<GetSession>()('console/sessions/GetSession', {
  args: session,
  success: SessionResponse,
  error: ApiFailure,
  staleTime: '1 minute',
  tags: [ConsoleTag, AnalyticsTag],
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

/**
 * A recorded session's chunks, as presigned links. Read once while the player is open: a refetch
 * would hand it new links and restart it, and it has loaded every chunk by the time they expire.
 * Gone soon after the player closes, so a later visit gets fresh links.
 */
export class GetReplay extends Query.Service<GetReplay>()('console/sessions/GetReplay', {
  args: session,
  success: ReplayResponse,
  error: ApiFailure,
  staleTime: 'Infinity',
  idleTimeToLive: '30 seconds',
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, sid, from, to }) =>
          call(
            api.analytics.replay({
              params: { app, sid },
              query: { stage, from: String(from), to: String(to) },
            }),
          ),
    ),
  );
}
