/**
 * When a rule would have fired over the last day, as its page is filled in: what it would have read each
 * minute, each bar the worst of the checks it covers, the ones past its threshold red, and every firing under
 * them with how far it went. A rule that's saved is held against what it was: its old threshold drawn, its
 * old firings counted.
 */
import {
  AlertCondition,
  AlertMissingData,
  type SeriesResponse,
  SeriesQuery,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Html } from 'effect/ui/html';
import { type Firing, firesLabel, firingsOf, thresholdText, windowShort, worstWindows } from '#domain/alerts';
import { failureOf } from '#domain/errors';
import { fmtSpan, momentFormat } from '#domain/format';
import { markersOf } from '#domain/markers';
import { formatterFor } from '#domain/series';
import { drawnWindow } from '#domain/view';
import { ChartFailed, ChartLegend, ChartSkeleton, type LegendItem } from '../../charts/Legend.ts';
import { BREACH_COLOR, referenceItems, TimeChart, type TimeChartArgs } from '../../charts/TimeChart.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { GetSeries } from '../../queries/observe.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { awaited, heldRoom, HoldsHeights } from '../../ui/held.ts';
import { Icon } from '../../ui/Icon.ts';
import { Section, SkeletonText } from '../../ui/parts.ts';

const DAY = { range: '24h' } as const;
const PLOT_PX = 180;
/**
 * A day of minutes is too many bars to tell apart: each bar is the worst of ten of them, or of more where the
 * chart is narrow.
 */
const BAR_MS = 10 * 60_000;
/** What a bar past the threshold is called, in the legend and in the readout. */
const WOULD_FIRE = 'Would fire';
/** The firings listed before the rest are folded away. */
const FIRINGS_SHOWN = 10;

const Minutes = AlertCondition.fields.minutes;
const Op = AlertCondition.fields.op;

const seriesArgs = (o: {
  readonly app: AppName;
  readonly stage: StageName;
  readonly query: SeriesQuery;
  readonly minutes: typeof Minutes.Type;
}) => ({
  app: o.app,
  stage: o.stage,
  window: windowArgs(DAY, 0),
  over: o.minutes,
  query: o.query,
});

type Answer = { readonly value: SeriesResponse; readonly at: number };

/** What each check read, as `firingsOf` takes it. */
const checksOf = ({ value }: Answer) => ({
  timestamps: value.timestamps.map((t) => Date.parse(t)),
  values: value.series[0]?.values ?? [],
});

const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);

/** The preview's heading while it's read, with the lines it will likely take: three on a phone. */
export const previewReading = <M>(h: Html.H<M>) => ({
  title: 'Preview',
  note: h.span.children(
    'last 24 hours',
    SkeletonText(h, ', each bar its highest check · how often it would fire'),
  ),
  end: [h.div.class('chart-legend').children(SkeletonText(h, 'Within Would fire Threshold'))],
});

