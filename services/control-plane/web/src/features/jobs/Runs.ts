/**
 * A job's runs over the window, newest first: how many worked and failed by the hour, then a row
 * each with what it was given and how it ended. The one open is beside them (`RunPanel`), and the
 * address keeps which, with what narrows the list.
 *
 * A run started here is drawn at once, as queued: its line is written when it ends, and takes a few
 * seconds more to be read. Until then the runs are read again every few seconds; one that never
 * shows (its log was lost) stops being waited for after two minutes.
 */
import { type MetricsView, TraceFilters, type TraceSummary } from '@ericminassian/platform-core';
import { Duration, Effect, Option, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Subscription, UiSchema, type View } from 'effect/ui';
import { Html, HtmlCommand } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtMs, fmtNum, type ListMoment, listMomentFormat, relTime } from '#domain/format';
import { describeTime } from '#domain/time';
import { Here } from '../../links.ts';
import { RefreshJobs } from '../../queries/jobs.ts';
import { ListRequests, requestId, requestsAsked } from '../../queries/traces.ts';
import { windowArgs } from '../../queries/window.ts';
import { RunOutcome } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { ClearFilters, FilterField, NoMatches } from '../../ui/Filters.ts';
import { heldRows, HoldsHeights } from '../../ui/held.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { Moment } from '../../ui/Moment.ts';
import { PageBody } from '../../ui/Page.ts';
import { EmptyState, SkeletonText, Status } from '../../ui/parts.ts';
import { Row } from '../../ui/rows.ts';
import { ShowMore } from '../../ui/ShowMore.ts';
import { searchProps } from '../logs/Histogram.ts';
import { runStatus, StaleFlash } from '../logs/rows.ts';
import { MetricView } from '../metrics/MetricView.ts';
import { attemptOf, errorParts, payloadGist } from './run.ts';
import { NEW_RUN, RunPanel, StartedRun } from './RunPanel.ts';
import { JobTarget } from './send.ts';

const STARTED_POLL = Duration.seconds(3);
const STARTED_WAIT = Duration.minutes(2);

/** A job's runs by how they ended: the chart over them, and what an alert rule on it watches. */
export const runsView = (job: string): MetricsView => ({
  kind: 'metrics',
  queries: [{ id: 'a', metric: 'jobs', stat: 'count', filter: { jobs: [job] }, groupBy: 'outcome' }],
  chart: 'bar',
});

const RunsMessage = UiSchema.TaggedEnum({
  OpenedRun: { item: Schema.String },
  ClosedRun: {},
  Started: { run: StartedRun },
  ReadRuns: {},
  Expired: {},
  Polled: {},
  TypedFilter: { q: Schema.String },
  PickedOutcome: { value: Schema.String },
  Cleared: {},
  ClickedMore: {},
  Zoomed: { from: Schema.Finite, to: Schema.Finite },
});
type Msg = typeof RunsMessage.Type;

export const RunsEvents = UiSchema.TaggedEnum({
  /** A row opened (`item`), or the open one closed. */
  Opened: { item: Schema.NullOr(Schema.String) },
  Filtered: { q: Schema.String, outcome: Schema.NullOr(RunOutcome) },
  Zoomed: { from: Schema.Finite, to: Schema.Finite },
});

const RunRow = Html.ref('StartedRun', 'tr');

const Props = Schema.Struct({
  app: searchProps.app,
  stage: searchProps.stage,
  time: searchProps.time,
  here: Here,
  job: JobTarget,
  reading: Schema.Boolean,
  q: Schema.String,
  outcome: Schema.NullOr(RunOutcome),
  item: Schema.NullOr(Schema.String),
  /** The runs in the window, where they're counted: how many the list is of. */
  total: Schema.NullOr(Schema.Finite),
  /** An alert on these runs is firing, since then. */
  firingSince: Schema.NullOr(Schema.Finite),
});
type Props = typeof Props.Type;

const filtersOf = ({ job, outcome }: Pick<Props, 'job' | 'outcome'>): TraceFilters => ({
  jobs: [`${job.kind}:${job.name}`],
  ...(outcome === 'failed' ? { outcome: 'error' } : outcome === 'retrying' ? { next: 'retry' } : {}),
});

const argsOf = (props: Props, refreshMs: number) => ({
  app: props.app,
  stage: props.stage,
  window: windowArgs(props.time, refreshMs),
  f: filtersOf(props),
  ...(props.q.trim() === '' ? {} : { q: props.q.trim() }),
});

