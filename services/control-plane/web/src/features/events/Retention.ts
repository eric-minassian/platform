/**
 * Retention of signed-in users: each cohort by the day or week it first did something (any page view
 * by default), and the share that came back to do something in each period after. The first period is
 * all of the cohort, so it stays neutral and the shades start at the second; a dashed cell's period
 * isn't over, so its share can still grow. The top row is every cohort together, by its size.
 */
import {
  AnalyticsStep,
  RETENTION_PERIOD_MS,
  RetentionPeriod,
  type RetentionResponse,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { sourceNote } from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { fmtCount, fmtNum, fmtPct } from '#domain/format';
import { rangeMs, timeFormat, RETENTION_SPANS } from '#domain/time';
import { GetRetention } from '../../queries/events.ts';
import { windowArgs } from '../../queries/window.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { Segments } from '../../ui/Filters.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { EmptyState, Skeleton, SkeletonText } from '../../ui/parts.ts';
import { Card } from '../overview/Card.ts';
import { StepOptions, StepSelect } from './steps.ts';

const PERIODS: ReadonlyArray<{ readonly value: RetentionPeriod; readonly label: string }> = [
  { value: 'day', label: 'Daily' },
  { value: 'week', label: 'Weekly' },
];

/** The periods named beside the first's: one part-way, then the last there is a whole one of. */
const PART_WAY: Record<RetentionPeriod, number> = { week: 4, day: 7 };

const RetentionMessage = UiSchema.TaggedEnum({
  PickedPeriod: { period: RetentionPeriod },
  PickedStart: { start: Schema.optional(AnalyticsStep) },
  PickedReturn: { step: Schema.optional(AnalyticsStep) },
});
type H = Html.H<typeof RetentionMessage.Type>;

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
  model: Schema.Null,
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
  init: () => null,
  update: ($, message) =>
    RetentionMessage.match(message, {
      PickedPeriod: ({ period }) => $.emit(RetentionEvents.PickedPeriod({ period })),
      PickedStart: ({ start }) => $.emit(RetentionEvents.PickedStart(start === undefined ? {} : { start })),
      PickedReturn: ({ step }) => $.emit(RetentionEvents.PickedReturn(step === undefined ? {} : { step })),
    }),
  view: (h) => {
    const { period, options } = h.props;
    const result = h.queries.retention;
    const failure = failureOf(result);
    const span = rangeMs(RETENTION_SPANS[period]) ?? 0;
    // About how many cohorts the span holds, for the table's place while it's read.
    const cohorts = Math.min(16, Math.ceil(span / RETENTION_PERIOD_MS[period]) + 1);
    const read = AsyncResult.isSuccess(result) ? cohortsOf(result.value, result.timestamp) : undefined;
    // An answer is held, dimmed, while the other period's is read: it's named by its own.
    const shown = AsyncResult.isSuccess(result) ? result.value.period : period;
    const noun = shown === 'week' ? 'Week' : 'Day';
    const first = read?.all[1];
    return h.div.class('ev-retention').children(
      h.div.class('ev-sentence').children(
        h.span.class('ev-phrase').children(
          h.props.start === undefined
            ? 'Users who'
            : h.props.start.kind === 'event'
              ? 'Users who first did'
              : 'Users who first',
          StepSelect(h, {
            key: 'start',
            label: 'What starts a cohort',
            value: h.props.start,
            options,
            anyLabel: 'first visited',
            onPick: (start) => RetentionMessage.PickedStart(start === undefined ? {} : { start }),
          }),
        ),
        h.span.class('ev-phrase').children(
          h.props.return === undefined
            ? 'and came back to'
            : h.props.return.kind === 'event'
              ? 'and came back to do'
              : 'and came back and',
          StepSelect(h, {
            key: 'return',
            label: 'What counts as coming back',
            value: h.props.return,
            options,
            anyLabel: 'view any page',
            onPick: (step) => RetentionMessage.PickedReturn(step === undefined ? {} : { step }),
          }),
        ),
        h.span.class('ev-period').children(
          Segments(h, {
            label: 'Period',
            value: period,
            choices: PERIODS,
            onPick: (picked) => RetentionMessage.PickedPeriod({ period: picked }),
          }),
        ),
      ),
      h.div
        .class('ev-retention-read kept')
        .attr('data-dimmed', read !== undefined && result.waiting ? '' : undefined)
        .children(
          Card(h, {
            part: 'retention',
            title: first === undefined ? 'Retention' : `${noun} 1 retention ${fmtPct(first)}`,
            note: read === undefined ? undefined : noteOf(read, noun, shown),
            beside: [
              HelpTip(h, {
                key: 'how',
                props: {
                  label: 'How cohorts are counted',
                  text: `${shown === 'week' ? 'Weeks start on Monday, UTC' : 'Days are UTC'}. Signed-in users only. A dashed cell’s ${shown} isn’t over yet, so it isn’t in the averages.`,
                },
              }),
            ],
            children: [
              read !== undefined
                ? read.cohorts.length === 0
                  ? EmptyState(h, {
                      icon: 'users',
                      title: 'No signed-in users to follow',
                      children: [
                        'Retention follows people across visits, so it counts those signed in with the platform’s login.',
                      ],
                    }).key('none')
                  : table(h, read, noun).key('table')
                : failure !== undefined
                  ? ErrorState(h, {
                      key: 'error',
                      props: {
                        title: 'Couldn’t load the cohorts',
                        inline: true,
                        height: 44 + (cohorts + 1) * 35,
                        failure,
                      },
                    })
                  : loading(h, cohorts, noun).key('reading'),
            ],
          }),
        ),
    );
  },
});

