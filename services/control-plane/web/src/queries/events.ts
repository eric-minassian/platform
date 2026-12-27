/**
 * Reads of a stage's product events (`track()`): each event's count over the
 * window, one event's props and its counts by a prop's values, a funnel's
 * conversion, and retention cohorts. Props, funnels and retention run Logs
 * Insights, so they're read when asked, not on the auto-refresh.
 */
import {
  AnalyticsStep,
  EventPropNamesResponse,
  EventPropsResponse,
  EventSeriesResponse,
  EventsResponse,
  EventUsersResponse,
  EventWhere,
  FunnelResponse,
  FunnelWithin,
  QueryResolution,
  RetentionPeriod,
  RetentionResponse,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer, Schema } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { AnalyticsTag } from './analytics.ts';
import { apiWindow, ConsoleTag, followLive, WindowArgs } from './window.ts';

const scope = { app: AppName, stage: StageName, window: WindowArgs };

/** Each event's count over the window and the period before, and their series in the page's buckets. */
export class ListEvents extends Query.Service<ListEvents>()('console/events/ListEvents', {
  args: { ...scope, res: QueryResolution },
  success: EventsResponse,
  error: ApiFailure,
  staleTime: '1 minute',
  refetchInterval: followLive,
  tags: [ConsoleTag, AnalyticsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, res }) =>
          call(api.analytics.events({ params: { app }, query: { stage, ...apiWindow(window), res } })),
    ),
  );
}

/** How many did each event over the window, which the counts of `ListEvents` (rollups) can't say. */
export class GetEventUsers extends Query.Service<GetEventUsers>()('console/events/GetEventUsers', {
  args: scope,
  success: EventUsersResponse,
  error: ApiFailure,
  staleTime: '2 minutes',
  tags: [ConsoleTag, AnalyticsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window }) =>
          call(api.analytics.eventUsers({ params: { app }, query: { stage, ...apiWindow(window) } })),
    ),
  );
}

/** What it was split by or narrowed to goes with it: one is held while the next is read. */
const EventSeries = Schema.Struct({
  ...EventSeriesResponse.fields,
  by: Schema.optional(Schema.String),
  where: Schema.optional(EventWhere),
});

/** One event over the window with who did it, narrowed to a prop's value and split by a prop. */
export class GetEventSeries extends Query.Service<GetEventSeries>()('console/events/GetEventSeries', {
  args: {
    ...scope,
    res: QueryResolution,
    name: Schema.String,
    by: Schema.optional(Schema.String),
    where: Schema.optional(EventWhere),
  },
  success: EventSeries,
  error: ApiFailure,
  staleTime: '2 minutes',
  tags: [ConsoleTag, AnalyticsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(ConsoleClient, ({ api, call }) => ({ app, stage, window, res, name, by, where }) => {
      const asked = {
        ...(by === undefined ? {} : { by }),
        ...(where === undefined ? {} : { where }),
      };
      return Effect.map(
        call(
          api.analytics.eventSeries({
            params: { app, name },
            query: { stage, ...apiWindow(window), res, ...asked },
          }),
        ),
        (answer) => ({ ...answer, ...asked }),
      );
    }),
  );
}

/** The props one event's latest lines carry, most often first, and the newest of those lines. */
export class GetEventPropNames extends Query.Service<GetEventPropNames>()(
  'console/events/GetEventPropNames',
  {
    args: { ...scope, name: Schema.String },
    success: EventPropNamesResponse,
    error: ApiFailure,
    staleTime: '2 minutes',
    tags: [ConsoleTag, AnalyticsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, name }) =>
          call(
            api.analytics.eventPropNames({ params: { app, name }, query: { stage, ...apiWindow(window) } }),
          ),
    ),
  );
}

/** One event's counts by the values of one of its props (up to 20). */
export class GetEventProps extends Query.Service<GetEventProps>()('console/events/GetEventProps', {
  args: { ...scope, name: Schema.String, prop: Schema.String },
  success: EventPropsResponse,
  error: ApiFailure,
  staleTime: '2 minutes',
  tags: [ConsoleTag, AnalyticsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, name, prop }) =>
          call(
            api.analytics.eventProps({
              params: { app, name },
              query: { stage, ...apiWindow(window), prop, limit: 20 },
            }),
          ),
    ),
  );
}

/** A funnel's conversion; without `steps`, the stage's first funnel, its steps named in the answer. */
export class GetFunnel extends Query.Service<GetFunnel>()('console/events/GetFunnel', {
  args: { ...scope, steps: Schema.optional(Schema.Array(AnalyticsStep)), within: FunnelWithin },
  success: FunnelResponse,
  error: ApiFailure,
  staleTime: '2 minutes',
  tags: [ConsoleTag, AnalyticsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, steps, within }) =>
          call(
            api.analytics.funnel({
              params: { app },
              payload: { stage, ...apiWindow(window), ...(steps === undefined ? {} : { steps }), within },
            }),
          ),
    ),
  );
}

/** Signed-in users' cohorts by the period they first did `start`, and how many came back to do `return`. */
export class GetRetention extends Query.Service<GetRetention>()('console/events/GetRetention', {
  args: {
    ...scope,
    period: RetentionPeriod,
    start: Schema.optional(AnalyticsStep),
    return: Schema.optional(AnalyticsStep),
  },
  success: RetentionResponse,
  error: ApiFailure,
  staleTime: '5 minutes',
  tags: [ConsoleTag, AnalyticsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, period, start, return: ret }) =>
          call(
            api.analytics.retention({
              params: { app },
              query: {
                stage,
                ...apiWindow(window),
                period,
                ...(start === undefined ? {} : { start }),
                ...(ret === undefined ? {} : { return: ret }),
              },
            }),
          ),
    ),
  );
}

export const EventsLive = Layer.mergeAll(
  ListEvents.layer,
  GetEventUsers.layer,
  GetEventSeries.layer,
  GetEventPropNames.layer,
  GetEventProps.layer,
  GetFunnel.layer,
  GetRetention.layer,
);
