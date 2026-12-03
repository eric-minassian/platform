/**
 * A stage's jobs over the page's window: each queue, event subscription, cron
 * and invoke handler with its runs over time, how many ran and failed, its
 * p95 and its last run. Sortable by any figure; the busiest first.
 */
import { type JobStats, QUERY_RESOLUTION_MS, type SeriesQuery } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtDateTime, fmtMs, fmtNum, fmtPct, relTime } from '#domain/format';
import { resolutionOf } from '#domain/view';
import { settled, Sparkline, SPARKLINE_POINTS } from '../../charts/Sparkline.ts';
import { GetView } from '../../queries/observe.ts';
import { ListJobStats } from '../../queries/traces.ts';
import { WindowArgs } from '../../queries/window.ts';
import { EmptyState, Panel, Skeleton } from '../../ui/parts.ts';
import { nextSort, Sort, SortHeader, sortedBy } from '../../ui/table.ts';
import { Flagged, JobName } from './parts.ts';

const RUNS_BY_JOB: SeriesQuery = { metric: 'jobs', stat: 'count', groupBy: 'job' };

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

const runsOf = (j: JobStats) => j.ok + j.error;

/** A job's value in a column, for sorting: a job without runs has no rate (it sorts below 0%). */
const valueOf = (j: JobStats, key: string): string | number => {
  const runs = runsOf(j);
  switch (key) {
    case 'job':
      return `${j.kind}:${j.name}`;
    case 'runs':
      return runs;
    case 'error':
      return j.error;
    case 'rate':
      return runs > 0 ? j.error / runs : -1;
    case 'p95':
      return j.p95 ?? -1;
    default:
      return j.lastRun ?? '';
  }
};

const JobsTableMessage = UiSchema.TaggedEnum({ ClickedSort: { key: Schema.String } });

export const JobsTable = Html.component({
  name: 'JobsTable',
  props: Schema.Struct({ app: AppName, stage: StageName, time: TimeSearchSchema, window: WindowArgs }),
  model: Schema.Struct({ sort: Schema.NullOr(Sort) }),
  message: JobsTableMessage,
  queries: {
    jobs: {
      query: ListJobStats,
      args: ({ props }) => ({ app: props.app, stage: props.stage, window: props.window }),
    },
    trend: {
      query: GetView,
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        window: props.window,
        res: resolutionOf(props.time, SPARKLINE_POINTS),
        queries: [RUNS_BY_JOB],
      }),
    },
  },
}).make({
  init: () => ({ sort: { key: 'runs', desc: true } }),
  update: ($, { key }) => $.evolve({ sort: nextSort($.model.sort, key) }),
  view: (h, model) => {
    const result = h.queries.jobs;
    const trend = AsyncResult.isSuccess(h.queries.trend) ? h.queries.trend.value : undefined;
    const answer = trend?.responses[0];
    const starts = answer?.timestamps.map((t) => Date.parse(t)) ?? [];
    const trendOf = (j: JobStats) =>
      settled(
        answer?.series.find((s) => s.key === `${j.kind}:${j.name}`)?.values ?? [],
        starts,
        answer === undefined ? 0 : QUERY_RESOLUTION_MS[answer.res],
        trend?.at ?? 0,
      );
    const header = (label: string, key: string, numeric = false, hidden = false) =>
      SortHeader(h, {
        label,
        key,
        sort: model.sort,
        numeric,
        onSort: JobsTableMessage.ClickedSort({ key }),
      })
        .key(key)
        .class(hidden ? 'max-sm:hidden' : '');
    const table = <C extends View.Children<typeof JobsTableMessage.Type>>(rows: C) =>
      h.table
        .class('tbl')
        .attr('aria-label', 'Jobs')
        .children(
          h.thead.children(
            h.tr.children(
              header('Job', 'job'),
              // On a phone the table keeps what a job is and how often it ran and failed.
              h.th.key('trend').class('max-sm:hidden').attr('scope', 'col').children('Runs over time'),
              header('Runs', 'runs', true),
              header('Failed', 'error', true),
              header('Failure rate', 'rate', true, true),
              header('p95', 'p95', true, true),
              header('Last run', 'lastRun', true, true),
            ),
          ),
          h.tbody.children(rows),
        );
    return Panel(h, {
      title: 'Jobs',
      description: 'Runs in this range',
      flush: true,
      dimmed: AsyncResult.isSuccess(result) && result.waiting,
      children: [
        AsyncResult.match(result, {
          onInitial: () =>
            table(
              Array.from({ length: 4 }, (_, i) =>
                h.tr
                  .key(String(i))
                  .attr('aria-busy', 'true')
                  .children(
                    h.td.children(Skeleton(h, ['w-40', 'w-32', 'w-48', 'w-28'][i] ?? 'w-32').class('h-3.5')),
                    h.td.class('max-sm:hidden').children(Skeleton(h, 'h-3.5 w-24')),
                    h.td.children(Skeleton(h, 'ml-auto h-3.5 w-10')),
                    h.td.children(Skeleton(h, 'ml-auto h-3.5 w-8')),
                    h.td.class('max-sm:hidden').children(Skeleton(h, 'ml-auto h-3.5 w-10')),
                    h.td.class('max-sm:hidden').children(Skeleton(h, 'ml-auto h-3.5 w-12')),
                    h.td.class('max-sm:hidden').children(Skeleton(h, 'ml-auto h-3.5 w-16')),
                  ),
              ),
            ),
          onFailure: () =>
            h.p
              .class('t-secondary px-4 pb-4')
              .attr('role', 'alert')
              .children(
                failureOf(result) === undefined
                  ? "The jobs couldn't be read."
                  : failureMessage(failureOf(result)!),
              ),
          onSuccess: ({ value }) =>
            value.jobs.length === 0
              ? EmptyState(h, {
                  title: 'No queues, event subscriptions or crons',
                  children: ['Declare them in ', h.code.class('mono').children('plat.config.ts'), '.'],
                })
              : table(
                  sortedBy(value.jobs, model.sort, valueOf).map((j) => {
                    const runs = runsOf(j);
                    const rate = runs > 0 ? j.error / runs : null;
                    return h.tr.key(`${j.kind}:${j.name}`).children(
                      h.td.attr('data-truncate', '').children(JobName(h, j.kind, j.name)),
                      h.td.class('max-sm:hidden').children(Sparkline(h, trendOf(j), { width: 96 })),
                      h.td.attr('data-numeric', '').children(fmtNum(runs)),
                      h.td.attr('data-numeric', '').children(Flagged(h, fmtNum(j.error), j.error > 0)),
                      h.td
                        .class('max-sm:hidden')
                        .attr('data-numeric', '')
                        .children(
                          rate === null ? '—' : Flagged(h, rate > 0 ? fmtPct(rate) : '0%', rate > 0.01),
                        ),
                      h.td.class('max-sm:hidden').attr('data-numeric', '').children(fmtMs(j.p95)),
                      h.td
                        .class('max-sm:hidden')
                        .attrs({
                          'data-numeric': '',
                          title: j.lastRun === undefined ? undefined : fmtDateTime(j.lastRun),
                        })
                        .children(j.lastRun === undefined ? 'never' : relTime(j.lastRun)),
                    );
                  }),
                ),
        }),
      ],
    });
  },
});
