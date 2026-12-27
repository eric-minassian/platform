/**
 * An app stage's realtime channels (AppSync Events): each one it declares, with
 * what published to it over the page's window, the busiest first; then the stage's
 * publishes, subscribes and errors over every channel, errors on a chart of their
 * own. AppSync counts deliveries and connections only for the whole Event API, so
 * there's no per-app figure for either.
 */
import '../../../styles/realtime.css';
import { type MetricsView, REALTIME_MEASURES } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { fmtRate, type Publishing, publishingTo } from '#domain/channels';
import { failureOf } from '#domain/errors';
import { fmtMs, fmtNum, momentFormat } from '#domain/format';
import { nodeWords } from '#domain/nodes';
import { zoomTo } from '#domain/time';
import { countedMinutes } from '#domain/uses';
import { drawnWindow, resolutionOf, widenedWords } from '#domain/view';
import { ChartPanel } from '../../../features/metrics/ChartPanel.ts';
import { channelHref, hereOf, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { GetView, ObserveLive } from '../../../queries/observe.ts';
import { GetRealtime, RealtimeLive } from '../../../queries/realtime.ts';
import { GetUses, UsesLive } from '../../../queries/uses.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { UnreadCell } from '../../../ui/ErrorState.ts';
import { ClearFilters, FilterField, NoMatches } from '../../../ui/Filters.ts';
import { awaited } from '../../../ui/held.ts';
import { HelpTip } from '../../../ui/HelpTip.ts';
import { IndexTable, IndexTools } from '../../../ui/IndexTable.ts';
import { Kpis } from '../../../ui/Kpis.ts';
import { NodeName } from '../../../ui/NodeName.ts';
import { Page } from '../../../ui/Page.ts';
import { EmptyState, Section, Skeleton, WithCode } from '../../../ui/parts.ts';
import { sortedBy, sortOf, sortParam } from '../../../ui/table.ts';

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
    { measure: 'events', label: 'Messages' },
    { measure: 'publishes', label: 'Publish requests' },
  ],
  'line',
);
const SUBSCRIBED_VIEW = measureView([{ measure: 'subscribes', label: 'Subscriptions' }], 'line');
// Errors are a handful beside hundreds of subscribes: on an axis of their own a spike shows.
const ERRORS_VIEW = measureView([{ measure: 'errors', label: 'Errors' }], 'bar');

const MEASURE_QUERIES = REALTIME_MEASURES.map(
  (measure) => ({ metric: 'realtime', stat: 'sum', filter: { measure } }) as const,
);

