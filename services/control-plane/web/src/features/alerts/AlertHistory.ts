/**
 * Every state change of the stage's rules in the page's window, newest first:
 * what fired, recovered or went quiet, the value against the threshold, and
 * when.
 */
import { AlertRule, seriesUnit } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { CHANGE, STATE } from '#domain/alerts';
import { failureMessage, failureOf } from '#domain/errors';
import { formatterFor } from '#domain/series';
import { timeFormat } from '#domain/time';
import { GetAlertHistory } from '../../queries/alerts.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { EmptyState, Panel, Skeleton, StatusChip } from '../../ui/parts.ts';

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

export const AlertHistory = Html.component({
  name: 'AlertHistory',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    /** Every rule of the app, to put each value in its rule's unit. */
    rules: Schema.Array(AlertRule),
    /** Shown only when there are changes (no rules here: the empty card above says enough). */
    onlyEvents: Schema.Boolean,
  }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    history: {
      query: GetAlertHistory,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
      }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const result = h.queries.history;
    const events = AsyncResult.isSuccess(result) ? result.value.events : [];
    if (h.props.onlyEvents && events.length === 0) return h.div.class('hidden');
    const when = timeFormat(h.reads.prefs.utc, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    const failure = failureOf(result);
    return Panel(h, {
      title: 'History',
      description: 'State changes in the window, newest first',
      flush: true,
      dimmed: AsyncResult.isSuccess(result) && result.waiting,
      children: [
        AsyncResult.isInitial(result)
          ? h.div
              .class('grid gap-3 p-5')
              .attr('aria-busy', 'true')
              .children([0, 1, 2].map((i) => Skeleton(h, 'h-4 w-full').key(String(i))))
          : failure !== undefined && events.length === 0
            ? h.p.class('t-secondary p-5').attr('role', 'alert').children(failureMessage(failure))
            : events.length === 0
              ? EmptyState(h, { title: 'No state changes in this window' })
              : h.ul
                  .class('alert-history')
                  .attr('aria-label', 'State changes')
                  .children(
                    events.map((e) => {
                      const rule = h.props.rules.find((r) => r.id === e.rule);
                      const f =
                        rule === undefined ? (v: number) => String(v) : formatterFor(seriesUnit(rule.query));
                      return h.li
                        .key(`${e.rule}:${e.ts}`)
                        .children(
                          StatusChip(h, STATE[e.to].tone, CHANGE[e.to]),
                          h.span
                            .class('grid min-w-0 gap-0.5')
                            .children(
                              h.span.class('truncate').children(e.name),
                              h.span
                                .class('t-small t-secondary tabular truncate')
                                .children(
                                  e.value === null
                                    ? 'No data'
                                    : `${f(e.value)} (threshold ${f(e.threshold)})`,
                                ),
                            ),
                          h.time
                            .class('t-small t-secondary tabular whitespace-nowrap')
                            .attr('datetime', e.ts)
                            .children(when(e.ts)),
                        );
                    }),
                  ),
      ],
    });
  },
});
