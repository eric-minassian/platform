/**
 * Writes on an app's record: its description, repository and org, who may
 * open its stages, and removing it. Each reads the apps again after
 * (`AppsTag`); one that moves an app between orgs reads the orgs too. And
 * the hosts that serve it, each checked as it's read.
 */
import {
  AppAccess,
  AppRecord,
  DomainsResponse,
  OPEN_ACCESS,
  UpdateAppRequest,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { Command, Query } from 'effect/ui';
import { AccessDraft, accessAfter } from '#domain/access';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ActivityTag, AppsTag, ConsoleTag, OrgsTag } from './window.ts';

/** Changes the app's description or repository, or moves it to another org. */
export class UpdateApp extends Command.Service<UpdateApp>()('console/settings/UpdateApp', {
  args: { app: AppName, payload: UpdateAppRequest },
  success: AppRecord,
  error: ApiFailure,
  invalidates: () => [AppsTag, OrgsTag, ActivityTag],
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

/**
 * Changes who may open the app's stages, on the access as it's saved by now: someone else's changes
 * since it was read stay. It ends everyone's access to its protected stages until they sign in again.
 */
export class SetAccess extends Command.Service<SetAccess>()('console/settings/SetAccess', {
  args: { app: AppName, draft: AccessDraft },
  success: AppAccess,
  error: ApiFailure,
  invalidates: () => [AppsTag, ActivityTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, draft }) =>
          Effect.flatMap(call(api.apps.get({ params: { app } })), ({ app: { access = OPEN_ACCESS } }) =>
            call(api.apps.setAccess({ params: { app }, payload: accessAfter(access, draft) })),
          ),
    ),
  );
}

/** A token just minted: its value once, wrapped from the answer on, since nothing keeps it. */
export const MintedAccess = Schema.Struct({
  stage: Schema.String,
  url: Schema.String,
  value: Schema.Redacted(Schema.String),
  expiresAt: Schema.String,
});

/** Mints an access token for a protected stage, lasting `seconds`. */
export class MintAccessToken extends Command.Service<MintAccessToken>()('console/settings/MintAccessToken', {
  args: { app: AppName, stage: StageName, seconds: Schema.Int },
  success: MintedAccess,
  error: ApiFailure,
  invalidates: () => [ActivityTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, seconds }) =>
          Effect.map(
            call(api.stages.createAccessToken({ params: { app }, query: { stage }, payload: { seconds } })),
            (token) => ({
              stage: token.stage,
              url: token.url,
              value: Redacted.make(token.value),
              expiresAt: token.expiresAt,
            }),
          ),
    ),
  );
}

/** Gives every protected stage a new key: every token and sign-in to them ends. */
export class RotateAccess extends Command.Service<RotateAccess>()('console/settings/RotateAccess', {
  args: { app: AppName },
  success: Schema.Void,
  error: ApiFailure,
  invalidates: () => [ActivityTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app }) =>
          Effect.asVoid(call(api.apps.rotateAccess({ params: { app } }))),
    ),
  );
}

/**
 * Deletes the app: at once when nothing is deployed, or else the platform destroys its stages and
 * removes it after the last. `withStages` is what the review said: without it the platform refuses an
 * app that has some by now. Its repository and code are untouched.
 */
export class RemoveApp extends Command.Service<RemoveApp>()('console/settings/RemoveApp', {
  args: { app: AppName, withStages: Schema.Boolean },
  success: Schema.Literals(['deleting', 'deleted']),
  error: ApiFailure,
  invalidates: () => [AppsTag, OrgsTag, ActivityTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, withStages }) =>
          Effect.map(
            call(api.apps.remove({ params: { app }, query: withStages ? { confirm: app } : {} })),
            (answer) => answer?.status ?? 'deleted',
          ),
    ),
  );
}

/**
 * The hosts that serve the app's stages: each one's certificate, its DNS, and whether it reaches the edge, as
 * of now.
 */
export class ListDomains extends Query.Service<ListDomains>()('console/settings/ListDomains', {
  args: { app: AppName },
  success: DomainsResponse,
  error: ApiFailure,
  staleTime: '1 minute',
  tags: [ConsoleTag, AppsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app }) =>
          call(api.stages.domains({ params: { app } })),
    ),
  );
}

/** Checks the hosts again: each read of them is a check. */
export class CheckDomains extends Command.Service<CheckDomains>()('console/settings/CheckDomains', {
  invalidates: () => [ListDomains],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
}

export const SettingsLive = Layer.mergeAll(
  UpdateApp.layer,
  SetAccess.layer,
  MintAccessToken.layer,
  RotateAccess.layer,
  RemoveApp.layer,
  ListDomains.layer,
  CheckDomains.layer,
);
