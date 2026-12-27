/**
 * What a chart can draw, one row each, the one it draws picked: what the platform measures for a
 * stage like this one, what its pages report, and the metrics its code records, by name.
 */
import {
  type ChartKind,
  METRIC_STATS,
  type NamedSeriesQuery,
  type ResolvedManifest,
  type SeriesGroupBy,
  type SeriesMetric,
} from '@ericminassian/platform-core';
import { Effect, Schema, Stream } from 'effect';
import { Component, Mount } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { stageMemory } from '../../queries/remembered.ts';
import { Icon, type IconName } from '../../ui/Icon.ts';
import { Skeleton, SkeletonText } from '../../ui/parts.ts';
import { Named } from './Named.ts';

/** How a metric is drawn when it's first picked: split the way it's usually read, as it's usually drawn. */
const START: Record<SeriesMetric, { readonly groupBy?: SeriesGroupBy; readonly chart: ChartKind }> = {
  requests: { groupBy: 'status', chart: 'bar' },
  page_views: { chart: 'bar' },
  edge_requests: { groupBy: 'status', chart: 'bar' },
  latency: { groupBy: 'route', chart: 'line' },
  cold_starts: { chart: 'bar' },
  jobs: { groupBy: 'outcome', chart: 'bar' },
  job_duration: { groupBy: 'job', chart: 'line' },
  custom: { chart: 'line' },
  rate_limit: { groupBy: 'outcome', chart: 'bar' },
  realtime: { chart: 'bar' },
  visitors: { chart: 'bar' },
  sessions: { chart: 'bar' },
  browser_views: { chart: 'bar' },
  browser_errors: { chart: 'bar' },
  failed_calls: { chart: 'bar' },
  vitals: { chart: 'line' },
  events: { groupBy: 'name', chart: 'bar' },
};

export const chartFor = (metric: SeriesMetric): ChartKind => START[metric].chart;

/** A metric's first statistic, over everything it measures: what switching to it starts from. */
export function resetFor(q: NamedSeriesQuery, metric: SeriesMetric): NamedSeriesQuery {
  return {
    id: q.id,
    metric,
    stat: METRIC_STATS[metric][0]!,
    ...(metric === 'realtime' ? { filter: { measure: 'events' } } : {}),
    ...(metric === 'vitals' ? { filter: { vital: 'lcp' as const } } : {}),
    ...(q.hidden ? { hidden: q.hidden } : {}),
  };
}

interface Series {
  readonly key: string;
  readonly label: string;
  readonly icon: IconName;
  /** The label is an identifier. */
  readonly mono?: boolean | undefined;
  readonly metric: SeriesMetric;
  /** The one custom metric or rate limit it is. */
  readonly name?: string | undefined;
}

export interface SeriesGroup {
  readonly label: string;
  readonly series: ReadonlyArray<Series>;
}

const SERVER: ReadonlyArray<Series> = [
  { key: 'requests', label: 'Requests', icon: 'globe', metric: 'requests' },
  { key: 'latency', label: 'Latency', icon: 'timer', metric: 'latency' },
  { key: 'cold_starts', label: 'Cold starts', icon: 'zap', metric: 'cold_starts' },
];
const EDGE: ReadonlyArray<Series> = [
  { key: 'edge_requests', label: 'Requests at the edge', icon: 'cloud', metric: 'edge_requests' },
  { key: 'page_views', label: 'Pages served', icon: 'file', metric: 'page_views' },
];
const WORKER: ReadonlyArray<Series> = [
  { key: 'jobs', label: 'Job runs', icon: 'list-checks', metric: 'jobs' },
  { key: 'job_duration', label: 'Job duration', icon: 'clock', metric: 'job_duration' },
];
const BROWSER: ReadonlyArray<Series> = [
  { key: 'visitors', label: 'Visitors', icon: 'users', metric: 'visitors' },
  { key: 'sessions', label: 'Sessions', icon: 'app-window', metric: 'sessions' },
  { key: 'browser_views', label: 'Page views', icon: 'eye', metric: 'browser_views' },
  { key: 'browser_errors', label: 'Browser errors', icon: 'bug', metric: 'browser_errors' },
  { key: 'failed_calls', label: 'Failed calls', icon: 'circle-x', metric: 'failed_calls' },
  { key: 'vitals', label: 'Web vitals', icon: 'gauge', metric: 'vitals' },
  { key: 'events', label: 'Events', icon: 'mouse-pointer-click', metric: 'events' },
];

