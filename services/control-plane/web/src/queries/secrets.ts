/**
 * An app's secrets as a stage sees them, and the writes on them. Values are
 * write-only: they go out as `Redacted` and nothing ever reads one back.
 */
import { SecretsResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer, Schema } from 'effect';
import { Command, Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ActivityTag, ConsoleTag, IssuesTag } from './window.ts';

/** An app's secrets, on every stage: a shared one shows on each. */
export const SecretsTag = Query.Tag('secrets');

/** Where a value applies: every stage, or only the one in view. */
export const SecretScope = Schema.Literals(['shared', 'stage']);
export type SecretScope = typeof SecretScope.Type;

const secret = { app: AppName, stage: StageName, name: Schema.String, scope: SecretScope };

/** Without `scope`, the server targets the stage's own secret. */
const target = (stage: StageName, scope: SecretScope) => ({
  stage,
  ...(scope === 'shared' ? { scope: 'shared' as const } : {}),
});

/** The stage's own secrets and the shared ones, which of them its live deployment declares, and those declared but unset. */
export class ListSecrets extends Query.Service<ListSecrets>()('console/secrets/ListSecrets', {
  args: { app: AppName, stage: StageName },
  success: SecretsResponse,
  error: ApiFailure,
  staleTime: '15 seconds',
  tags: [ConsoleTag, SecretsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }) =>
          call(api.manage.secrets({ params: { app }, query: { stage } })),
    ),
  );
}

/** Sets a secret's value (up to 4 KB), adding the secret or replacing what it held. */
export class PutSecret extends Command.Service<PutSecret>()('console/secrets/PutSecret', {
  args: { ...secret, value: Schema.Redacted(Schema.String) },
  success: Schema.Void,
  error: ApiFailure,
  invalidates: () => [SecretsTag, IssuesTag, ActivityTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, name, scope, value }) =>
          Effect.asVoid(
            call(
              api.manage.putSecret({
                params: { app, name },
                query: target(stage, scope),
                payload: { value },
              }),
            ),
          ),
    ),
  );
}

export class DeleteSecret extends Command.Service<DeleteSecret>()('console/secrets/DeleteSecret', {
  args: secret,
  success: Schema.Void,
  error: ApiFailure,
  invalidates: () => [SecretsTag, IssuesTag, ActivityTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, name, scope }) =>
          Effect.asVoid(
            call(api.manage.deleteSecret({ params: { app, name }, query: target(stage, scope) })),
          ),
    ),
  );
}

export const SecretsLive = Layer.mergeAll(ListSecrets.layer, PutSecret.layer, DeleteSecret.layer);
