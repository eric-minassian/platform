/**
 * Reads of a stage's browser sessions: the newest in the window, one
 * session's timeline, and a recorded one's replay chunks. A session's reads
 * take the range that covers it (`SessionWindow`), as the API needs.
 */
import {
  ReplayResponse,
  SESSION_MAX_MS,
  SessionFilters,
  SessionResponse,
  SessionsResponse,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer, Schema } from 'effect';
import { Command, Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { AnalyticsTag } from './analytics.ts';
import { stageMemory } from './remembered.ts';
import { apiWindow, ConsoleTag, followLive, WindowArgs } from './window.ts';

/** Sessions one read lists (the API's most). */
export const SESSIONS_LIMIT = 100;

/**
 * A session's shape as this browser last saw it: whether it has a replay and the recorded page's
 * size, and how many rows its timeline has (null: not known, as when a list said only that it has
 * a replay). The session's next load draws that shape, so the replay doesn't push in over the
 * timeline, or leave a hole, and the timeline is as long as it will be.
 */
export const SessionShape = Schema.Struct({
  replay: Schema.Boolean,
  recorded: Schema.NullOr(Schema.Struct({ width: Schema.Finite, height: Schema.Finite })),
  timeline: Schema.NullOr(
    Schema.Struct({
      rows: Schema.Finite,
      /**
       * What only the recording says, which is read last: when there were clicks, each a row of the
       * timeline between the others, and the idle time the journey has.
       */
      clicks: Schema.optional(Schema.Array(Schema.Finite)),
      idle: Schema.optional(Schema.Array(Schema.Struct({ from: Schema.Finite, to: Schema.Finite }))),
    }),
  ),
});
export type SessionShape = typeof SessionShape.Type;
export const sessionShapes = stageMemory('session', SessionShape);
export const sessionKey = (app: string, stage: string, sid: string) => `${app}/${stage}/${sid}`;

/**
 * The sessions a list showed with a replay, so opening one draws its replay's place: a session
 * without one needs nothing, as a session's loading draws none unless it's remembered.
 */
export const RememberReplays = Command.make(
  'RememberSessionReplays',
  { args: { app: Schema.String, stage: Schema.String, sids: Schema.Array(Schema.String) } },
  ({ app, stage, sids }) =>
    sessionShapes.writeAll(
      sids.map((sid) => ({
        key: sessionKey(app, stage, sid),
        shown: (was: SessionShape | null) => ({ recorded: null, timeline: null, ...was, replay: true }),
      })),
    ),
);

/** Whether the filters pick anything; none is one entry, whether a page passes `{}` or nothing. */
export const hasSessionFilters = (f: SessionFilters | undefined): f is SessionFilters =>
  f !== undefined && Object.values(f).some((v) => v !== undefined && v !== '' && v !== false);

const SessionsRead = Schema.Struct({
  ...SessionsResponse.fields,
  /** The window and filters it answers (`sessionsAsked`): one is held while the next is read. */
  asked: Schema.String,
});

export const sessionsAsked = (args: {
  readonly window: WindowArgs;
  readonly f?: SessionFilters | undefined;
}): string =>
  JSON.stringify([
    apiWindow(args.window),
    hasSessionFilters(args.f) ? Object.entries(args.f).toSorted(([a], [b]) => a.localeCompare(b)) : [],
  ]);

/** The newest sessions in the window that match the filters (Logs Insights). */
export class ListSessions extends Query.Service<ListSessions>()('console/sessions/ListSessions', {
  args: { app: AppName, stage: StageName, window: WindowArgs, f: Schema.optional(SessionFilters) },
  success: SessionsRead,
  error: ApiFailure,
  staleTime: '1 minute',
  refetchInterval: followLive,
  tags: [ConsoleTag, AnalyticsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, f }) =>
          Effect.map(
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
            (answer) => ({ ...answer, asked: sessionsAsked({ window, f }) }),
          ),
    ),
  );
}

/** A session's range: epoch ms that cover it. */
export const SessionWindow = { from: Schema.Finite, to: Schema.Finite };

/** How far either side of a moment of it a session's lines are read: a session lasts a day at most. */
const AROUND = SESSION_MAX_MS + 3_600_000;

/** The range that covers a session, from a moment of it. */
export const sessionAround = (at: number) => ({ from: at - AROUND, to: at + AROUND });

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

export const SessionsLive = Layer.mergeAll(ListSessions.layer, GetSession.layer, GetReplay.layer);