export const RulePreview = Html.component({
  name: 'RulePreview',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    /** What its height is kept under, for its next load. */
    held: Schema.String,
    query: SeriesQuery,
    op: Op,
    /** The last threshold typed that its unit can take; null while there's been none. */
    threshold: Schema.NullOr(Schema.Finite),
    /** What's typed now isn't one: the preview stays at `threshold`. */
    stale: Schema.Boolean,
    minutes: Minutes,
    missing: AlertMissingData,
    /** When the rule started firing, where it is and what's here is the rule as it's saved. */
    firingSince: Schema.NullOr(Schema.Finite),
    /** The rule as it's saved, where what's here differs from it and still watches the same series. */
    saved: Schema.NullOr(Schema.Struct({ condition: AlertCondition, missing: AlertMissingData })),
  }),
  model: Schema.Null,
  message: Schema.Never,
  reads: { prefs: ConsoleKey },
  queries: {
    // When it would have fired is said of the rule as it's written: not of the series it watched before.
    series: { query: GetSeries, args: ({ props }) => seriesArgs(props), dropPrevious: true },
    // The saved rule's own windows, where the window is what changed.
    before: {
      query: GetSeries,
      dropPrevious: true,
      args: ({ props }) =>
        props.saved === null ? undefined : seriesArgs({ ...props, minutes: props.saved.condition.minutes }),
    },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { query, op, threshold, minutes, missing, saved, stale, firingSince } = h.props;
    const { series, before, deployments } = h.queries;
    const failure = failureOf(series);
    const { utc } = h.reads.prefs;
    if (!AsyncResult.isSuccess(series))
      return Section(h, {
        ...(failure === undefined ? previewReading(h) : { title: 'Preview', note: 'last 24 hours' }),
        children: [
          h.div
            .class('rule-chart')
            .children(
              failure === undefined
                ? ChartSkeleton(h, PLOT_PX)
                : ChartFailed(h, { height: PLOT_PX, title: 'Couldn’t load the preview', failure }),
            ),
        ],
      }).style(heldRoom(h.props.held, failure === undefined));
    const answer = series.value;
    const { unit } = answer.value;
    const fmt = formatterFor(unit);
    const checks = checksOf(answer);
    const fired =
      threshold === null
        ? undefined
        : firingsOf({ condition: { op, threshold, minutes }, missing }, checks, firingSince);
    const savedFired =
      saved === null || !AsyncResult.isSuccess(before)
        ? undefined
        : firingsOf(saved, checksOf(before.value)).length;
    const bars = worstWindows(checks.timestamps, checks.values, BAR_MS, op);
    const reference = threshold === null ? undefined : { value: threshold, label: firesLabel(op) };
    const was =
      saved !== null && saved.condition.threshold !== threshold
        ? { value: saved.condition.threshold, label: 'Saved' }
        : undefined;
    const limit = threshold === null ? '' : thresholdText(query, threshold);
    const rows = (firings: ReadonlyArray<Firing>) =>
      firings.map((firing) =>
        FiredRow(h, { firing, op, now: answer.at, utc, format: (value) => fmt(value) }),
      );

    const note = [
      `last 24 hours, each bar its ${op === 'above' ? 'highest' : 'lowest'} check`,
      fired === undefined
        ? 'set a threshold to see when it would fire'
        : `${stale ? `at ${limit}, the last valid threshold, ` : ''}${fired.length === 0 ? 'would never have fired' : `would have fired ${times(fired.length)}`}${savedFired === undefined ? '' : `, the saved rule ${savedFired === 0 ? 'never' : times(savedFired)}`}`,
    ].join(' · ');
    const args: TimeChartArgs = {
      timestamps: bars.timestamps,
      stepMs: BAR_MS,
      series: [{ key: 'a', label: 'Within', color: 'var(--data)', values: bars.values, counts: false }],
      kind: 'bar',
      unit,
      log: false,
      height: PLOT_PX,
      breach: op,
      breachLabel: WOULD_FIRE,
      merge: op === 'above' ? 'peak' : 'low',
      ...(reference === undefined ? {} : { threshold: reference }),
      ...(was === undefined ? {} : { guides: [was] }),
      ...(op === 'below' && fired !== undefined
        ? { spans: fired.map(({ from, to }) => ({ from, to })) }
        : {}),
      ariaLabel: `Each ${windowShort(minutes)} of the last 24 hours`,
      markers: AsyncResult.isSuccess(deployments) ? markersOf(deployments.value) : [],
      marking: awaited(deployments),
      utc,
      window: drawnWindow(DAY, answer.at),
      now: answer.at,
      zoomable: false,
    };
    const items: ReadonlyArray<LegendItem> = [
      { id: 'within', label: 'Within', color: 'var(--data)' },
      ...(fired === undefined ? [] : [{ id: 'fires', label: WOULD_FIRE, color: BREACH_COLOR }]),
      ...referenceItems(args),
    ];

    return Section(h, {
      title: 'Preview',
      note: h.span.attr('role', 'status').children(note),
      end: [ChartLegend(h, { items, line: false })],
      children: [
        h.div
          .key('chart')
          .class('rule-chart')
          .attrs({ 'data-dimmed': series.waiting ? '' : undefined })
          .children(TimeChart(h, args, { empty: 'No data in the last 24 hours' })),
        ...(answer.value.note === undefined
          ? []
          : [h.p.key('note').class('t-small t-secondary').children(answer.value.note)]),
        fired === undefined
          ? null
          : h.ul
              .key('fired')
              .class('rule-fired')
              .attr('aria-label', 'When it would have fired')
              .children(
                fired.length === 0
                  ? h.li
                      .key('none')
                      .children(
                        h.span.class('inline-flex text-[var(--ok)]').children(Icon(h, 'circle-check', 's')),
                        h.span
                          .class('t-secondary')
                          .children(`No ${windowShort(minutes)} ${op} ${limit} in the last 24 hours.`),
                      )
                  : rows(fired.toReversed().slice(0, FIRINGS_SHOWN)),
              ),
        fired === undefined || fired.length <= FIRINGS_SHOWN
          ? null
          : h.details
              .key('earlier')
              .class('rule-earlier')
              .children(
                h.summary.children(`${fired.length - FIRINGS_SHOWN} earlier`),
                h.ul
                  .class('rule-fired')
                  .attr('aria-label', 'When it would have fired, earlier')
                  .children(rows(fired.toReversed().slice(FIRINGS_SHOWN))),
              ),
      ],
    }).onMount(HoldsHeights({ key: h.props.held }));
  },
});

