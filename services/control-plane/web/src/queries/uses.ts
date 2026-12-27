/**
 * What calls what inside a stage over the window (`uses.ts` in core): the map's lines, and who reads and
 * writes a collection.
 */
import { UsesResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Duration, Effect, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { apiWindow, ConsoleTag, followLive, WindowArgs } from './window.ts';

/** An answer by the day (`res`) reads a month of tallies, and barely moves in a few seconds. */
const DAILY_PACE = Duration.minutes(5);

/** The viewer's pace, or `DAILY_PACE` when that's slower and the last answer was by the day. */
export const usesPace = (
  result: AsyncResult.AsyncResult<UsesResponse, unknown>,
  args: Parameters<typeof followLive>[1],
): ReturnType<typeof followLive> => {
  const pace = followLive(result, args);
  return pace !== undefined && AsyncResult.isSuccess(result) && result.value.res === '1d'
    ? Duration.max(pace, DAILY_PACE)
    : pace;
};

export class GetUses extends Query.Service<GetUses>()('console/uses/GetUses', {
  args: {
    app: AppName,
    stage: StageName,
    window: WindowArgs,
    /** Only the calls from and to this one, and those to it over time. */
    node: Schema.optional(Schema.String),
    /** With `node`: of those over time, only this part's calls. */
    caller: Schema.optional(Schema.String),
  },
  success: UsesResponse,
  error: ApiFailure,
  staleTime: '1 minute',
  refetchInterval: usesPace,
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, node, caller }) =>
          call(
            api.observe.uses({
              params: { app },
              query: {
                stage,
                ...apiWindow(window),
                ...(node === undefined ? {} : { node }),
                ...(caller === undefined ? {} : { caller }),
              },
            }),
          ),
    ),
  );
}

export const UsesLive = GetUses.layer;
