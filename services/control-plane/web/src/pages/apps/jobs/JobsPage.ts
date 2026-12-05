/**
 * An app stage's background work: runs per queue, event subscription, cron
 * and invoke over the page's window, runs and failures over time, jobs
 * waiting to retry, crons to run by hand, and the dead letters (jobs that
 * failed every attempt) to run again or discard. A letter opens in the split
 * panel. Redriving or discarding all of them, or discarding one, asks first.
 */
import type {
  DeadLettersResponse,
  JobsResponse,
  MetricsView,
  QueueStats,
} from '@ericminassian/platform-core';
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, Subscription, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand, HtmlSubscription } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtNum, fmtPct } from '#domain/format';
import { zoomTo } from '#domain/time';
import { Crons } from '../../../features/jobs/Crons.ts';
import {
  besideLetter,
  DeadLettersPanel,
  type DiscardFrom,
  letterIds,
  letterLabel,
  LetterPanel,
  LetterRow,
  LettersPanel,
} from '../../../features/jobs/DeadLetters.ts';
import { JobsTable } from '../../../features/jobs/JobsTable.ts';
import { Flagged, plural } from '../../../features/jobs/parts.ts';
import { ChartPanel } from '../../../features/metrics/ChartPanel.ts';
import { pageTitle, stageOf, timeOf } from '../../../links.ts';
import { Discard, ListDeadLetters, ListQueues, Redrive } from '../../../queries/jobs.ts';
import { stageMemory } from '../../../queries/remembered.ts';
import { ListJobStats } from '../../../queries/traces.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { ConfirmDialog } from '../../../ui/Confirm.ts';
import { ErrorState, Unread } from '../../../ui/ErrorState.ts';
import { Page } from '../../../ui/Page.ts';
import {
  EmptyLoading,
  EmptyState,
  HeldRoom,
  PageHeader,
  Panel,
  Skeleton,
  Stat,
  StatLoading,
} from '../../../ui/parts.ts';

const JobsRoute = AppRoute.subset(['Jobs']);

const RUNS: MetricsView = {
  kind: 'metrics',
  queries: [{ id: 'a', metric: 'jobs', stat: 'count', groupBy: 'outcome' }],
  chart: 'bar',
};
const FAILURES: MetricsView = {
  kind: 'metrics',
  queries: [{ id: 'a', metric: 'jobs', stat: 'count', filter: { outcome: 'error' }, groupBy: 'job' }],
  chart: 'bar',
};
const DURATION: MetricsView = {
  kind: 'metrics',
  queries: [{ id: 'a', metric: 'job_duration', stat: 'p95', groupBy: 'job' }],
  chart: 'line',
  scale: 'log',
};

/** How many rows each of a stage's cards listed: the jobs, queues, crons and dead letters. */
const Shown = Schema.Struct({
  jobs: Schema.Finite,
  queues: Schema.Finite,
  crons: Schema.Finite,
  letters: Schema.Finite,
});
type Shown = typeof Shown.Type;

const shownMemory = stageMemory('jobs', Shown);

const RememberShown = Command.make(
  'RememberJobsShown',
  { args: { key: Schema.String, shown: Shown } },
  ({ key, shown }) => shownMemory.write(key, shown),
);

/** The rows the jobs table holds before its read answers, on a stage this browser hasn't seen. */
const JOBS_ROWS = 3;

/**
 * The letter whose row takes focus once letters went, with the control pressed: `null` for the
 * panel, when none would be left beside them.
 */
const Beside = Schema.NullOr(Schema.String);

const From = Schema.Literals(['row', 'panel']);

/**
 * What a confirmation asks: redrive or discard every letter, or discard one (from its row or its
 * panel). `sent` once agreed, until the action answers.
 */
const Asking = Schema.Struct({
  kind: Schema.Literals(['redrive-all', 'discard-all', 'discard-one']),
  id: Schema.NullOr(Schema.String),
  from: Schema.NullOr(From),
  beside: Beside,
  sent: Schema.Boolean,
  /**
   * The letters it's about as it was asked: how many, and the one's name (none for a message the
   * platform didn't write). Once agreed they're gone, and it closes still naming them.
   */
  total: Schema.Finite,
  name: Schema.NullOr(Schema.String),
});