const rowsOf = (
  result: AsyncResult.AsyncResult<{ readonly items: ReadonlyArray<TraceSummary> }, unknown>,
): ReadonlyArray<TraceSummary> => Option.getOrUndefined(AsyncResult.value(result))?.items ?? [];

const keyOf = ({ app, stage, job }: Props) => `${app}/${stage}/${job.kind}:${job.name}`;

/** The started runs whose own line isn't among the rows yet. */
const waiting = (started: ReadonlyArray<StartedRun>, rows: ReadonlyArray<TraceSummary>) =>
  started.filter((run) => !rows.some((row) => row.trace === run.trace));

export const Runs = Html.component({
  name: 'Runs',
  props: Props,
  model: Schema.Struct({ started: Schema.Array(StartedRun) }),
  message: RunsMessage,
  events: RunsEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    runs: {
      query: ListRequests,
      args: ({ props, reads }) => argsOf(props, reads.prefs.refreshMs),
      onChange: () => RunsMessage.ReadRuns(),
    },
  },
  // A run waited for after Back would be one nobody is waiting on.
  restore: false,
}).make({
  init: () => ({ started: [] }),
  subscriptions: ({ model }) =>
    model.started.length === 0
      ? []
      : [
          Subscription.make(
            'poll',
            Stream.tick(STARTED_POLL).pipe(
              Stream.drop(1),
              Stream.map(() => RunsMessage.Polled()),
            ),
          ),
          Subscription.make(
            `expire:${model.started[0]!.trace}`,
            Stream.fromEffect(Effect.sleep(STARTED_WAIT)).pipe(Stream.map(() => RunsMessage.Expired())),
          ),
        ],
  update: {
    OpenedRun: ($, { item }) => $.emit(RunsEvents.Opened({ item: item === $.props.item ? null : item })),
    ClosedRun: ($) => $.emit(RunsEvents.Opened({ item: null })),
    Started: ($, { run }) => {
      const filtered = $.props.q !== '' || $.props.outcome !== null;
      const next = $.evolve({ started: (runs) => [run, ...runs] });
      // A message sent from scratch closes what it was written in; a run run again opens the new one.
      const written = $.props.item === NEW_RUN;
      const opened = (
        written
          ? // What was pressed went with it: focus goes to the run it made.
            next.run(HtmlCommand.Focus.make({ ref: RunRow.at(run.trace) }).pipe(Command.asNoop))
          : next
      ).emit(RunsEvents.Opened({ item: written ? null : run.trace }));
      // It wouldn't show among the failed ones.
      return filtered ? opened.emit(RunsEvents.Filtered({ q: '', outcome: null })) : opened;
    },
    ReadRuns: ($) => {
      if (!AsyncResult.isSuccess($.queries.runs)) return $.model;
      const rows = rowsOf($.queries.runs);
      const started = waiting($.model.started, rows);
      return started.length === $.model.started.length ? $.model : $.evolve({ started });
    },
    Expired: ($) => $.evolve({ started: (runs) => runs.slice(0, -1) }),
    Polled: ($) => $.run(RefreshJobs.make()),
    TypedFilter: ($, { q }) => $.emit(RunsEvents.Filtered({ q, outcome: $.props.outcome })),
    PickedOutcome: ($, { value }) =>
      $.emit(
        RunsEvents.Filtered({
          q: $.props.q,
          outcome: value === 'failed' || value === 'retrying' ? value : null,
        }),
      ),
    Cleared: ($) => $.emit(RunsEvents.Filtered({ q: '', outcome: null })),
    ClickedMore: ($) => $.loadMore('runs'),
    Zoomed: ($, { from, to }) => $.emit(RunsEvents.Zoomed({ from, to })),
  },
  view: (h, model) => {
    const { app, stage, here, time, job, q, outcome, item, firingSince } = h.props;
    const { utc, refreshMs } = h.reads.prefs;
    const result = h.queries.runs;
    const answer = Option.getOrUndefined(AsyncResult.value(result));
    const leaving =
      answer !== undefined && answer.pages[0]?.asked !== requestsAsked(argsOf(h.props, refreshMs));
    // None, held from another window or other filters, says nothing of these.
    const held = leaving && answer.items.length === 0 ? undefined : answer;
    const rows = held?.items ?? [];
    const started = waiting(model.started, rows);
    const filtered = q !== '' || outcome !== null;
    const none = held !== undefined && rows.length === 0 && started.length === 0;
    const row =
      item === null || item === NEW_RUN
        ? undefined
        : (rows.find((each) => requestId(each) === item) ?? rows.find((each) => each.trace === item));
    const open = row === undefined ? item : requestId(row);
    const pending = started.find((run) => run.trace === item);
    const total = filtered ? undefined : (h.props.total ?? undefined);
    const over = describeTime(time, utc);
    // All of them: what the filters leave isn't what the page opens with.
    const kept = `runs:${keyOf(h.props)}`;
    return PageBody(h, {
      bleed: true,
      children: [
        h.div
          .key('tools')
          .class('job-tools')
          .children(
            FilterField(h, {
              value: q,
              label: 'Filter runs',
              placeholder: 'Filter by payload or result',
              onInput: (text) => RunsMessage.TypedFilter({ q: text }),
            }),
            MenuButton(h, {
              key: 'outcome',
              props: {
                look: 'button',
                size: 's',
                label: 'Outcome',
                text: OUTCOMES.find((each) => each.value === (outcome ?? 'all'))!.label,
                entries: OUTCOMES.map((each) => ({ ...each, selected: each.value === (outcome ?? 'all') })),
              },
              onEmit: { Picked: ({ value }) => RunsMessage.PickedOutcome({ value }) },
            }),
            filtered && !none ? ClearFilters(h, RunsMessage.Cleared()) : null,
          ),
        h.div
          .key('chart')
          .class('job-chart')
          .children(
            MetricView(h, {
              key: 'runs',
              props: {
                app,
                stage,
                time,
                view: runsView(`${job.kind}:${job.name}`),
                height: 120,
                legend: false,
                // Unfiltered, the list under it says there are none.
                empty: none && !filtered ? '' : 'No runs in this range',
                zoomable: true,
                subject: 'runs over time',
                ...(firingSince === null ? {} : { rule: { label: 'Alert', threshold: null, firingSince } }),
              },
              onEmit: { Zoomed: ({ from, to }) => RunsMessage.Zoomed({ from, to }) },
            }),
          ),
        held === undefined && AsyncResult.isFailure(result)
          ? h.div
              .key('failed')
              .class('job-gutter')
              .children(
                ErrorState(h, {
                  key: 'failed',
                  props: {
                    title: 'Couldn’t load the runs',
                    failure: failureOf(result),
                    inline: true,
                    flush: true,
                  },
                }),
              )
          : held === undefined
            ? table(h, skeletons(h, heldRows(kept, 8))).key('table')
            : none
              ? h.div.key('none').children(
                  filtered
                    ? NoMatches(h, {
                        title:
                          outcome === null ? `No runs match “${q.trim()}”` : 'No runs match these filters',
                        onClear: RunsMessage.Cleared(),
                      })
                    : EmptyState(h, {
                        icon: 'list-checks',
                        title: `No runs in ${over.replace(/^Last/, 'the last')}`,
                        children: [
                          job.declared
                            ? 'Each one is listed as it ends, with what it was given and what it did.'
                            : `The deployment live on ${stage} doesn’t declare it, so nothing new runs.`,
                        ],
                      }),
                )
              : h.div
                  .key('table')
                  .class('job-list')
                  .onMount(HoldsHeights({ key: kept, parts: 'tbody > tr', reading: filtered }))
                  .attr('data-waiting', leaving ? '' : undefined)
                  .children(
                    StaleFlash(h, result, { noun: 'runs', utc }),
                    table(h, [
                      ...started.map((run) => startedRow(h, run, job, run.trace === item)),
                      ...rows.map((run) =>
                        h.lazy(runRow, run, job.attempts, requestId(run) === open, listMomentFormat(utc)),
                      ),
                    ]),
                    h.div.class('job-more').children(
                      ShowMore(h, {
                        list: h.id('list'),
                        count: rows.length,
                        more: held.more,
                        noun: 'more runs',
                        text: 'Show 50 more',
                        onMore: RunsMessage.ClickedMore(),
                      }),
                      held.more._tag === 'End' || total === undefined || total <= rows.length
                        ? null
                        : h.span
                            .class('t-small t-secondary tabular')
                            .children(`${fmtNum(rows.length)} of ${fmtNum(total)}`),
                    ),
                  ),
      ],
      inspector:
        item === null
          ? undefined
          : RunPanel(h, {
              key: 'run',
              props: {
                app,
                stage,
                here,
                job,
                reading: h.props.reading,
                item: open ?? item,
                ...(row === undefined ? {} : { row }),
                ...(pending === undefined ? {} : { started: pending }),
              },
              onEmit: {
                Closed: () => RunsMessage.ClosedRun(),
                Started: ({ run }) => RunsMessage.Started({ run }),
              },
            }),
    });
  },
});

