/** Reads only the Metrics explorer's editor uses: the names an `events` query filters on. */
import { EventsResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { apiWindow, ConsoleTag, WindowArgs, WindowTag } from './window.ts';

/** The events the stage's pages tracked over the window, with how often. */
export class ListEventNames extends Query.Service<ListEventNames>()('console/metrics/ListEventNames', {
  args: { app: AppName, stage: StageName, window: WindowArgs },
  success: EventsResponse,
  error: ApiFailure,
  staleTime: '1 minute',
  tags: [ConsoleTag, WindowTag],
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
