/**
 * Each line of a chart summed up over the window, under its editor: its average, extremes and latest
 * value of the buckets that are over (`summarize`), and for counts and sums its total. It reads the
 * same answer as the chart above it, so both come from one request.
 */
import { MetricsView, type NamedSeriesQuery, StatusClass } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { formatterFor, isAdditive, summarize } from '#domain/series';
import { TimeSearch } from '#domain/time';
import { resolveView } from '#domain/view';
import { GetView } from '../../queries/observe.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { HeldColumns, heldHeights } from '../../ui/held.ts';
import { Skeleton } from '../../ui/parts.ts';
import { readOf, viewArgs } from './MetricView.ts';

const FIGURES = [
  ['avg', 'Average'],
  ['min', 'Min'],
  ['max', 'Max'],
  ['last', 'Latest'],
  ['total', 'Total'],
] as const;

/** The lines a query can have at most, where that's known before its answer; else a few. */
const mostLines = (q: NamedSeriesQuery): number =>
  q.groupBy === undefined
    ? 1
    : q.groupBy === 'status'
      ? q.filter?.status?.length || StatusClass.literals.length
      : q.groupBy === 'outcome' && q.filter?.outcome !== undefined
        ? 1
        : 2;

export const MetricSummary = Html.component({
  name: 'MetricSummary',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearch,
    view: MetricsView,
    /** What it's of, for the lines it last had to be its room while they're read. */
    held: Schema.String,
  }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    answer: {
      query: GetView,
      args: ({ props, reads }) => viewArgs({ ...props, refreshMs: reads.prefs.refreshMs }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { view } = h.props;
    const answer = h.queries.answer;
    const { responses, reading } = readOf(view, answer);
    const held = `summary:${h.props.held}`;
    const columns = HeldColumns(h, { key: held, reading });
    const table = h.table
      .class('summary', AsyncResult.isWaiting(answer) && !reading && 'opacity-60')
      .attrs({ 'aria-label': 'Summary', 'aria-busy': AsyncResult.isWaiting(answer) ? 'true' : undefined });
    const head = h.thead.children(
      h.tr.children(FIGURES.map(([key, label]) => h.th.key(key).attr('scope', 'col').children(label))),
    );
    if (reading) {
      const drawn = (heldHeights(held)?.length ?? 0) / 2;
      const most =
        view.queries.filter((q) => !q.hidden).reduce((n, q) => n + mostLines(q), 0) +
        (view.expressions ?? []).filter((e) => !e.hidden).length;
      return table.children(
        columns,
        head,
        Array.from({ length: drawn || most }, (_, i) =>
          h.tbody
            .key(String(i))
            .attr('aria-hidden', 'true')
            .children(
              h.tr.children(h.th.attr('colspan', '5').children(Skeleton(h, 'my-1 h-2.5 w-32'))),
              h.tr.children(
                FIGURES.map(([key]) => h.td.key(key).children(Skeleton(h, 'my-1 ml-auto h-2.5 w-9'))),
              ),
            ),
        ),
      );
    }
    // The chart above says what failed, with Retry, and what an empty window has: nothing to sum up.
    if (!AsyncResult.isSuccess(answer)) return h.div.class('hidden');
    const { at } = answer.value;
    const resolved = resolveView(view, responses, at);
    if (resolved.lines.length === 0) return h.div.class('hidden');
    // The buckets that are over, before the one `at` falls in: still counting, or cut short by the window.
    const over = resolved.timestamps.filter((t) => t + resolved.stepMs <= at).length;
    return table.children(
      columns,
      head,
      resolved.lines.map((line) => {
        const additive = view.queries.some((q) => line.id.startsWith(`${q.id}:`) && isAdditive(q));
        const { total, ...levels } = summarize(line.values, { over, additive });
        const figures = { ...levels, total: additive ? total : null };
        const format = formatterFor(line.unit);
        return h.tbody.key(line.id).children(
          h.tr.children(
            h.th
              .attrs({ colspan: '5', scope: 'rowgroup' })
              .children(
                h.span
                  .class('summary-name')
                  .children(
                    h.span
                      .class('summary-swatch')
                      .attr('aria-hidden', 'true')
                      .style({ background: line.color }),
                    h.span.class('truncate').attr('title', line.label).children(line.label),
                  ),
              ),
          ),
          h.tr.children(
            FIGURES.map(([key]) => {
              const v = figures[key];
              return h.td.key(key).children(v === null ? '—' : format(v));
            }),
          ),
        );
      }),
    );
  },
});
