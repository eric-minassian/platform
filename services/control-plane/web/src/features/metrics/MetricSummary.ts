/**
 * Each line of an explorer view summed up over the window: its average,
 * extremes, latest value, and for counts and sums its total. It reads the
 * same answer as the chart above it, so both come from one request.
 */
import { MetricsView, QueryResolution } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { formatterFor, isAdditive, summarize } from '#domain/series';
import { plainQuery, resolutionOf, resolveView } from '#domain/view';
import { GetView } from '../../queries/observe.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { EmptyState, Skeleton } from '../../ui/parts.ts';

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

export const MetricSummary = Html.component({
  name: 'MetricSummary',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    view: MetricsView,
    res: Schema.optional(QueryResolution),
  }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    answer: {
      query: GetView,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
        res: props.res ?? resolutionOf(props.time),
        queries: props.view.queries.map(plainQuery),
      }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { view } = h.props;
    const answer = h.queries.answer;
    const head = h.thead.children(
      h.tr.children(
        h.th.children('Series'),
        FIGURES.map(([key, label]) => h.th.key(key).class('w-24').attr('data-numeric', '').children(label)),
      ),
    );
    if (AsyncResult.isInitial(answer)) {
      return h.table
        .class('tbl table-fixed')
        .attr('aria-busy', 'true')
        .children(
          head,
          h.tbody.children(
            [0, 1, 2].map((i) =>
              h.tr.key(String(i)).children(
                h.td.children(Skeleton(h, 'h-3.5 w-1/2')),
                FIGURES.map(([key]) => h.td.key(key).children(Skeleton(h, 'ml-auto h-3.5 w-12'))),
              ),
            ),
          ),
        );
    }
    if (!AsyncResult.isSuccess(answer)) {
      const failure = failureOf(answer);
      return h.p
        .class('t-secondary p-5')
        .attr('role', 'alert')
        .children(failure === undefined ? "The summary couldn't be read." : failureMessage(failure));
    }
    const rows = resolveView(view, answer.value.responses).lines.map((line) => {
      const s = summarize(line.values);
      const additive = view.queries.some((q) => line.id.startsWith(`${q.id}:`) && isAdditive(q));
      return {
        line,
        figures: { avg: s.avg, min: s.min, max: s.max, last: s.last, total: additive ? s.total : null },
      };
    });
    if (rows.length === 0) return EmptyState(h, { title: 'No data in this range' });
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
