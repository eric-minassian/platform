/**
 * Retention of signed-in users as a cohort triangle: each cohort by the day or
 * week it first did the cohort step (any page view by default), and the share
 * that came back to do the return step in each period after. The cohort and
 * its size stay put while the periods scroll under them on a narrow screen;
 * the cell under the pointer brings up its cohort and period, and says what
 * it holds under the table.
 */
import { AnalyticsStep, RetentionPeriod, type RetentionResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { RETENTION_SPANS, sourceNote } from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { fmtNum, fmtPct } from '#domain/format';
import { rangeLabel, rangeMs, timeFormat } from '#domain/time';
import { GetRetention } from '../../queries/events.ts';
import { windowArgs } from '../../queries/window.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Icon } from '../../ui/Icon.ts';
import { EmptyState, Panel, Skeleton } from '../../ui/parts.ts';
import { Segmented } from '../analytics/parts.ts';
import { StepOptions, StepSelect } from './steps.ts';

const PERIODS: ReadonlyArray<{ readonly value: RetentionPeriod; readonly label: string }> = [
  { value: 'day', label: 'Daily' },
  { value: 'week', label: 'Weekly' },
];

const PERIOD_MS: Record<RetentionPeriod, number> = { week: 7 * 86_400_000, day: 86_400_000 };

const leastMs = (period: RetentionPeriod): number => rangeMs(RETENTION_SPANS[period]) ?? 0;

const exact = new Intl.NumberFormat();

/** The users behind a share, counted exactly: the cohort's own period is all of it. */
const usersText = (returned: number, size: number, first: boolean) =>
  first ? `${exact.format(size)} users` : `${exact.format(returned)} of ${exact.format(size)} users`;

const Cell = Schema.Struct({ row: Schema.Finite, col: Schema.Finite });

const RetentionMessage = UiSchema.TaggedEnum({
  PickedPeriod: { period: RetentionPeriod },
  PickedStart: { start: Schema.optional(AnalyticsStep) },
  PickedReturn: { step: Schema.optional(AnalyticsStep) },
  PointedCell: { row: Schema.Finite, col: Schema.Finite },
  LeftTable: {},
});

export const RetentionEvents = UiSchema.TaggedEnum({
  PickedPeriod: { period: RetentionPeriod },
  PickedStart: { start: Schema.optional(AnalyticsStep) },
  PickedReturn: { step: Schema.optional(AnalyticsStep) },
});

export const Retention = Html.component({
  name: 'Retention',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    period: RetentionPeriod,
    start: Schema.optional(AnalyticsStep),
    return: Schema.optional(AnalyticsStep),
    options: StepOptions,
  }),
  model: Schema.Struct({
    /** The cell under the pointer. */
    at: Schema.NullOr(Cell),
  }),
  message: RetentionMessage,
  events: RetentionEvents,
  queries: {
    retention: {
      query: GetRetention,
      // Cohorts need a window of their own (a day's holds one weekly cohort), so the tab reads the
      // span its period needs and leaves the console's range to the other tabs. Read when asked
      // (Logs Insights), not on the auto-refresh.
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs({ range: RETENTION_SPANS[props.period] }, 0),
        period: props.period,
        ...(props.start === undefined ? {} : { start: props.start }),
        ...(props.return === undefined ? {} : { return: props.return }),
      }),
    },
  },
}).make({
  init: () => ({ at: null }),
  update: ($, message) => {
    return RetentionMessage.match(message, {
      PickedPeriod: (msg) => $.emit(RetentionEvents.PickedPeriod({ period: msg.period })),
      PickedStart: (msg) =>
        $.emit(RetentionEvents.PickedStart(msg.start === undefined ? {} : { start: msg.start })),
      PickedReturn: (msg) =>
        $.emit(RetentionEvents.PickedReturn(msg.step === undefined ? {} : { step: msg.step })),
      PointedCell: (msg) => $.evolve({ at: { row: msg.row, col: msg.col } }),
      LeftTable: () => $.evolve({ at: null }),
    });
  },
  view: (h, model) => {
    const { period, options } = h.props;
    const result = h.queries.retention;
    const failure = failureOf(result);
    const span = leastMs(period);
    const least = rangeLabel(RETENTION_SPANS[period])
      .replace(/^Last /, '')
      .toLowerCase();
    // About how many cohorts the span holds, for the table's place while it's read.
    const cohorts = Math.min(16, Math.ceil(span / PERIOD_MS[period]) + 1);
    return Panel(h, {
      title: 'Retention',
      description: `Share of signed-in users who came back, by the ${period} they started`,
      // The tab's own window, where the console's time picker would say it.
      actions: [
        h.span
          .class('retention-window')
          .children(Icon(h, 'calendar', 's'), rangeLabel(RETENTION_SPANS[period])),
      ],
      flush: true,
      dimmed: AsyncResult.isSuccess(result) && result.waiting,
      children: [
        // What the triangle is of, above it, as a funnel's "within" bar.
        h.div.class('retention-bar').children(
          h.span.class('retention-bar-period').children(
            Segmented(h, {
              label: 'Period',
              value: period,
              options: PERIODS,
              onPick: (p) => RetentionMessage.PickedPeriod({ period: p }),
            }),
          ),
          // Each phrase keeps its words with its select, so a narrow row wraps between them.
          h.span.class('retention-phrase').children(
            'Cohorts by',
            StepSelect(h, {
              key: 'start',
              label: 'Cohort step',
              value: h.props.start,
              options,
              anyLabel: 'Any page view',
              onPick: (start) => RetentionMessage.PickedStart(start === undefined ? {} : { start }),
            }),
          ),
          h.span.class('retention-phrase').children(
            'returning to',
            StepSelect(h, {
              key: 'return',
              label: 'Return step',
              value: h.props.return,
              options,
              anyLabel: 'Any page view',
              onPick: (step) => RetentionMessage.PickedReturn(step === undefined ? {} : { step }),
            }),
          ),
        ),
        AsyncResult.isSuccess(result)
          ? cohortsTable(h, result.value, model.at)
          : failure !== undefined
            ? ErrorState(h, {
                key: 'error',
                props: {
                  title: "Couldn't load the cohorts",
                  inline: true,
                  height: cohortsRoom(cohorts),
                  failure,
                },
              })
            : cohortsLoading(h, cohorts, period),
        h.footer
          .class('panel-footer t-small t-secondary')
          .children(
            `${period === 'week' ? 'Weekly' : 'Daily'} cohorts need ${least} of data, so this tab uses the last ${least}.`,
          ),
      ],
    });
  },
});

