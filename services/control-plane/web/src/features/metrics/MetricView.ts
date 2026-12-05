/**
 * Draws an explorer view (`MetricsView`): its queries' series and its
 * expressions, as lines, stacked areas or bars. The Overview, the Metrics
 * explorer and alert previews all draw through it, so a chart means the same
 * thing everywhere. Series of different units never share an axis: each unit
 * gets its own chart, stacked one under another. A latency or job duration
 * histogram draws as a heatmap.
 */
import { MetricsView, QueryResolution } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { markersOf } from '#domain/markers';
import { type ResolvedLine, unitLabel, viewSubject } from '#domain/series';
import { drawnWindow, plainQuery, resolutionOf, resolveView } from '#domain/view';
import { Heatmap } from '../../charts/Heatmap.ts';
import {
  ChartEmpty,
  ChartFailed,
  ChartLegend,
  ChartSkeleton,
  LEGEND_SLOT_PX,
  type LegendItem,
  sentence,
} from '../../charts/Legend.ts';
import {
  type ChartSeries,
  referenceItem,
  seriesMarks,
  TimeChart,
  type TimeChartArgs,
} from '../../charts/TimeChart.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { GetView } from '../../queries/observe.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { EmptyState } from '../../ui/parts.ts';

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

const MetricViewMessage = UiSchema.TaggedEnum({ ZoomedChart: { from: Schema.Finite, to: Schema.Finite } });
export const MetricViewEvents = UiSchema.TaggedEnum({ Zoomed: { from: Schema.Finite, to: Schema.Finite } });

/**
 * What a view's chart reads (`GetView`'s args): its summary and the explorer's bucket note read the
 * same, so they share its one request and say what the chart on screen draws.
 */
export const viewArgs = (o: {
  readonly app: AppName;
  readonly stage: StageName;
  readonly time: typeof TimeSearchSchema.Type;
  readonly view: MetricsView;
  readonly res?: QueryResolution | undefined;
  readonly refreshMs: number;
}) => ({
  app: o.app,
  stage: o.stage,
  window: windowArgs(o.time, o.refreshMs),
  res: o.res ?? resolutionOf(o.time),
  queries: o.view.queries.map(plainQuery),
});

const seriesOf = (l: ResolvedLine): ChartSeries => ({
  key: l.id,
  label: l.label,
  color: l.color,
  values: l.values,
  ...(l.samples === undefined ? {} : { samples: l.samples }),
  counts: l.additive,
});

/**
 * What a view's read failing says, in the chart's place (and on its summary's "—"): what it reads,
 * named ("Couldn't load the requests"), as `subject` says or its queries do.
 */
export const chartUnread = (view: MetricsView, subject?: string) =>
  `Couldn't load the ${subject ?? viewSubject(view)}`;

