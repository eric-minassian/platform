/**
 * Draws a chart (`MetricsView`): its queries' series and its
 * expressions, as lines, stacked areas or bars. The Overview, the Metrics
 * board and its editor all draw through it, so a chart means the same
 * thing everywhere. Series of different units never share an axis: each unit
 * gets its own chart, stacked one under another. A latency or job duration
 * histogram draws as a heatmap.
 */
import { MetricsView, QUERY_RESOLUTION_MS, QueryResolution } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { windowShort } from '#domain/alerts';
import { type ApiFailure, failureOf } from '#domain/errors';
import { markersOf } from '#domain/markers';
import { type ResolvedLine, unitLabel, viewSubject } from '#domain/series';
import { TimeSearch } from '#domain/time';
import { drawnWindow, plainQuery, resolutionOf, resolveView, responsesTo } from '#domain/view';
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
  referenceItems,
  seriesMarks,
  TimeChart,
  type TimeChartArgs,
} from '../../charts/TimeChart.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { GetView, type ViewRead } from '../../queries/observe.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { awaited, heldHeights, HoldsHeights } from '../../ui/held.ts';
import { EmptyState } from '../../ui/parts.ts';

const MetricViewMessage = UiSchema.TaggedEnum({ ZoomedChart: { from: Schema.Finite, to: Schema.Finite } });
export const MetricViewEvents = UiSchema.TaggedEnum({ Zoomed: { from: Schema.Finite, to: Schema.Finite } });

/**
 * What a view's chart reads (`GetView`'s args): its summary and its card's figure read the
 * same, so they share its one request and say what the chart on screen draws.
 */