interface Cohorts {
  readonly cohorts: ReadonlyArray<{
    readonly start: string;
    readonly size: number;
    readonly shares: ReadonlyArray<{
      readonly returned: number;
      readonly share: number;
      /** Its period isn't over at the answer's time. */
      readonly open: boolean;
    }>;
  }>;
  readonly users: number;
  /** Every cohort together, by period, of those with a whole one. */
  readonly all: ReadonlyArray<number | undefined>;
  readonly periods: number;
  /** The smallest and largest share after the first period: the shades run between them. */
  readonly least: number;
  readonly most: number;
  readonly sampled: number | undefined;
}

const cohortsOf = (answer: RetentionResponse, at: number): Cohorts => {
  const step = RETENTION_PERIOD_MS[answer.period];
  const cohorts = answer.cohorts.map(({ start, size, returned }) => ({
    start,
    size,
    shares: returned.map((n, i) => ({
      returned: n,
      share: size === 0 ? 0 : n / size,
      open: Date.parse(start) + (i + 1) * step > at,
    })),
  }));
  const periods = Math.max(1, ...cohorts.map((each) => each.shares.length));
  const all = Array.from({ length: periods }, (_, i) => {
    const whole = cohorts.filter((each) => each.shares[i]?.open === false);
    const size = whole.reduce((n, each) => n + each.size, 0);
    return size === 0 ? undefined : whole.reduce((n, each) => n + each.shares[i]!.returned, 0) / size;
  });
  const later = cohorts.flatMap((each) => each.shares.slice(1).map(({ share }) => share));
  return {
    cohorts,
    users: cohorts.reduce((n, each) => n + each.size, 0),
    all,
    periods,
    least: Math.min(1, ...later),
    most: Math.max(0, ...later),
    sampled: answer.sampled,
  };
};

// Cohorts are UTC days and weeks, so their dates read in UTC.
const day = timeFormat(true, { month: 'short', day: 'numeric' });

const noteOf = (read: Cohorts, noun: string, period: RetentionPeriod): string | undefined => {
  const last = read.all.findLastIndex((share) => share !== undefined);
  const named = [...new Set([PART_WAY[period], last])].filter((i) => i > 1 && read.all[i] !== undefined);
  const parts = [
    ...named.map((i) => `${noun} ${i} ${fmtPct(read.all[i])}`),
    ...(read.cohorts[0] === undefined ? [] : [`Cohorts from ${day(read.cohorts[0].start)}`]),
    ...(read.sampled !== undefined && read.sampled < 1 ? [sourceNote(undefined, read.sampled)] : []),
  ];
  return parts.length === 0 ? undefined : parts.join(' · ');
};

