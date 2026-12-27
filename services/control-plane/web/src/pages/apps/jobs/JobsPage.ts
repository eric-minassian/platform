/**
 * A stage's background work: its queues, event subscriptions, crons and
 * invoked functions, each with what starts it, how it did over the window and
 * what it gave up on; the failing first. A job opens on its own page, where its
 * runs and dead letters are; the messages the platform didn't write, which
 * belong to none, are listed here.
 */
import '../../../styles/jobs.css';
import {
  JobKind,
  type JobStats,
  QUERY_RESOLUTION_MS,
  type SeriesQuery,
  type Use,
} from '@ericminassian/platform-core';
import { absurd, Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ruleWatching } from '#domain/board';
import { liveOn } from '#domain/deployments';
import { failureOf } from '#domain/errors';
import { fmtDateTime, fmtMs, fmtNum, plural } from '#domain/format';
import { JOB_KINDS, jobHealth } from '#domain/jobs';
import { nodeWords } from '#domain/nodes';
import { nextRun } from '#domain/resources';
import { aheadText, scheduleWords } from '#domain/schedule';
import { drawnWindow, widenedWords } from '#domain/view';
import { mergeBuckets } from '../../../charts/axis.ts';
import { settled, Sparkline, SPARKLINE_POINTS } from '../../../charts/Sparkline.ts';
import { ConfigLink } from '../../../features/deployments/ConfigLink.ts';
import { DeadLetters, lettersOf, UNKNOWN } from '../../../features/jobs/DeadLetters.ts';
import { runsView } from '../../../features/jobs/Runs.ts';
import { hereOf, jobHref, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { ListAlertRules } from '../../../queries/alerts.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { JobsLive, ListDeadLetters, ListQueues } from '../../../queries/jobs.ts';
import { GetView, ObserveLive, type ViewRead } from '../../../queries/observe.ts';
import { ListJobStats, TracesLive } from '../../../queries/traces.ts';
import { GetUses, UsesLive } from '../../../queries/uses.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { UnreadCell } from '../../../ui/ErrorState.ts';
import { ClearFilters, FilterField, NoMatches } from '../../../ui/Filters.ts';
import { awaited } from '../../../ui/held.ts';
import { HelpTip } from '../../../ui/HelpTip.ts';
import { Icon } from '../../../ui/Icon.ts';
import { IndexTable, IndexTools, TwoLines } from '../../../ui/IndexTable.ts';
import { MenuButton } from '../../../ui/MenuButton.ts';
import { Page } from '../../../ui/Page.ts';
import { EmptyState, Skeleton, Status, WithCode } from '../../../ui/parts.ts';
import { sortedBy, sortOf, sortParam } from '../../../ui/table.ts';

const JobsRoute = AppRoute.subset(['Jobs']);

/** A job as its row has it: `dead` undefined while the letters are read. */
interface Job extends JobStats {
  readonly schedule?: string | undefined;
  readonly timezone?: string | undefined;
  readonly next?: number | undefined;
  readonly dead: number | undefined;
  readonly waiting: number | undefined;
  /** What sent to it over the window, the busiest first; undefined while it's read. */
  readonly from: ReadonlyArray<Use> | undefined;
  readonly trend: ReadonlyArray<number | null> | undefined;
  /** An alert is firing for its runs. */
  readonly firing: boolean;
}

const JobsMessage = UiSchema.TaggedEnum({
  ChangedText: { text: Schema.String },
  PickedKind: { kind: Schema.String },
  Sorted: { by: Schema.NullOr(Schema.String) },
  ClearedFilters: {},
});

const runsOf = (job: JobStats) => job.ok + job.error;

const valueOf = (job: Job, key: string): string | number => {
  switch (key) {
    case 'runs':
      return runsOf(job);
    case 'failed':
      return job.error;
    case 'dead':
      return job.dead ?? 0;
    case 'p95':
      return job.p95 ?? -1;
    case 'next':
      return job.next === undefined ? 0 : -job.next;
    default:
      return job.name;
  }
};

const RUNS_BY_JOB: ReadonlyArray<SeriesQuery> = [{ metric: 'jobs', stat: 'count', groupBy: 'job' }];

const RANK = { bad: 0, warn: 1, ok: 2, info: 2, muted: 3 } as const;
const healthOf = (job: Job) => jobHealth({ ...job, dead: job.dead ?? 0 });

/** What needs looking at first, then the busiest, unless the address asks for another order. */
const byNeed = (jobs: ReadonlyArray<Job>) =>
  jobs.toSorted((a, b) => RANK[healthOf(a).tone] - RANK[healthOf(b).tone] || runsOf(b) - runsOf(a));

/** What starts a job, in words the filter reads too. */
const startedBy = (job: Job): string =>
  job.schedule === undefined
    ? (job.from ?? []).map((use) => nodeWords(use.from).name).join(' ')
    : scheduleWords(job.schedule, job.timezone);

/** Each job's runs over the window, by `kind:name`, at about a sparkline's points. */
const trendsOf = (read: AsyncResult.AsyncResult<ViewRead, unknown>) => {
  if (!AsyncResult.isSuccess(read)) return undefined;
  const { responses, now } = read.value;
  const [response] = responses;
  if (response === undefined) return undefined;
  const merged = mergeBuckets(
    {
      timestamps: response.timestamps.map((t) => Date.parse(t)),
      stepMs: QUERY_RESOLUTION_MS[response.res],
      values: response.series.map((line) => line.values.map((v) => v ?? 0)),
    },
    SPARKLINE_POINTS,
  );
  return new Map(
    response.series.map((line, i) => [
      line.key,
      settled(merged.values[i] ?? [], merged.timestamps, merged.stepMs, now),
    ]),
  );
};

export const JobsPage = Html.component({
  name: 'JobsPage',
  props: Schema.Struct({ route: JobsRoute }),
  model: Schema.Null,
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
    rules: {
      query: ListAlertRules,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
    uses: {
      query: GetUses,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
      }),
    },
    trends: {
      query: GetView,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
        queries: RUNS_BY_JOB,
      }),
    },
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    // Its config has a cron's time zone, which its stats don't.
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => liveOn(queries.summary, stageOf(props.route)),
    },
  },
})
  .make({
    init: () => null,
    update: ($, message) => {
      const patch = (search: Partial<typeof JobsRoute.Type.search>) =>
        $.run(
          Router.patchSearch(JobsRoute, $.props.route, search, { history: 'replace' }).pipe(Command.asNoop),
        );
      switch (message._tag) {
        case 'ChangedText':
          return patch({ q: message.text === '' ? undefined : message.text });
        case 'PickedKind':
          return patch({ kind: Option.getOrUndefined(Schema.decodeUnknownOption(JobKind)(message.kind)) });
        case 'Sorted':
          return patch({ sort: message.by ?? undefined });
        case 'ClearedFilters':
          return patch({ q: undefined, kind: undefined });
        default:
          return absurd<never>(message);
      }
    },
    head: ({ props }) => [Head.title(pageTitle('Jobs', props.route))],
    view: (h) => {
      const { route } = h.props;
      const { app } = route.params;
      const { q = '', kind } = route.search;
      const stage = stageOf(route);
      const here = hereOf(route);
      const result = h.queries.jobs;
      const { letters, queues, uses, live, rules } = h.queries;
      const read = AsyncResult.isSuccess(result) ? result.value : undefined;
      const manifest = AsyncResult.isSuccess(live) ? live.value.manifest : undefined;
      const trends = trendsOf(h.queries.trends);
      const now = Date.now();
      const all = read?.jobs.map((job): Job => {
        const id = `${job.kind}:${job.name}`;
        const queue = AsyncResult.isSuccess(queues)
          ? queues.value.find((each) => each.name === job.name)
          : undefined;
        const schedule =
          job.kind === 'cron' ? read.crons.find((c) => c.name === job.name)?.schedule : undefined;
        const timezone = job.kind === 'cron' ? manifest?.crons[job.name]?.timezone : undefined;
        return {
          ...job,
          schedule,
          timezone,
          next: schedule === undefined ? undefined : nextRun(schedule, timezone, now),
          dead: AsyncResult.isSuccess(letters) ? lettersOf(letters, id).length : undefined,
          waiting: job.kind === 'queue' ? queue?.scheduled : undefined,
          from: AsyncResult.isSuccess(uses)
            ? uses.value.uses.filter((use) => use.to === id).toSorted((a, b) => b.calls - a.calls)
            : undefined,
          trend: trends?.get(id) ?? (trends === undefined ? undefined : []),
          firing: AsyncResult.isSuccess(rules) && ruleWatching(runsView(id), rules.value)?.state === 'alarm',
        };
      });
      const text = q.trim().toLowerCase();
      const by = sortOf(route.search.sort);
      const rows = all?.filter(
        (job) =>
          (kind === undefined || job.kind === kind) &&
          `${job.name} ${job.kind} ${startedBy(job)}`.toLowerCase().includes(text),
      );
      const none = all !== undefined && all.length === 0;
      const counted = widenedWords(drawnWindow(timeOf(route), now), now, h.reads.prefs.utc);
      const table = IndexTable(h, {
        label: 'Jobs',
        noun: 'the jobs',
        held: `${app}/${stage}`,
        filling: awaited(h.queries.trends, letters, queues, uses, live, rules),
        waiting: AsyncResult.isSuccess(result) && result.waiting,
        rows: rows === undefined ? undefined : by === null ? byNeed(rows) : sortedBy(rows, by, valueOf),
        failure: failureOf(result),
        id: (job) => `${job.kind}:${job.name}`,
        name: {
          label: 'Job',
          sort: 'text',
          mono: true,
          href: (job) => jobHref(app, here, job.kind, job.name),
          text: (job) => job.name,
          icon: (job) => JOB_KINDS[job.kind].icon,
          iconOnCard: true,
        },
        columns: [
          {
            key: 'health',
            label: 'Health',
            width: 116,
            card: 'end',
            cell: (job) => {
              const { tone, text: words } = healthOf(job);
              return Status(h, tone, words, { muted: tone === 'muted' });
            },
          },
          {
            key: 'kind',
            label: 'Kind',
            width: 86,
            yields: 1,
            cell: (job) =>
              h.span
                .class('jobs-kind')
                .children(Icon(h, JOB_KINDS[job.kind].icon), JOB_KINDS[job.kind].label),
          },
          {
            key: 'from',
            label: 'Started by',
            width: [194, 300],
            yields: 6,
            cell: (job) => starts(h, job),
          },
          {
            key: 'trend',
            label: 'Trend',
            width: 112,
            yields: 2,
            title: 'Runs over the range',
            cell: (job) =>
              job.trend === undefined
                ? AsyncResult.isFailure(h.queries.trends)
                  ? UnreadCell(h, 'Couldn’t load the trend')
                  : Skeleton(h, 'h-5 w-[88px]')
                : // One bucket alone has no trend.
                  job.trend.length < 2
                  ? h.span.class('t-secondary').children('—')
                  : Sparkline(h, job.trend, { color: 'var(--chart-neutral)' }),
          },
          {
            key: 'runs',
            label: 'Runs',
            width: 76,
            end: true,
            sort: 'number',
            cell: (job) =>
              job.waiting ? TwoLines(h, fmtNum(runsOf(job)), waitingWords(job.waiting)) : fmtNum(runsOf(job)),
          },
          {
            key: 'failed',
            label: 'Failed',
            width: 74,
            end: true,
            sort: 'number',
            cell: (job) => Count(h, job.error),
          },
          {
            key: 'dead',
            label: 'Dead letters',
            width: 110,
            yields: 5,
            end: true,
            sort: 'number',
            cell: (job) =>
              job.dead !== undefined
                ? Count(h, job.dead)
                : AsyncResult.isFailure(letters)
                  ? UnreadCell(h, 'Couldn’t load the dead letters')
                  : Skeleton(h, 'ml-auto h-2.5 w-4'),
          },
          {
            key: 'p95',
            label: 'p95',
            width: 68,
            yields: 4,
            end: true,
            sort: 'number',
            cell: (job) => fmtMs(job.p95),
          },
          {
            key: 'next',
            label: 'Next run',
            width: 92,
            yields: 3,
            sort: 'number',
            cell: (job) =>
              job.next !== undefined
                ? h.time
                    .class('tabular whitespace-nowrap')
                    .attrs({ datetime: new Date(job.next).toISOString(), title: fmtDateTime(job.next) })
                    .children(aheadText(job.next, now))
                : h.span.class('t-secondary').children('—'),
          },
        ],
        usualLines: 2,
        lines: (job) => [
          h.span.class('jobs-line').children(`${JOB_KINDS[job.kind].label} · `, starts(h, job)),
          h.div
            .class('dotted')
            .children(
              [
                ...(job.next === undefined ? [] : [`Next ${aheadText(job.next, now)}`]),
                plural(runsOf(job), 'run'),
                ...(job.error > 0 ? [`${fmtNum(job.error)} failed`] : []),
                ...(job.waiting ? [waitingWords(job.waiting)] : []),
                ...(job.dead ? [plural(job.dead, 'dead letter')] : []),
                ...(job.p95 === null ? [] : [`p95 ${fmtMs(job.p95)}`]),
              ].map((figure) => h.span.key(figure).children(figure)),
            ),
        ],
        sort: { by, on: (next) => JobsMessage.Sorted({ by: sortParam(next) ?? null }) },
        empty: none
          ? EmptyState(h, {
              icon: 'list-checks',
              title: `No jobs on ${stage}`,
              children: WithCode(h, 'Declare `queues`, `events` or `crons` in `plat.config.ts` and deploy.'),
            })
          : NoMatches(h, {
              title: text === '' ? 'No jobs of this kind' : `No jobs match “${q.trim()}”`,
              onClear: JobsMessage.ClearedFilters(),
            }),
        foot: counted === undefined || none ? undefined : [counted],
      });
      return Page(h, {
        title: 'Jobs',
        body: DeadLetters(h, {
          key: `${app}/${stage}`,
          props: { app, stage, here, job: UNKNOWN, name: app },
          slots: {
            before: h.div.class('page-part').children(
              none
                ? null
                : IndexTools(h, {
                    children: [
                      FilterField(h, {
                        value: q,
                        label: 'Filter jobs',
                        onInput: (value) => JobsMessage.ChangedText({ text: value }),
                      }),
                      h.span
                        .class('contents jobs-kind')
                        .attr('data-any', kind === undefined ? '' : undefined)
                        .children(
                          MenuButton(h, {
                            key: 'kind',
                            props: {
                              look: 'button',
                              size: 's',
                              icon: 'list-filter',
                              label: `Kind: ${kind === undefined ? 'all' : JOB_KINDS[kind].label}`,
                              text: kind === undefined ? 'All kinds' : JOB_KINDS[kind].label,
                              entries: [
                                { value: 'all', label: 'All kinds', selected: kind === undefined },
                                ...JobKind.literals.map((each) => ({
                                  value: each,
                                  label: JOB_KINDS[each].label,
                                  icon: JOB_KINDS[each].icon,
                                  selected: each === kind,
                                })),
                              ],
                            },
                            onEmit: { Picked: ({ value }) => JobsMessage.PickedKind({ kind: value }) },
                          }),
                        ),
                      (text !== '' || kind !== undefined) && rows !== undefined && rows.length > 0
                        ? ClearFilters(h, JobsMessage.ClearedFilters())
                        : null,
                    ],
                    end: [
                      HelpTip(h, {
                        key: 'help',
                        props: {
                          label: 'About jobs',
                          text: 'Runs, failures and p95 cover the range. A message that fails every attempt goes to dead letters and is kept 14 days.',
                        },
                      }),
                      ConfigLink(h, { summary: h.queries.summary, app, stage, here, what: 'jobs' }),
                    ],
                  }),
              table,
            ),
          },
        }),
      });
    },
  })
  .pipe(Component.provide([JobsLive, ObserveLive, TracesLive, UsesLive]));