/** A question about every letter. */
const askingAll = (letters: AsyncResult.AsyncResult<DeadLettersResponse, unknown>) => ({
  id: null,
  from: null,
  beside: null,
  sent: false,
  total: AsyncResult.isSuccess(letters) ? letters.value.total : 0,
  name: null,
});

const JobsMessage = UiSchema.TaggedEnum({
  ReadRemembered: { key: Schema.String, shown: Schema.NullOr(Shown) },
  /** The runs, queues or letters answered: once all have, what the cards listed is remembered. */
  ChangedReads: {},
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
  OpenedLetter: { id: Schema.String },
  ClosedLetter: {},
  ClickedRedrive: { id: Schema.String, beside: Beside },
  ClickedDiscard: { id: Schema.String, from: From, beside: Beside },
  ClickedRedriveAll: {},
  ClickedDiscardAll: {},
  ClickedConfirm: {},
  ClosedConfirm: {},
  /** A redrive or discard went through: say how many, and close what asked or showed them. */
  Acted: {
    which: Schema.Literals(['redrive', 'discard']),
    count: Schema.Finite,
    ids: Schema.NullOr(Schema.Array(Schema.String)),
    beside: Beside,
  },
  Failed: { reason: Schema.String, where: Schema.Literals(['toast', 'confirm']) },
});
type Msg = typeof JobsMessage.Type;