const FiredRow = <M>(
  h: Html.H<M>,
  o: {
    readonly firing: Firing;
    readonly op: 'above' | 'below';
    readonly now: number;
    readonly utc: boolean;
    readonly format: (value: number) => string;
  },
) => {
  const { from, to, peak } = o.firing;
  const moment = momentFormat(o.utc, 'minute');
  const start = moment(from);
  // "Dec 26, 14:45–15:30": the day again only where it ends on another.
  const end = to === null ? 'now' : moment(to);
  const [day] = start.split(', ');
  return h.li
    .key(String(from))
    .children(
      h.span
        .class('dot')
        .attrs({ 'aria-hidden': 'true', 'data-tone': 'bad', 'data-live': to === null ? '' : undefined }),
      h.span
        .class('rule-fired-when')
        .children(
          `${start}–${day !== undefined && end.startsWith(`${day}, `) ? end.slice(day.length + 2) : end}`,
        ),
      h.span
        .class('t-secondary')
        .children(
          `${fmtSpan(Math.max(1, Math.round(((to ?? o.now) - from) / 60_000)) * 60_000)}${to === null ? ', still firing' : ''}`,
        ),
      h.span
        .class('rule-fired-peak')
        .children(
          peak === null ? 'Nothing measured' : `${o.op === 'above' ? 'Peak' : 'Lowest'} ${o.format(peak)}`,
        ),
    );
};

/**
 * What saving a rule means, in its review: how often it would have fired, and what becomes of a firing one.
 */
export const RuleEffect = Html.component({
  name: 'RuleEffect',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    query: SeriesQuery,
    condition: AlertCondition,
    missing: AlertMissingData,
    /** The rule is firing as it's saved now. */
    firing: Schema.Boolean,
  }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    series: {
      query: GetSeries,
      args: ({ props }) => seriesArgs({ ...props, minutes: props.condition.minutes }),
    },
  },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { condition, missing, firing } = h.props;
    const { series } = h.queries;
    const checked = 'Checked every minute from the next check on.';
    const fired = AsyncResult.isSuccess(series)
      ? firingsOf({ condition, missing }, checksOf(series.value))
      : undefined;
    return h.p
      .class('review-note')
      .children(
        Icon(h, 'info', 's'),
        h.span.children(
          fired === undefined
            ? AsyncResult.isInitial(series)
              ? SkeletonText(h, `${checked} Over the last 24 hours it would have fired 3 times.`)
              : checked
            : `${checked} Over the last 24 hours it would have fired ${fired.length === 0 ? 'no times' : times(fired.length)}.${
                firing && fired.at(-1)?.to !== null
                  ? ' It stops firing at that check: the latest window is within the new threshold.'
                  : ''
              }`,
        ),
      );
  },
});
