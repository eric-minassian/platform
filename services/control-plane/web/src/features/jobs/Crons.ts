/**
 * A stage's crons: each one's schedule and last run, and a button that runs
 * it now. A run started here shows as running until a read of the runs has a
 * later one than the read had when it started (the server's clock says when
 * a run was, not this browser's); the runs are read again every few seconds
 * meanwhile. A run's telemetry can lag, or never come (it failed to start),
 * so each start stops showing after two minutes.
 */
import type { JobsResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Duration, Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Subscription, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { failureMessage } from '#domain/errors';
import { fmtDateTime, relTime } from '#domain/format';
import { RefreshJobs, RunCron } from '../../queries/jobs.ts';
import { ListJobStats } from '../../queries/traces.ts';
import { WindowArgs } from '../../queries/window.ts';
import { UnreadCell } from '../../ui/ErrorState.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, EmptyLoading, EmptyState, Panel, Skeleton } from '../../ui/parts.ts';

/** How often the runs are read again while a run started here hasn't shown up, and for how long at most. */
const STARTED_POLL = Duration.seconds(5);
const STARTED_WAIT = Duration.minutes(2);

/** A run started here: the cron's last run as the read had it then. `token` tells starts apart. */
const Started = Schema.Struct({
  stage: Schema.String,
  name: Schema.String,
  before: Schema.NullOr(Schema.String),
  token: Schema.Finite,
});
type Started = typeof Started.Type;

const lastRunOf = (jobs: JobsResponse, name: string): string | null =>
  jobs.jobs.find((j) => j.kind === 'cron' && j.name === name)?.lastRun ?? null;

/** The crons started here, on `stage`, that no read has shown a run of yet. */
const runningOf = (started: ReadonlyArray<Started>, stage: string, jobs: JobsResponse | undefined) =>
  jobs === undefined
    ? []
    : started.filter((s) => s.stage === stage && lastRunOf(jobs, s.name) === s.before).map((s) => s.name);

const CronsMessage = UiSchema.TaggedEnum({
  ClickedRun: { name: Schema.String },
  StartedRun: { name: Schema.String, stage: Schema.String },
  FailedRun: { token: Schema.Finite, reason: Schema.String },
  ExpiredStart: { token: Schema.Finite },
  PolledRuns: {},
});

export const Crons = Html.component({
  name: 'Crons',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    window: WindowArgs,
    /** The rows it listed last time, held while it's read (none: its empty state's room). */
    rows: Schema.Finite,
  }),
  model: Schema.Struct({ started: Schema.Array(Started), next: Schema.Finite }),
  message: CronsMessage,
  queries: {
    jobs: {
      query: ListJobStats,
      args: ({ props }) => ({ app: props.app, stage: props.stage, window: props.window }),
    },
  },
  // A start shown after Back would be one nobody is waiting on.
  restore: false,
}).make({
  init: () => ({ started: [], next: 0 }),
  subscriptions: ({ model, props, queries }) => {
    const jobs = AsyncResult.isSuccess(queries.jobs) ? queries.jobs.value : undefined;
    const waiting = runningOf(model.started, props.stage, jobs).length > 0;
    return [
      ...model.started.map((s) =>
        Subscription.make('expire', s.token, (token) =>
          Stream.fromEffect(Effect.sleep(STARTED_WAIT)).pipe(
            Stream.map(() => CronsMessage.ExpiredStart({ token })),
          ),
        ),
      ),
      waiting
        ? Subscription.make(
            'poll',
            Stream.tick(STARTED_POLL).pipe(
              Stream.drop(1),
              Stream.map(() => CronsMessage.PolledRuns()),
            ),
          )
        : null,
    ];
  },
  update: {
    ClickedRun: ($, { name }) => {
      const { app, stage } = $.props;
      const jobs = AsyncResult.isSuccess($.queries.jobs) ? $.queries.jobs.value : undefined;
      // The button is off (but focusable) while the runs aren't read, or this cron's run is pending.
      if (jobs === undefined || runningOf($.model.started, stage, jobs).includes(name)) return $.model;
      const token = $.model.next;
      return $.evolve({
        started: [
          ...$.model.started.filter((s) => !(s.stage === stage && s.name === name)),
          { stage, name, before: lastRunOf(jobs, name), token },
        ],
        next: token + 1,
      }).run(
        RunCron.make({ app, stage, name }).pipe(
          Command.match({
            onSuccess: () => CronsMessage.StartedRun({ name, stage }),
            onFailure: (failure) => CronsMessage.FailedRun({ token, reason: failureMessage(failure) }),
          }),
        ),
      );
    },
    StartedRun: ($, { name, stage }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: `cron:${stage}:${name}`, title: `Started ${name} on ${stage}`, type: 'success' },
      }),
    FailedRun: ($, { token, reason }) =>
      $.evolve({ started: $.model.started.filter((s) => s.token !== token) }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: `cron-failed:${token}`, title: reason, type: 'error' },
      }),
    ExpiredStart: ($, { token }) => $.evolve({ started: $.model.started.filter((s) => s.token !== token) }),
    PolledRuns: ($) => $.run(RefreshJobs.make()),
  },
  view: (h, model) => {
    const { stage } = h.props;
    const result = h.queries.jobs;
    const jobs = AsyncResult.isSuccess(result) ? result.value : undefined;
    const running = runningOf(model.started, stage, jobs);
    const busy = h.isRunning(RunCron);
    return Panel(h, {
      title: 'Crons',
      flush: true,
      dimmed: AsyncResult.isSuccess(result) && result.waiting,
      children: [
        jobs === undefined
          ? AsyncResult.isFailure(result)
            ? // The jobs' read: the Jobs card says why, once, with Retry. Its rows keep their places,
              // as many as it held while it was read, each value "—"; a card that held none (it
              // comes in once the read answers, on a first visit) is one row, not an empty state's room.
              cronsHead(h).children(
                h.caption.class('sr-only').children(UNREAD),
                h.tbody.children(
                  Array.from({ length: Math.max(1, h.props.rows) }, (_, i) =>
                    h.tr
                      .key(String(i))
                      .attr('aria-hidden', 'true')
                      .children(
                        h.td.children(unread(h)),
                        h.td.children(unread(h)),
                        h.td.children(unread(h, 'justify-end')),
                        h.td.class('w-0'),
                      ),
                  ),
                ),
              )
            : loading(h, h.props.rows)
          : jobs.crons.length === 0
            ? EmptyState(h, { icon: 'calendar', title: 'No crons on this stage' })
            : cronsHead(h).children(
                h.tbody.children(
                  jobs.crons.map((c) => {
                    const isRunning = running.includes(c.name);
                    const last = lastRunOf(jobs, c.name);
                    return h.tr.key(c.name).children(
                      h.td.attr('data-truncate', '').children(h.span.class('mono').children(c.name)),
                      h.td.class('mono t-secondary whitespace-nowrap').children(c.schedule),
                      h.td
                        .attr('data-numeric', '')
                        .children(
                          isRunning
                            ? h.span
                                .class('t-secondary inline-flex items-center gap-1.5')
                                .children(
                                  h.span
                                    .class('spin inline-flex')
                                    .children(Icon(h, 'status-in-progress', 's')),
                                  'Running…',
                                )
                            : h.span
                                .attr('title', last === null ? undefined : fmtDateTime(last))
                                .children(last === null ? 'never' : relTime(last)),
                        ),
                      h.td.class('w-0 py-0 whitespace-nowrap text-right').children(
                        // Only the icon on a phone, where the words would push the table past its card.
                        Button(h, { size: 's', icon: 'play', disabled: busy || isRunning })
                          .attr('aria-label', `Run ${c.name} now`)
                          .on('click', CronsMessage.ClickedRun({ name: c.name }))
                          .children(h.span.class('max-sm:sr-only').children('Run now')),
                      ),
                    );
                  }),
                ),
              ),
      ],
    });
  },
});

