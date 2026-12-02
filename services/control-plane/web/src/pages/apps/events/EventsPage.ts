/**
 * Product events (`track()`): each one's count over time and against the
 * previous period, and one event broken down by a prop; funnels of events and
 * page views, within a session or within a time for a signed-in user, with
 * each step's conversion and median time; and retention of signed-in users,
 * as a cohort triangle. The view and each view's choices live in the URL; a
 * switch of views leaves the other views' choices behind.
 */
import { AnalyticsStep, FunnelWithin, RetentionPeriod } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { zoomTo } from '#domain/time';
import { resolutionOf } from '#domain/view';
import { Segmented } from '../../../features/analytics/parts.ts';
import { Funnels } from '../../../features/events/Funnels.ts';
import { Retention } from '../../../features/events/Retention.ts';
import { stepOptionsOf } from '../../../features/events/steps.ts';
import { Trends } from '../../../features/events/Trends.ts';
import { pageTitle, stageOf, timeOf } from '../../../links.ts';
import { GetBreakdown } from '../../../queries/analytics.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { ListEvents } from '../../../queries/events.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute, EventsTab } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { Page } from '../../../ui/Page.ts';
import { PageHeader } from '../../../ui/parts.ts';

const EventsRoute = AppRoute.subset(['Events']);
type EventsRoute = typeof EventsRoute.Type;
type Search = EventsRoute['search'];
type Tab = typeof EventsTab.Type;

const VIEWS: ReadonlyArray<{ readonly value: Tab; readonly label: string }> = [
  { value: 'trends', label: 'Trends' },
  { value: 'funnels', label: 'Funnels' },
  { value: 'retention', label: 'Retention' },
];

/** What only one view reads: a switch of views leaves them behind, so a round trip starts each afresh. */
const VIEW_PARAMS = {
  event: undefined,
  prop: undefined,
  steps: undefined,
  within: undefined,
  period: undefined,
  start: undefined,
  return: undefined,
} as const satisfies Record<Exclude<keyof Search, 'tab' | 'stage' | 'range' | 'from' | 'to'>, undefined>;

const EventsMessage = UiSchema.TaggedEnum({
  PickedView: { tab: EventsTab },
  SelectedEvent: { event: Schema.NullOr(Schema.String) },
  PickedProp: { prop: Schema.String },
  ChangedSteps: { steps: Schema.Array(AnalyticsStep) },
  PickedWithin: { within: FunnelWithin },
  PickedPeriod: { period: RetentionPeriod, range: Schema.optional(Schema.String) },
  PickedStart: { start: Schema.optional(AnalyticsStep) },
  PickedReturn: { step: Schema.optional(AnalyticsStep) },
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});

