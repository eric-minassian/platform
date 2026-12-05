/**
 * What the Errors page's inspector shows while no group is picked: the listed
 * groups' events over the page's window, stacked, and those groups with their
 * counts, in the list's order. Every count is the one the list shows beside
 * it (the same read of every group's, `errorsOccurrencesArgs`), so the two
 * agree, and each group's own panel counts the same events. One group is
 * drawn red, the one hovered or else the one with the most events; the rest
 * are grey, so a stack of errors needs no key of reds.
 */
import { QUERY_RESOLUTION_MS } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ApiFailure, failureOf } from '#domain/errors';
import { fmtNum } from '#domain/format';
import { markersOf } from '#domain/markers';
import type { TimeSearch } from '#domain/time';
import { drawnWindow, resolutionOf } from '#domain/view';
import { ChartEmpty, ChartFailed, ChartSkeleton } from '../../charts/Legend.ts';
import { TimeChart } from '../../charts/TimeChart.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { ListErrorOccurrences } from '../../queries/errors.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Badge, Skeleton, SkeletonText } from '../../ui/parts.ts';

/**
 * The read of every error group's events over the page's window: the list's counts and trends and
 * this panel's chart, so one read serves both. A group's own panel reads its own in the same
 * buckets (`occurrencesArgs`), unless there are too many groups for those.
 */
export const errorsOccurrencesArgs = (o: {
  readonly app: AppName;
  readonly stage: StageName;
  readonly time: TimeSearch;
  readonly refreshMs: number;
}) => ({
  app: o.app,
  stage: o.stage,
  window: windowArgs(o.time, o.refreshMs),
  res: resolutionOf(o.time),
});

/** As tall as a group's own occurrences chart, so picking one moves nothing under it. */
const HEIGHT = 150;

/** The group in front, and every other. */
const FRONT = 'var(--s5xx)';
const BEHIND = 'var(--chart-neutral)';

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

/** How many groups a list showed, and how many of them a browser's (a badge on their line). */
export const Listed = Schema.Struct({ rows: Schema.Finite, browser: Schema.Finite });
export type Listed = typeof Listed.Type;

const Group = Schema.Struct({
  fingerprint: Schema.String,
  name: Schema.String,
  message: Schema.String,
  browser: Schema.Boolean,
});

const ErrorsInRangeMessage = UiSchema.TaggedEnum({
  HoveredGroup: { fingerprint: Schema.NullOr(Schema.String) },
  ClickedGroup: { fingerprint: Schema.String },
});

export const ErrorsInRangeEvents = UiSchema.TaggedEnum({ Picked: { fingerprint: Schema.String } });

/** What the read of every group's events failing says: in the chart's place, and on the list's "—". */
export const OCCURRENCES_UNREAD = "Couldn't load the occurrences";

