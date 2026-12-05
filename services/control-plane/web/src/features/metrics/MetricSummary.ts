/**
 * Each line of an explorer view summed up over the window: its average,
 * extremes and latest value of the buckets that are over (`summarize`), and
 * for counts and sums its total. It reads the same answer as the chart above
 * it, so both come from one request.
 */
import {
  MetricsView,
  type NamedSeriesQuery,
  QueryResolution,
  StatusClass,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Subscription, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { formatterFor, isAdditive, summarize } from '#domain/series';
import { resolveView } from '#domain/view';
import { GetView } from '../../queries/observe.ts';
import { stageMemory } from '../../queries/remembered.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { UnreadCell } from '../../ui/ErrorState.ts';
import { EmptyLoading, EmptyState, Skeleton } from '../../ui/parts.ts';
import { chartUnread, viewArgs } from './MetricView.ts';

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

const FIGURES = [
  ['avg', 'Average'],
  ['min', 'Min'],
  ['max', 'Max'],
  ['last', 'Latest'],
  ['total', 'Total'],
] as const;

/** How many series a view's summary listed on each stage, so its next load holds their rows. */
const rowsMemory = stageMemory('summary-rows', Schema.Finite);

const RememberRows = Command.make(
  'RememberSummaryRows',
  { args: { key: Schema.String, rows: Schema.Finite } },
  ({ key, rows }) => rowsMemory.write(key, rows),
);

/** The rows the table holds before its answer, for a view this browser hasn't seen. */
const ROWS = 3;

/**
 * The lines a query's answer has when every group it can have had something in the window: one
 * when it isn't grouped, and one a status class or outcome (it leaves out those with nothing).
 * Grouped by anything else, only the answer knows.
 */
const mostLines = (q: NamedSeriesQuery): number | null =>
  q.groupBy === undefined
    ? 1
    : q.groupBy === 'status'
      ? q.filter?.status?.length
        ? q.filter.status.length
        : StatusClass.literals.length
      : q.groupBy === 'outcome'
        ? // Each metric that has outcomes has two: ok and error, or allowed and denied.
          q.filter?.outcome === undefined
          ? 2
          : 1
        : null;

/** The rows a view's answer lists at most, when that's known: its shown queries' lines and expressions. */
const mostRows = (view: MetricsView): number | null => {
  const lines = view.queries.filter((q) => !q.hidden && q.stat !== 'histogram').map(mostLines);
  return lines.some((n) => n === null)
    ? null
    : lines.reduce<number>((a, n) => a + (n ?? 0), 0) +
        (view.expressions ?? []).filter((e) => !e.hidden).length;
};

/** Whose summary a memory is: the stage's, for the view's queries. */
const rowsKey = (props: { readonly app: string; readonly stage: string; readonly view: MetricsView }) =>
  `${props.app}/${props.stage} ${JSON.stringify(props.view.queries)}`;

const MetricSummaryMessage = UiSchema.TaggedEnum({
  ReadRemembered: { key: Schema.String, rows: Schema.NullOr(Schema.Finite) },
  ChangedAnswer: {},
});

export const MetricSummary = Html.component({
  name: 'MetricSummary',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    view: MetricsView,
    res: Schema.optional(QueryResolution),
  }),
  model: Schema.Struct({
    /** The rows this browser remembers the summary listing (`key` is its stage and view). */
    remembered: Schema.NullOr(Schema.Struct({ key: Schema.String, rows: Schema.Finite })),
  }),
  message: MetricSummaryMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    answer: {
      query: GetView,
      args: ({ props, reads }) => viewArgs({ ...props, refreshMs: reads.prefs.refreshMs }),
      onChange: () => MetricSummaryMessage.ChangedAnswer(),
    },
  },
}).make({
  // The rows remembered for the view, read before the first paint so the table holds them from the
  // start; and again for each view shown after.
  init: ({ props }) => {
    const rows = rowsMemory.read(rowsKey(props));
    return { remembered: rows === null ? null : { key: rowsKey(props), rows } };
  },
  subscriptions: ({ props }) => [
    Subscription.make('remembered', rowsKey(props), (key) =>
      Stream.fromEffect(
        Effect.sync(() => MetricSummaryMessage.ReadRemembered({ key, rows: rowsMemory.read(key) })),
      ),
    ),
  ],
  update: {
    ReadRemembered: ($, { key, rows }) =>
      rows === null || $.model.remembered?.key === key ? $.model : $.evolve({ remembered: { key, rows } }),
    ChangedAnswer: ($) => {
      const answer = $.queries.answer;
      if (!AsyncResult.isSuccess(answer)) return $.model;
      const key = rowsKey($.props);
      const rows = resolveView($.props.view, answer.value.responses, answer.value.at).lines.length;
      return $.model.remembered?.key === key && $.model.remembered.rows === rows
        ? $.model
        : $.evolve({ remembered: { key, rows } }).run(RememberRows.make({ key, rows }).pipe(Command.asNoop));
    },
  },
  view: (h, model) => {
    const { view } = h.props;
    const answer = h.queries.answer;
    const head = h.thead.children(
      h.tr.children(
        h.th.children('Series'),
        FIGURES.map(([key, label]) => h.th.key(key).class('w-24').attr('data-numeric', '').children(label)),
      ),
    );
    if (AsyncResult.isInitial(answer)) {
      // As many rows as it listed last time for this view (none: its empty state's room); the first
      // time, as many as it can list, when the view's groups say.
      const held =
        model.remembered?.key === rowsKey(h.props) ? model.remembered.rows : (mostRows(view) ?? ROWS);
      if (held === 0) return EmptyLoading(h);
      return h.table
        .class('tbl table-fixed')
        .attr('aria-busy', 'true')
        .children(
          head,
          h.tbody.children(
            // Each in a line of a row's height.
            Array.from({ length: held }, (_, i) =>
              h.tr.key(String(i)).children(
                h.td.children(h.div.class('flex h-[18px] items-center').children(Skeleton(h, 'h-3 w-1/2'))),
                FIGURES.map(([key]) => h.td.key(key).children(Skeleton(h, 'ml-auto h-3 w-12'))),
              ),
            ),
          ),
        );
    }
    if (!AsyncResult.isSuccess(answer)) {
      // The chart's read: the chart above says why, once, with Retry. Its rows hold their place, as
      // many as it would draw while read, each figure "—".
      const unread = chartUnread(view);
      const held =
        model.remembered?.key === rowsKey(h.props) ? model.remembered.rows : (mostRows(view) ?? ROWS);
      return h.table
        .class('tbl table-fixed')
        .attr('aria-label', 'Summary')
        .children(
          h.caption.class('sr-only').children(unread),
          head,
          h.tbody.children(
            Array.from({ length: Math.max(1, held) }, (_, i) =>
              h.tr
                .key(String(i))
                .attr('aria-hidden', 'true')
                .children(
                  h.td.children(
                    h.div.class('flex h-[18px] items-center t-secondary').children(UnreadCell(h, unread)),
                  ),
                  FIGURES.map(([key]) =>
                    h.td
                      .key(key)
                      .class('t-secondary')
                      .attr('data-numeric', '')
                      .children(UnreadCell(h, unread)),
                  ),
                ),
            ),
          ),
        );
    }
    const { at, responses } = answer.value;
    const resolved = resolveView(view, responses, at);
    // The buckets that are over, before the one `at` falls in: still counting, or cut short by the window.
    const over = resolved.timestamps.filter((t) => t + resolved.stepMs <= at).length;
    const rows = resolved.lines.map((line) => {
      const additive = view.queries.some((q) => line.id.startsWith(`${q.id}:`) && isAdditive(q));
      const s = summarize(line.values, { over, additive });
      return {
        line,
        figures: { avg: s.avg, min: s.min, max: s.max, last: s.last, total: additive ? s.total : null },
      };
    });
    if (rows.length === 0) return EmptyState(h, { icon: 'line-chart', title: 'No data in this range' });
    return h.table
      .class('tbl table-fixed', answer.waiting && 'opacity-60')
      .attrs({ 'aria-label': 'Summary', 'aria-busy': answer.waiting ? 'true' : undefined })
      .children(
        head,
        h.tbody.children(
          rows.map(({ line, figures }) => {
            const format = formatterFor(line.unit);
            return h.tr.key(line.id).children(
              h.td
                .attr('data-truncate', '')
                .children(
                  h.span
                    .class('flex min-w-0 items-center gap-2')
                    .children(
                      h.span
                        .class('summary-swatch')
                        .attr('aria-hidden', 'true')
                        .style({ background: line.color }),
                      h.span.class('truncate').children(line.label),
                    ),
                ),
              FIGURES.map(([key]) => {
                const v = figures[key];
                return h.td
                  .key(key)
                  .attr('data-numeric', '')
                  .children(v === null ? '—' : format(v));
              }),
            );
          }),
        ),
      );
  },
});
