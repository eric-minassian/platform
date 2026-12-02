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
import { ApiFailure, failureMessage, failureOf } from '#domain/errors';

const FALLBACK = new ApiFailure({ kind: 'invalid', message: "This chart couldn't be read." });
import { markersOf } from '#domain/markers';
import { type ResolvedLine, unitLabel } from '#domain/series';
import { drawnWindow, plainQuery, resolutionOf, resolveView } from '#domain/view';
import { Heatmap } from '../../charts/Heatmap.ts';
import {
  ChartLegend,
  ChartSkeleton,
  LEGEND_SLOT_PX,
  type LegendItem,
  sentence,
} from '../../charts/Legend.ts';
import { type ChartSeries, seriesMarks, TimeChart, type TimeChartArgs } from '../../charts/TimeChart.ts';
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

const seriesOf = (l: ResolvedLine): ChartSeries => ({
  key: l.id,
  label: l.label,
  color: l.color,
  values: l.values,
  ...(l.samples === undefined ? {} : { samples: l.samples }),
  counts: l.additive,
});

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
  }),
  model: Schema.Null,
  message: MetricViewMessage,
  events: MetricViewEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    answer: {
      query: GetView,
      args: ({ props, reads }) => ({
        app: props.app,
        stage: props.stage,
        window: windowArgs(props.time, reads.prefs.refreshMs),
        res: props.res ?? resolutionOf(props.time),
        queries: props.view.queries.map(plainQuery),
      }),
    },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
  },
}).make({
  init: () => null,
  update: ($, { from, to }) => $.emit(MetricViewEvents.Zoomed({ from, to })),
  view: (h) => {
    const { view, height, legend, empty } = h.props;
    // The legend's line is part of the chart's height, loaded or not, so nothing below it moves (a heatmap has none).
    const slot = legend && view.chart !== 'heatmap' ? LEGEND_SLOT_PX : 0;
    const answer = h.queries.answer;
    if (AsyncResult.isInitial(answer)) return ChartSkeleton(h, height + slot);
    if (!AsyncResult.isSuccess(answer)) {
      // A refresh that fails keeps the last answer (the toolbar says the API is failing).
      return h.div
        .class('chart-empty')
        .attr('role', 'alert')
        .style({ height: `${height + slot}px` })
        .children(failureMessage(failureOf(answer) ?? FALLBACK));
    }
    const { at, responses } = answer.value;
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
          h.div
            .class('chart-empty')
            .style({ height: `${height + slot}px` })
            .children(empty),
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
    return h.div
      .class('grid gap-3 transition-opacity', answer.waiting && 'opacity-60')
      .attr('aria-busy', answer.waiting ? 'true' : undefined)
      .children(
        errors,
        legend
          ? h.div
              .class('-mb-3')
              .children(ChartLegend(h, { items, line: kind === 'line', of: resolved.lines.length, notes }))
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
            now: at,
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
        !legend && notes.length > 0
          ? h.p.class('t-small t-secondary').children(notes.map(sentence).join(' '))
          : null,
      );
  },
});
