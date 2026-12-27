/**
 * How much of what's listed the window has: the rows in each stretch of it, those that failed in
 * red, over the list they count. A drag across it zooms the page's window.
 */
import './rows.css';
import {
  type AlertRule,
  type LogFilters,
  type LogStatsResponse,
  QUERY_RESOLUTION_MS,
  type TraceFilters,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtNum, momentFormat } from '#domain/format';
import { isPattern, type LogsFilters } from '#domain/logs';
import { markersOf } from '#domain/markers';
import { TimeSearch } from '#domain/time';
import { drawnWindow, resolutionOf, widened, widenedWords } from '#domain/view';
import { ChartFailed, ChartSkeleton } from '../../charts/Legend.ts';
import { TimeChart, type TimeChartArgs } from '../../charts/TimeChart.ts';
import { ListAlertRules } from '../../queries/alerts.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { GetLogStats, hasFilters } from '../../queries/logs.ts';
import { GetRequestVolume, hasTraceFilters, type RequestVolume, rollupsCount } from '../../queries/traces.ts';
import { windowArgs } from '../../queries/window.ts';
import { LogsFilters as LogsFiltersSchema } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { SkeletonText } from '../../ui/parts.ts';

const HEIGHT = 120;

/** What a list of Logs reads: its stage, its window, and what narrows it (`f` in its own terms). */
export const searchProps = {
  app: AppName,
  stage: StageName,
  time: TimeSearch,
  q: Schema.optional(Schema.String),
  f: LogsFiltersSchema,
};
interface SearchArgs {
  readonly props: {
    readonly app: AppName;
    readonly stage: StageName;
    readonly time: TimeSearch;
    readonly q?: string | undefined;
    readonly f: LogsFilters;
  };
  readonly reads: { readonly prefs: { readonly refreshMs: number } };
}

/** The lines' counts, by level and by each filter's values; none for a filter pattern, which only lists. */
export const statsArgs = ({ props, reads }: SearchArgs) => {
  const f: LogFilters = props.f;
  return isPattern(props.q)
    ? undefined
    : {
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
        res: resolutionOf(props.time),
        ...(props.q === undefined || props.q === '' ? {} : { q: props.q }),
        ...(hasFilters(f) ? { f } : {}),
      };
};

/** The requests' counts, failed and not. */
export const volumeArgs = ({ props, reads }: SearchArgs) => {
  const f: TraceFilters = props.f;
  return isPattern(props.q)
    ? undefined
    : {
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
        res: resolutionOf(props.time),
        ...(props.q === undefined || props.q === '' ? {} : { q: props.q }),
        ...(hasTraceFilters(f) ? { f } : {}),
      };
};

/** Rows counted: per bucket, what failed and the rest. */
export type Counted = Pick<RequestVolume, 'at' | 'now' | 'res' | 'timestamps' | 'failed' | 'rest' | 'since'>;

/** A stage's lines as counts: its errors, and every other level together. */
export const countedLines = (read: { readonly now: number; readonly value: LogStatsResponse }): Counted => {
  const { levels, res, timestamps } = read.value;
  return {
    at: read.now,
    now: read.now,
    res,
    timestamps: timestamps.map((t) => Date.parse(t)),
    failed: levels.error,
    rest: timestamps.map((_, i) =>
      [levels.warn, levels.info, levels.debug, levels.system].reduce((n, level) => n + (level[i] ?? 0), 0),
    ),
    since: null,
  };
};

const sum = (values: ReadonlyArray<number>) => values.reduce((a, b) => a + b, 0);
export const totalOf = (counted: Counted): number => sum(counted.failed) + sum(counted.rest);

/**
 * Whether a rule that's firing watches what the list is narrowed to: its jobs, or its routes. A list
 * of everything has none marked: the rule's alert is among a dozen other things there.
 */