export const JobsPage = Html.component({
  name: 'JobsPage',
  props: Schema.Struct({ route: JobsRoute }),
  model: Schema.Struct({
    /** The dead letter in the split panel. */
    open: Schema.NullOr(Schema.String),
    /** What the confirmation asks, kept while it closes. */
    asking: Schema.NullOr(Asking),
    askOpen: Schema.Boolean,
    askError: Schema.NullOr(Schema.String),
    /** What this browser remembers of the stage's cards (`key` is its `app/stage`). */
    remembered: Schema.NullOr(Schema.Struct({ key: Schema.String, shown: Shown })),
  }),
  message: JobsMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    jobs: {
      query: ListJobStats,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
      }),
      onChange: () => JobsMessage.ChangedReads(),
    },
    queues: {
      query: ListQueues,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
      onChange: () => JobsMessage.ChangedReads(),
    },
    letters: {
      query: ListDeadLetters,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
      onChange: () => JobsMessage.ChangedReads(),
    },
  },
  restore: (model) => ({ ...model, asking: null, askOpen: false, askError: null }),
}).make({
  // What this browser remembers of the stage's cards, read before the first paint so it holds their
  // room from the start; and again for each stage shown after.
  init: ({ props }) => ({
    open: null,
    asking: null,
    askOpen: false,
    askError: null,
    remembered: rememberedOf(stageKey(props.route)),
  }),
  subscriptions: ({ model, props }) => [
    Subscription.make('remembered', stageKey(props.route), (key) =>
      Stream.fromEffect(Effect.sync(() => JobsMessage.ReadRemembered({ key, shown: shownMemory.read(key) }))),
    ),
    // Escape closes the letter, unless a confirmation is open over it (it closes that).
    model.open === null || model.askOpen
      ? null
      : HtmlSubscription.shortcuts([{ key: 'Escape', message: JobsMessage.ClosedLetter() }]),
  ],
  update: {
    ReadRemembered: ($, { key, shown }) =>
      shown === null || $.model.remembered?.key === key ? $.model : $.evolve({ remembered: { key, shown } }),
    ChangedReads: ($) => {
      const { jobs, queues, letters } = $.queries;
      if (!AsyncResult.isSuccess(jobs) || !AsyncResult.isSuccess(queues) || !AsyncResult.isSuccess(letters)) {
        return $.model;
      }
      const key = stageKey($.props.route);
      const shown: Shown = {
        jobs: jobs.value.jobs.length,
        queues: queues.value.length,
        crons: jobs.value.crons.length,
        letters: letters.value.items.length,
      };
      const was = $.model.remembered;
      return was !== null && was.key === key && sameShown(was.shown, shown)
        ? $.model
        : $.evolve({ remembered: { key, shown } }).run(
            RememberShown.make({ key, shown }).pipe(Command.asNoop),
          );
    },
    // A drag across a chart zooms the page's window; Back returns to the one before.
    ZoomedChart: ($, { from, to }) =>
      $.run(
        Router.patchSearch(JobsRoute, $.props.route, zoomTo(from, to), { history: 'push' }).pipe(
          Command.asNoop,
        ),
      ),
    OpenedLetter: ($, { id }) => $.evolve({ open: id }),
    ClosedLetter: ($) => $.evolve({ open: null }),
    ClickedRedrive: ($, { id, beside }) => $.run(act($.props.route, 'redrive', [id], 'toast', beside)),
    ClickedDiscard: ($, { id, from, beside }) => {
      const letters = $.queries.letters;
      const letter = AsyncResult.isSuccess(letters)
        ? letters.value.items.find((l) => l.id === id)
        : undefined;
      return $.evolve({
        asking: {
          kind: 'discard-one',
          id,
          from,
          beside,
          sent: false,
          total: 1,
          name: letter === undefined || letter.kind === 'unknown' ? null : letterLabel(letter),
        },
        askOpen: true,
        askError: null,
      });
    },
    ClickedRedriveAll: ($) =>
      $.evolve({
        asking: { kind: 'redrive-all', ...askingAll($.queries.letters) },
        askOpen: true,
        askError: null,
      }),
    ClickedDiscardAll: ($) =>
      $.evolve({
        asking: { kind: 'discard-all', ...askingAll($.queries.letters) },
        askOpen: true,
        askError: null,
      }),
    // It fades out as it was: what it asked, and any error under it, stay until the next question.
    ClosedConfirm: ($) => $.evolve({ askOpen: false }),
    ClickedConfirm: ($) => {
      const asking = $.model.asking;
      if (asking === null || !$.model.askOpen) return $.model;
      return $.evolve({ asking: { ...asking, sent: true }, askError: null }).run(
        asking.kind === 'redrive-all'
          ? act($.props.route, 'redrive', undefined, 'confirm', null)
          : act(
              $.props.route,
              'discard',
              asking.id === null ? undefined : [asking.id],
              'confirm',
              asking.beside,
            ),
      );
    },
    Acted: ($, { which, count, ids, beside }) => {
      const toast =
        which === 'redrive'
          ? `Running ${plural(count, 'job')} again`
          : `Discarded ${plural(count, 'dead letter')}`;
      // The open letter is gone from the queue once it (or every letter) was acted on.
      const closes = ids === null || ($.model.open !== null && ids.includes($.model.open));
      return (
        $.evolve({ askOpen: false, ...(closes ? { open: null } : {}) })
          .send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: { id: `jobs:${toast}`, title: toast, type: 'success' },
          })
          // What was pressed (a row's button, the panel's, or the header's once none are left) goes
          // with the letters, and focus with it: it moves on to the letter beside them, or the panel.
          .run(
            HtmlCommand.Focus.make({ ref: beside === null ? LettersPanel : LetterRow.at(beside) }).pipe(
              Command.asNoop,
            ),
          )
      );
    },
    Failed: ($, { reason, where }) =>
      where === 'confirm'
        ? $.evolve({
            asking: $.model.asking === null ? null : { ...$.model.asking, sent: false },
            askError: reason,
          })
        : $.send(ToastProvider, {
            _tag: 'RequestedAdd',
            toast: { id: `jobs-failed:${reason}`, title: reason, type: 'error' },
          }),
  },
  head: ({ props }) => [Head.title(pageTitle('Jobs', props.route))],
  view: (h, model) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const time = timeOf(route);
    const window = windowArgs(time, h.reads.prefs.refreshMs);
    const letters = h.queries.letters;
    const items = AsyncResult.isSuccess(letters) ? letters.value.items : [];
    const remembered = model.remembered?.key === stageKey(route) ? model.remembered.shown : null;
    // A stage seen before holds the room its cards took then. On a first visit the cards under the
    // jobs wait for the reads that size them (the runs, the queues, then the letters), so nothing
    // already drawn moves when they answer: they come in under the jobs, at their size.
    const answered = (read: AsyncResult.AsyncResult<unknown, unknown>) => !AsyncResult.isInitial(read);
    const sized = remembered !== null || (answered(h.queries.jobs) && answered(h.queries.queues));
    const lettersSized = sized && (remembered !== null || answered(letters));
    const open = model.open === null ? undefined : items.find((l) => l.id === model.open);
    const busy = h.isRunning(Redrive) || h.isRunning(Discard);
    const on = {
      open: (id: string) => JobsMessage.OpenedLetter({ id }),
      redrive: (id: string) => JobsMessage.ClickedRedrive({ id, beside: besideLetter(items, id) }),
      discard: (id: string, from: DiscardFrom) =>
        JobsMessage.ClickedDiscard({ id, from, beside: besideLetter(items, id) }),
      redriveAll: JobsMessage.ClickedRedriveAll(),
      discardAll: JobsMessage.ClickedDiscardAll(),
      close: JobsMessage.ClosedLetter(),
    };
    const chart = (
      key: string,
      title: string,
      description: string,
      view: MetricsView,
      empty: string,
      subject?: string,
    ) =>
      ChartPanel(h, {
        key,
        props: {
          app,
          stage,
          time,
          view,
          title,
          description,
          height: 180,
          empty,
          ...(subject === undefined ? {} : { subject }),
        },
        onEmit: { Zoomed: ({ from, to }) => JobsMessage.ZoomedChart({ from, to }) },
      });
    return Page(h, {
      children: [
        PageHeader(h, { title: 'Jobs', description: `Queue, event, cron and invoke runs on ${stage}.` }),
        figures(h, h.queries.jobs, h.queries.queues, letters),
        h.div
          .class('grid grid-cols-1 gap-4 wide:grid-cols-3')
          .children(
            chart('runs', 'Runs', 'By outcome', RUNS, 'No runs in this range'),
            chart(
              'failures',
              'Failed runs by job',
              'Stacked',
              FAILURES,
              'No failed runs in this range',
              'failed runs',
            ),
            chart('duration', 'Duration', 'p95 by job, on a log scale', DURATION, 'No runs in this range'),
          ),
        JobsTable(h, {
          key: 'jobs',
          props: { app, stage, time, window, rows: remembered?.jobs ?? JOBS_ROWS },
        }),
        sized
          ? h.div
              .key('queues')
              .class('grid grid-cols-1 items-start gap-4 wide:grid-cols-2')
              .children(
                queuesPanel(h, h.queries.queues, remembered?.queues ?? 0),
                Crons(h, { key: 'crons', props: { app, stage, window, rows: remembered?.crons ?? 0 } }),
              )
          : null,
        lettersSized
          ? DeadLettersPanel(h, {
              result: letters,
              open: model.open,
              busy,
              on,
              rows: remembered?.letters ?? 0,
            }).key('letters')
          : null,
        confirmDialog(h, model, busy),
      ],
      split: open === undefined ? undefined : [LetterPanel(h, open, busy, on)],
    });
  },
});

