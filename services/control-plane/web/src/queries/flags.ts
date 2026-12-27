/**
 * Reads of a stage's feature flags and experiments: every flag with its rules
 * and last day's exposures, the experiments (a running one with its results
 * as of the read), and one experiment's results. Flag and experiment writes
 * (`features/flags/commands.ts`) invalidate `FlagsTag`.
 */
import { ExperimentResults, ExperimentsResponse, FlagsResponse } from '@ericminassian/platform-core';
import { Effect, Layer, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ConsoleTag, stageArgs } from './window.ts';

/** Every flag and experiment read: a write to one refreshes them all. */
export const FlagsTag = Query.Tag('flags');

export class ListFlags extends Query.Service<ListFlags>()('console/flags/ListFlags', {
  args: stageArgs,
  success: FlagsResponse,
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: '60 seconds',
  tags: [ConsoleTag, FlagsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }) =>
          call(api.flags.list({ params: { app }, query: { stage } })),
    ),
  );
}

/** The stage's experiments, the running ones with their results: read again while one runs, as often as its results. */
export class ListExperiments extends Query.Service<ListExperiments>()('console/flags/ListExperiments', {
  args: stageArgs,
  success: ExperimentsResponse,
  error: ApiFailure,
  staleTime: '1 minute',
  refetchInterval: (result) =>
    AsyncResult.isSuccess(result) && result.value.experiments.some((x) => x.status === 'running')
      ? '2 minutes'
      : undefined,
  tags: [ConsoleTag, FlagsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }) =>
          call(api.flags.experiments({ params: { app }, query: { stage } })),
    ),
  );
}

/** An experiment's results (Logs Insights); a running one's are read again while it runs. */
export class GetExperiment extends Query.Service<GetExperiment>()('console/flags/GetExperiment', {
  args: { ...stageArgs, id: Schema.String },
  success: ExperimentResults,
  error: ApiFailure,
  staleTime: '1 minute',
  refetchInterval: (result) =>
    AsyncResult.isSuccess(result) && result.value.experiment.status === 'running' ? '2 minutes' : undefined,
  tags: [ConsoleTag, FlagsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, id }) =>
          call(api.flags.experiment({ params: { app, id }, query: { stage } })),
    ),
  );
}

export const FlagsLive = Layer.mergeAll(ListFlags.layer, ListExperiments.layer, GetExperiment.layer);
