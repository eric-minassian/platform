import {
  type FacetCount,
  LogFilters,
  type LogStatsResponse,
  QUERY_RESOLUTION_MS,
} from '@ericminassian/platform-core';
/**
 * The Logs page's facets and volume. Facets list each field's commonest values
 * in the range with their counts, as checkboxes that add filters; a field's
 * counts leave out its own filter (`LogStatsResponse`), so ticking "error"
 * keeps "warn" listed. The volume draws the lines over the window by level
 * (drag across it to zoom). Both read one Logs Insights answer.
 */
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtNum, shortId } from '#domain/format';
import { markersOf } from '#domain/markers';
import { drawnWindow, resolutionOf } from '#domain/view';
import { ChartFailed, ChartSkeleton } from '../../charts/Legend.ts';
import { TimeChart, type TimeChartArgs } from '../../charts/TimeChart.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { GetLogStats } from '../../queries/logs.ts';
import { WindowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, Skeleton } from '../../ui/parts.ts';
import { LEVEL_COLORS, LEVELS, levelRank } from './levels.ts';

type FacetKey = 'levels' | 'streams' | 'routes' | 'status' | 'revs';

const FACETS: ReadonlyArray<{ key: FacetKey; stat: keyof LogStatsResponse['facets']; title: string }> = [
  { key: 'levels', stat: 'level', title: 'Level' },
  { key: 'streams', stat: 'stream', title: 'Stream' },
  { key: 'routes', stat: 'route', title: 'Route' },
  { key: 'status', stat: 'status', title: 'Status' },
  { key: 'revs', stat: 'rev', title: 'Deployment' },
];

/** The filters with `value` toggled in one list. */
export function toggleFilter(filters: LogFilters, key: FacetKey, value: string): LogFilters {
  const current: readonly string[] = filters[key] ?? [];
  const next = current.includes(value) ? current.filter((v) => v !== value) : [...current, value];
  const { [key]: _drop, ...rest } = filters;
  return next.length > 0 ? { ...rest, [key]: next } : rest;
}

/** How many values the filters pick, across every facet. */
export const filterCount = (f: LogFilters) =>
  Object.values(f).reduce<number>((n, v) => n + (Array.isArray(v) ? v.length : v ? 1 : 0), 0);

/**
 * A CloudWatch filter pattern (`{ $.status >= 500 }`, `?a ?b`) rather than text. Only the line
 * search reads one: facets, volume and structured filters run on Logs Insights, which can't.
 */