export const EventsPage = Html.component({
  name: 'EventsPage',
  props: Schema.Struct({ route: EventsRoute }),
  model: Schema.Null,
  message: EventsMessage,
  reads: { prefs: ConsoleKey },
  // The steps funnels and retention pick from: the live manifest's events, the ones seen, and the
  // busiest pages (the Trends view's and the Analytics page's reads, with the same args).
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => {
        if (!AsyncResult.isSuccess(queries.summary)) return undefined;
        const stage = stageOf(props.route);
        const id = queries.summary.value.stages.find((s) => s.stage === stage)?.currentDeployment;
        return id === undefined ? undefined : { id };
      },
    },
    seen: {
      query: ListEvents,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
        res: resolutionOf(timeOf(props.route)),
      }),
    },
    pages: {
      query: GetBreakdown,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
        by: 'page' as const,
      }),
    },
  },
}).make({
  init: () => null,
  update: ($, message) => {
    const route = $.props.route;
    const patch = (search: Partial<Search>, history: 'push' | 'replace' = 'replace') =>
      $.run(Router.patchSearch(EventsRoute, route, search, { history }).pipe(Command.asNoop));
    return EventsMessage.match(message, {
      PickedView: (msg) =>
        (route.search.tab ?? 'trends') === msg.tab
          ? $.model
          : patch({ ...VIEW_PARAMS, tab: msg.tab === 'trends' ? undefined : msg.tab }, 'push'),
      SelectedEvent: (msg) => patch({ event: msg.event ?? undefined, prop: undefined }),
      PickedProp: (msg) => patch({ prop: msg.prop }),
      ChangedSteps: (msg) => patch({ steps: msg.steps }),
      PickedWithin: (msg) => patch({ within: msg.within === 'session' ? undefined : msg.within }),
      PickedPeriod: (msg) =>
        patch({
          period: msg.period === 'week' ? undefined : msg.period,
          ...(msg.range === undefined ? {} : { range: msg.range, from: undefined, to: undefined }),
        }),
      PickedStart: (msg) => patch({ start: msg.start }),
      PickedReturn: (msg) => patch({ return: msg.step }),
      ZoomedChart: (msg) => patch(zoomTo(msg.from, msg.to), 'push'),
    });
  },
  head: ({ props }) => [Head.title(pageTitle('Events', props.route))],
  view: (h) => {
    const { route } = h.props;
    const { search } = route;
    const app = route.params.app;
    const stage = stageOf(route);
    const time = timeOf(route);
    const tab: Tab = search.tab ?? 'trends';
    const options = stepOptionsOf(
      AsyncResult.isSuccess(h.queries.live) ? h.queries.live.value : undefined,
      AsyncResult.isSuccess(h.queries.seen) ? h.queries.seen.value : undefined,
      AsyncResult.isSuccess(h.queries.pages) ? h.queries.pages.value : undefined,
    );
    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Events',
          description:
            'What people do in the app: the events it tracks, the funnels they make, and who comes back.',
          // A page's mode, as Logs' is: one choice of a few is a segmented control everywhere in the console.
          actions: [
            Segmented(h, {
              label: 'Events view',
              value: tab,
              options: VIEWS,
              onPick: (next) => EventsMessage.PickedView({ tab: next }),
            }),
          ],
        }),
        tab === 'trends'
          ? Trends(h, {
              key: 'trends',
              props: {
                app,
                stage,
                time,
                window: windowArgs(time, h.reads.prefs.refreshMs),
                res: resolutionOf(time),
                ...(search.event === undefined ? {} : { event: search.event }),
                ...(search.prop === undefined ? {} : { prop: search.prop }),
              },
              onEmit: {
                Selected: ({ event }) => EventsMessage.SelectedEvent({ event }),
                PickedProp: ({ prop }) => EventsMessage.PickedProp({ prop }),
                Zoomed: ({ from, to }) => EventsMessage.ZoomedChart({ from, to }),
              },
            })
          : tab === 'funnels'
            ? Funnels(h, {
                key: 'funnels',
                props: {
                  app,
                  stage,
                  // Read when asked (Logs Insights), not on the auto-refresh.
                  window: windowArgs(time, 0),
                  within: search.within ?? 'session',
                  options,
                  ...(search.steps === undefined ? {} : { steps: search.steps }),
                },
                onEmit: {
                  ChangedSteps: ({ steps }) => EventsMessage.ChangedSteps({ steps }),
                  PickedWithin: ({ within }) => EventsMessage.PickedWithin({ within }),
                },
              })
            : Retention(h, {
                key: 'retention',
                props: {
                  app,
                  stage,
                  time,
                  period: search.period ?? 'week',
                  options,
                  ...(search.start === undefined ? {} : { start: search.start }),
                  ...(search.return === undefined ? {} : { return: search.return }),
                },
                onEmit: {
                  PickedPeriod: ({ period, range }) =>
                    EventsMessage.PickedPeriod({ period, ...(range === undefined ? {} : { range }) }),
                  PickedStart: ({ start }) => EventsMessage.PickedStart(start === undefined ? {} : { start }),
                  PickedReturn: ({ step }) => EventsMessage.PickedReturn(step === undefined ? {} : { step }),
                },
              }),
      ],
    });
  },
});
