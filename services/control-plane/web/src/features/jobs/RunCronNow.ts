/**
 * The button that runs a cron now, on the cron's own page. A run started here
 * shows as running until a read of the runs has a later one than the read had
 * when it started (the server's clock says when a run was, not this
 * browser's); the runs are read again every few seconds meanwhile. A run's
 * telemetry can lag, or never come (it failed to start), so a start stops
 * showing after two minutes. It's always reviewed first: what a cron does
 * can't be undone.
 */
import type { JobsResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Duration, Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Subscription, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage } from '#domain/errors';
import { RefreshJobs, RunCron } from '../../queries/jobs.ts';
import { ListJobStats } from '../../queries/traces.ts';
import { WindowArgs } from '../../queries/window.ts';
import { Button } from '../../ui/parts.ts';
import { ReviewDialog } from '../../ui/Review.ts';

/** How often the runs are read again while a run started here hasn't shown up, and for how long at most. */
const STARTED_POLL = Duration.seconds(5);
const STARTED_WAIT = Duration.minutes(2);

const RunCronMessage = UiSchema.TaggedEnum({
  ClickedRun: {},
  ConfirmedRun: {},
  ClosedReview: {},
  StartedRun: {},
  FailedRun: { reason: Schema.String },
  ExpiredStart: {},
  PolledRuns: {},
});

export const RunCronNow = Html.component({
  name: 'RunCronNow',
  props: Schema.Struct({ app: AppName, stage: StageName, window: WindowArgs, name: Schema.String }),
  model: Schema.Struct({
    asking: Schema.Boolean,
    error: Schema.NullOr(Schema.String),
    /** A run started here: the cron's last run as the read had it then. */
    started: Schema.NullOr(Schema.Struct({ before: Schema.NullOr(Schema.String) })),
  }),
  message: RunCronMessage,
  queries: {
    jobs: {
      query: ListJobStats,
      args: ({ props }) => ({ app: props.app, stage: props.stage, window: props.window }),
    },
  },
  // A start shown after Back would be one nobody is waiting on.
  restore: false,
}).make({
  init: () => ({ asking: false, error: null, started: null }),
  subscriptions: ({ model, props, queries }) =>
    model.started === null || lastRunOf(queries.jobs, props.name) !== model.started.before
      ? []
      : [
          Subscription.make(
            'expire',
            Stream.fromEffect(Effect.sleep(STARTED_WAIT)).pipe(
              Stream.map(() => RunCronMessage.ExpiredStart()),
            ),
          ),
          Subscription.make(
            'poll',
            Stream.tick(STARTED_POLL).pipe(
              Stream.drop(1),
              Stream.map(() => RunCronMessage.PolledRuns()),
            ),
          ),
        ],
  update: {
    ClickedRun: ($) => $.evolve({ asking: true, error: null }),
    ClosedReview: ($) => $.evolve({ asking: false }),
    ConfirmedRun: ($) => {
      const { app, stage, name } = $.props;
      return $.evolve({ error: null, started: { before: lastRunOf($.queries.jobs, name) } }).run(
        RunCron.make({ app, stage, name }).pipe(
          Command.match({
            onSuccess: () => RunCronMessage.StartedRun(),
            onFailure: (failure) => RunCronMessage.FailedRun({ reason: failureMessage(failure) }),
          }),
        ),
      );
    },
    StartedRun: ($) =>
      $.evolve({ asking: false }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: {
          id: `cron:${$.props.stage}:${$.props.name}`,
          title: `Started ${$.props.name} on ${$.props.stage}`,
          type: 'success',
        },
      }),
    FailedRun: ($, { reason }) => $.evolve({ error: reason, started: null }),
    ExpiredStart: ($) => $.evolve({ started: null }),
    PolledRuns: ($) => $.run(RefreshJobs.make()),
  },
  view: (h, model) => {
    const { app, stage, name } = h.props;
    const { jobs } = h.queries;
    const starting = h.isRunning(RunCron);
    const running = !starting && model.started !== null && lastRunOf(jobs, name) === model.started.before;
    // Without the runs there'd be no telling a new one from the last.
    const off = running || !AsyncResult.isSuccess(jobs);
    return h.div.class('contents').children(
      Button(h, {
        size: 's',
        icon: running ? 'loader-circle' : 'play',
        spinning: running,
        disabled: off,
      })
        .on('click', () => (off ? undefined : RunCronMessage.ClickedRun()))
        .children(running ? 'Running…' : 'Run now'),
      ReviewDialog(h, {
        key: 'run',
        open: model.asking,
        title: `Run ${name} now`,
        where: { app, stage },
        description:
          'Its handler runs once, as its schedule would run it. The next scheduled run is unchanged.',
        confirmLabel: 'Run now',
        running: starting,
        error: model.error,
        onConfirm: RunCronMessage.ConfirmedRun(),
        onClose: RunCronMessage.ClosedReview(),
      }),
    );
  },
});

const lastRunOf = (jobs: AsyncResult.AsyncResult<JobsResponse, unknown>, name: string): string | null =>
  AsyncResult.isSuccess(jobs)
    ? (jobs.value.jobs.find((j) => j.kind === 'cron' && j.name === name)?.lastRun ?? null)
    : null;
