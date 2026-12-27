/**
 * Writes on a stage's deployments that several pages offer (the Overview's
 * instant rollback, the Deployments list's): each caller maps the result to
 * its own messages with `Command.match`.
 */
import { DestroyStageResponse, RollbackResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer, Schema } from 'effect';
import { Command } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../../api/ConsoleClient.ts';
import { GetAppSummary } from '../../queries/apps.ts';
import { DeploymentsTag } from '../../queries/deployments.ts';
import { ActivityTag, IssuesTag } from '../../queries/window.ts';

/** Points a stage back at a deployment's build, without a new build. */
export class RollbackStage extends Command.Service<RollbackStage>()('console/deployments/RollbackStage', {
  args: { app: AppName, stage: StageName, deploymentId: Schema.String },
  success: RollbackResponse,
  error: ApiFailure,
  invalidates: ({ app }) => [DeploymentsTag, ActivityTag, IssuesTag, GetAppSummary.entry({ app })],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, deploymentId }) =>
          call(api.stages.rollback({ params: { app, stage }, payload: { deploymentId } })),
    ),
  );
}

/** Removes a preview stage and everything it created; its deployments stay listed. */
export class DestroyStage extends Command.Service<DestroyStage>()('console/deployments/DestroyStage', {
  args: { app: AppName, stage: StageName },
  success: DestroyStageResponse,
  error: ApiFailure,
  invalidates: ({ app }) => [DeploymentsTag, ActivityTag, IssuesTag, GetAppSummary.entry({ app })],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }) =>
          // Prod is only destroyed when the request names the app.
          call(
            api.stages.destroy({ params: { app, stage }, query: stage === 'prod' ? { confirm: app } : {} }),
          ),
    ),
  );
}

export const DeploymentCommandsLive = Layer.mergeAll(RollbackStage.layer, DestroyStage.layer);
