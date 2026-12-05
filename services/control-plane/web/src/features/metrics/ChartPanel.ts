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
import { plainQuery } from '#domain/view';
import { alertsHref, metricsHref } from '../../links.ts';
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

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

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
    time: TimeSearchSchema,
    view: MetricsView,
    title: Schema.String,
    description: Schema.optional(Schema.String),
    height: Schema.optional(Schema.Finite),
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
    const entries: MenuEntry[] = [
      { value: 'metrics', label: 'Open in Metrics', icon: 'line-chart', href: metricsHref(app, here, view) },
      first !== undefined && refusal === undefined
        ? {
            value: 'alert',
            label: 'Create alert',
            icon: 'notification',
            href: alertsHref(app, here, { draft: plainQuery(first) }),
          }
        : { value: 'alert', label: 'Create alert', icon: 'notification', disabled: true, note: refusal },
    ];
    return Panel(h, {
      title,
      description: h.props.description,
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
            height: h.props.height ?? 200,
            legend: true,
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