const cohortsTable = (
  h: Html.H<typeof RetentionMessage.Type>,
  retention: RetentionResponse,
  at: { readonly row: number; readonly col: number } | null,
) => {
  if (retention.cohorts.length === 0) {
    return EmptyState(h, {
      icon: 'group',
      title: 'No signed-in users in this range',
      children: [
        "Retention follows users across sessions, so it counts those signed in with the platform's login.",
      ],
    });
  }
  // Cohorts are UTC days and weeks, so their dates read in UTC.
  const day = timeFormat(true, { month: 'short', day: 'numeric' });
  const width = Math.max(1, ...retention.cohorts.map((c) => c.returned.length));
  const noun = retention.period === 'week' ? 'Week' : 'Day';
  const periods = Array.from({ length: width }, (_, i) => `${noun} ${i}`);
  // The ramp runs to the largest share after the first period: that one is the whole cohort, always
  // 100%, so it takes a neutral cell rather than the ramp's top, which would crowd the rest at its foot.
  const top =
    Math.max(
      0,
      ...retention.cohorts.flatMap((c) => (c.size ? c.returned.slice(1).map((r) => r / c.size) : [])),
    ) || 1;
  // What a cell holds: `Oct 12 cohort · week 2 · 714 of 1,664 users`.
  const about = (row: number, col: number): string | undefined => {
    const c = retention.cohorts[row];
    const returned = c?.returned[col];
    if (c === undefined || returned === undefined) return undefined;
    return `${day(c.start)} cohort · ${periods[col]!.toLowerCase()} · ${usersText(returned, c.size, col === 0)}`;
  };
  const readout = at === null ? undefined : about(at.row, at.col);
  return h.div.class('flex flex-col gap-2 px-4 pt-2 pb-3').children(
    // Wide enough for its columns, it fills the card; narrower, it scrolls inside it under the cohorts.
    h.div.class('retention-scroll scrollbar-thin').children(
      h.table
        .class('retention')
        .on('pointerleave', RetentionMessage.LeftTable())
        .children(
          h.thead.children(
            h.tr.children(
              h.th.class('retention-cohort').attr('scope', 'col').children('Cohort'),
              h.th.class('retention-users').attr('scope', 'col').children('Users'),
              periods.map((p, i) =>
                h.th
                  .key(p)
                  .class('retention-period')
                  .attrs({ scope: 'col', 'data-at': at?.col === i ? '' : undefined })
                  .children(p),
              ),
            ),
          ),
          h.tbody.children(
            retention.cohorts.map((c, row) =>
              h.tr.key(c.start).children(
                h.th
                  .class('retention-cohort')
                  .attrs({ scope: 'row', 'data-at': at?.row === row ? '' : undefined })
                  .children(day(c.start)),
                h.td.class('retention-users tabular').children(fmtNum(c.size)),
                periods.map((p, col) => {
                  const returned = c.returned[col];
                  if (returned === undefined) return h.td.key(p).attr('aria-hidden', 'true');
                  const share = c.size ? returned / c.size : 0;
                  const shade = Math.min(1, share / top);
                  const first = col === 0;
                  return h.td
                    .key(p)
                    .class('retention-cell tabular')
                    .attrs({
                      // The share and the users behind it, read out where the readout isn't (a screen reader's table).
                      'aria-label': `${fmtPct(share)}, ${usersText(returned, c.size, first)}`,
                      title: about(row, col),
                      'data-first': first ? '' : undefined,
                      'data-none': !first && share === 0 ? '' : undefined,
                      // The ink with more contrast on the cell: on the ramp's darker end, the light one.
                      'data-deep': !first && shade >= 0.72 ? '' : undefined,
                    })
                    .style(first ? {} : { '--shade': `${Math.round(shade * 100)}%` })
                    .on('pointerenter', RetentionMessage.PointedCell({ row, col }))
                    .children(fmtPct(share));
                }),
              ),
            ),
          ),
        ),
    ),
    h.p
      .class('retention-readout t-small t-secondary')
      .attr('aria-hidden', 'true')
      .children(readout ?? '​'),
    retention.sampled !== undefined && retention.sampled < 1
      ? h.p.class('t-small t-secondary px-1').children(sourceNote(undefined, retention.sampled))
      : null,
  );
};