export const viewArgs = (o: {
  readonly app: AppName;
  readonly stage: StageName;
  readonly time: TimeSearch;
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
  `Couldn’t load the ${subject ?? viewSubject(view)}`;

/**
 * A rule's threshold as a chart of `stepMs` buckets draws it; undefined where its count is over another time.
 */
export const ruleReference = (
  label: string,
  value: number,
  window: QueryResolution | undefined,
  stepMs: number,
) =>
  window === undefined
    ? { value, label }
    : QUERY_RESOLUTION_MS[window] === stepMs
      ? { value, label, per: `in ${windowShort(stepMs / 60_000)}` }
      : undefined;

/**
 * What of a view's read there is to draw. One that asks for something else now is still `reading`:
 * what's held was the answer to other queries, and would be drawn under these ones' names.
 */
export const readOf = (view: MetricsView, answer: AsyncResult.AsyncResult<ViewRead, ApiFailure>) => {
  if (!AsyncResult.isSuccess(answer)) return { responses: [], reading: AsyncResult.isInitial(answer) };
  const responses = responsesTo(view, answer.value);
  return { responses, reading: responses.every((response) => response === undefined) };
};

export const MetricView = Html.component({
  name: 'MetricView',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearch,
    view: MetricsView,
    height: Schema.Finite,
    legend: Schema.Boolean,
    /** Whose it is, where its legend can take a second line: it's read at the height it last had. */
    held: Schema.optional(Schema.String),
    /** What an empty chart says, e.g. "No runs in this range". */
    empty: Schema.String,
    /** Buckets of this size instead of the window's default (an alert rule's window). */
    res: Schema.optional(QueryResolution),
    /** A drag across a plot zooms the page's window. */
    zoomable: Schema.Boolean,
    /** What it reads, for its failure, where its queries don't say ("failed runs"). */
    subject: Schema.optional(Schema.String),
    /** The rule that watches it: where it fires, named on its line, and the stretch it's firing over. */
    rule: Schema.optional(
      Schema.Struct({
        label: Schema.String,
        /**
         * For a rule on a count, what it's counted over: a chart in other buckets doesn't draw the threshold.
         */
        window: Schema.optional(QueryResolution),
        /** The lines it watches in a split chart, which go first. */
        lines: Schema.optional(Schema.Array(Schema.String)),
        /** Null for a rule on a share of what's drawn, which has no place on its axis. */
        threshold: Schema.NullOr(Schema.Finite),
        firingSince: Schema.NullOr(Schema.Finite),
      }),
    ),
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
    const { rule } = h.props;
    const slot = legend && view.chart !== 'heatmap' ? LEGEND_SLOT_PX : 0;
    const answer = h.queries.answer;
    const held = h.props.held === undefined ? undefined : `metric-view:${h.props.held}`;
    const { responses, reading } = readOf(view, answer);
    if (reading)
      return ChartSkeleton(h, (held === undefined ? null : heldHeights(held))?.[0] ?? height + slot);
    if (!AsyncResult.isSuccess(answer)) {
      // A refresh that fails keeps the last answer (the toolbar says the API is failing).
      return ChartFailed(h, {
        height: height + slot,
        title: chartUnread(view, h.props.subject),
        failure: failureOf(answer),
      });
    }
    const { at, now } = answer.value;
    const { lines: unordered, ...resolution } = resolveView(view, responses, at);
    const watched = new Set(rule?.lines);
    const resolved = {
      ...resolution,
      lines: [
        ...unordered.filter((line) => watched.has(line.id)),
        ...unordered.filter((line) => !watched.has(line.id)),
      ],
    };
    const reference =
      rule === undefined
        ? view.threshold === undefined
          ? undefined
          : { value: view.threshold, label: 'Threshold' }
        : rule.threshold === null
          ? undefined
          : ruleReference(rule.label, rule.threshold, rule.window, resolved.stepMs);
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
          icon: 'layout-grid',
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
    const window = drawnWindow(h.props.time, at);
    const chartsAt = (tall: number) =>
      units.map((unit, i): TimeChartArgs => {
        const lines = resolved.lines.filter((l) => l.unit === unit);
        return {
          timestamps: resolved.timestamps,
          stepMs: resolved.stepMs,
          series: lines.map(seriesOf),
          kind,
          unit,
          log: view.scale === 'log',
          height: units.length > 1 ? Math.max(120, Math.round(tall / units.length)) : tall,
          ...(unit === 'percent' ? { minTop: 1 } : {}),
          // The threshold is drawn on the first unit's chart, in its unit.
          ...(i === 0 && reference !== undefined ? { threshold: reference } : {}),
          ...(rule !== undefined && rule.firingSince !== null
            ? { spans: [{ from: rule.firingSince, to: null }] }
            : {}),
          ariaLabel: lines.map((l) => l.label).join(', '),
          markers,
          marking: awaited(h.queries.deployments),
          utc: h.reads.prefs.utc,
          window,
          // When it was read, not where it runs to: a window that ended before then cut its last bucket
          // short.
          now,
          zoomable: h.props.zoomable,
        };
      });
    // Without a legend, notes and a threshold its line has no room to name still get the legend's
    // line, out of the plot's height: under the chart they'd land with the answer and move what's below.
    const plain = chartsAt(height);
    const lined = legend || notes.length > 0 || referenceItems(plain[0]!).length > 0;
    const charts = lined && !legend ? chartsAt(height - LEGEND_SLOT_PX) : plain;
    const references = referenceItems(charts[0]!);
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
    const drawn = h.div
      .class('grid grid-cols-1 gap-3 transition-opacity', answer.waiting && 'opacity-60')
      .attr('aria-busy', answer.waiting ? 'true' : undefined);
    return (held === undefined ? drawn : drawn.onMount(HoldsHeights({ key: held }))).children(
      errors,
      lined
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
                : { items: references, line: kind === 'line', notes },
            ),
          )
        : null,
      charts.map((args) =>
        h.div
          .key(args.unit)
          .class('min-w-0')
          .children(
            units.length > 1 ? h.p.class('t-small t-secondary mb-1').children(unitLabel(args.unit)) : null,
            TimeChart(h, args, {
              empty,
              ...(h.props.zoomable
                ? { onZoom: ({ from, to }) => MetricViewMessage.ZoomedChart({ from, to }) }
                : {}),
            }),
          ),
      ),
    );
  },
});