export const watches = (rule: AlertRule, f: LogsFilters): boolean => {
  if (rule.state !== 'alarm' || rule.stateSince === undefined) return false;
  const { metric, filter } = rule.query;
  const meets = (of: ReadonlyArray<string> | undefined, picked: ReadonlyArray<string> | undefined) =>
    !of?.length || !picked?.length || of.some((x) => picked.includes(x));
  if (metric === 'jobs' || metric === 'job_duration')
    return (f.kind === 'job' || Boolean(f.jobs?.length)) && meets(filter?.jobs, f.jobs);
  if (metric === 'requests' || metric === 'latency')
    return (f.kind === 'req' || Boolean(f.routes?.length)) && meets(filter?.routes, f.routes);
  return false;
};

/**
 * The counts as a chart. Like every chart it ends on now (or a fixed window's end), and the bucket
 * there is hatched, still counting or cut short.
 */
export const histogramArgs = (
  counted: Counted,
  options: {
    readonly noun: string;
    readonly window: TimeChartArgs['window'];
    readonly utc: boolean;
    readonly markers: TimeChartArgs['markers'];
    readonly firingSince?: number | undefined;
  },
): TimeChartArgs => ({
  timestamps: counted.timestamps,
  stepMs: QUERY_RESOLUTION_MS[counted.res],
  series: [
    ...(sum(counted.rest) === 0
      ? []
      : [{ key: 'rest', label: options.noun, color: 'var(--s2xx)', values: counted.rest }]),
    ...(sum(counted.failed) === 0
      ? []
      : [{ key: 'failed', label: 'Errors', color: 'var(--s5xx)', values: counted.failed }]),
  ],
  kind: 'bar',
  whole: 'rest',
  unit: 'count',
  log: false,
  height: HEIGHT,
  ariaLabel: `${options.noun} over time, errors apart`,
  markers: options.markers,
  ...(options.firingSince === undefined ? {} : { spans: [{ from: options.firingSince, to: null }] }),
  utc: options.utc,
  window: options.window,
  now: counted.now,
  zoomable: true,
});

const HistogramMessage = UiSchema.TaggedEnum({
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});
export const HistogramEvents = UiSchema.TaggedEnum({
  Zoomed: { from: Schema.Finite, to: Schema.Finite },
});

