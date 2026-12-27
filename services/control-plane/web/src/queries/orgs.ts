import { OrgRecord, PlatformMember } from '@ericminassian/platform-core';
import { Effect, Layer, Schema } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ConsoleTag, OrgsTag } from './window.ts';

/** The orgs the viewer belongs to (an admin's: every org). */
export class ListOrgs extends Query.Service<ListOrgs>()('console/orgs/ListOrgs', {
  success: Schema.Array(OrgRecord),
  error: ApiFailure,
  staleTime: '1 minute',
  tags: [ConsoleTag, OrgsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        () =>
          call(api.orgs.list()),
    ),
  );
}

export class GetOrg extends Query.Service<GetOrg>()('console/orgs/GetOrg', {
  args: { org: Schema.String },
  success: OrgRecord,
  error: ApiFailure,
  staleTime: '15 seconds',
  tags: [ConsoleTag, OrgsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ org }) =>
          call(api.orgs.get({ params: { org } })),
    ),
  );
}

/** The platform's members (`platform.config.ts`): who can be added to an org. They change with a deploy. */
export class ListMembers extends Query.Service<ListMembers>()('console/orgs/ListMembers', {
  success: Schema.Array(PlatformMember),
  error: ApiFailure,
  staleTime: '5 minutes',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        () =>
          call(api.orgs.members()),
    ),
  );
}

export const OrgsLive = Layer.mergeAll(ListOrgs.layer, GetOrg.layer, ListMembers.layer);
