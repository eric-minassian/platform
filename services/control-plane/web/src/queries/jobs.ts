/**
 * A stage's background work beside its runs (`ListJobStats`, in traces.ts): its queues' waiting
 * and given-up jobs, the dead letters themselves, and the writes on them: running a cron by hand,
 * and redriving or discarding dead letters.
 */
import {
  CronRunResponse,
  DeadLetterActionResponse,
  DeadLettersResponse,
  QueueStats,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema } from 'effect';
import { Command, Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ListJobStats } from './traces.ts';
import { ConsoleTag } from './window.ts';

/** A stage's queues and dead letters: a redrive or a discard reads both again. */
export const QueuesTag = Query.Tag('queues');

const stageArgs = { app: AppName, stage: StageName };

/** Each queue's retries waiting for their time and its jobs given up on. They move on their own, so they're polled. */
export class ListQueues extends Query.Service<ListQueues>()('console/jobs/ListQueues', {
  args: stageArgs,
  success: Schema.Array(QueueStats),
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: '15 seconds',
  tags: [ConsoleTag, QueuesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }) =>
          call(api.observe.queues({ params: { app }, query: { stage } })),
    ),
  );
}

/** The stage's dead-letter queue: how many there are, and the first hundred. */
export class ListDeadLetters extends Query.Service<ListDeadLetters>()('console/jobs/ListDeadLetters', {
  args: stageArgs,
  success: DeadLettersResponse,
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: '15 seconds',
  tags: [ConsoleTag, QueuesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }) =>
          call(api.observe.deadLetters({ params: { app }, query: { stage } })),
    ),
  );
}

/** Starts a cron's handler now, as its schedule would. Its run shows in the jobs read once it's reported. */
export class RunCron extends Command.Service<RunCron>()('console/jobs/RunCron', {
  args: { ...stageArgs, name: Schema.String },
  success: CronRunResponse,
  error: ApiFailure,
  invalidates: () => [ListJobStats],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, name }) =>
          call(api.manage.runCron({ params: { app, name }, query: { stage } })),
    ),
  );
}

/** Reads the stage's runs again: while a cron started here hasn't shown up in them. */
export class RefreshJobs extends Command.Service<RefreshJobs>()('console/jobs/RefreshJobs', {
  invalidates: () => [ListJobStats],
}) {
  static readonly layer = this.toLayer(() => Effect.void);
}

/** The given dead letters, or (no `ids`) all of them. */
const action = { ...stageArgs, ids: Schema.optional(Schema.Array(Schema.String)) };

/** Runs dead letters again from their first attempt, on the function their handler runs in now. */
export class Redrive extends Command.Service<Redrive>()('console/jobs/Redrive', {
  args: action,
  success: DeadLetterActionResponse,
  error: ApiFailure,
  invalidates: () => [QueuesTag, ListJobStats],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, ids }) =>
          call(
            api.manage.redrive({
              params: { app },
              query: { stage },
              payload: ids === undefined ? {} : { ids: [...ids] },
            }),
          ),
    ),
  );
}

/** Deletes dead letters from the queue: they won't run again. */
export class Discard extends Command.Service<Discard>()('console/jobs/Discard', {
  args: action,
  success: DeadLetterActionResponse,
  error: ApiFailure,
  invalidates: () => [QueuesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, ids }) =>
          call(
            api.manage.discard({
              params: { app },
              query: { stage },
              payload: ids === undefined ? {} : { ids: [...ids] },
            }),
          ),
    ),
  );
}
