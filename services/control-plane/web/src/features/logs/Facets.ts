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
import { failureMessage, failureOf } from '#domain/errors';
import { fmtNum, shortId } from '#domain/format';
import { markersOf } from '#domain/markers';
import { drawnWindow, resolutionOf } from '#domain/view';
import { ChartSkeleton } from '../../charts/Legend.ts';
import { TimeChart } from '../../charts/TimeChart.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { GetLogStats } from '../../queries/logs.ts';
import { WindowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Button, Skeleton } from '../../ui/parts.ts';
import { LEVEL_COLORS, LEVELS } from './levels.ts';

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
  model: Schema.Null,
  message: FacetsMessage,
  events: FacetsEvents,
  queries: { stats: { query: GetLogStats, args: ({ props }) => statsArgs(props) } },
}).make({
  init: () => null,
  update: ($, message) => {
    switch (message._tag) {
      case 'ToggledValue':
        return $.emit(
          FacetsEvents.Changed({ f: toggleFilter($.props.f, message.key as FacetKey, message.value) }),
        );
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
  view: (h) => {
    const { f } = h.props;
    const stats = AsyncResult.isSuccess(h.queries.stats) ? h.queries.stats.value : undefined;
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
        .class('facet-option')
        .attr('title', value)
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
                .class('log-dot')
                .attr('aria-hidden', 'true')
                .style({ background: LEVEL_COLORS[value] ?? 'var(--text-2)' })
            : null,
          h.span
            .class(key === 'levels' ? 'min-w-0 flex-1 truncate' : 'mono min-w-0 flex-1 truncate')
            .children(label),
          count === undefined
            ? null
            : h.span
                .class('t-small t-secondary tabular', stale && 'opacity-60')
                .attr('aria-hidden', 'true')
                .children(fmtNum(count)),
        );
    return h.div.class('grid content-start gap-5').children(
      h.header
        .class('flex h-7 items-center justify-between')
        .children(
          h.h2.class('t-heading-xs').children('Filters'),
          filterCount(f) > 0
            ? Button(h, { variant: 'link', size: 's' })
                .on('click', FacetsMessage.ClickedClear())
                .children('Clear')
            : null,
        ),
      isPattern(h.props.q)
        ? h.p.class('t-small t-secondary -mt-3').children('No counts for a filter pattern.')
        : null,
      f.trace === undefined
        ? null
        : h.fieldset
            .class('min-w-0')
            .children(
              h.legend.class('facet-title').children('Trace'),
              h.label
                .class('facet-option')
                .attr('title', f.trace)
                .children(
                  h.input
                    .class('check')
                    .attr('type', 'checkbox')
                    .checked(true)
                    .on('change', FacetsMessage.ClickedClearTrace()),
                  h.span.class('mono min-w-0 flex-1 truncate').children(f.trace),
                ),
            ),
      loading
        ? FACETS.slice(0, 3).map((facet, i) =>
            h.div
              .key(facet.key)
              .class('grid gap-1')
              .attr('aria-busy', 'true')
              .children(
                h.span.class('facet-title').children(facet.title),
                Array.from({ length: [4, 2, 5][i] ?? 3 }, (_, row) =>
                  Skeleton(h, 'h-4 w-full').key(String(row)),
                ),
              ),
          )
        : FACETS.map((facet) => {
            const counts: readonly FacetCount[] = stats?.facets[facet.stat] ?? [];
            const selected: readonly string[] = f[facet.key] ?? [];
            // Picked values stay listed even when this range has none of them, and so do the stage's streams.
            const always = facet.key === 'streams' ? [...selected, ...h.props.streams] : selected;
            const values = [
              ...counts,
              ...[...new Set(always)]
                .filter((v) => !counts.some((c) => c.value === v))
                .map((value) => ({ value, count: 0 })),
            ];
            const ordered =
              facet.key === 'levels'
                ? values.toSorted(
                    (a, b) => LEVELS.indexOf(a.value as never) - LEVELS.indexOf(b.value as never),
                  )
                : values;
            // Without counts (a filter pattern search) only picked values are listed.
            if (ordered.length === 0 && (facet.key !== 'levels' || stats === undefined)) return null;
            return h.fieldset
              .key(facet.key)
              .class('min-w-0')
              .children(
                h.legend.class('facet-title').children(facet.title),
                ordered.length === 0 ? h.p.class('t-small t-secondary').children('None in this range') : null,
                ordered.map((c) =>
                  option(
                    facet.key,
                    c.value,
                    stats === undefined ? undefined : c.count,
                    selected.includes(c.value),
                    facet.key === 'revs' ? shortId(c.value) : c.value,
                  ),
                ),
              );
          }),
    );
  },
});

const VOLUME_HEIGHT = 104;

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
      return h.div.class('log-volume').children(Skeleton(h, 'h-4 w-20'), ChartSkeleton(h, VOLUME_HEIGHT));
    }
    if (!AsyncResult.isSuccess(result)) {
      const failure = failureOf(result);
      return h.p
        .class('log-volume t-secondary')
        .attr('role', 'alert')
        .children(failure === undefined ? "The counts couldn't be read." : failureMessage(failure));
    }
    const stats = result.value;
    const series = LEVELS.filter((l) => stats.levels[l].some((n) => n > 0)).map((l) => ({
      key: l,
      label: l,
      color: LEVEL_COLORS[l]!,
      values: stats.levels[l],
    }));
    const timestamps = stats.timestamps.map((t) => Date.parse(t));
    const now = timestamps.length === 0 ? 0 : (timestamps.at(-1) ?? 0) + QUERY_RESOLUTION_MS[stats.res];
    return h.div
      .class('log-volume transition-opacity', result.waiting && 'opacity-60')
      .attr('aria-busy', result.waiting ? 'true' : undefined)
      .children(
        h.div.class('flex h-5 flex-wrap items-center gap-x-4 gap-y-1').children(
          h.p
            .class('t-secondary')
            .children(
              h.span.class('font-semibold text-[var(--heading)] tabular').children(fmtNum(stats.total)),
              ' lines',
            ),
          h.ul
            .class('legend ml-auto')
            .attr('aria-label', 'Levels')
            .children(
              series.map((s) =>
                h.li
                  .key(s.key)
                  .class('legend-item')
                  .children(h.span.class('legend-swatch').style({ background: s.color }), s.label),
              ),
            ),
        ),
        TimeChart(
          h,
          {
            timestamps,
            stepMs: QUERY_RESOLUTION_MS[stats.res],
            series,
            kind: 'bar',
            unit: 'count',
            log: false,
            height: VOLUME_HEIGHT,
            ariaLabel: 'Log lines over time by level',
            markers: AsyncResult.isSuccess(h.queries.deployments)
              ? markersOf(h.queries.deployments.value)
              : [],
            utc: h.reads.prefs.utc,
            window: drawnWindow(h.props.time, now),
            now,
            zoomable: true,
          },
          {
            empty: 'No lines in this range',
            onZoom: ({ from, to }) => VolumeMessage.ZoomedChart({ from, to }),
          },
        ),
      );
  },
});