export const isPattern = (q: string | undefined) => /^\s*[{?]/.test(q ?? '');

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

const statsArgs = (props: {
  readonly app: AppName;
  readonly stage: StageName;
  readonly window: WindowArgs;
  readonly time: typeof TimeSearchSchema.Type;
  readonly q?: string | undefined;
  readonly f: LogFilters;
}) =>
  isPattern(props.q)
    ? undefined
    : {
        app: props.app,
        stage: props.stage,
        window: props.window,
        res: resolutionOf(props.time),
        ...(props.q === undefined || props.q === '' ? {} : { q: props.q }),
        ...(filterCount(props.f) > 0 ? { f: props.f } : {}),
      };

const statsProps = {
  app: AppName,
  stage: StageName,
  window: WindowArgs,
  time: TimeSearchSchema,
  q: Schema.optional(Schema.String),
  f: LogFilters,
};

const FacetsMessage = UiSchema.TaggedEnum({
  ToggledValue: { key: Schema.String, value: Schema.String },
  ToggledGroup: { key: Schema.String },
  ClickedClear: {},
  ClickedClearTrace: {},
});

export const FacetsEvents = UiSchema.TaggedEnum({ Changed: { f: LogFilters } });

export const Facets = Html.component({
  name: 'Facets',
  props: Schema.Struct({
    ...statsProps,
    /** The stage's streams (`web`, `worker`, `browser`), listed even when the range has none of their lines. */
    streams: Schema.Array(Schema.String),
  }),
  model: Schema.Struct({
    /** The facets folded to their title. */
    folded: Schema.Array(Schema.String),
  }),
  message: FacetsMessage,
  events: FacetsEvents,
  queries: { stats: { query: GetLogStats, args: ({ props }) => statsArgs(props) } },
}).make({
  init: () => ({ folded: [] }),
  update: ($, message) => {
    switch (message._tag) {
      case 'ToggledValue':
        return $.emit(
          FacetsEvents.Changed({ f: toggleFilter($.props.f, message.key as FacetKey, message.value) }),
        );
      case 'ToggledGroup':
        return $.evolve({
          folded: (folded) =>
            folded.includes(message.key) ? folded.filter((k) => k !== message.key) : [...folded, message.key],
        });
      case 'ClickedClear':
        return $.emit(FacetsEvents.Changed({ f: {} }));
      case 'ClickedClearTrace': {
        const { trace: _drop, ...rest } = $.props.f;
        return $.emit(FacetsEvents.Changed({ f: rest }));
      }
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const { f } = h.props;
    const stats = AsyncResult.isSuccess(h.queries.stats) ? h.queries.stats.value.value : undefined;
    // The values to filter by come with their counts: without them the rail lists what it knows
    // (the levels, the stage's streams, the values picked) unpickable, and the volume over the lines
    // says why, with Retry, once.
    const unread = stats === undefined && AsyncResult.isFailure(h.queries.stats) && !isPattern(h.props.q);
    const stale = AsyncResult.isSuccess(h.queries.stats) && h.queries.stats.waiting;
    const loading = AsyncResult.isInitial(h.queries.stats) && !isPattern(h.props.q);
    const option = (
      key: FacetKey,
      value: string,
      count: number | undefined,
      checked: boolean,
      label: string,
    ) =>
      h.label
        .key(`${key}:${value}`)
        .class('facet-option', unread && 'pointer-events-none opacity-50')
        .attr('title', unread ? undefined : value)
        .children(
          h.input
            .class('check')
            .attrs({
              type: 'checkbox',
              'aria-description': count === undefined ? undefined : `${fmtNum(count)} lines`,
            })
            .checked(checked)
            .on('change', FacetsMessage.ToggledValue({ key, value })),
          key === 'levels'
            ? h.span
                .class('log-swatch')
                .attr('aria-hidden', 'true')
                .style({ background: LEVEL_COLORS[value] ?? 'var(--text-2)' })
            : null,
          h.span.class('facet-label', key !== 'levels' && 'mono').children(label),
          count === undefined
            ? null
            : h.span
                .class('facet-count', stale && 'opacity-60')
                .attr('aria-hidden', 'true')
                .children(fmtNum(count)),
        );
    // A facet's title folds it away, as in a file tree.
    const legend = (key: string, title: string) => {
      const open = !model.folded.includes(key);
      return h.legend.class('facet-legend').children(
        h.button
          .class('facet-toggle')
          .attrs({ type: 'button', 'aria-expanded': open ? 'true' : 'false' })
          .on('click', FacetsMessage.ToggledGroup({ key }))
          .children(Icon(h, 'angle-down', 's'), title),
      );
    };
    return h.div.class('facets').children(
      h.header
        .class('facets-head')
        .children(
          h.h2.class('facets-title').children('Filters'),
          filterCount(f) > 0
            ? Button(h, { variant: 'link', size: 's' })
                .on('click', FacetsMessage.ClickedClear())
                .children('Clear')
            : null,
        ),
      isPattern(h.props.q) ? h.p.class('facets-note').children('No counts for a filter pattern.') : null,
      f.trace === undefined
        ? null
        : h.fieldset
            .class('facet-group')
            .children(
              legend('trace', 'Trace'),
              model.folded.includes('trace')
                ? null
                : h.label
                    .class('facet-option')
                    .attr('title', f.trace)
                    .children(
                      h.input
                        .class('check')
                        .attr('type', 'checkbox')
                        .checked(true)
                        .on('change', FacetsMessage.ClickedClearTrace()),
                      h.span.class('facet-label mono').children(f.trace),
                    ),
            ),
      loading
        ? FACETS.slice(0, 4).map((facet, i) =>
            h.div
              .key(facet.key)
              .class('facet-group')
              .attr('aria-busy', 'true')
              .children(
                h.span.class('facet-legend facet-skeleton-title').children(facet.title),
                Array.from({ length: [4, 3, 5, 3][i] ?? 3 }, (_, row) =>
                  h.div
                    .key(String(row))
                    .class('facet-option')
                    .children(
                      Skeleton(h, 'facet-skeleton-check'),
                      Skeleton(h, `h-3 ${['w-16', 'w-24', 'w-20', 'w-28', 'w-14'][(row + i) % 5]}`),
                      Skeleton(h, 'ml-auto h-3 w-7'),
                    ),
                ),
              ),
          )
        : FACETS.map((facet) => {
            const counts: readonly FacetCount[] = stats?.facets[facet.stat] ?? [];
            const selected: readonly string[] = f[facet.key] ?? [];
            // Picked values stay listed even when this range has none of them, and so do the stage's streams.
            const always =
              facet.key === 'streams'
                ? [...selected, ...h.props.streams]
                : facet.key === 'levels' && unread
                  ? [...selected, ...LEVELS]
                  : selected;
            const values = [
              ...counts,
              ...[...new Set(always)]
                .filter((v) => !counts.some((c) => c.value === v))
                .map((value) => ({ value, count: 0 })),
            ];
            const ordered =
              facet.key === 'levels'
                ? values.toSorted((a, b) => levelRank(a.value) - levelRank(b.value))
                : values;
            // Without counts (a filter pattern search) only picked values are listed.
            if (ordered.length === 0 && (facet.key !== 'levels' || stats === undefined)) return null;
            const open = !model.folded.includes(facet.key);
            return (
              h.fieldset
                .key(facet.key)
                .class('facet-group')
                // Its title still folds it (a fieldset's first legend isn't disabled with it).
                .disabled(unread)
                .children(
                  legend(facet.key, facet.title),
                  !open
                    ? null
                    : ordered.length === 0
                      ? h.p.class('facets-note').children('None in this range')
                      : ordered.map((c) =>
                          option(
                            facet.key,
                            c.value,
                            stats === undefined ? undefined : c.count,
                            selected.includes(c.value),
                            facet.key === 'revs' ? shortId(c.value) : c.value,
                          ),
                        ),
                )
            );
          }),
    );
  },
});

const VOLUME_HEIGHT = 104;

/**
 * The volume's chart of a stats answer read at `now`: like every chart, it ends on now (or a
 * fixed window's end), and the bucket there is hatched, still counting or cut short.
 */
export const volumeArgs = (
  stats: LogStatsResponse,
  options: {
    readonly now: number;
    readonly time: typeof TimeSearchSchema.Type;
    readonly utc: boolean;
    readonly markers: TimeChartArgs['markers'];
  },
): TimeChartArgs => ({
  timestamps: stats.timestamps.map((t) => Date.parse(t)),
  stepMs: QUERY_RESOLUTION_MS[stats.res],
  series: LEVELS.filter((l) => stats.levels[l].some((n) => n > 0)).map((l) => ({
    key: l,
    label: l,
    color: LEVEL_COLORS[l]!,
    values: stats.levels[l],
  })),
  kind: 'bar',
  unit: 'count',
  log: false,
  height: VOLUME_HEIGHT,
  ariaLabel: 'Log lines over time by level',
  markers: options.markers,
  utc: options.utc,
  window: drawnWindow(options.time, options.now),
  now: options.now,
  zoomable: true,
});

const VolumeMessage = UiSchema.TaggedEnum({ ZoomedChart: { from: Schema.Finite, to: Schema.Finite } });
export const VolumeEvents = UiSchema.TaggedEnum({ Zoomed: { from: Schema.Finite, to: Schema.Finite } });

/** Lines over the window by level, above the list. */
export const Volume = Html.component({
  name: 'Volume',
  props: Schema.Struct(statsProps),
  model: Schema.Null,
  message: VolumeMessage,
  events: VolumeEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    stats: { query: GetLogStats, args: ({ props }) => statsArgs(props) },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
  },
}).make({
  init: () => null,
  update: ($, { from, to }) => $.emit(VolumeEvents.Zoomed({ from, to })),
  view: (h) => {
    if (isPattern(h.props.q)) {
      return h.p
        .class('log-volume t-small t-secondary')
        .children('Counts need plain text: a filter pattern only lists the lines it matches.');
    }
    const result = h.queries.stats;
    if (AsyncResult.isInitial(result)) {
      return h.div
        .class('log-volume')
        .attr('aria-busy', 'true')
        .children(
          h.div.class('log-volume-head').children(Skeleton(h, 'h-4 w-24')),
          ChartSkeleton(h, VOLUME_HEIGHT),
        );
    }
    if (!AsyncResult.isSuccess(result)) {
      // In the chart's frame, as tall as it loads: the lines under it stay where they'll be.
      return h.div.class('log-volume').children(
        h.div.class('log-volume-head'),
        ChartFailed(h, {
          height: VOLUME_HEIGHT,
          title: "Couldn't load the counts",
          failure: failureOf(result),
        }),
      );
    }
    const { now, value: stats } = result.value;
    const args = volumeArgs(stats, {
      now,
      time: h.props.time,
      utc: h.reads.prefs.utc,
      markers: AsyncResult.isSuccess(h.queries.deployments) ? markersOf(h.queries.deployments.value) : [],
    });
    return h.div
      .class('log-volume transition-opacity', result.waiting && 'opacity-60')
      .attr('aria-busy', result.waiting ? 'true' : undefined)
      .children(
        h.div.class('log-volume-head').children(
          h.p
            .class('log-volume-total')
            .children(h.strong.class('tabular').children(fmtNum(stats.total)), ' lines'),
          h.ul
            .class('legend')
            .attr('aria-label', 'Levels')
            .children(
              args.series.map((s) =>
                h.li
                  .key(s.key)
                  .class('legend-item')
                  .children(h.span.class('legend-swatch').style({ background: s.color }), s.label),
              ),
            ),
        ),
        TimeChart(h, args, {
          empty: 'No lines in this range',
          onZoom: ({ from, to }) => VolumeMessage.ZoomedChart({ from, to }),
        }),
      );
  },
});