/** A queue's retries and delayed messages, which start at a time of their own. */
const waitingWords = (n: number) => `${fmtNum(n)} waiting`;

/** A count of trouble: quiet when there's none. */
const Count = <M>(h: Html.H<M>, n: number) => h.span.class(n > 0 ? '' : 't-secondary').children(fmtNum(n));

/** What starts a job: its schedule, or what sent to it over the window, the busiest by name. */
const starts = (h: Html.H<typeof JobsMessage.Type>, job: Job) => {
  if (job.schedule !== undefined)
    return h.span.attr('title', job.schedule).children(scheduleWords(job.schedule, job.timezone));
  const [first, ...others] = job.from ?? [];
  if (first === undefined)
    return job.from === undefined
      ? Skeleton(h, 'h-2.5 w-28')
      : h.span.class('t-secondary').attr('title', 'Nothing sent to it in this range').children('—');
  const { name, plain } = nodeWords(first.from);
  return h.span.class('jobs-from').children(
    h.span
      .class('truncate')
      .attr('title', name)
      .children(
        job.kind === 'event' ? 'Published by ' : null,
        plain ? name : h.span.class('mono').children(name),
      ),
    others.length === 0
      ? null
      : h.span
          .class('t-secondary')
          .attr('title', others.map((use) => nodeWords(use.from).name).join(', '))
          .children(`+${fmtNum(others.length)}`),
  );
};