/** Whose cards a memory is: the app's stage. */
const stageKey = (route: typeof JobsRoute.Type) => `${route.params.app}/${stageOf(route)}`;

const rememberedOf = (key: string) => {
  const shown = shownMemory.read(key);
  return shown === null ? null : { key, shown };
};

const sameShown = (a: Shown, b: Shown) =>
  a.jobs === b.jobs && a.queues === b.queues && a.crons === b.crons && a.letters === b.letters;

/**
 * Redrives or discards `ids` (all of them without), reporting to the toast or the confirmation that
 * asked, and focusing the row `beside` them once they're done.
 */
const act = (
  route: typeof JobsRoute.Type,
  which: 'redrive' | 'discard',
  ids: ReadonlyArray<string> | undefined,
  where: 'toast' | 'confirm',
  beside: string | null,
) => {
  const args = { app: route.params.app, stage: stageOf(route), ...(ids === undefined ? {} : { ids }) };
  const outcome = Command.match({
    onSuccess: ({ count }: { readonly count: number }) =>
      JobsMessage.Acted({ which, count, ids: ids ?? null, beside }),
    onFailure: (failure: ApiFailure) => JobsMessage.Failed({ reason: failureMessage(failure), where }),
  });
  return which === 'redrive' ? Redrive.make(args).pipe(outcome) : Discard.make(args).pipe(outcome);
};