const RealtimeMessage = UiSchema.TaggedEnum({
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
  ChangedText: { text: Schema.String },
  Sorted: { by: Schema.NullOr(Schema.String) },
});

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
    // What published to each channel, from the calls the stage's own code reported.
    uses: {
      query: GetUses,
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
})
  .make({
    init: () => null,
    update: {
      ZoomedChart: ($, { from, to }) =>
        $.run(
          Router.patchSearch(RealtimeRoute, $.props.route, zoomTo(from, to), { history: 'push' }).pipe(
            Command.asNoop,
          ),
        ),
      ChangedText: ($, { text }) =>
        $.run(
          Router.patchSearch(
            RealtimeRoute,
            $.props.route,
            { q: text === '' ? undefined : text },
            { history: 'replace' },
          ).pipe(Command.asNoop),
        ),
      Sorted: ($, { by }) =>
        $.run(
          Router.patchSearch(
            RealtimeRoute,
            $.props.route,
            { sort: by ?? undefined },
            { history: 'replace' },
          ).pipe(Command.asNoop),
        ),
    },
    head: ({ props }) => [Head.title(pageTitle('Realtime', props.route))],
    view: (h) => {
      const { route } = h.props;
      const app = route.params.app;
      const stage = stageOf(route);
      const time = timeOf(route);
      const here = hereOf(route);
      const { stats, uses, measures } = h.queries;
      const read = AsyncResult.isSuccess(stats) ? stats.value : undefined;
      const calls = AsyncResult.isSuccess(uses) ? uses.value : undefined;
      const channels = read?.channels.map((name): Channel => ({
        name,
        ...(calls === undefined ? NOTHING : publishingTo(name, calls)),
      }));
      const now = Date.now();
      const words = widenedWords(drawnWindow(time, now), now, h.reads.prefs.utc);
      // The range ended before the stage began to count.
      const uncounted = calls !== undefined && countedMinutes(calls) === 0;
      const q = route.search.q?.trim() ?? '';
      const by = sortOf(route.search.sort);
      const shown = channels?.filter((channel) => textOf(channel).includes(q.toLowerCase()));
      const none = channels !== undefined && channels.length === 0;
      // A figure of the calls waits on its own read; the channels don't.
      const figure = (
        channel: Channel,
        draw: (channel: Channel) => View.Input<typeof RealtimeMessage.Type>,
      ) =>
        calls !== undefined
          ? uncounted
            ? h.span.class('t-secondary').children('—')
            : draw(channel)
          : AsyncResult.isInitial(uses)
            ? Skeleton(h, 'ml-auto h-2.5 w-10')
            : UnreadCell(h, 'Couldn’t load what publishes');
      const index = IndexTable(h, {
        label: 'Channels',
        noun: 'the realtime channels',
        held: `${app}/${stage}`,
        filling: awaited(uses),
        waiting: AsyncResult.isSuccess(stats) && stats.waiting,
        rows:
          shown === undefined
            ? undefined
            : by === null
              ? shown.toSorted((a, b) => b.calls - a.calls)
              : sortedBy(shown, by, valueOf),
        failure: failureOf(stats),
        id: (channel) => channel.name,
        name: {
          label: 'Channel',
          sort: 'text',
          mono: true,
          least: 180,
          href: (channel) => channelHref(app, here, channel.name),
          text: (channel) => channel.name,
        },
        columns: [
          {
            key: 'from',
            label: 'Published by',
            width: [170, 320],
            yields: 4,
            cell: (channel) =>
              figure(channel, ({ from }) =>
                from[0] === undefined
                  ? h.span.class('t-secondary').children('Nothing in this range')
                  : h.span
                      .class('whitespace-nowrap')
                      .children(
                        NodeName(h, from[0].from),
                        from.length === 1
                          ? null
                          : h.span.class('t-secondary').children(` +${fmtNum(from.length - 1)}`),
                      ),
              ),
          },
          {
            key: 'rate',
            label: 'Published a minute',
            title: 'On average over the range',
            width: 150,
            end: true,
            sort: 'number',
            cell: (channel) => figure(channel, ({ perMinute }) => fmtRate(perMinute)),
          },
          {
            key: 'publishes',
            label: 'Published',
            width: 100,
            yields: 2,
            end: true,
            sort: 'number',
            cell: (channel) => figure(channel, ({ calls: n }) => fmtNum(n)),
          },
          {
            key: 'failed',
            label: 'Failed',
            width: 84,
            yields: 3,
            end: true,
            sort: 'number',
            cell: (channel) =>
              figure(channel, ({ errors }) =>
                h.span.attr('data-tone', errors > 0 ? 'bad' : undefined).children(fmtNum(errors)),
              ),
          },
          {
            key: 'average',
            label: 'Average',
            width: 96,
            yields: 1,
            end: true,
            sort: 'number',
            title: 'What a publish took, on average',
            cell: (channel) => figure(channel, ({ calls: n, ms }) => (n === 0 ? '—' : fmtMs(ms / n))),
          },
        ],
        usualLines: 2,
        lines: (channel) => [
          figure(channel, ({ from }) =>
            from[0] === undefined
              ? 'Nothing published in this range'
              : h.span.class('rt-by').children('Published by ', NodeName(h, from[0].from)),
          ),
          ...(channel.calls === 0
            ? []
            : [
                [
                  `${fmtRate(channel.perMinute)} a minute`,
                  `${fmtNum(channel.calls)} in all`,
                  ...(channel.errors > 0 ? [`${fmtNum(channel.errors)} failed`] : []),
                ].join(' · '),
              ]),
        ],
        sort: { by, on: (next) => RealtimeMessage.Sorted({ by: sortParam(next) ?? null }) },
        empty: none
          ? EmptyState(h, {
              icon: 'radio-tower',
              title: `No realtime channels on ${stage}`,
              children: WithCode(
                h,
                'Declare `realtime` in `plat.config.ts` and deploy to publish to subscribers.',
              ),
            })
          : NoMatches(h, {
              title: `No channels match “${q}”`,
              onClear: RealtimeMessage.ChangedText({ text: '' }),
            }),
        foot:
          read === undefined || read.channels.length === 0
            ? undefined
            : [
                read.subscribe === 'signed-in'
                  ? 'Users signed in to the app can subscribe.'
                  : 'Anyone can subscribe.',
                ...(words === undefined ? [] : [` ${words}`]),
                ...(calls?.sdk.since === undefined
                  ? []
                  : [
                      ` Publishing is counted since ${momentFormat(h.reads.prefs.utc, 'minute')(calls.sdk.since)}.`,
                    ]),
              ],
      });
      const list = none
        ? index
        : h.div.class('page-part rt-index').children(
            IndexTools(h, {
              children: [
                FilterField(h, {
                  value: route.search.q ?? '',
                  label: 'Filter channels',
                  onInput: (text) => RealtimeMessage.ChangedText({ text }),
                }),
                q !== '' && shown !== undefined && shown.length > 0
                  ? ClearFilters(h, RealtimeMessage.ChangedText({ text: '' }))
                  : null,
              ],
              end: HelpTip(h, {
                key: 'channels',
                props: {
                  label: 'About channels',
                  text: 'A pattern such as notes/* covers every channel under it. Open one to listen to what’s published on it.',
                },
              }),
            }),
            index,
          );
      if (read === undefined || !read.enabled) return Page(h, { title: 'Realtime', children: list });

      // The figures add up the buckets the charts draw; the stats' own totals stand in only when those can't
      // be read.
      const sum = (m: Measure) =>
        AsyncResult.isSuccess(measures)
          ? fmtNum(
              (
                measures.value.responses[REALTIME_MEASURES.indexOf(m)]?.series[0]?.values ?? []
              ).reduce<number>((n, v) => n + (v ?? 0), 0),
            )
          : AsyncResult.isFailure(measures)
            ? fmtNum(read.totals[m])
            : undefined;
      const publishes = sum('publishes');
      const errors = sum('errors');
      const zoom = ({ from, to }: { readonly from: number; readonly to: number }) =>
        RealtimeMessage.ZoomedChart({ from, to });
      const chart = (key: string, view: MetricsView, title: string, empty: string, subject?: string) =>
        ChartPanel(h, {
          key,
          props: { app, stage, time, view, title, empty, ...(subject === undefined ? {} : { subject }) },
          onEmit: { Zoomed: zoom },
        });
      return Page(h, {
        title: 'Realtime',
        children: [
          list,
          Section(h, {
            title: 'Every channel',
            children: [
              h.div.class('panel').children(
                Kpis(h, {
                  label: 'Every channel, in this range',
                  figures: [
                    {
                      key: 'events',
                      label: 'Messages published',
                      value: sum('events'),
                      note: publishes === undefined ? undefined : `in ${publishes} publish requests`,
                    },
                    { key: 'subscribes', label: 'Subscriptions', value: sum('subscribes'), note: 'accepted' },
                    {
                      key: 'errors',
                      label: 'Errors',
                      value:
                        errors === undefined
                          ? undefined
                          : h.span.attr('data-tone', errors === '0' ? undefined : 'bad').children(errors),
                      note: 'publishing and subscribing, refused or failed',
                    },
                  ],
                }),
              ),
              h.div
                .class('grid grid-cols-1 gap-4 wide:grid-cols-3')
                .children(
                  chart('published', PUBLISHED_VIEW, 'Published', 'No messages in this range', 'publishes'),
                  chart('subscribes', SUBSCRIBED_VIEW, 'Subscriptions', 'No subscriptions in this range'),
                  chart('errors', ERRORS_VIEW, 'Errors', 'No errors in this range'),
                ),
            ],
          }).key('every'),
        ],
      });
    },
  })
  .pipe(Component.provide([ObserveLive, RealtimeLive, UsesLive]));

/** A declared channel with the publishes it covers. */
interface Channel extends Publishing {
  readonly name: string;
}

const NOTHING: Publishing = { from: [], calls: 0, errors: 0, ms: 0, perMinute: 0 };

/** What a filter reads of a channel: its name, and what publishes to it. */
const textOf = (channel: Channel) =>
  [channel.name, ...channel.from.map((use) => nodeWords(use.from).name)].join(' ').toLowerCase();

const valueOf = (channel: Channel, key: string): string | number => {
  switch (key) {
    case 'rate':
      return channel.perMinute;
    case 'publishes':
      return channel.calls;
    case 'failed':
      return channel.errors;
    case 'average':
      return channel.calls === 0 ? 0 : channel.ms / channel.calls;
    default:
      return channel.name;
  }
};
