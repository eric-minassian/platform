/** An error group's events over a window. */
import { ErrorOccurrencesResponse, QueryResolution } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Clock, Effect, Schema } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ErrorsTag } from './observe.ts';
import { apiWindow, ConsoleTag, followLive, WindowArgs } from './window.ts';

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
    tags: [ConsoleTag, ErrorsTag],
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

export const ErrorsLive = GetErrorOccurrences.layer;