/** Runs and failures over the window, what's waiting to retry and what's given up on. */
const figures = (
  h: Html.H<Msg>,
  result: AsyncResult.AsyncResult<JobsResponse, ApiFailure>,
  queues: AsyncResult.AsyncResult<ReadonlyArray<QueueStats>, ApiFailure>,
  letters: AsyncResult.AsyncResult<DeadLettersResponse, ApiFailure>,
) => {
  // Until the runs arrive there's no telling a quiet range from a loading one.
  if (AsyncResult.isInitial(result)) {
    return h.div
      .class('stats')
      .attr('aria-busy', 'true')
      .children(FIGURES.map((label) => h.div.key(label).class('panel').children(StatLoading(h, label))));
  }
  const jobs = AsyncResult.isSuccess(result) ? result.value.jobs : undefined;
  const ok = jobs?.reduce((n, j) => n + j.ok, 0) ?? 0;
  const failed = jobs?.reduce((n, j) => n + j.error, 0) ?? 0;
  const runs = ok + failed;
  const scheduled = AsyncResult.isSuccess(queues)
    ? queues.value.reduce((n, q) => n + q.scheduled, 0)
    : undefined;
  const total = AsyncResult.isSuccess(letters) ? letters.value.total : undefined;
  const waiting = AsyncResult.isSuccess(result) && result.waiting;
  return h.div
    .class('stats')
    .attrs({ 'data-dimmed': waiting ? '' : undefined, 'aria-busy': waiting ? 'true' : undefined })
    .children(
      // A figure whose read failed is "—": the card that lists that read (the jobs, the queues, the
      // dead letters) says why, once, with Retry.
      h.div
        .class('panel')
        .children(
          jobs === undefined
            ? StatUnread(h, 'Runs', "Couldn't load the jobs")
            : Stat(h, { label: 'Runs', value: fmtNum(runs), note: plural(jobs.length, 'job') }),
        ),
      h.div.class('panel').children(
        jobs === undefined
          ? StatUnread(h, 'Failed', "Couldn't load the jobs")
          : Stat(h, {
              label: 'Failed',
              value: fmtNum(failed),
              tone: failed > 0 ? 'bad' : undefined,
              note: runs > 0 ? `${fmtPct(failed / runs)} of runs` : 'no runs in this range',
            }),
      ),
      h.div.class('panel').children(
        AsyncResult.isFailure(queues) && scheduled === undefined
          ? StatUnread(h, 'Waiting to retry', "Couldn't load the queues")
          : scheduled === undefined
            ? StatLoading(h, 'Waiting to retry')
            : Stat(h, {
                label: 'Waiting to retry',
                value: fmtNum(scheduled),
                // One line on a phone's half-width card, or the row grows past its skeleton's height.
                note: 'retrying, or delayed',
              }),
      ),
      h.div.class('panel').children(
        AsyncResult.isFailure(letters) && total === undefined
          ? StatUnread(h, 'Dead letters', "Couldn't load the dead letters")
          : total === undefined
            ? StatLoading(h, 'Dead letters')
            : Stat(h, {
                label: 'Dead letters',
                value: fmtNum(total),
                tone: total > 0 ? 'bad' : undefined,
                note: 'failed every attempt',
              }),
      ),
    );
};

/** A figure whose read failed: its label, "—", and its note's line, kept, so the card holds its height. */
const StatUnread = (h: Html.H<Msg>, label: string, title: string) =>
  h.div
    .class('stat')
    .children(
      h.div.class('stat-label').children(label),
      h.div.class('stat-value t-secondary').children(Unread(h, title, label)),
      h.div.class('stat-note').children('\u00a0'),
    );

/** The figures over the cards, in order. */
const FIGURES = ['Runs', 'Failed', 'Waiting to retry', 'Dead letters'];

/** The queues while they're read: as many rows as last time (none: its empty state's room). */
const queuesLoading = (h: Html.H<Msg>, rows: number) =>
  rows === 0
    ? EmptyLoading(h)
    : queuesTable(
        h,
        Array.from({ length: rows }, (_, i) =>
          h.tr
            .key(String(i))
            .attr('aria-busy', 'true')
            .children(
              h.td.children(lineSkeleton(h, ['w-24', 'w-16', 'w-20'][i % 3]!)),
              h.td.children(lineSkeleton(h, 'ml-auto w-8')),
              h.td.children(lineSkeleton(h, 'ml-auto w-8')),
            ),
        ),
      );