const OUTCOMES = [
  { value: 'all', label: 'All outcomes' },
  { value: 'failed', label: 'Failed' },
  { value: 'retrying', label: 'Retrying' },
] as const;

const table = <C extends View.Children<Msg>>(h: Html.H<Msg>, rows: C) =>
  h.table
    .id(h.id('list'))
    .class('tbl job-runs')
    .attr('aria-label', 'Runs')
    .children(
      h.thead.children(
        h.tr.children(
          h.th.attr('scope', 'col').class('job-c-status').children('Status'),
          h.th.attr('scope', 'col').class('job-c-given').children('Payload'),
          h.th.attr('scope', 'col').children('Result'),
          h.th.attrs({ scope: 'col', 'data-numeric': '' }).class('job-c-attempt').children('Attempt'),
          h.th.attrs({ scope: 'col', 'data-numeric': '' }).class('job-c-took').children('Duration'),
          h.th.attrs({ scope: 'col', 'data-numeric': '' }).class('job-c-when').children('Started'),
        ),
      ),
      h.tbody.children(rows),
    );

const runRow = (
  h: Html.H<Msg>,
  run: TraceSummary,
  attempts: number | undefined,
  selected: boolean,
  moment: (ts: string) => ListMoment,
) => {
  const id = requestId(run);
  const { tone, word } = runStatus(run.failed, run.next);
  const gist = payloadGist(run.payload);
  const error = run.failed && run.said !== undefined ? errorParts(run.said) : undefined;
  return Row(h, { open: RunsMessage.OpenedRun({ item: id }), selected, item: id })
    .key(id)
    .children(
      h.td.class('job-c-status').children(Status(h, tone, word)),
      h.td
        .class('job-c-given')
        .children(
          gist === undefined
            ? h.span.class('t-secondary').children('—')
            : h.span.class('mono').attr('title', gist).children(gist),
        ),
      h.td.class('job-c-result').children(
        h.span
          .class('job-outcome')
          .attr('title', run.said)
          .children(
            error === undefined
              ? (run.said ?? h.span.class('t-secondary').children('—'))
              : error.name === undefined
                ? h.b.children(error.message)
                : [h.b.children(error.name), ' ', error.message],
          ),
      ),
      h.td.attr('data-numeric', '').class('job-c-attempt').children(attemptOf(run, attempts)),
      h.td.attr('data-numeric', '').class('job-c-took').children(fmtMs(run.dur)),
      h.td
        .attr('data-numeric', '')
        .class('job-c-when')
        .children(Moment(h, moment(run.ts), run.ts)),
    );
};

