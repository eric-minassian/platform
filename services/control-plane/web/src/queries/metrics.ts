/** The Metrics board, and what only its editor reads: the names an `events` query filters on. */
import { Board, BoardChart, EventsResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer, Schema } from 'effect';
import { Command, Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ActivityTag, apiWindow, ConsoleTag, WindowArgs } from './window.ts';

export const BoardTag = Query.Tag('board');

/** The app's charts: the ones its members saved, or the platform's own choice for what `stage` runs. */
export class GetBoard extends Query.Service<GetBoard>()('console/metrics/GetBoard', {
  args: { app: AppName, stage: StageName },
  success: Board,
  error: ApiFailure,
  staleTime: '30 seconds',
  tags: [ConsoleTag, BoardTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }) =>
          call(api.observe.board({ params: { app }, query: { stage } })),
    ),
  );
}

/**
 * Saves the app's charts, on the board as it was at `base`: a board someone saved since then isn't
 * written over (409 `changed`).
 */
export class SaveBoard extends Command.Service<SaveBoard>()('console/metrics/SaveBoard', {
  args: {
    app: AppName,
    stage: StageName,
    charts: Schema.Array(BoardChart),
    base: Schema.optional(Schema.String),
  },
  success: Board,
  error: ApiFailure,
  invalidates: () => [BoardTag, ActivityTag],
  writes: (board, { app, stage }) => [GetBoard.set({ app, stage }, board)],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, charts, base }) =>
          call(
            api.observe.saveBoard({
              params: { app },
              payload: { charts, ...(base === undefined ? {} : { base }) },
            }),
          ),
    ),
  );
}

/** The events the stage's pages tracked over the window, with how often. */
export class ListEventNames extends Query.Service<ListEventNames>()('console/metrics/ListEventNames', {
  args: { app: AppName, stage: StageName, window: WindowArgs },
  success: EventsResponse,
  error: ApiFailure,
  staleTime: '1 minute',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window }) =>
          call(api.analytics.events({ params: { app }, query: { stage, ...apiWindow(window) } })),
    ),
  );
}

export const MetricsLive = Layer.mergeAll(GetBoard.layer, SaveBoard.layer, ListEventNames.layer);
