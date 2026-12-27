/**
 * Product events (`track()`, and those the browser SDK captures by itself): every event of the stage,
 * each opening its own page; funnels of events and page views, within a visit or a time for a
 * signed-in user; and retention, as a cohort triangle. The view and each view's choices live in the
 * URL; a switch of views leaves the other views' choices behind.
 */
import '../../../styles/events.css';
import { AnalyticsStep, FunnelWithin, RetentionPeriod } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { liveOn } from '#domain/deployments';
import { plural } from '#domain/format';
import { rangeNote } from '#domain/time';
import { resolutionOf } from '#domain/view';
import { EventList } from '../../../features/events/EventList.ts';
import { EventPage } from '../../../features/events/EventPage.ts';
import { Funnels } from '../../../features/events/Funnels.ts';
import { eventsArgs } from '../../../features/events/parts.ts';
import { Retention } from '../../../features/events/Retention.ts';
import { stepOptionsOf } from '../../../features/events/steps.ts';
import { eventsHref, hereOf, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { AnalyticsLive, GetAnalyticsSummary, GetBreakdown } from '../../../queries/analytics.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { EventsLive, ListEvents } from '../../../queries/events.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute, eventOf, type EventsTab } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { Page, PageBody } from '../../../ui/Page.ts';
import { Subbar } from '../../../ui/Subbar.ts';

const EventsRoute = AppRoute.subset(['Events']);
type EventsRoute = typeof EventsRoute.Type;
type Tab = typeof EventsTab.Type;

const VIEWS: ReadonlyArray<{ readonly value: Tab; readonly label: string }> = [
  { value: 'trends', label: 'Explore' },
  { value: 'funnels', label: 'Funnels' },
  { value: 'retention', label: 'Retention' },
];

const tabOf = (route: EventsRoute): Tab => route.search.tab ?? 'trends';

const EventsMessage = UiSchema.TaggedEnum({
  ChangedSteps: { steps: Schema.Array(AnalyticsStep) },
  PickedWithin: { within: FunnelWithin },
  PickedPeriod: { period: RetentionPeriod },
  PickedStart: { start: Schema.optional(AnalyticsStep) },
  PickedReturn: { step: Schema.optional(AnalyticsStep) },
});

export const EventsPage = Html.component({
  name: 'EventsPage',
  props: Schema.Struct({ route: EventsRoute }),
  model: Schema.Null,
  message: EventsMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    seen: {
      query: ListEvents,
      args: ({ props, reads }) => eventsArgs(props.route, reads.prefs.refreshMs),
    },
    // Who they came from, for the bar: retention has a window of its own, so it doesn't say.
    visitors: {
      query: GetAnalyticsSummary,
      args: ({ props: { route }, reads }) =>
        tabOf(route) === 'retention' || eventOf(route.search) !== undefined
          ? undefined
          : {
              app: route.params.app,
              stage: stageOf(route),
              window: windowArgs(timeOf(route), reads.prefs.refreshMs),
              res: resolutionOf(timeOf(route)),
            },
    },
    // The steps funnels and retention pick from: the live manifest's events beside those seen, and the
    // busiest pages.
    summary: {
      query: GetAppSummary,
      args: ({ props }) => (tabOf(props.route) === 'trends' ? undefined : { app: props.route.params.app }),
    },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => liveOn(queries.summary, stageOf(props.route)),
    },
    pages: {
      query: GetBreakdown,
      args: ({ props: { route }, reads }) =>
        tabOf(route) === 'trends'
          ? undefined
          : {
              app: route.params.app,
              stage: stageOf(route),
              window: windowArgs(timeOf(route), reads.prefs.refreshMs),
              by: 'page' as const,
            },
    },
  },
})
  .make({
    init: () => null,
    update: ($, message) => {
      const patch = (search: Partial<EventsRoute['search']>) =>
        $.run(
          Router.patchSearch(EventsRoute, $.props.route, search, { history: 'replace' }).pipe(Command.asNoop),
        );
      return EventsMessage.match(message, {
        ChangedSteps: ({ steps }) => patch({ steps }),
        PickedWithin: ({ within }) => patch({ within: within === 'session' ? undefined : within }),
        PickedPeriod: ({ period }) => patch({ period: period === 'week' ? undefined : period }),
        PickedStart: ({ start }) => patch({ start }),
        PickedReturn: ({ step }) => patch({ return: step }),
      });
    },
    head: ({ props }) => [Head.title(pageTitle(eventOf(props.route.search) ?? 'Events', props.route))],
    view: (h) => {
      const { route } = h.props;
      const { search } = route;
      const event = eventOf(search);
      if (event !== undefined) return EventPage(h, { key: `event:${event}`, props: { route, event } });
      const app = route.params.app;
      const stage = stageOf(route);
      const time = timeOf(route);
      const tab = tabOf(route);
      const { seen, visitors, live, pages } = h.queries;
      const events = AsyncResult.isSuccess(seen)
        ? seen.value.events.reduce((n, each) => n + each.count, 0)
        : undefined;
      const people = AsyncResult.isSuccess(visitors) ? visitors.value.totals.visitors : undefined;
      const options = stepOptionsOf(
        AsyncResult.isSuccess(live) ? live.value : undefined,
        AsyncResult.isSuccess(seen) ? seen.value : undefined,
        AsyncResult.isSuccess(pages) ? pages.value : undefined,
      );
      return Page(h, {
        title: 'Events',
        subbar: Subbar(h, {
          label: 'Events views',
          // Each view's link leaves the others' choices behind, so a round trip starts each afresh.
          tabs: VIEWS.map(({ value, label }) => ({
            label,
            href: eventsHref(app, hereOf(route), value === 'trends' ? {} : { tab: value }),
            current: tab === value,
          })),
          end:
            tab === 'retention' || events === undefined || events === 0 || people === undefined
              ? undefined
              : [
                  h.span
                    .class('ev-note')
                    .children(`${plural(events, 'event')} from ${plural(people, 'visitor')}`),
                ],
        }),
        body:
          tab === 'trends'
            ? EventList(h, { key: 'explore', props: { route } })
            : PageBody(h, {
                children: [
                  tab === 'funnels'
                    ? Funnels(h, {
                        key: 'funnels',
                        props: {
                          app,
                          stage,
                          // Read when asked (Logs Insights), not on the auto-refresh.
                          window: windowArgs(time, 0),
                          range: rangeNote(time, h.reads.prefs.utc),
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
                          period: search.period ?? 'week',
                          options,
                          ...(search.start === undefined ? {} : { start: search.start }),
                          ...(search.return === undefined ? {} : { return: search.return }),
                        },
                        onEmit: {
                          PickedPeriod: ({ period }) => EventsMessage.PickedPeriod({ period }),
                          PickedStart: ({ start }) =>
                            EventsMessage.PickedStart(start === undefined ? {} : { start }),
                          PickedReturn: ({ step }) =>
                            EventsMessage.PickedReturn(step === undefined ? {} : { step }),
                        },
                      }),
                ],
              }),
      });
    },
  })
  .pipe(Component.provide([AnalyticsLive, EventsLive]));
