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
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { type ApiFailure, failureMessage, failureOf } from '#domain/errors';
import { fmtNum, fmtPct } from '#domain/format';
import { zoomTo } from '#domain/time';
import { Crons } from '../../../features/jobs/Crons.ts';
import { DeadLettersPanel, letterLabel, LetterPanel } from '../../../features/jobs/DeadLetters.ts';
import { JobsTable } from '../../../features/jobs/JobsTable.ts';
import { Flagged, plural } from '../../../features/jobs/parts.ts';
import { ChartPanel } from '../../../features/metrics/ChartPanel.ts';
import { pageTitle, stageOf, timeOf } from '../../../links.ts';
import { Discard, ListDeadLetters, ListQueues, Redrive } from '../../../queries/jobs.ts';
import { ListJobStats } from '../../../queries/traces.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { ConfirmDialog } from '../../../ui/Confirm.ts';
import { Page } from '../../../ui/Page.ts';
import { EmptyState, PageHeader, Panel, Skeleton, Stat } from '../../../ui/parts.ts';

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

/** What a confirmation asks: redrive or discard every letter, or discard one. */
const Asking = Schema.Struct({
  kind: Schema.Literals(['redrive-all', 'discard-all', 'discard-one']),
  id: Schema.NullOr(Schema.String),
});

const JobsMessage = UiSchema.TaggedEnum({
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
  OpenedLetter: { id: Schema.String },
  ClosedLetter: {},
  ClickedRedrive: { id: Schema.String },
  ClickedDiscard: { id: Schema.String },
  ClickedRedriveAll: {},
  ClickedDiscardAll: {},
  ClickedConfirm: {},
  ClosedConfirm: {},
  /** A redrive or discard went through: say how many, and close what asked or showed them. */
  Acted: {
    which: Schema.Literals(['redrive', 'discard']),
    count: Schema.Finite,
    ids: Schema.NullOr(Schema.Array(Schema.String)),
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
    asking: Schema.NullOr(Asking),
    askError: Schema.NullOr(Schema.String),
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
    },
    queues: {
      query: ListQueues,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    letters: {
      query: ListDeadLetters,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
  },
  restore: (model) => ({ ...model, asking: null, askError: null }),
}).make({
  init: () => ({ open: null, asking: null, askError: null }),
  // Escape closes the letter, unless a confirmation is open over it (it closes that).
  subscriptions: ({ model }) =>
    model.open === null || model.asking !== null
      ? []
      : [HtmlSubscription.shortcuts([{ key: 'Escape', message: JobsMessage.ClosedLetter() }])],
  update: {
    // A drag across a chart zooms the page's window; Back returns to the one before.
    ZoomedChart: ($, { from, to }) =>
      $.run(
        Router.patchSearch(JobsRoute, $.props.route, zoomTo(from, to), { history: 'push' }).pipe(
          Command.asNoop,
        ),
      ),
    OpenedLetter: ($, { id }) => $.evolve({ open: id }),
    ClosedLetter: ($) => $.evolve({ open: null }),
    ClickedRedrive: ($, { id }) => $.run(act($.props.route, 'redrive', [id], 'toast')),
    ClickedDiscard: ($, { id }) => $.evolve({ asking: { kind: 'discard-one', id }, askError: null }),
    ClickedRedriveAll: ($) => $.evolve({ asking: { kind: 'redrive-all', id: null }, askError: null }),
    ClickedDiscardAll: ($) => $.evolve({ asking: { kind: 'discard-all', id: null }, askError: null }),
    ClosedConfirm: ($) => $.evolve({ asking: null, askError: null }),
    ClickedConfirm: ($) => {
      const asking = $.model.asking;
      if (asking === null) return $.model;
      return $.evolve({ askError: null }).run(
        asking.kind === 'redrive-all'
          ? act($.props.route, 'redrive', undefined, 'confirm')
          : act($.props.route, 'discard', asking.id === null ? undefined : [asking.id], 'confirm'),
      );
    },
    Acted: ($, { which, count, ids }) => {
      const toast =
        which === 'redrive'
          ? `Running ${plural(count, 'job')} again`
          : `Discarded ${plural(count, 'dead letter')}`;
      // The open letter is gone from the queue once it (or every letter) was acted on.
      const closes = ids === null || ($.model.open !== null && ids.includes($.model.open));
      return $.evolve({ asking: null, ...(closes ? { open: null } : {}) }).send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: { id: `jobs:${toast}`, title: toast, type: 'success' },
      });
    },
    Failed: ($, { reason, where }) =>
      where === 'confirm'
        ? $.evolve({ askError: reason })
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
    const open = model.open === null ? undefined : items.find((l) => l.id === model.open);
    const busy = h.isRunning(Redrive) || h.isRunning(Discard);
    const on = {
      open: (id: string) => JobsMessage.OpenedLetter({ id }),
      redrive: (id: string) => JobsMessage.ClickedRedrive({ id }),
      discard: (id: string) => JobsMessage.ClickedDiscard({ id }),
      redriveAll: JobsMessage.ClickedRedriveAll(),
      discardAll: JobsMessage.ClickedDiscardAll(),
      close: JobsMessage.ClosedLetter(),
    };
    const chart = (key: string, title: string, description: string, view: MetricsView, empty: string) =>
      ChartPanel(h, {
        key,
        props: { app, stage, time, view, title, description, height: 180, empty },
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
            chart('failures', 'Failed runs', 'By job', FAILURES, 'No failed runs in this range'),
            chart('duration', 'Duration', 'p95 by job, on a log scale', DURATION, 'No runs in this range'),
          ),
        JobsTable(h, { key: 'jobs', props: { app, stage, time, window } }),
        h.div
          .class('grid grid-cols-1 items-start gap-4 wide:grid-cols-2')
          .children(
            queuesPanel(h, h.queries.queues),
            Crons(h, { key: 'crons', props: { app, stage, window } }),
          ),
        DeadLettersPanel(h, { result: letters, open: model.open, busy, on }),
        confirmDialog(h, model, AsyncResult.isSuccess(letters) ? letters.value : undefined, busy),
      ],
      split: open === undefined ? undefined : [LetterPanel(h, open, busy, on)],
    });
  },
});

