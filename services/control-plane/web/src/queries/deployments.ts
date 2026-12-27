import { DeploymentImpact, DeploymentRecord } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ConsoleTag } from './window.ts';

/** An app's deployments, newest first: the Deployments page, and the markers on every time chart. */
export const DeploymentsTag = Query.Tag('deployments');

const inFlight = (d: DeploymentRecord) =>
  d.status === 'awaiting_upload' || d.status === 'queued' || d.status === 'running';

export class ListDeployments extends Query.Service<ListDeployments>()('console/deployments/ListDeployments', {
  args: { app: AppName, stage: Schema.optional(StageName) },
  success: Schema.Array(DeploymentRecord),
  error: ApiFailure,
  staleTime: '15 seconds',
  // While one deploys, the list follows it closely.
  refetchInterval: (result) =>
    AsyncResult.isSuccess(result) && result.value.some(inFlight) ? '3 seconds' : '15 seconds',
  tags: [ConsoleTag, DeploymentsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }) =>
          call(api.deployments.list({ params: { app }, query: stage === undefined ? {} : { stage } })),
    ),
  );
}

/** One deployment: its manifest never changes, so it's read again only while it's in flight. */
export class GetDeployment extends Query.Service<GetDeployment>()('console/deployments/GetDeployment', {
  args: { id: Schema.String },
  success: DeploymentRecord,
  error: ApiFailure,
  staleTime: '1 hour',
  refetchInterval: (result) =>
    AsyncResult.isSuccess(result) && inFlight(result.value) ? '2 seconds' : undefined,
  tags: [ConsoleTag, DeploymentsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ id }) =>
          call(api.deployments.get({ params: { id } })),
    ),
  );
}

/**
 * What a deployment did to its stage's 5xx and p95, and the errors it brought. The hour after it is
 * still filling at first, so a recent one is read again as others are.
 */
export class GetImpact extends Query.Service<GetImpact>()('console/deployments/GetImpact', {
  args: { id: Schema.String },
  success: DeploymentImpact,
  error: ApiFailure,
  staleTime: '5 minutes',
  tags: [ConsoleTag, DeploymentsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ id }) =>
          call(api.deployments.impact({ params: { id } })),
    ),
  );
}

export const DeploymentsLive = Layer.mergeAll(ListDeployments.layer, GetDeployment.layer, GetImpact.layer);
