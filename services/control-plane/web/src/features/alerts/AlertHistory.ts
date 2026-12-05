/**
 * Every state change of the stage's rules in the page's window, newest first:
 * what fired, recovered or went quiet, the value against the threshold, and
 * when.
 */
import { AlertRule, seriesUnit } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Subscription, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { CHANGE, STATE } from '#domain/alerts';
import { failureOf } from '#domain/errors';
import { listMomentFormat } from '#domain/format';
import { formatterFor } from '#domain/series';
import { GetAlertHistory } from '../../queries/alerts.ts';
import { stageMemory } from '../../queries/remembered.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Moment } from '../../ui/Moment.ts';
import {
  EmptyLoading,
  EmptyState,
  Ghost,
  HeldRoom,
  Panel,
  SkeletonText,
  StatusChip,
} from '../../ui/parts.ts';

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

/**
 * How many changes a stage's card listed last time (as many as its list shows before it scrolls),
 * and how many days' rows over them: its next load holds as many rows.
 */
const Listed = Schema.Struct({ events: Schema.Finite, days: Schema.Finite });
type Listed = typeof Listed.Type;

const historyMemory = stageMemory('alert-history', Listed);

/** What a first visit holds while the changes are read. */
const FIRST_VISIT: Listed = { events: 6, days: 2 };

/** More rows than the list shows before it scrolls (`.alert-history`'s max-height). */
const ROWS_KEPT = 12;

const RememberHistory = Command.make(
  'RememberAlertHistory',
  { args: { key: Schema.String, listed: Listed } },
  ({ key, listed }) => historyMemory.write(key, listed),
);

const HistoryMessage = UiSchema.TaggedEnum({
  ReadRemembered: { listed: Schema.NullOr(Listed) },
  ChangedHistory: {},
});

export const AlertHistory = Html.component({
  name: 'AlertHistory',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    /** Every rule of the app, to put a change that doesn't carry its unit in its rule's. */
    rules: Schema.Array(AlertRule),
    /** Shown only when there are changes (no rules here: the empty card above says enough). */
    onlyEvents: Schema.Boolean,
  }),
  model: Schema.Struct({
    /** What this browser last saw of the stage's card; null before it's read, or on a first visit. */
    remembered: Schema.NullOr(Listed),
  }),
  message: HistoryMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    history: {
      query: GetAlertHistory,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
      }),
      onChange: () => HistoryMessage.ChangedHistory(),
    },
  },
}).make({
  // Read before the first paint, so the list's room is last time's from the start (a first visit's
  // guess is otherwise drawn first); and again for each stage shown after.
  init: ({ props }) => ({ remembered: historyMemory.read(`${props.app}/${props.stage}`) }),
  subscriptions: ({ props }) => [
    Subscription.make('remembered', `${props.app}/${props.stage}`, (key) =>
      Stream.fromEffect(
        Effect.sync(() => HistoryMessage.ReadRemembered({ listed: historyMemory.read(key) })),
      ),
    ),
  ],
  update: {
    ReadRemembered: ($, { listed }) =>
      JSON.stringify(listed) === JSON.stringify($.model.remembered)
        ? $.model
        : $.evolve({ remembered: listed }),
    ChangedHistory: ($) => {
      const result = $.queries.history;
      if (!AsyncResult.isSuccess(result)) return $.model;
      const shown = result.value.events.slice(0, ROWS_KEPT);
      const when = listMomentFormat($.reads.prefs.utc, 'minute');
      const listed = {
        events: shown.length,
        days: dayRowsOf(shown.map((e) => when(e.ts))).filter(Boolean).length,
      };
      const was = $.model.remembered;
      return was !== null && was.events === listed.events && was.days === listed.days
        ? $.model
        : $.evolve({ remembered: listed }).run(
            RememberHistory.make({ key: `${$.props.app}/${$.props.stage}`, listed }).pipe(Command.asNoop),
          );
    },
  },
  view: (h, model) => {
    const result = h.queries.history;
    const events = AsyncResult.isSuccess(result) ? result.value.events : [];
    // Only when it lists changes: while they're read, if it listed any last time.
    if (
      h.props.onlyEvents &&
      events.length === 0 &&
      !(AsyncResult.isInitial(result) && (model.remembered?.events ?? 0) > 0)
    ) {
      return h.div.class('hidden');
    }
    const when = listMomentFormat(h.reads.prefs.utc, 'minute');
    const moments = events.map((e) => when(e.ts));
    const days = dayRowsOf(moments);
    const failure = failureOf(result);
    return Panel(h, {
      title: 'History',
      description: 'State changes in the window, newest first',
      flush: true,
      dimmed: AsyncResult.isSuccess(result) && result.waiting,
      children: [
        // As many rows as last time; a first visit's guess is a few changes over two days.
        AsyncResult.isInitial(result)
          ? historyLoading(h, model.remembered ?? FIRST_VISIT)
          : failure !== undefined && events.length === 0
            ? HeldRoom(
                h,
                [historyLoading(h, model.remembered ?? FIRST_VISIT)],
                [
                  ErrorState(h, {
                    key: 'error',
                    props: {
                      title: "Couldn't load the state changes",
                      inline: true,
                      waiting: result.waiting,
                      failure,
                    },
                  }),
                ],
              )
            : events.length === 0
              ? EmptyState(h, {
                  icon: 'history',
                  title: 'No state changes in this window',
                  children: ['Rules that fire or recover show here.'],
                })
              : h.ul
                  .class('alert-history')
                  .attr('aria-label', 'State changes')
                  .children(
                    events.flatMap((e, i) => {
                      // In the unit the change was recorded in, else its rule's (a change from before
                      // events carried it), else a plain number to three figures: never the raw value.
                      const rule = h.props.rules.find((r) => r.id === e.rule);
                      const f = formatterFor(
                        e.unit ?? (rule === undefined ? 'count' : seriesUnit(rule.query)),
                      );
                      const moment = moments[i]!;
                      // Each time says its day to a screen reader, so the day's row is only seen.
                      const day = days[i]
                        ? [
                            h.li
                              .key(`day:${e.rule}:${e.ts}`)
                              .class('alert-history-day')
                              .attr('aria-hidden', 'true')
                              .children(moment.day ?? 'Today'),
                          ]
                        : [];
                      return [
                        ...day,
                        h.li
                          .key(`${e.rule}:${e.ts}`)
                          .children(
                            Moment(h, moment, e.ts, true),
                            StatusChip(h, STATE[e.to].tone, CHANGE[e.to]),
                            h.span
                              .class('alert-history-rule')
                              .children(
                                h.span.children(e.name),
                                h.span.children(
                                  e.value === null
                                    ? 'No data'
                                    : `${apart(f, e.value, e.threshold)} (threshold ${f(e.threshold)})`,
                                ),
                              ),
                          ),
                      ];
                    }),
                  ),
      ],
    });
  },
});