/** `rows`: as many as it listed last time, while it's read (none: its empty state's room). */
const queuesPanel = (
  h: Html.H<Msg>,
  result: AsyncResult.AsyncResult<ReadonlyArray<QueueStats>, ApiFailure>,
  rows: number,
) =>
  Panel(h, {
    title: 'Queues',
    flush: true,
    dimmed: AsyncResult.isSuccess(result) && result.waiting,
    children: [
      AsyncResult.match(result, {
        onInitial: () => queuesLoading(h, rows),
        onFailure: () =>
          // In the room the queues took while they were read.
          HeldRoom(
            h,
            [queuesLoading(h, rows)],
            [
              ErrorState(h, {
                key: 'error:result',
                props: {
                  title: "Couldn't load the queues",
                  inline: true,
                  ...(failureOf(result) === undefined ? {} : { failure: failureOf(result)! }),
                },
              }),
            ],
          ),
        onSuccess: ({ value }) =>
          value.length === 0
            ? EmptyState(h, { icon: 'checklist', title: 'No queues on this stage' })
            : queuesTable(
                h,
                value.map((q) =>
                  h.tr.key(q.name).children(
                    h.td.attr('data-truncate', '').children(h.span.class('mono').children(q.name)),
                    h.td
                      .attrs({
                        'data-numeric': '',
                        title: 'Messages retrying, or sent with a delay, waiting for their time',
                      })
                      .children(fmtNum(q.scheduled)),
                    h.td
                      .attr('data-numeric', '')
                      .children(Flagged(h, fmtNum(q.deadLetter), q.deadLetter > 0)),
                  ),
                ),
              ),
      }),
    ],
  });

// The columns keep their widths, so the rows landing in the skeleton's place don't move the head.
const queuesTable = <C extends View.Children<Msg>>(h: Html.H<Msg>, rows: C) =>
  h.table
    .class('tbl table-fixed')
    .attr('aria-label', 'Queues')
    .children(
      h.thead.children(
        h.tr.children(
          h.th.attr('scope', 'col').children('Queue'),
          h.th.class('w-36').attrs({ scope: 'col', 'data-numeric': '' }).children('Waiting to retry'),
          h.th.class('w-32').attrs({ scope: 'col', 'data-numeric': '' }).children('Dead letters'),
        ),
      ),
      h.tbody.children(rows),
    );

/** A line of a row while it's read: a shimmer in a line of the table's height. */
const lineSkeleton = (h: Html.H<Msg>, width: string) =>
  h.div.class('flex h-[18px] items-center').children(Skeleton(h, `h-3 ${width}`));

/** The question before redriving or discarding every letter, or discarding one. */
const confirmDialog = (
  h: Html.H<Msg>,
  model: {
    readonly asking: typeof Asking.Type | null;
    readonly askOpen: boolean;
    readonly askError: string | null;
  },
  busy: boolean,
) => {
  const asking = model.asking;
  if (asking === null) return null;
  const total = asking.total;
  // Closing unanswered, focus goes back to what asked; agreed, the letters go and that control with
  // them (once the list is read again), so it goes on to the row beside them, or the panel.
  const returnTo = asking.sent
    ? asking.beside === null
      ? letterIds.panel(h)
      : letterIds.row(h, asking.beside)
    : asking.kind === 'discard-one'
      ? letterIds.discard(h, asking.from ?? 'row', asking.id ?? '')
      : letterIds.all(h, asking.kind === 'redrive-all' ? 'redrive' : 'discard');
  const common = {
    key: `ask:${asking.kind}:${asking.id ?? ''}`,
    returnTo,
    open: model.askOpen,
    running: busy,
    error: model.askError,
    onConfirm: JobsMessage.ClickedConfirm(),
    onClose: JobsMessage.ClosedConfirm(),
  };
  if (asking.kind === 'redrive-all') {
    return ConfirmDialog(h, {
      ...common,
      title: `Redrive ${plural(total, 'dead letter')}?`,
      description:
        total === 1
          ? "It runs again from its first attempt, on the function its handler runs in now. If the platform didn't write it, it stays in the queue."
          : "Each runs again from its first attempt, on the function its handler runs in now. Messages the platform didn't write stay in the queue.",
      confirmLabel: `Redrive ${plural(total, 'dead letter')}`,
    });
  }
  if (asking.kind === 'discard-all') {
    return ConfirmDialog(h, {
      ...common,
      title: `Discard ${plural(total, 'dead letter')}?`,
      description: `${total === 1 ? "It's" : "They're"} deleted from the dead-letter queue and won't run again.`,
      confirmLabel: `Discard ${plural(total, 'dead letter')}`,
      danger: true,
    });
  }
  return ConfirmDialog(h, {
    ...common,
    title: asking.name === null ? 'Discard this message?' : `Discard this ${asking.name} dead letter?`,
    description: "It's deleted from the dead-letter queue and won't run again.",
    confirmLabel: asking.name === null ? 'Discard message' : 'Discard dead letter',
    danger: true,
  });
};
