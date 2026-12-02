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
import { failureMessage, failureOf } from '#domain/errors';
import { fmtNum, fmtPct } from '#domain/format';
import { DEFAULT_RANGE, rangeMs, type TimeSearch, timeFormat } from '#domain/time';
import { GetRetention } from '../../queries/events.ts';
import { windowArgs } from '../../queries/window.ts';
import { EmptyState, Panel, Skeleton } from '../../ui/parts.ts';
import { Segmented } from '../analytics/parts.ts';
import { StepOptions, StepSelect } from './steps.ts';

const PERIODS: ReadonlyArray<{ readonly value: RetentionPeriod; readonly label: string }> = [
  { value: 'day', label: 'Daily' },
  { value: 'week', label: 'Weekly' },
];

const PERIOD_MS: Record<RetentionPeriod, number> = { week: 7 * 86_400_000, day: 86_400_000 };

const leastMs = (period: RetentionPeriod): number => rangeMs(RETENTION_SPANS[period].range) ?? 0;

/** How long the page's window is: a fixed one's ends, else its range. */
const spanOf = (time: TimeSearch): number =>
  time.from !== undefined && time.to !== undefined
    ? time.to - time.from
    : (rangeMs(time.range ?? DEFAULT_RANGE) ?? 0);

/**
 * The range a change of period leaves the page on: a relative one the time picker doesn't offer
 * the new period, and at least its least span, becomes the nearest it does. Twelve weeks read by
 * day would otherwise be 84 cohorts with nothing checked. A shorter one stays: the view reads its
 * least span, shown as picked.
 */
export const rangeFor = (period: RetentionPeriod, time: TimeSearch): string | undefined => {
  if (time.from !== undefined) return undefined;
  const range = time.range ?? DEFAULT_RANGE;
  const { presets } = RETENTION_SPANS[period];
  const ms = rangeMs(range);
  if (presets.includes(range) || ms === undefined || ms < leastMs(period)) return undefined;
  return presets.toSorted((a, b) => Math.abs((rangeMs(a) ?? 0) - ms) - Math.abs((rangeMs(b) ?? 0) - ms))[0];
};

const exact = new Intl.NumberFormat();

/** The users behind a share, counted exactly: the cohort's own period is all of it. */
const usersText = (returned: number, size: number, first: boolean) =>
  first ? `${exact.format(size)} users` : `${exact.format(returned)} of ${exact.format(size)} users`;

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

const Cell = Schema.Struct({ row: Schema.Finite, col: Schema.Finite });

const RetentionMessage = UiSchema.TaggedEnum({
  PickedPeriod: { period: RetentionPeriod },
  PickedStart: { start: Schema.optional(AnalyticsStep) },
  PickedReturn: { step: Schema.optional(AnalyticsStep) },
  PointedCell: { row: Schema.Finite, col: Schema.Finite },
  LeftTable: {},
});

export const RetentionEvents = UiSchema.TaggedEnum({
  /** The period, and the range to move the page to with it (none: the range stays). */
  PickedPeriod: { period: RetentionPeriod, range: Schema.optional(Schema.String) },
  PickedStart: { start: Schema.optional(AnalyticsStep) },
  PickedReturn: { step: Schema.optional(AnalyticsStep) },
});

export const Retention = Html.component({
  name: 'Retention',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    period: RetentionPeriod,
    start: Schema.optional(AnalyticsStep),
    return: Schema.optional(AnalyticsStep),
    options: StepOptions,
  }),
  model: Schema.Struct({
    /**
     * The last switch of period that moved the range: switching straight back puts the range it had
     * back (12 weeks → by day, 30 days → by week, 12 weeks again), unless it was changed since.
     */
    snapped: Schema.NullOr(Schema.Struct({ from: Schema.String, to: Schema.String })),
    /** The cell under the pointer. */
    at: Schema.NullOr(Cell),
  }),
  message: RetentionMessage,
  events: RetentionEvents,
  queries: {
    retention: {
      query: GetRetention,
      // A day's window holds one weekly cohort: a short window reads the least span instead. Read
      // when asked (Logs Insights), not on the auto-refresh.
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(
          spanOf(props.time) < leastMs(props.period)
            ? { range: RETENTION_SPANS[props.period].range }
            : props.time,
          0,
        ),
        period: props.period,
        ...(props.start === undefined ? {} : { start: props.start }),
        ...(props.return === undefined ? {} : { return: props.return }),
      }),
    },
  },
}).make({
  init: () => ({ snapped: null, at: null }),
  update: ($, message) => {
    return RetentionMessage.match(message, {
      PickedPeriod: (msg) => {
        const time = $.props.time;
        const back =
          $.model.snapped !== null && $.model.snapped.to === time.range ? $.model.snapped.from : undefined;
        const range = back ?? rangeFor(msg.period, time);
        return $.evolve({
          snapped:
            range === undefined || back !== undefined
              ? null
              : { from: time.range ?? DEFAULT_RANGE, to: range },
        }).emit(
          RetentionEvents.PickedPeriod({ period: msg.period, ...(range === undefined ? {} : { range }) }),
        );
      },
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
    const span = Math.max(spanOf(h.props.time), leastMs(period));
    // About how many cohorts the span holds, for the table's place while it's read.
    const cohorts = Math.min(16, Math.ceil(span / PERIOD_MS[period]) + 1);
    return Panel(h, {
      title: 'Retention',
      description: `Share of signed-in users who came back, by the ${period} they started`,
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
            ? h.p.class('t-secondary px-5 py-6').attr('role', 'alert').children(failureMessage(failure))
            : cohortsLoading(h, cohorts),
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
      title: 'No signed-in users in this range',
      children: [
        'Retention follows users across sessions, so it counts those signed in with the platform’s login.',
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

/** The triangle while it's read: its header and rows at their heights. */
const cohortsLoading = <M>(h: Html.H<M>, count: number) =>
  h.div
    .class('flex flex-col gap-0.5 px-4 pt-2.5 pb-3.5')
    .attr('aria-busy', 'true')
    .children(
      h.div.class('flex h-8 items-center').children(Skeleton(h, 'h-3 w-20')),
      Array.from({ length: count }, (_, r) =>
        h.div
          .key(String(r))
          .class('flex h-9 items-center gap-0.5')
          .children(
            Skeleton(h, 'mr-2 h-3.5 w-12'),
            Skeleton(h, 'mr-2 h-3.5 w-10'),
            Array.from({ length: Math.max(1, count - r) }, (_c, c) =>
              Skeleton(h, 'h-full flex-1')
                .key(`c${c}`)
                .style({ opacity: String(1 - c * (0.7 / count)) }),
            ),
            Array.from({ length: Math.min(count, r) }, (_g, c) => h.span.key(`g${c}`).class('flex-1')),
          ),
      ),
    );