const cronsHead = <M>(h: Html.H<M>) =>
  h.table
    .class('tbl')
    .attr('aria-label', 'Crons')
    .children(
      h.thead.children(
        h.tr.children(
          h.th.attr('scope', 'col').children('Cron'),
          // At least the room these columns' cells take, so they sit where they will while it's read.
          h.th.class('min-w-32 max-sm:min-w-24').attr('scope', 'col').children('Schedule, UTC'),
          h.th
            .class('min-w-24 max-sm:min-w-20')
            .attrs({ scope: 'col', 'data-numeric': '' })
            .children('Last run'),
          h.th
            .class('min-w-32 max-sm:min-w-16')
            .attr('scope', 'col')
            .children(h.span.class('sr-only').children('Actions')),
        ),
      ),
    );

/** A line of a row while it's read: a shimmer in a line of the table's height. */
const line = <M>(h: Html.H<M>, width: string) =>
  h.div.class('flex h-[18px] items-center').children(Skeleton(h, `h-3 ${width}`));

/** What the crons' read (the jobs') failing says, on each of their values' "—". */
const UNREAD = "Couldn't load the jobs";

/** A value whose read failed, in a line of the table's height. */
const unread = <M>(h: Html.H<M>, align = '') =>
  h.div.class('flex h-[18px] items-center t-secondary', align).children(UnreadCell(h, UNREAD));

/** The crons while they're read: as many rows as last time (none: its empty state's room). */
const loading = <M>(h: Html.H<M>, rows: number) =>
  rows === 0
    ? EmptyLoading(h)
    : cronsHead(h).children(
        h.tbody.children(
          Array.from({ length: rows }, (_, i) =>
            h.tr
              .key(String(i))
              .attr('aria-busy', 'true')
              .children(
                h.td.attr('data-truncate', '').children(line(h, ['w-24', 'w-16', 'w-20'][i % 3]!)),
                h.td.children(line(h, 'w-20')),
                h.td.children(line(h, 'ml-auto w-14')),
                h.td.class('w-0').children(line(h, 'ml-auto w-6 sm:w-20')),
              ),
          ),
        ),
      );
