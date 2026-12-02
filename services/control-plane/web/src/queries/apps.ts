import { AppSummary, PublicAppsResponse } from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { AppsTag, ConsoleTag } from './window.ts';

/** Every app the viewer may see, with each stage's status and parts. */
export class ListApps extends Query.Service<ListApps>()('console/apps/ListApps', {
  success: Schema.Array(AppSummary),
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: '60 seconds',
  tags: [ConsoleTag, AppsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        () =>
          call(api.apps.list()),
    ),
  );
}

/** One app: its record, stages, health, alarms and parts. */
export class GetAppSummary extends Query.Service<GetAppSummary>()('console/apps/GetAppSummary', {
  args: { app: AppName },
  success: AppSummary,
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: '30 seconds',
  tags: [ConsoleTag, AppsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app }) =>
          call(api.apps.get({ params: { app } })),
    ),
  );
}

/** The public directory: what ericminassian.com lists. */
export class ListPublicApps extends Query.Service<ListPublicApps>()('console/apps/ListPublicApps', {
  success: PublicAppsResponse,
  error: ApiFailure,
  staleTime: '1 minute',
  tags: [ConsoleTag, AppsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        () =>
          call(api.public.apps()),
    ),
  );
}