export const MetricView = Html.component({
  name: 'MetricView',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    view: MetricsView,
    height: Schema.Finite,
    legend: Schema.Boolean,
    /** What an empty chart says, e.g. "No runs in this range". */
    empty: Schema.String,
    /** Buckets of this size instead of the window's default (an alert rule's window). */
    res: Schema.optional(QueryResolution),
    /** A drag across a plot zooms the page's window. */
    zoomable: Schema.Boolean,
    /** What it reads, for its failure, where its queries don't say ("failed runs"). */
    subject: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: MetricViewMessage,
  events: MetricViewEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    answer: {
      query: GetView,
      args: ({ props, reads }) => viewArgs({ ...props, refreshMs: reads.prefs.refreshMs }),
    },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
  },
}).make({
  init: () => null,
  update: ($, { from, to }) => $.emit(MetricViewEvents.Zoomed({ from, to })),
  view: (h) => {
    const { view, height, legend, empty } = h.props;
    // The legend's line is part of the chart's height, loaded or not, so nothing below it moves (a heatmap has none).
    // Without a legend, a threshold still gets the line: it's named there, not over the data.
    const named = legend || view.threshold !== undefined;
    const slot = named && view.chart !== 'heatmap' ? LEGEND_SLOT_PX : 0;
    const answer = h.queries.answer;
    if (AsyncResult.isInitial(answer)) return ChartSkeleton(h, height + slot);
    if (!AsyncResult.isSuccess(answer)) {
      // A refresh that fails keeps the last answer (the toolbar says the API is failing).
      return ChartFailed(h, {
        height: height + slot,
        title: chartUnread(view, h.props.subject),
        failure: failureOf(answer),
      });
    }
    const { at, now, responses } = answer.value;
    const resolved = resolveView(view, responses, at);
    const markers = AsyncResult.isSuccess(h.queries.deployments)
      ? markersOf(h.queries.deployments.value)
      : [];
    const notes = resolved.notes;
    const errors = resolved.errors.map((e) =>
      h.p.key(e).class('t-small text-[var(--bad)]').attr('role', 'alert').children(e),
    );
    if (view.chart === 'heatmap') {
      const histogram = resolved.histogram?.response.histogram;
      if (histogram === undefined) {
        return EmptyState(h, {
          icon: 'grid-view',
          title: 'Nothing to draw as a heatmap',
          children: ['A heatmap shows a latency or job duration query with the histogram statistic.'],
        });
      }
      return h.div
        .class('grid gap-2 transition-opacity', answer.waiting && 'opacity-60')
        .attr('aria-busy', answer.waiting ? 'true' : undefined)
        .children(
          errors,
          Heatmap(
            h,
            {
              timestamps: resolved.timestamps,
              stepMs: resolved.stepMs,
              histogram,
              height,
              ariaLabel: 'Latency distribution',
              utc: h.reads.prefs.utc,
              markers,
              window: drawnWindow(h.props.time, at),
              moving: h.props.time.to === undefined,
            },
            {
              empty,
              ...(h.props.zoomable
                ? { onZoom: (from: number, to: number) => MetricViewMessage.ZoomedChart({ from, to }) }
                : {}),
            },
          ),
          notes.length > 0 ? h.p.class('t-small t-secondary').children(notes.map(sentence).join(' ')) : null,
        );
    }
    const kind = view.chart;
    if (resolved.lines.length === 0) {
      return h.div
        .class('grid gap-2')
        .attr('aria-busy', answer.waiting ? 'true' : undefined)
        .children(
          errors,
          ChartEmpty(h, { height: height + slot, message: empty }),
          notes.length > 0 ? h.p.class('t-small t-secondary').children(notes.map(sentence).join(' ')) : null,
        );
    }
    // One chart per unit: different units never share an axis.
    const units = [...new Set(resolved.lines.map((l) => l.unit))];
    const each = units.length > 1 ? Math.max(120, Math.round(height / units.length)) : height;
    // The legend names what's drawn, each by its mark (dots for a series drawn only as dots): a
    // series with nothing to draw (a quiet app's p99) is left to the note.
    const items: LegendItem[] = resolved.lines.flatMap((l) => {
      const marks = seriesMarks(seriesOf(l), kind);
      return marks.line
        ? [{ id: l.id, label: l.label, color: l.color }]
        : marks.dots
          ? [{ id: l.id, label: l.label, color: l.color, mark: 'dot' as const }]
          : [];
    });
    const window = drawnWindow(h.props.time, at);
    // The threshold is drawn on the first unit's chart, in its unit.
    const references =
      view.threshold === undefined
        ? []
        : [referenceItem({ value: view.threshold, label: 'Threshold' }, units[0]!)];
    return h.div
      .class('grid gap-3 transition-opacity', answer.waiting && 'opacity-60')
      .attr('aria-busy', answer.waiting ? 'true' : undefined)
      .children(
        errors,
        named
          ? h.div.class('-mb-3').children(
              ChartLegend(
                h,
                legend
                  ? {
                      items: [...items, ...references],
                      line: kind === 'line',
                      of: resolved.lines.length,
                      notes,
                      // A split's one series is still one of its groups (the one job that failed): named.
                      split: view.queries.some((q) => q.groupBy !== undefined),
                    }
                  : // The notes too: the line is drawn anyway, and under the chart they'd be a
                    // line that lands with the answer (an alert rule's dots) and moves what's below.
                    { items: references, line: kind === 'line', notes },
              ),
            )
          : null,
        units.map((unit, i) => {
          const lines = resolved.lines.filter((l) => l.unit === unit);
          const args: TimeChartArgs = {
            timestamps: resolved.timestamps,
            stepMs: resolved.stepMs,
            series: lines.map(seriesOf),
            kind,
            unit,
            log: view.scale === 'log',
            height: each,
            ...(unit === 'percent' ? { minTop: 1 } : {}),
            ...(i === 0 && view.threshold !== undefined
              ? { threshold: { value: view.threshold, label: 'Threshold' } }
              : {}),
            ariaLabel: lines.map((l) => l.label).join(', '),
            markers,
            utc: h.reads.prefs.utc,
            window,
            // When it was read, not where it runs to: a window that ended before then cut its last bucket short.
            now,
            zoomable: h.props.zoomable,
          };
          return h.div
            .key(unit)
            .class('min-w-0')
            .children(
              units.length > 1 ? h.p.class('t-small t-secondary mb-1').children(unitLabel(unit)) : null,
              TimeChart(h, args, {
                empty,
                ...(h.props.zoomable
                  ? { onZoom: ({ from, to }) => MetricViewMessage.ZoomedChart({ from, to }) }
                  : {}),
              }),
            );
        }),
        !named && notes.length > 0
          ? h.p.class('t-small t-secondary').children(notes.map(sentence).join(' '))
          : null,
      );
  },
});
