/** A stage's realtime channels: who may subscribe, which channels it declares, and its counts. */
import { RealtimeStatsResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { apiWindow, ConsoleTag, followLive, WindowArgs, WindowTag } from './window.ts';

export class GetRealtime extends Query.Service<GetRealtime>()('console/realtime/GetRealtime', {
  args: { app: AppName, stage: StageName, window: WindowArgs },
  success: RealtimeStatsResponse,
  error: ApiFailure,
  staleTime: '30 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, WindowTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window }) =>
          call(api.observe.realtime({ params: { app }, query: { stage, ...apiWindow(window) } })),
    ),
  );
}