export const ErrorsInRange = Html.component({
  name: 'ErrorsInRange',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    /** The list's groups, in its order (newest first); null while the list loads. */
    groups: Schema.NullOr(Schema.Array(Group)),
    /** Why the list didn't load, when it didn't: there's nothing to chart. */
    failure: Schema.NullOr(ApiFailure),
    /** What the list showed last time, while it's read: as many groups to rank. */
    expected: Schema.NullOr(Listed),
  }),
  model: Schema.Struct({ hovered: Schema.NullOr(Schema.String) }),
  message: ErrorsInRangeMessage,
  events: ErrorsInRangeEvents,
  // Optional only for `Router.prefetch` (`ConsoleProvider`), whose walk of the page has no
  // preferences: the page's own counts wait for them too.
  reads: { prefs: { owner: ConsoleKey, optional: true } },
  queries: {
    occurrences: {
      query: ListErrorOccurrences,
      // The list's read: the same args, so one serves the other, and none while it lists none.
      args: ({ props, reads }) =>
        reads.prefs === undefined || props.groups === null || props.groups.length === 0
          ? undefined
          : errorsOccurrencesArgs({
              app: props.app,
              stage: props.stage,
              time: props.time,
              refreshMs: reads.prefs.refreshMs,
            }),
      // Another range's counts stay while this one's are read, dimmed, as the list's do.
    },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
  },
}).make({
  init: () => ({ hovered: null }),
  update: {
    HoveredGroup: ($, { fingerprint }) => $.evolve({ hovered: fingerprint }),
    ClickedGroup: ($, { fingerprint }) => $.emit(ErrorsInRangeEvents.Picked({ fingerprint })),
  },
  view: (h, model) => {
    const { groups, time } = h.props;
    const listed = groups ?? [];
    const result = h.queries.occurrences;
    const read = AsyncResult.isSuccess(result) ? result.value : undefined;
    const stale = AsyncResult.isSuccess(result) && result.waiting ? '' : undefined;
    // One read counts every group: when it fails, there's no count to show, only why.
    const failed = AsyncResult.isFailure(result);
    const loading = groups === null || AsyncResult.isInitial(result);
    const byGroup = new Map(read?.value.groups.map((g) => [g.fingerprint, g.counts]) ?? []);
    const counted = listed.map((g) => ({
      g,
      count: byGroup.get(g.fingerprint)?.reduce((n, c) => n + c, 0) ?? 0,
    }));
    const total = counted.reduce((n, r) => n + r.count, 0);
    // The groups with events in the range, in the list's order: the others add nothing to draw.
    const active = counted.filter((r) => r.count > 0);
    const top = active.reduce<(typeof active)[number] | undefined>(
      (best, r) => (best === undefined || r.count > best.count ? r : best),
      undefined,
    );
    const front =
      model.hovered !== null && active.some((r) => r.g.fingerprint === model.hovered)
        ? model.hovered
        : top?.g.fingerprint;
    const color = (fingerprint: string) => (fingerprint === front ? FRONT : BEHIND);
    // The group in front at the bottom of the stack, where its bars stand on the axis.
    const stacked = active.toSorted(
      (a, b) => Number(b.g.fingerprint === front) - Number(a.g.fingerprint === front),
    );
    // Without the counts, every group the list shows: which had events is unknown, but the list
    // loaded, and each still opens its own panel.
    const ranked = failed ? counted : active;

    const chart =
      listed.length === 0 && groups !== null
        ? ChartEmpty(h, { key: 'none', height: HEIGHT, message: 'No errors in this range' })
        : loading
          ? ChartSkeleton(h, HEIGHT)
          : read === undefined
            ? // In the chart's place and at its height, so By error below stays where it was.
              ChartFailed(h, { height: HEIGHT, title: OCCURRENCES_UNREAD, failure: failureOf(result) })
            : TimeChart(
                h,
                {
                  timestamps: read.value.timestamps.map((t) => Date.parse(t)),
                  stepMs: QUERY_RESOLUTION_MS[read.value.res],
                  series: stacked.map(({ g }) => ({
                    key: g.fingerprint,
                    label: g.name,
                    color: color(g.fingerprint),
                    values: byGroup.get(g.fingerprint) ?? [],
                    counts: true,
                  })),
                  kind: 'bar',
                  unit: 'count',
                  log: false,
                  height: HEIGHT,
                  merge: 'sum',
                  ariaLabel: 'Errors over time, by error',
                  markers: AsyncResult.isSuccess(h.queries.deployments)
                    ? markersOf(h.queries.deployments.value)
                    : [],
                  utc: h.reads.prefs?.utc ?? false,
                  window: drawnWindow(time, read.at),
                  now: read.at,
                  zoomable: false,
                },
                { empty: 'No events in this range' },
              );

    if (h.props.failure !== null) {
      // The list beside it says it failed, once, with Retry. With no groups there's nothing to chart
      // or rank, and nothing to say twice: the panel keeps its frame, empty, with no empty state
      // that would read as a range without errors.
      return h.div.class('detail');
    }
    return h.div.class('detail').children(
      h.section
        .class('detail-section')
        .attr('data-stale', stale)
        .children(
          h.h3
            .class('detail-title')
            .children(
              'Occurrences',
              h.span
                .class('detail-title-end')
                .children(
                  loading || failed || listed.length === 0
                    ? ''
                    : `${fmtNum(total)} ${total === 1 ? 'event' : 'events'}`,
                ),
            ),
          chart,
        ),
      (groups === null ? h.props.expected?.rows === 0 : listed.length === 0)
        ? null
        : h.section
            .class('detail-section')
            .attr('data-stale', stale)
            .children(
              h.h3.class('detail-title').children('By error'),
              loading
                ? rankedLoading(
                    h,
                    groups === null
                      ? (h.props.expected ?? { rows: 3, browser: 0 })
                      : { rows: groups.length, browser: groups.filter((g) => g.browser).length },
                  )
                : ranked.length === 0
                  ? h.p
                      .class('t-secondary text-[13px]')
                      .children('None of these errors happened in this range.')
                  : h.ul
                      .class('errors-ranked')
                      .attr('aria-label', 'Errors in this range')
                      .children(
                        ranked.map(({ g, count }) =>
                          h.li.key(g.fingerprint).children(
                            h.button
                              .class('errors-ranked-item')
                              .attrs({
                                type: 'button',
                                'data-active': model.hovered === g.fingerprint ? '' : undefined,
                              })
                              .on('click', ErrorsInRangeMessage.ClickedGroup({ fingerprint: g.fingerprint }))
                              .on(
                                'pointerenter',
                                ErrorsInRangeMessage.HoveredGroup({ fingerprint: g.fingerprint }),
                              )
                              .on('pointerleave', ErrorsInRangeMessage.HoveredGroup({ fingerprint: null }))
                              .on('focus', ErrorsInRangeMessage.HoveredGroup({ fingerprint: g.fingerprint }))
                              .on('blur', ErrorsInRangeMessage.HoveredGroup({ fingerprint: null }))
                              .children(
                                // No chart, no colour to key: the slot stays, so names line up as ever.
                                failed
                                  ? h.span.class('errors-ranked-swatch').attr('aria-hidden', 'true')
                                  : h.span
                                      .class('errors-ranked-swatch')
                                      .attr('aria-hidden', 'true')
                                      .style({ background: color(g.fingerprint) }),
                                // Groups can share a name: the message tells them apart.
                                h.span
                                  .class('grid min-w-0 gap-0.5')
                                  .children(
                                    h.span
                                      .class('error-name')
                                      .children(
                                        h.span.class('mono').children(g.name),
                                        g.browser ? Badge(h, 'Browser') : null,
                                      ),
                                    h.span.class('error-summary').children(g.message),
                                  ),
                                failed
                                  ? null
                                  : h.span
                                      .class('t-secondary tabular whitespace-nowrap')
                                      .children(`${fmtNum(count)} ${count === 1 ? 'event' : 'events'}`),
                              ),
                          ),
                        ),
                      ),
            ),
    );
  },
});

/**
 * The ranked groups while their counts are read: the list's groups (or as many as it showed last
 * time, while it's read), in the elements a loaded one draws, shimmers for their words.
 */
const rankedLoading = <M>(h: Html.H<M>, listed: Listed) =>
  h.div
    .class('errors-ranked')
    .attr('aria-busy', 'true')
    .children(
      Array.from({ length: listed.rows }, (_, i) =>
        h.div
          .key(String(i))
          .class('errors-ranked-item')
          .children(
            Skeleton(h, 'errors-ranked-swatch'),
            h.span
              .class('grid min-w-0 gap-0.5')
              .children(
                h.span
                  .class('error-name')
                  .children(
                    h.span
                      .class('mono')
                      .children(SkeletonText(h, ['TypeError', 'FetchError', 'RangeError'][i % 3]!)),
                    i < listed.browser ? Badge(h, 'Browser').class('invisible') : null,
                  ),
                h.span
                  .class('error-summary')
                  .children(SkeletonText(h, 'Cannot read properties of undefined')),
              ),
            h.span.class('t-secondary tabular whitespace-nowrap').children(SkeletonText(h, '12 events')),
          ),
      ),
    );