/** Redrives or discards `ids` (all of them without), reporting to the toast or the confirmation that asked. */
const act = (
  route: typeof JobsRoute.Type,
  which: 'redrive' | 'discard',
  ids: ReadonlyArray<string> | undefined,
  where: 'toast' | 'confirm',
) => {
  const args = { app: route.params.app, stage: stageOf(route), ...(ids === undefined ? {} : { ids }) };
  const outcome = Command.match({
    onSuccess: ({ count }: { readonly count: number }) =>
      JobsMessage.Acted({ which, count, ids: ids ?? null }),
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
      .children(
        Array.from({ length: 4 }, (_, i) =>
          h.div
            .key(String(i))
            .class('panel stat')
            .children(Skeleton(h, 'h-4 w-20'), Skeleton(h, 'h-7 w-16'), Skeleton(h, 'h-3 w-28')),
        ),
      );
  }
  if (!AsyncResult.isSuccess(result)) {
    const failure = failureOf(result);
    return h.div
      .class('panel stat')
      .attr('role', 'alert')
      .children(
        h.p
          .class('t-secondary')
          .children(failure === undefined ? "The runs couldn't be read." : failureMessage(failure)),
      );
  }
  const jobs = result.value.jobs;
  const ok = jobs.reduce((n, j) => n + j.ok, 0);
  const failed = jobs.reduce((n, j) => n + j.error, 0);
  const runs = ok + failed;
  const scheduled = AsyncResult.isSuccess(queues)
    ? queues.value.reduce((n, q) => n + q.scheduled, 0)
    : undefined;
  const total = AsyncResult.isSuccess(letters) ? letters.value.total : undefined;
  return h.div
    .class('stats')
    .attrs({
      'data-dimmed': result.waiting ? '' : undefined,
      'aria-busy': result.waiting ? 'true' : undefined,
    })
    .children(
      h.div
        .class('panel')
        .children(Stat(h, { label: 'Runs', value: fmtNum(runs), note: plural(jobs.length, 'job') })),
      h.div.class('panel').children(
        Stat(h, {
          label: 'Failed',
          value: fmtNum(failed),
          tone: failed > 0 ? 'bad' : undefined,
          note: runs > 0 ? `${fmtPct(failed / runs)} of runs` : 'no runs in this range',
        }),
      ),
      h.div.class('panel').children(
        scheduled === undefined
          ? pendingStat(h, 'Waiting to retry')
          : Stat(h, {
              label: 'Waiting to retry',
              value: fmtNum(scheduled),
              note: 'retries and delayed sends',
            }),
      ),
      h.div.class('panel').children(
        total === undefined
          ? pendingStat(h, 'Dead letters')
          : Stat(h, {
              label: 'Dead letters',
              value: fmtNum(total),
              tone: total > 0 ? 'bad' : undefined,
              note: 'jobs that failed every attempt',
            }),
      ),
    );
};

/** A figure whose read hasn't answered: its label, and a shimmer where its value will be. */
const pendingStat = (h: Html.H<Msg>, label: string) =>
  h.div
    .class('stat')
    .attr('aria-busy', 'true')
    .children(h.div.class('stat-label').children(label), Skeleton(h, 'my-1 h-6 w-10'));

const queuesPanel = (
  h: Html.H<Msg>,
  result: AsyncResult.AsyncResult<ReadonlyArray<QueueStats>, ApiFailure>,
) =>
  Panel(h, {
    title: 'Queues',
    flush: true,
    dimmed: AsyncResult.isSuccess(result) && result.waiting,
    children: [
      AsyncResult.match(result, {
        onInitial: () =>
          h.div
            .class('grid gap-3 px-4 pb-4')
            .attr('aria-busy', 'true')
            .children(Skeleton(h, 'h-5 w-full').key('a'), Skeleton(h, 'h-5 w-2/3').key('b')),
        onFailure: () =>
          h.p
            .class('t-secondary px-4 pb-4')
            .attr('role', 'alert')
            .children(
              failureOf(result) === undefined
                ? "The queues couldn't be read."
                : failureMessage(failureOf(result)!),
            ),
        onSuccess: ({ value }) =>
          value.length === 0
            ? EmptyState(h, { title: 'No queues on this stage' })
            : h.table
                .class('tbl')
                .attr('aria-label', 'Queues')
                .children(
                  h.thead.children(
                    h.tr.children(
                      h.th.attr('scope', 'col').children('Queue'),
                      h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Waiting to retry'),
                      h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Dead letters'),
                    ),
                  ),
                  h.tbody.children(
                    value.map((q) =>
                      h.tr.key(q.name).children(
                        h.td.attr('data-truncate', '').children(h.span.class('mono').children(q.name)),
                        h.td
                          .attrs({
                            'data-numeric': '',
                            title: 'Retries and delayed sends waiting for their time',
                          })
                          .children(fmtNum(q.scheduled)),
                        h.td
                          .attr('data-numeric', '')
                          .children(Flagged(h, fmtNum(q.deadLetter), q.deadLetter > 0)),
                      ),
                    ),
                  ),
                ),
      }),
    ],
  });

/** The question before redriving or discarding every letter, or discarding one. */
const confirmDialog = (
  h: Html.H<Msg>,
  model: { readonly asking: typeof Asking.Type | null; readonly askError: string | null },
  data: DeadLettersResponse | undefined,
  busy: boolean,
) => {
  const asking = model.asking;
  if (asking === null) return null;
  const total = data?.total ?? 0;
  const common = {
    key: `ask:${asking.kind}:${asking.id ?? ''}`,
    open: true,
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
        "Each runs again from its first attempt, on the function its handler runs in now. Messages the platform didn't write stay in the queue.",
      confirmLabel: `Redrive ${fmtNum(total)}`,
    });
  }
  if (asking.kind === 'discard-all') {
    return ConfirmDialog(h, {
      ...common,
      title: `Discard ${plural(total, 'dead letter')}?`,
      description: `${total === 1 ? "It's" : "They're"} deleted from the dead-letter queue and won't run again.`,
      confirmLabel: `Discard ${fmtNum(total)}`,
      danger: true,
    });
  }
  const letter = data?.items.find((l) => l.id === asking.id);
  const unknown = letter === undefined || letter.kind === 'unknown';
  return ConfirmDialog(h, {
    ...common,
    title: unknown ? 'Discard this message?' : `Discard this ${letterLabel(letter)} dead letter?`,
    description: "It's deleted from the dead-letter queue and won't run again.",
    confirmLabel: unknown ? 'Discard message' : 'Discard dead letter',
    danger: true,
  });
};
