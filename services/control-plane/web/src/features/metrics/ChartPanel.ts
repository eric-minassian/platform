/**
 * A chart in a panel, with what you can do with it: open it in the Metrics
 * explorer, or start an alert rule from it. Every chart has the same menu; one
 * an alert can't watch says so in it.
 */
import { checkSeriesQuery, MetricsView, type NamedSeriesQuery } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { hasLegend } from '#domain/board';
import { TimeSearch } from '#domain/time';
import { plainQuery } from '#domain/view';
import { LEGEND_SLOT_PX } from '../../charts/Legend.ts';
import { rulesHref, metricsHref } from '../../links.ts';
import { MenuButton, type MenuEntry } from '../../ui/MenuButton.ts';
import { Panel } from '../../ui/parts.ts';
import { MetricView } from './MetricView.ts';

/** Why an alert rule can't watch a chart's query, as a sentence for the menu; undefined when it can. */
export function noAlert(q: NamedSeriesQuery | undefined): string | undefined {
  if (!q) return 'There is no series to watch.';
  if (q.stage) return `An alert rule watches its own stage, not ${q.stage}.`;
  // The API says to filter instead; here, Metrics is where a chart's query is narrowed.
  if (q.groupBy) return `An alert watches one series, not one per ${q.groupBy}. Open in Metrics to pick one.`;
  // The API's reason names the metric by its id (`page_views`); people read it as words.
  const why = checkSeriesQuery(plainQuery(q), { alert: true })?.replace(
    q.metric,
    q.metric.replaceAll('_', ' '),
  );
  return why && `${why.charAt(0).toUpperCase()}${why.slice(1)}.`;
}

const PLOT_PX = 200;

const ChartPanelMessage = UiSchema.TaggedEnum({
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
  PickedMenu: {},
});
export const ChartPanelEvents = UiSchema.TaggedEnum({ Zoomed: { from: Schema.Finite, to: Schema.Finite } });

export const ChartPanel = Html.component({
  name: 'ChartPanel',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearch,
    view: MetricsView,
    title: Schema.String,
    /** What the chart says when there's nothing to draw, e.g. "No runs in this range". */
    empty: Schema.String,
    /** What it reads, for its failure, where its queries don't say ("failed runs"). */
    subject: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: ChartPanelMessage,
  events: ChartPanelEvents,
}).make({
  init: () => null,
  update: {
    ZoomedChart: ($, { from, to }) => $.emit(ChartPanelEvents.Zoomed({ from, to })),
    PickedMenu: ($) => $.model,
  },
  view: (h) => {
    const { app, stage, time, view, title } = h.props;
    const here = { time, stage };
    const first = view.queries[0];
    const refusal = noAlert(first);
    // Panels side by side are as tall with a legend's line or without: one with nothing to name draws taller.
    const legend = hasLegend(view);
    const entries: MenuEntry[] = [
      { value: 'metrics', label: 'Open in Metrics', icon: 'chart-line', href: metricsHref(app, here, view) },
      first !== undefined && refusal === undefined
        ? {
            value: 'alert',
            label: 'Create alert',
            icon: 'bell',
            href: rulesHref(app, here, { draft: plainQuery(first) }),
          }
        : { value: 'alert', label: 'Create alert', icon: 'bell', disabled: true, note: refusal },
    ];
    return Panel(h, {
      title,
      actions: [
        MenuButton(h, {
          key: 'menu',
          props: {
            entries,
            label: `More for ${title}`,
            icon: 'ellipsis',
            look: 'icon',
            align: 'end',
            size: 's',
          },
          onEmit: { Picked: () => ChartPanelMessage.PickedMenu() },
        }),
      ],
      children: [
        MetricView(h, {
          key: 'view',
          props: {
            app,
            stage,
            time,
            view,
            height: PLOT_PX + (legend ? 0 : LEGEND_SLOT_PX),
            legend,
            empty: h.props.empty,
            zoomable: true,
            ...(h.props.subject === undefined ? {} : { subject: h.props.subject }),
          },
          onEmit: { Zoomed: ({ from, to }) => ChartPanelMessage.ZoomedChart({ from, to }) },
        }),
      ],
    });
  },
});