/** The row a query is on: one custom metric or one limit has a row of its own. */
const Names = Schema.Struct({ custom: Schema.Array(Schema.String), limits: Schema.Array(Schema.String) });

/** The metrics and limits a stage had recorded last, so their rows are in the list before they're read. */
const namesMemory = stageMemory('series-names', Names);
export const namesBefore = (stage: string): typeof Names.Type | null => namesMemory.read(stage);
export const RemembersNames = Mount.make(
  'RemembersSeriesNames',
  { args: { stage: Schema.String, names: Schema.optional(Names) } },
  (_field: Element, _, changes) =>
    changes.pipe(
      Stream.changesWith(
        (a, b) => a.stage === b.stage && JSON.stringify(a.names) === JSON.stringify(b.names),
      ),
      Stream.runForEach(({ stage, names }) =>
        names === undefined ? Effect.void : namesMemory.write(stage, names),
      ),
      Effect.as(Component.noop),
    ),
);

export const seriesKey = (q: NamedSeriesQuery): string =>
  (q.metric === 'custom' || q.metric === 'rate_limit') && q.filter?.names?.[0] !== undefined
    ? `${q.metric}:${q.filter.names[0]}`
    : q.metric;

/**
 * The rows for a stage that runs `manifest` (every one of them while that isn't known), with the
 * custom metrics and rate limits it has recorded. What `query` draws is there whatever the stage
 * runs, so a chart from another day still says what it is.
 */
export function seriesOf(
  manifest: ResolvedManifest | undefined,
  names: { readonly custom: ReadonlyArray<string>; readonly limits: ReadonlyArray<string> },
  query: NamedSeriesQuery,
): ReadonlyArray<SeriesGroup> {
  const has = (declared: unknown) => manifest === undefined || Boolean(declared);
  const picked = query.filter?.names?.[0];
  const withPicked = (listed: ReadonlyArray<string>, metric: SeriesMetric) =>
    query.metric === metric && picked !== undefined && !listed.includes(picked)
      ? [...listed, picked]
      : listed;
  const limits = withPicked(names.limits, 'rate_limit');
  const custom = withPicked(names.custom, 'custom');
  const all = [...SERVER, ...EDGE, ...WORKER, ...BROWSER];
  const own = all.find((s) => s.metric === query.metric);
  const platform: ReadonlyArray<Series> = [
    ...(has(manifest?.web?.server) ? SERVER : []),
    ...(has(manifest?.web) ? EDGE : []),
    ...(has(manifest?.worker) ? WORKER : []),
    ...(limits.length > 1 || seriesKey(query) === 'rate_limit'
      ? [{ key: 'rate_limit', label: 'Rate limits', icon: 'shield', metric: 'rate_limit' } as const]
      : []),
    ...limits.map((name) => ({
      key: `rate_limit:${name}`,
      label: `Rate limit ${name}`,
      icon: 'shield' as const,
      metric: 'rate_limit' as const,
      name,
    })),
    ...(has(manifest?.realtime) || query.metric === 'realtime'
      ? [{ key: 'realtime', label: 'Realtime', icon: 'radio', metric: 'realtime' } as const]
      : []),
  ];
  const browser = has(manifest?.analytics) ? BROWSER : [];
  const listed = [...platform, ...browser].some((s) => s.metric === query.metric);
  const groups: ReadonlyArray<SeriesGroup> = [
    { label: 'Platform', series: own === undefined || listed ? platform : [...platform, own] },
    { label: 'In the browser', series: browser },
    {
      label: 'Custom metrics',
      series: [
        ...(query.metric === 'custom' && picked === undefined
          ? [{ key: 'custom', label: 'Every custom metric', icon: 'hash', metric: 'custom' } as const]
          : []),
        ...custom.map((name) => ({
          key: `custom:${name}`,
          label: name,
          mono: true,
          icon: 'hash' as const,
          metric: 'custom' as const,
          name,
        })),
      ],
    },
  ];
  return groups.filter((g) => g.series.length > 0);
}

