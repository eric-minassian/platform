import { MeResponse } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ConsoleTag } from './window.ts';

/** Who is signed in, and whether they're an admin. Read once a session, mostly. */
export class GetMe extends Query.Service<GetMe>()('console/session/GetMe', {
  success: MeResponse,
  error: ApiFailure,
  staleTime: '5 minutes',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        () =>
          call(api.session.me()),
    ),
  );
}

export const SessionLive = GetMe.layer;
