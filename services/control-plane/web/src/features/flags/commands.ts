/**
 * Writes on a stage's flags and experiments. Each applies within 30 seconds,
 * without a deploy, and refreshes every flag and experiment read; callers map
 * the result to their own messages with `Command.match`.
 */
import {
  Experiment,
  FlagSummary,
  StartExperimentRequest,
  StopExperimentRequest,
  UpdateFlagRequest,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema } from 'effect';
import { Command } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../../api/ConsoleClient.ts';
import { FlagsTag } from '../../queries/flags.ts';

const scope = { app: AppName, stage: StageName };

/** Turns a flag on or off, or changes its rollout, the variant it serves, or its pinned users. */
export class UpdateFlag extends Command.Service<UpdateFlag>()('console/flags/UpdateFlag', {
  args: { ...scope, flag: Schema.String, change: UpdateFlagRequest },
  success: FlagSummary,
  error: ApiFailure,
  invalidates: () => [FlagsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, flag, change }) =>
          call(api.flags.update({ params: { app, flag }, query: { stage }, payload: change })),
    ),
  );
}

/** Deletes the kept rules of a flag the live deployment no longer declares. */
export class RemoveFlag extends Command.Service<RemoveFlag>()('console/flags/RemoveFlag', {
  args: { ...scope, flag: Schema.String },
  success: Schema.Void,
  error: ApiFailure,
  invalidates: () => [FlagsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, flag }) =>
          call(api.flags.remove({ params: { app, flag }, query: { stage } })),
    ),
  );
}

/** Starts an experiment on a flag: a new salt reshuffles who gets what, and the flag turns on. */
export class StartExperiment extends Command.Service<StartExperiment>()('console/flags/StartExperiment', {
  args: { ...scope, flag: Schema.String, request: StartExperimentRequest },
  success: Experiment,
  error: ApiFailure,
  invalidates: () => [FlagsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, flag, request }) =>
          call(api.flags.startExperiment({ params: { app, flag }, query: { stage }, payload: request })),
    ),
  );
}

/** Stops an experiment, shipping a variant to everyone or turning the flag off. */
export class StopExperiment extends Command.Service<StopExperiment>()('console/flags/StopExperiment', {
  args: { ...scope, id: Schema.String, request: StopExperimentRequest },
  success: Experiment,
  error: ApiFailure,
  invalidates: () => [FlagsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, id, request }) =>
          call(api.flags.stopExperiment({ params: { app, id }, query: { stage }, payload: request })),
    ),
  );
}
