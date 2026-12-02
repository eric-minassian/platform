/**
 * Writes on an app's record: its description, repository and org, who may
 * open its stages, and removing it. Each reads the apps again after
 * (`AppsTag`); one that moves an app between orgs reads the orgs too.
 */
import { AppAccess, AppRecord, SetAppAccessRequest, UpdateAppRequest } from '@ericminassian/platform-core';
import { AppName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema } from 'effect';
import { Command } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { AppsTag, OrgsTag } from './window.ts';

/** Changes the app's description or repository, or moves it to another org. */
export class UpdateApp extends Command.Service<UpdateApp>()('console/settings/UpdateApp', {
  args: { app: AppName, payload: UpdateAppRequest },
  success: AppRecord,
  error: ApiFailure,
  invalidates: () => [AppsTag, OrgsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, payload }) =>
          call(api.apps.update({ params: { app }, payload })),
    ),
  );
}

/** Who may open the app's stages. It ends everyone's access to its protected stages until they sign in again. */
export class SetAccess extends Command.Service<SetAccess>()('console/settings/SetAccess', {
  args: { app: AppName, payload: SetAppAccessRequest },
  success: AppAccess,
  error: ApiFailure,
  invalidates: () => [AppsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, payload }) =>
          call(api.apps.setAccess({ params: { app }, payload })),
    ),
  );
}

/** Removes the app's record, once no stage is left. Its repository and code are untouched. */
export class RemoveApp extends Command.Service<RemoveApp>()('console/settings/RemoveApp', {
  args: { app: AppName },
  success: Schema.Void,
  error: ApiFailure,
  invalidates: () => [AppsTag, OrgsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app }) =>
          Effect.asVoid(call(api.apps.remove({ params: { app } }))),
    ),
  );
}
