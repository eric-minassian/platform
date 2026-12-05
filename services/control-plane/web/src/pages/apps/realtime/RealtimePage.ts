/**
 * An app stage's realtime channels (AppSync Events): who may subscribe, which
 * channels it declares, and publishes, events, subscribes and errors over the
 * page's window, errors on a chart of their own. AppSync counts deliveries and
 * connections only for the whole Event API, so there's no per-app figure for
 * either.
 */
import { type MetricsView, REALTIME_MEASURES } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtNum } from '#domain/format';
import { zoomTo } from '#domain/time';
import { resolutionOf } from '#domain/view';
import { ChartPanel } from '../../../features/metrics/ChartPanel.ts';
import { pageTitle, stageOf, timeOf } from '../../../links.ts';
import { GetView } from '../../../queries/observe.ts';
import { GetRealtime } from '../../../queries/realtime.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Page } from '../../../ui/Page.ts';
import { EmptyState, PageHeader, Panel, Skeleton, Stat } from '../../../ui/parts.ts';

const RealtimeRoute = AppRoute.subset(['Realtime']);

type Measure = (typeof REALTIME_MEASURES)[number];

/** Measures as series queries: the charts draw them, and the figures add up the same buckets. */
const measureView = (
  measures: ReadonlyArray<{ readonly measure: Measure; readonly label: string }>,
  chart: 'line' | 'bar',
): MetricsView => ({
  kind: 'metrics',
  queries: measures.map((m, i) => ({
    id: String.fromCharCode(97 + i),
    metric: 'realtime',
    stat: 'sum',
    filter: { measure: m.measure },
    label: m.label,
  })),
  chart,
});
const PUBLISHED_VIEW = measureView(
  [
    { measure: 'events', label: 'Events' },
    { measure: 'publishes', label: 'Publish requests' },
  ],
  'line',
);
const SUBSCRIBED_VIEW = measureView([{ measure: 'subscribes', label: 'Subscribes' }], 'line');
// Errors are a handful beside hundreds of subscribes: on an axis of their own a spike shows.
const ERRORS_VIEW = measureView([{ measure: 'errors', label: 'Errors' }], 'bar');

const MEASURE_QUERIES = REALTIME_MEASURES.map(
  (measure) => ({ metric: 'realtime', stat: 'sum', filter: { measure } }) as const,
);

const RealtimeMessage = UiSchema.TaggedEnum({ ZoomedChart: { from: Schema.Finite, to: Schema.Finite } });

