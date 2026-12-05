/**
 * Reads of a stage's telemetry over a window: series, uptime, routes, custom
 * metrics, rate limits and errors. Each answer over a window keeps when it was
 * read (`now`) and the moment it runs to (`at`, `shownUntil`): now, or a fixed
 * window's end once that's past. The axis ends at `at`, and the bucket it falls
 * in is still counting when `at` is now, or cut short by a window that ended.
 */
import {
  CustomMetricsResponse,
  ErrorGroup,
  ErrorStatus,
  LimitsResponse,
  QueryResolution,
  RouteStats,
  SeriesQuery,
  SeriesResponse,
  UptimePoint,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Clock, Effect, Schema } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure, toApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { apiWindow, ConsoleTag, followLive, shownUntil, WindowArgs, WindowTag } from './window.ts';

/** An answer, with when it was read and the moment it runs to (epoch ms). */
const Read = <S extends Schema.Top & { readonly DecodingServices: never; readonly EncodingServices: never }>(
  value: S,
) => Schema.Struct({ at: Schema.Finite, now: Schema.Finite, value });

export const SeriesRead = Read(SeriesResponse);
export type SeriesRead = typeof SeriesRead.Type;

const stageWindow = { app: AppName, stage: StageName, window: WindowArgs };

/** Reads `effect` over `window` and notes when, and the moment its answer runs to. */
const timed = <A, E, R>(window: WindowArgs, effect: Effect.Effect<A, E, R>) =>
  Effect.zipWith(Clock.currentTimeMillis, effect, (now, value) => ({
    at: shownUntil(window, now),
    now,
    value,
  }));

export const ErrorsTag = Query.Tag('errors');

/**
 * One query of a stage's metrics over a window: its series, or a latency histogram. Read through
 * `GetView`, so charts and figures that ask for the same query share one request. It goes stale
 * sooner than the shortest auto-refresh, so a view refreshing on its interval always reads anew.
 */
export class GetSeries extends Query.Service<GetSeries>()('console/observe/GetSeries', {
  args: { ...stageWindow, res: Schema.optional(QueryResolution), query: SeriesQuery },
  success: SeriesRead,
  error: ApiFailure,
  staleTime: '5 seconds',
  tags: [ConsoleTag, WindowTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, res, query }) =>
          timed(
            window,
            call(
              api.observe.series({
                params: { app },
                query: { stage, ...apiWindow(window), ...(res === undefined ? {} : { res }), q: query },
              }),
            ),
          ),
    ),
  );
}

export const ViewRead = Schema.Struct({
  at: Schema.Finite,
  now: Schema.Finite,
  responses: Schema.Array(SeriesResponse),
});
export type ViewRead = typeof ViewRead.Type;

/**
 * Every query of a chart, answered together (the first failure fails it), as one result: a new
 * window keeps the last answer on screen, dimmed, until its own arrives.
 */
export class GetView extends Query.Service<GetView>()('console/observe/GetView', {
  args: { ...stageWindow, res: Schema.optional(QueryResolution), queries: Schema.Array(SeriesQuery) },
  success: ViewRead,
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, WindowTag],
}) {
  static readonly layer = this.toLayer(({ app, stage, window, res, queries }) =>
    Effect.map(
      Effect.forEach(
        queries,
        (query) =>
          // A query may name another stage (comparing prod with a preview), checked as the API would.
          Effect.flatMap(
            query.stage === undefined
              ? Effect.succeed(stage)
              : Effect.mapError(Schema.decodeEffect(StageName)(query.stage), toApiFailure),
            (queryStage) =>
              GetSeries.get({ app, stage: queryStage, window, ...(res === undefined ? {} : { res }), query }),
          ),
        { concurrency: 'unbounded' },
      ),
      (reads) => ({
        at: Math.min(...reads.map((r) => r.at)),
        now: Math.min(...reads.map((r) => r.now)),
        responses: reads.map((r) => r.value),
      }),
    ),
  );
}

/** Whether the stage answered: its own traffic, or the pinger's checks when it served nothing. */
export class GetUptime extends Query.Service<GetUptime>()('console/observe/GetUptime', {
  args: stageWindow,
  success: Schema.Array(UptimePoint),
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, WindowTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window }) =>
          call(api.observe.uptime({ params: { app }, query: { stage, ...apiWindow(window) } })),
    ),
  );
}

/** The busiest routes, with their errors and latency. */
export class GetRoutes extends Query.Service<GetRoutes>()('console/observe/GetRoutes', {
  args: stageWindow,
  success: Read(Schema.Array(RouteStats)),
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, WindowTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window }) =>
          timed(
            window,
            call(api.observe.routes({ params: { app }, query: { stage, ...apiWindow(window) } })),
          ),
    ),
  );
}

/** What the stage recorded with `Metrics.count` and `Metrics.value`. */
export class GetCustomMetrics extends Query.Service<GetCustomMetrics>()('console/observe/GetCustomMetrics', {
  args: stageWindow,
  success: Read(CustomMetricsResponse),
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, WindowTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window }) =>
          timed(
            window,
            call(api.observe.customMetrics({ params: { app }, query: { stage, ...apiWindow(window) } })),
          ),
    ),
  );
}

/** The stage's rate limits: what they allowed and denied. */
export class GetLimits extends Query.Service<GetLimits>()('console/observe/GetLimits', {
  args: stageWindow,
  success: Read(LimitsResponse),
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, WindowTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window }) =>
          timed(
            window,
            call(api.observe.limits({ params: { app }, query: { stage, ...apiWindow(window) } })),
          ),
    ),
  );
}

/** The stage's error groups, by status. */
export class ListErrors extends Query.Service<ListErrors>()('console/observe/ListErrors', {
  args: { app: AppName, stage: StageName, status: Schema.optional(ErrorStatus) },
  success: Schema.Array(ErrorGroup),
  error: ApiFailure,
  staleTime: '15 seconds',
  refetchInterval: '60 seconds',
  tags: [ConsoleTag, ErrorsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, status }) =>
          call(
            api.observe.errors({
              params: { app },
              query: { stage, ...(status === undefined ? {} : { status }) },
            }),
          ),
    ),
  );
}
