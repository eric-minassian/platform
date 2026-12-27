/** Reads of the platform as a whole, for admins: the overview, and the edge's request floor. */
import { AdminOverview, EdgeFloorResponse } from '@ericminassian/platform-core';
import { Effect, Layer } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ConsoleTag } from './window.ts';

/** How much is live, what the account costs, the limits and the members: one read, slow to change. */
export class GetAdminOverview extends Query.Service<GetAdminOverview>()('console/platform/GetAdminOverview', {
  success: AdminOverview,
  error: ApiFailure,
  staleTime: '5 minutes',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        () =>
          call(api.admin.overview()),
    ),
  );
}

/** The edge floor over the last day. Its state changes within a minute of the edge getting busy. */
export class GetEdgeFloor extends Query.Service<GetEdgeFloor>()('console/platform/GetEdgeFloor', {
  success: EdgeFloorResponse,
  error: ApiFailure,
  staleTime: '30 seconds',
  refetchInterval: '60 seconds',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        () =>
          call(api.admin.edge({ query: { range: '24h' } })),
    ),
  );
}

export const PlatformLive = Layer.mergeAll(GetAdminOverview.layer, GetEdgeFloor.layer);