export const RealtimePage = Html.component({
  name: 'RealtimePage',
  props: Schema.Struct({ route: RealtimeRoute }),
  model: Schema.Null,
  message: RealtimeMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    stats: {
      query: GetRealtime,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
      }),
    },
    // Every measure in the buckets the charts use, so an error bar and the count beside it agree.
    measures: {
      query: GetView,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
        res: resolutionOf(timeOf(props.route)),
        queries: MEASURE_QUERIES,
      }),
    },
  },
}).make({
  init: () => null,
  update: ($, { from, to }) =>
    $.run(
      Router.patchSearch(RealtimeRoute, $.props.route, zoomTo(from, to), { history: 'push' }).pipe(
        Command.asNoop,
      ),
    ),
  head: ({ props }) => [Head.title(pageTitle('Realtime', props.route))],
  view: (h) => {
    const { route } = h.props;
    const app = route.params.app;
    const stage = stageOf(route);
    const time = timeOf(route);
    const header = PageHeader(h, {
      title: 'Realtime',
      description: `AppSync Events activity of ${stage}'s channels.`,
    });
    const result = h.queries.stats;
    if (AsyncResult.isInitial(result)) {
      return Page(h, {
        children: [header, Panel(h, { label: 'Realtime', children: [Skeleton(h, 'h-24 w-full')] })],
      });
    }
    if (!AsyncResult.isSuccess(result)) {
      const failure = failureOf(result);
      return Page(h, {
        children: [
          header,
          Panel(h, {
            label: 'Realtime',
            children: [
              ErrorState(h, {
                key: 'error',
                props: {
                  title: "Couldn't load the realtime activity",
                  ...(failure === undefined ? {} : { failure }),
                },
              }),
            ],
          }).key('failed'),
        ],
      });
    }
    const r = result.value;
    if (!r.enabled) {
      return Page(h, {
        children: [
          header,
          Panel(h, {
            label: 'Realtime',
            children: [
              EmptyState(h, {
                icon: 'broadcast',
                title: `No realtime channels on ${stage}`,
                children: [
                  'Declare ',
                  h.code.class('mono').children('realtime'),
                  ' in ',
                  h.code.class('mono').children('plat.config.ts'),
                  ' to publish to subscribers.',
                ],
              }),
            ],
          }).key('empty'),
        ],
      });
    }
    const measures = h.queries.measures;
    // The figures add up the buckets the charts draw; the stats' own totals stand in only when those can't be read.
    const sum = (m: Measure) =>
      AsyncResult.isSuccess(measures)
        ? (measures.value.responses[REALTIME_MEASURES.indexOf(m)]?.series[0]?.values ?? []).reduce<number>(
            (n, v) => n + (v ?? 0),
            0,
          )
        : AsyncResult.isFailure(measures)
          ? r.totals[m]
          : undefined;
    const held = AsyncResult.isSuccess(measures) && measures.waiting;
    const figure = (v: number | undefined) => (v === undefined ? '…' : fmtNum(v));
    const events = sum('events');
    const publishes = sum('publishes');
    const errors = sum('errors');
    const zoom = ({ from, to }: { readonly from: number; readonly to: number }) =>
      RealtimeMessage.ZoomedChart({ from, to });
    const chart = (
      key: string,
      view: MetricsView,
      title: string,
      description: string,
      empty: string,
      subject?: string,
    ) =>
      ChartPanel(h, {
        key,
        props: {
          app,
          stage,
          time,
          view,
          title,
          description,
          empty,
          ...(subject === undefined ? {} : { subject }),
        },
        onEmit: { Zoomed: zoom },
      });
    return Page(h, {
      children: [
        header,
        h.div.class('stats', held && 'opacity-60 transition-opacity').children(
          h.div
            .class('panel stat')
            .children(
              h.div.class('stat-label').children('Channels'),
              r.channels.length === 0
                ? h.div.class('stat-value').children('—')
                : h.div
                    .class('flex flex-wrap gap-x-3 mono text-lg leading-8 font-medium')
                    .children(r.channels.map((c) => h.span.key(c).children(c))),
              h.div
                .class('stat-note')
                .children(
                  r.subscribe === 'signed-in'
                    ? 'users signed in to the app can subscribe'
                    : 'anyone can subscribe',
                ),
            ),
          h.div.class('panel').children(
            Stat(h, {
              label: 'Events published',
              value: figure(events),
              note: publishes === undefined ? 'publish requests' : `${fmtNum(publishes)} publish requests`,
            }),
          ),
          h.div
            .class('panel')
            .children(Stat(h, { label: 'Subscribes', value: figure(sum('subscribes')), note: 'successful' })),
          h.div.class('panel').children(
            Stat(h, {
              label: 'Errors',
              value: figure(errors),
              // The Errors chart's red: one colour for one quantity.
              tone: errors !== undefined && errors > 0 ? 'bad' : undefined,
              note: 'publishes and subscribes refused or failed',
            }),
          ),
        ),
        h.div
          .class('grid grid-cols-1 gap-4 wide:grid-cols-3')
          .children(
            chart(
              'published',
              PUBLISHED_VIEW,
              'Published',
              'Events and their publish requests',
              'No events in this range',
              'publishes',
            ),
            chart(
              'subscribes',
              SUBSCRIBED_VIEW,
              'Subscribes',
              'Subscriptions accepted',
              'No subscribes in this range',
            ),
            chart(
              'errors',
              ERRORS_VIEW,
              'Errors',
              'Publishes or subscribes that failed',
              'No errors in this range',
            ),
          ),
        h.p
          .class('t-small t-secondary')
          .children(
            'AppSync reports deliveries to subscribers and open connections only for the whole platform, so neither is shown per app.',
          ),
      ],
    });
  },
});