/**
 * The room the triangle takes while it's read, px: its padding (8 + 12), the table's head (32) and
 * rows (36) with 2px between and round them, and the readout's line (16) 8px under it.
 */
const cohortsRoom = (count: number) => 20 + 2 + 34 + count * 38 + 8 + 16;

/**
 * The triangle while it's read, in the table it will be: its columns named, its rows' cells as
 * shimmers at their height, and the readout's line under it, so the card is as tall as it will be.
 */
const cohortsLoading = <M>(h: Html.H<M>, count: number, period: RetentionPeriod) => {
  const noun = period === 'week' ? 'Week' : 'Day';
  return h.div
    .class('flex flex-col gap-2 px-4 pt-2 pb-3')
    .attr('aria-busy', 'true')
    .children(
      h.div.class('retention-scroll scrollbar-thin').children(
        h.table.class('retention').children(
          h.thead.children(
            h.tr.children(
              h.th.class('retention-cohort').attr('scope', 'col').children('Cohort'),
              h.th.class('retention-users').attr('scope', 'col').children('Users'),
              Array.from({ length: count }, (_, i) =>
                h.th.key(String(i)).class('retention-period').attr('scope', 'col').children(`${noun} ${i}`),
              ),
            ),
          ),
          h.tbody.children(
            Array.from({ length: count }, (_, r) =>
              h.tr.key(String(r)).children(
                h.th.class('retention-cohort').children(Skeleton(h, 'h-3.5 w-12')),
                h.td.class('retention-users').children(Skeleton(h, 'ml-auto h-3.5 w-10')),
                Array.from({ length: count }, (_c, c) =>
                  h.td
                    .key(String(c))
                    .class('h-9 p-0')
                    .children(
                      c < count - r
                        ? Skeleton(h, 'h-9 w-full').style({ opacity: String(1 - c * (0.7 / count)) })
                        : null,
                    ),
                ),
              ),
            ),
          ),
        ),
      ),
      h.p.class('retention-readout t-small').attr('aria-hidden', 'true').children('\u200b'),
    );
};