export const Histogram = Html.component({
  name: 'LogsHistogram',
  props: Schema.Struct({ rows: Schema.Literals(['requests', 'lines']), ...searchProps }),
  model: Schema.Null,
  message: HistogramMessage,
  events: HistogramEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    stats: {
      query: GetLogStats,
      args: ({ props, reads }) => (props.rows === 'lines' ? statsArgs({ props, reads }) : undefined),
    },
    volume: {
      query: GetRequestVolume,
      args: ({ props, reads }) => (props.rows === 'requests' ? volumeArgs({ props, reads }) : undefined),
    },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
    rules: {
      query: ListAlertRules,
      args: ({ props }) =>
        props.rows === 'requests' && hasTraceFilters(props.f)
          ? { app: props.app, stage: props.stage }
          : undefined,
    },
  },
}).make({
  init: () => null,
  update: ($, { from, to }) => $.emit(HistogramEvents.Zoomed({ from, to })),
  view: (h) => {
    const { rows, q, f, time } = h.props;
    const { utc } = h.reads.prefs;
    const noun = rows === 'requests' ? 'Rows' : 'Lines';
    const frame = <H extends View.Children<HistogramMessage>, R>(
      head: H,
      chart: View.Content<HistogramMessage, R>,
      words?: string,
    ) =>
      h.section
        .class('logs-hist')
        .attr('aria-label', `${noun} over time`)
        .children(
          h.div.class('logs-hist-head').children(head),
          chart,
          words === undefined ? null : h.p.class('logs-hist-words').children(words),
        );
    if (isPattern(q))
      return h.p
        .class('logs-hist logs-hist-none')
        .children('Counts need plain text: a filter pattern only lists the lines it matches.');
    const result = rows === 'requests' ? h.queries.volume : h.queries.stats;
    if (result._tag === 'Initial')
      return frame(
        [
          h.span.class('logs-hist-n').children(SkeletonText(h, `00.0K ${noun.toLowerCase()}`)),
          h.span.class('logs-hist-n').children(SkeletonText(h, '000 errors')),
        ],
        ChartSkeleton(h, HEIGHT),
      ).attr('aria-busy', 'true');
    const counted =
      rows === 'requests'
        ? AsyncResult.isSuccess(h.queries.volume)
          ? h.queries.volume.value
          : undefined
        : AsyncResult.isSuccess(h.queries.stats)
          ? countedLines(h.queries.stats.value)
          : undefined;
    // In the chart's frame, as tall as it loads: the rows under it stay where they'll be.
    if (counted === undefined)
      return frame(
        [],
        ChartFailed(h, { height: HEIGHT, title: 'Couldn’t load the counts', failure: failureOf(result) }),
      );
    const failed = sum(counted.failed);
    const total = totalOf(counted);
    const onlyErrors = f.outcome === 'error' || (f.levels?.length === 1 && f.levels[0] === 'error');
    const firing = AsyncResult.isSuccess(h.queries.rules)
      ? h.queries.rules.value.find((rule) => watches(rule, f))
      : undefined;
    const window = drawnWindow(time, counted.at);
    // The rows themselves are kept to the millisecond; what's counted from the rollups isn't.
    const rolled = rows === 'requests' && rollupsCount(q, f);
    const words = rolled ? widenedWords(window, counted.now, utc) : undefined;
    const args = histogramArgs(counted, {
      noun,
      window: (rolled ? widened(window, counted.now) : undefined) ?? window,
      utc,
      markers: AsyncResult.isSuccess(h.queries.deployments) ? markersOf(h.queries.deployments.value) : [],
      firingSince: firing?.stateSince === undefined ? undefined : Date.parse(firing.stateSince),
    });
    const key = (color: string, label: string) =>
      h.li
        .key(label)
        .class('legend-item')
        .children(h.span.class('legend-swatch').style({ background: color }), label);
    return frame(
      [
        h.span
          .class('logs-hist-n')
          .children(
            h.strong.class('tabular').children(`${fmtNum(total)}${counted.since === null ? '' : '+'}`),
            ` ${total === 1 ? noun.toLowerCase().slice(0, -1) : noun.toLowerCase()}`,
          ),
        failed === 0 || onlyErrors
          ? null
          : h.span
              .class('logs-hist-n')
              .children(
                h.span.class('dot').attr('data-tone', 'bad'),
                h.strong.class('tabular').children(fmtNum(failed)),
                ` ${failed === 1 ? 'error' : 'errors'}`,
              ),
        counted.since === null
          ? null
          : h.span
              .class('logs-hist-since')
              .children(`counted back to ${momentFormat(utc)(counted.since)}${utc ? ' UTC' : ''}`),
        h.ul
          .class('legend logs-hist-legend')
          .attr('aria-label', 'Legend')
          .children(
            firing === undefined
              ? null
              : h.li
                  .key('firing')
                  .class('legend-item')
                  .children(
                    h.span
                      .class('legend-swatch')
                      .attr('data-mark', 'band')
                      .style({ background: 'color-mix(in srgb, var(--s5xx) 16%, transparent)' }),
                    `${firing.name} firing`,
                  ),
            args.series.some((s) => s.key === 'rest') || total === 0 ? key('var(--s2xx)', noun) : null,
            failed === 0 ? null : key('var(--s5xx)', 'Errors'),
          ),
      ],
      TimeChart(h, args, {
        // The list under it says there are none, or that none match.
        empty: '',
        onZoom: ({ from, to }) => HistogramMessage.ZoomedChart({ from, to }),
      }),
      words,
    )
      .attr('aria-busy', result.waiting ? 'true' : undefined)
      .attr('data-waiting', result.waiting ? '' : undefined);
  },
});

type HistogramMessage = typeof HistogramMessage.Type;
