/**
 * The explorer: any metric the platform records for an app, filtered,
 * grouped, combined with expressions, drawn as lines, areas, bars or a
 * latency heatmap. The whole view is the URL (`view`), "Create alert" starts
 * a rule from its first query, and the CLI line gives an agent the same query.
 */
import {
  type ChartKind,
  checkSeriesQuery,
  describeQuery,
  MetricsView,
  QUERY_RESOLUTION_MS,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { ToastProvider } from 'effect/ui/kit';
import { bucketLabel, cliCommand, DEFAULT_VIEW, sentenceCase } from '#domain/metrics';
import { zoomTo } from '#domain/time';
import { plainQuery, resolutionOf } from '#domain/view';
import { MetricSummary } from '../../../features/metrics/MetricSummary.ts';
import { MetricView, viewArgs } from '../../../features/metrics/MetricView.ts';
import { QueryEditor } from '../../../features/metrics/QueryEditor.ts';
import { alertsHref, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { GetView } from '../../../queries/observe.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { CopyText } from '../../../ui/clipboard.ts';
import { Icon } from '../../../ui/Icon.ts';
import { Page } from '../../../ui/Page.ts';
import { Button, IconButton, PageHeader, Panel } from '../../../ui/parts.ts';

const MetricsRoute = AppRoute.subset(['Metrics']);

const CHARTS: ReadonlyArray<{ readonly value: ChartKind; readonly label: string }> = [
  { value: 'line', label: 'Line' },
  { value: 'area', label: 'Area' },
  { value: 'bar', label: 'Bar' },
  { value: 'heatmap', label: 'Heatmap' },
];

const SCALES = [
  { value: 'linear', label: 'Linear' },
  { value: 'log', label: 'Log' },
] as const;

const MetricsMessage = UiSchema.TaggedEnum({
  ChangedView: { view: MetricsView },
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
  ClickedCopyCli: {},
  CompletedCopy: { ok: Schema.Boolean },
});

export const MetricsPage = Html.component({
  name: 'MetricsPage',
  props: Schema.Struct({ route: MetricsRoute }),
  model: Schema.Null,
  message: MetricsMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    // The chart's answer (the same request): its bucket note names what's drawn, not what's asked.
    answer: {
      query: GetView,
      args: ({ props, reads }) =>
        viewArgs({
          app: props.route.params.app,
          stage: stageOf(props.route),
          time: timeOf(props.route),
          view: props.route.search.view ?? DEFAULT_VIEW,
          refreshMs: reads.prefs.refreshMs,
        }),
    },
  },
}).make({
  init: () => null,
  update: {
    // Editing the view replaces the entry: Back leaves the explorer rather than undoing a pick.
    ChangedView: ($, { view }) =>
      $.run(
        Router.patchSearch(MetricsRoute, $.props.route, { view }, { history: 'replace' }).pipe(
          Command.asNoop,
        ),
      ),
    ZoomedChart: ($, { from, to }) =>
      $.run(
        Router.patchSearch(MetricsRoute, $.props.route, zoomTo(from, to), { history: 'push' }).pipe(
          Command.asNoop,
        ),
      ),
    ClickedCopyCli: ($) =>
      $.run(
        CopyText.make({ text: cliLines($.props.route).join('\n') }).pipe(
          Command.map((ok) => MetricsMessage.CompletedCopy({ ok })),
        ),
      ),
    CompletedCopy: ($, { ok }) =>
      $.send(ToastProvider, {
        _tag: 'RequestedAdd',
        toast: ok
          ? { id: 'copied-cli', title: 'Copied the CLI command', type: 'success' }
          : { id: 'copied-cli', title: "Couldn't copy to the clipboard", type: 'error' },
      }),
  },
  head: ({ props }) => [Head.title(pageTitle('Metrics', props.route))],
  view: (h) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const time = timeOf(route);
    const view = route.search.view ?? DEFAULT_VIEW;
    const change = (next: MetricsView) => MetricsMessage.ChangedView({ view: next });
    const first = view.queries.find((q) => !q.hidden) ?? view.queries[0]!;
    const alertable =
      first.stage === undefined && checkSeriesQuery(plainQuery(first), { alert: true }) === undefined;
    // The page keeps its name; what one query charts reads under it.
    const charted =
      view.queries.length === 1 && (view.expressions?.length ?? 0) === 0 ? describeQuery(first) : undefined;
    const scaled = view.chart !== 'heatmap';
    const cli = cliLines(route);
    // While a new window loads, the chart keeps the last answer, dimmed: so does the note, naming its buckets.
    const answer = h.queries.answer;
    const drawn = AsyncResult.isSuccess(answer) ? answer.value.responses[0]?.res : undefined;
    const stale = AsyncResult.isSuccess(answer) && answer.waiting;
    const segmented = <V extends string>(
      label: string,
      current: V,
      options: ReadonlyArray<{ readonly value: V; readonly label: string }>,
      pick: (value: V) => typeof MetricsMessage.Type,
    ) =>
      h.div
        .class('seg')
        .attrs({ role: 'group', 'aria-label': label })
        .children(
          options.map((o) =>
            h.button
              .key(o.value)
              .class('seg-item')
              .attrs({ type: 'button', 'aria-pressed': o.value === current ? 'true' : 'false' })
              .on('click', pick(o.value))
              .children(o.label),
          ),
        );
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Metrics',
          description: charted === undefined ? undefined : sentenceCase(charted),
          actions: [
            Button(h, { icon: 'copy' }).on('click', MetricsMessage.ClickedCopyCli()).children('Copy as CLI'),
            alertable
              ? h.a
                  .class('btn')
                  .attr('href', alertsHref(app, { time, stage }, { draft: plainQuery(first) }))
                  .children(h.span.class('inline-flex').children(Icon(h, 'notification')), 'Create alert')
              : null,
          ],
        }),
        QueryEditor(h, {
          key: 'editor',
          props: { view, app, stage, window: windowArgs(time, h.reads.prefs.refreshMs) },
          onEmit: { Changed: ({ view: next }) => change(next) },
        }),
        Panel(h, {
          label: 'Chart',
          flush: true,
          children: [
            h.div.class('chart-toolbar').children(
              segmented('Chart', view.chart, CHARTS, (chart) => change({ ...view, chart })),
              scaled
                ? segmented('Scale', view.scale ?? 'linear', SCALES, (scale) => change({ ...view, scale }))
                : null,
              h.span
                .class('chart-toolbar-note transition-opacity', stale && 'opacity-60')
                .children(bucketLabel(QUERY_RESOLUTION_MS[drawn ?? resolutionOf(time)])),
            ),
            h.div.class('chart-body').children(
              MetricView(h, {
                key: 'chart',
                props: {
                  app,
                  stage,
                  time,
                  view,
                  height: 340,
                  legend: true,
                  empty: 'No data in this range',
                  zoomable: true,
                },
                onEmit: { Zoomed: ({ from, to }) => MetricsMessage.ZoomedChart({ from, to }) },
              }),
            ),
          ],
        }),
        scaled
          ? Panel(h, {
              title: 'Summary',
              description: 'Each series over the window',
              flush: true,
              children: [MetricSummary(h, { key: 'summary', props: { app, stage, time, view } })],
            })
          : null,
        h.div.class('cli-block').children(
          h.pre
            .class('cli-lines')
            .attr('aria-label', 'The same query on the CLI')
            .children(cli.map((line) => `$ ${line}`).join('\n')),
          IconButton(h, { icon: 'copy', label: 'Copy the CLI command', size: 's' }).on(
            'click',
            MetricsMessage.ClickedCopyCli(),
          ),
        ),
      ],
    });
  },
});

/** The `plat metrics` lines for the view's shown queries, over a moving window's range. */
const cliLines = (route: typeof MetricsRoute.Type): ReadonlyArray<string> => {
  const time = timeOf(route);
  const view = route.search.view ?? DEFAULT_VIEW;
  return view.queries
    .filter((q) => !q.hidden)
    .map((q) =>
      cliCommand(
        route.params.app,
        stageOf(route),
        q,
        time.from === undefined ? (time.range ?? '24h') : undefined,
      ),
    );
};