/** The query a row starts: its metric as it's usually read, for a chart of one query. */
export const startOf = (q: NamedSeriesQuery, series: Series, alone: boolean): NamedSeriesQuery => {
  const reset = resetFor(q, series.metric);
  const { groupBy } = START[series.metric];
  return {
    ...reset,
    ...(series.name === undefined ? {} : { filter: { ...reset.filter, names: [series.name] } }),
    ...(alone && groupBy !== undefined ? { groupBy } : {}),
  };
};

/** The list opens with the picked row in view. */
const ShowPicked = Mount.make('ShowPickedSeries', { args: {} }, (list: HTMLElement) =>
  Effect.sync(() => {
    const row = list.querySelector<HTMLElement>('[data-picked]');
    if (row === null || row.offsetTop + row.offsetHeight <= list.clientHeight) return;
    list.scrollTop = row.offsetTop - (list.clientHeight - row.offsetHeight) / 2;
  }).pipe(Effect.as(Component.noop)),
);

export const SeriesList = <M>(
  h: Html.H<M>,
  options: {
    readonly groups: ReadonlyArray<SeriesGroup>;
    readonly picked: string;
    /** The radios' shared name. */
    readonly name: string;
    /** What it picks for: "Series of a". */
    readonly label: string;
    /** The names it lists are still being read. */
    readonly reading: boolean;
    readonly onPick: (series: Series) => M;
  },
) => {
  const heading = (text: string) => h.p.key(`group:${text}`).class('series-group').children(text);
  return h.div
    .class('series-list')
    .attrs({ role: 'radiogroup', 'aria-label': options.label })
    .onMount(ShowPicked({}))
    .children(
      options.groups.flatMap((group) => [
        heading(group.label),
        ...group.series.map((series) => {
          const picked = series.key === options.picked;
          return h.label
            .key(series.key)
            .class('series-row')
            .attr('data-picked', picked ? '' : undefined)
            .children(
              h.input
                .class('check')
                .attrs({ type: 'radio', name: options.name })
                .checked(picked)
                .on('change', () => options.onPick(series)),
              Icon(h, series.icon),
              h.span
                .class(series.mono ? 'mono truncate' : 'truncate')
                .children(
                  series.mono || series.name === undefined
                    ? series.label
                    : Named(h, series.label, [series.name]),
                ),
            );
        }),
      ]),
      options.reading
        ? h.div
            .key('reading')
            .class('series-row')
            .attr('aria-hidden', 'true')
            .children(Skeleton(h, 'h-2.5 w-32'))
        : null,
    );
};

/** The list while what the stage runs is read: more rows than it shows before it scrolls. */
export const SeriesHeld = <M>(h: Html.H<M>) => [
  h.p.key('group').class('series-group').children(SkeletonText(h, 'Platform')),
  ...[28, 20, 24, 32, 22, 26, 20, 30, 24, 28].map((width, i) =>
    h.div
      .key(String(i))
      .class('series-row')
      .attr('aria-hidden', 'true')
      .children(
        Skeleton(h, 'size-3.5 rounded-full'),
        Skeleton(h, 'h-2.5').style({ width: `${width * 4}px` }),
      ),
  ),
];