const heads = (h: H, noun: string, periods: number) =>
  h.thead.children(
    h.tr.children(
      h.th.class('ev-cohort').attr('scope', 'col').children('Cohort', h.span.children(' users')),
      Array.from({ length: periods }, (_, i) =>
        h.th
          .key(String(i))
          .attrs({ scope: 'col', 'data-first': i === 0 ? '' : undefined, title: `${noun} ${i}` })
          .children(
            h.span.class('ev-period-word').children(`${noun} `),
            h.span.class('ev-period-short').attr('aria-hidden', 'true').children(noun[0]!),
            String(i),
          ),
      ),
    ),
  );

const table = (h: H, read: Cohorts, noun: string) => {
  const shade = (share: number) =>
    read.most === read.least ? 0.5 : 0.12 + (0.88 * (share - read.least)) / (read.most - read.least);
  const cell = (i: number, share: number | undefined, title: string | undefined, open = false) =>
    share === undefined
      ? h.td.key(String(i))
      : h.td
          .key(String(i))
          .class('ev-cell')
          .attrs({
            title,
            'data-first': i === 0 ? '' : undefined,
            'data-open': open && i > 0 ? '' : undefined,
          })
          .style(
            i === 0 ? {} : { '--shade': shade(Math.min(read.most, Math.max(read.least, share))).toFixed(3) },
          )
          .children(fmtPct(share, 0));
  const periods = Array.from({ length: read.periods }, (_, i) => i);
  return h.div
    .class('ev-grid-box scrollbar-thin')
    .attrs({ tabindex: '0', role: 'region', 'aria-label': 'Cohorts' })
    .children(
      h.table.class('ev-grid').children(
        heads(h, noun, read.periods),
        h.tbody.children(
          h.tr
            .key('all')
            .class('ev-grid-all')
            .children(
              h.th
                .class('ev-cohort')
                .attr('scope', 'row')
                .children(
                  'All',
                  h.span.class('ev-period-word').children(' cohorts'),
                  h.span.attr('title', fmtCount(read.users)).children(fmtNum(read.users)),
                ),
              periods.map((i) =>
                cell(i, read.all[i], `${noun} ${i}, every cohort with a whole ${noun.toLowerCase()}`),
              ),
            ),
          read.cohorts.map((each) =>
            h.tr.key(each.start).children(
              h.th
                .class('ev-cohort')
                .attr('scope', 'row')
                .children(
                  day(each.start),
                  h.span.attr('title', fmtCount(each.size)).children(fmtNum(each.size)),
                ),
              periods.map((i) => {
                const at = each.shares[i];
                return cell(
                  i,
                  at?.share,
                  at === undefined
                    ? undefined
                    : `${day(each.start)}, ${noun.toLowerCase()} ${i}: ${fmtCount(at.returned)} of ${fmtCount(each.size)} users${at.open && i > 0 ? `, ${noun.toLowerCase()} not over` : ''}`,
                  at?.open,
                );
              }),
            ),
          ),
        ),
      ),
    );
};

/** The triangle while it's read, in the table it will be. */
const loading = (h: H, cohorts: number, noun: string) =>
  h.div
    .class('ev-grid-box')
    .attr('aria-busy', 'true')
    .children(
      h.table.class('ev-grid').children(
        heads(h, noun, cohorts),
        h.tbody.children(
          Array.from({ length: cohorts + 1 }, (_, row) =>
            h.tr.key(String(row)).children(
              h.th
                .class('ev-cohort')
                .children(
                  SkeletonText(h, row === 0 ? 'All cohorts' : 'Oct 12'),
                  h.span.children(SkeletonText(h, '514')),
                ),
              Array.from({ length: cohorts }, (_cell, i) =>
                h.td
                  .key(String(i))
                  .attr('data-first', i === 0 ? '' : undefined)
                  .children(i <= cohorts - Math.max(1, row) ? Skeleton(h, 'ev-cell-held') : null),
              ),
            ),
          ),
        ),
      ),
    );
