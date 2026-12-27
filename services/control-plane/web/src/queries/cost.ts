/** An app's cost from Cost Explorer. */
import { CostResponse } from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Effect } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ConsoleTag } from './window.ts';

/** The most days of a month and the whole one before it. */
const TWO_MONTHS = 62;

/** Cost Explorer refreshes daily and charges per request, so an hour-old answer is fresh enough. */
export class GetCost extends Query.Service<GetCost>()('console/cost/GetCost', {
  args: { app: AppName },
  success: CostResponse,
  error: ApiFailure,
  staleTime: '1 hour',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app }) =>
          call(api.observe.cost({ params: { app }, query: { days: TWO_MONTHS } })),
    ),
  );
}

export const CostLive = GetCost.layer;
