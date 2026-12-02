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
  EventsResponse,
  FunnelResponse,
  FunnelWithin,
  QueryResolution,
  RetentionPeriod,
  RetentionResponse,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { AnalyticsTag } from './analytics.ts';
import { apiWindow, ConsoleTag, followLive, WindowArgs, WindowTag } from './window.ts';

const scope = { app: AppName, stage: StageName, window: WindowArgs };

/** Each event's count over the window and the period before, and their series in the page's buckets. */
export class ListEvents extends Query.Service<ListEvents>()('console/events/ListEvents', {
  args: { ...scope, res: QueryResolution },
  success: EventsResponse,
  error: ApiFailure,
  staleTime: '1 minute',
  refetchInterval: followLive,
  tags: [ConsoleTag, WindowTag, AnalyticsTag],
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

/** The props one event's latest lines carry, most often first. */
export class GetEventPropNames extends Query.Service<GetEventPropNames>()(
  'console/events/GetEventPropNames',
  {
    args: { ...scope, name: Schema.String },
    success: EventPropNamesResponse,
    error: ApiFailure,
    staleTime: '2 minutes',
    tags: [ConsoleTag, WindowTag, AnalyticsTag],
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
  tags: [ConsoleTag, WindowTag, AnalyticsTag],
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
  tags: [ConsoleTag, WindowTag, AnalyticsTag],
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
  tags: [ConsoleTag, WindowTag, AnalyticsTag],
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