/**
 * A change's value, told apart from its threshold: one that rounds to it ("2.5% (threshold 2.5%)" on
 * a recovery from 2.496) gets the figures that show which side it's on, in the threshold's unit.
 */
const apart = (f: (v: number) => string, value: number, threshold: number): string => {
  const shown = f(value);
  if (value === threshold || shown !== f(threshold) || Math.abs(value) >= 1000) return shown;
  const unit = f(threshold).replace(/^[-−\d.,]+/, '');
  for (const digits of [4, 5, 6]) {
    const finer = `${Number(value.toPrecision(digits))}${unit}`;
    if (finer !== `${Number(threshold.toPrecision(digits))}${unit}`) return finer;
  }
  return shown;
};

/**
 * Where a day's row goes over the changes, as Logs has: over the first when it isn't today's or the
 * changes span days, and wherever the day changes. The times then stand alone.
 */
const dayRowsOf = (moments: ReadonlyArray<{ readonly day?: string | undefined }>) => {
  const several = moments.some((m) => m.day !== moments[0]?.day);
  return moments.map((m, i) => (i === 0 ? m.day !== undefined || several : m.day !== moments[i - 1]?.day));
};

/**
 * The list while it's read, as many rows as it had last time (and its days' rows), each in a row's
 * elements so it's as tall; or the empty card's shape if it had none.
 */
const historyLoading = <M>(h: Html.H<M>, listed: Listed) => {
  if (listed.events === 0) return EmptyLoading(h, { body: 'Rules that fire or recover show here.' });
  // The days' rows over their share of the changes: only how many sets the list's height.
  const per = Math.ceil(listed.events / Math.max(1, listed.days));
  return h.ul
    .class('alert-history')
    .attr('aria-busy', 'true')
    .children(
      Array.from({ length: listed.events }, (_, i) => [
        listed.days > 0 && i % per === 0 && i / per < listed.days
          ? h.li
              .key(`day:${i}`)
              .class('alert-history-day')
              .attr('aria-hidden', 'true')
              .children(SkeletonText(h, 'Dec 3'))
          : null,
        h.li
          .key(String(i))
          .attr('aria-hidden', 'true')
          .children(
            h.time.children(SkeletonText(h, '14:05')),
            Ghost(h, 'rounded-full', [StatusChip(h, 'bad', 'Fired')]),
            h.span
              .class('alert-history-rule')
              .children(
                h.span.children(SkeletonText(h, 'Requests failing')),
                h.span.children(SkeletonText(h, '12 (threshold 10)')),
              ),
          ),
      ]).flat(),
    );
};