const startedRow = (h: Html.H<Msg>, run: StartedRun, job: JobTarget, selected: boolean) => {
  const gist = payloadGist(run.payload);
  return Row(h, { open: RunsMessage.OpenedRun({ item: run.trace }), selected, item: run.trace })
    .key(run.trace)
    .ref(RunRow.at(run.trace))
    .attr('data-fresh', '')
    .children(
      h.td.class('job-c-status').children(Status(h, 'pending', 'Queued')),
      h.td.class('job-c-given').children(h.span.class('mono').children(gist ?? '—')),
      h.td.class('job-c-result').children('Waiting for a worker'),
      h.td.attr('data-numeric', '').class('job-c-attempt').children(attemptOf({}, job.attempts)),
      h.td.attr('data-numeric', '').class('job-c-took').children('—'),
      h.td
        .attr('data-numeric', '')
        .class('job-c-when')
        .children(relTime(new Date(run.at).toISOString())),
    );
};

const skeletons = (h: Html.H<Msg>, rows: ReturnType<typeof heldRows>) =>
  (rows.length === 0 ? [{}] : rows).map((room, i) =>
    h.tr
      .key(`reading:${i}`)
      .style(room)
      .attr('aria-busy', 'true')
      .children(
        h.td.class('job-c-status').children(SkeletonText(h, 'Succeeded')),
        h.td.class('job-c-given').children(SkeletonText(h, 'src_27 · scheduled')),
        h.td
          .class('job-c-result')
          .children(SkeletonText(h, ['Fetched 14 items, 3 new', 'Nothing new', 'Fetched 9 items'][i % 3]!)),
        h.td.attr('data-numeric', '').class('job-c-attempt').children(SkeletonText(h, '1 of 2')),
        h.td.attr('data-numeric', '').class('job-c-took').children(SkeletonText(h, '320ms')),
        h.td.attr('data-numeric', '').class('job-c-when').children(SkeletonText(h, '15:39:41')),
      ),
  );
