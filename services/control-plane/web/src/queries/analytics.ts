/**
 * Reads of what browsers measured on a stage's pages. The Overview's figures
 * and the Analytics page ask with the same args (no filters is one entry,
 * whether a page passes `[]` or nothing), so they share one request.
 */
import {
  AnalyticsDimension,
  AnalyticsFilters,
  AnalyticsResponse,
  BreakdownResponse,
  QueryResolution,
  VitalsResponse,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer, Schema } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { apiWindow, ConsoleTag, followLive, WindowArgs } from './window.ts';

export const AnalyticsTag = Query.Tag('analytics');

const filtered = {
  app: AppName,
  stage: StageName,
  window: WindowArgs,
  res: QueryResolution,
  f: Schema.optional(AnalyticsFilters),
};

/** No filters, however a page says so. */
export const filtersArg = (f: AnalyticsFilters | undefined) => (f !== undefined && f.length > 0 ? { f } : {});

/** Visitors, views and sessions over the window, against the period before, with their series. */
export class GetAnalyticsSummary extends Query.Service<GetAnalyticsSummary>()(
  'console/analytics/GetAnalyticsSummary',
  {
    args: filtered,
    success: AnalyticsResponse,
    error: ApiFailure,
    // The live count moves by the minute.
    staleTime: '30 seconds',
    refetchInterval: (result, args) => followLive(result, args) ?? '60 seconds',
    tags: [ConsoleTag, AnalyticsTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, res, f }) =>
          call(
            api.analytics.summary({
              params: { app },
              query: { stage, ...apiWindow(window), res, ...filtersArg(f) },
            }),
          ),
    ),
  );
}

/** The Core Web Vitals and the others, as browsers measured them: p75, ratings and series. */
export class GetVitals extends Query.Service<GetVitals>()('console/analytics/GetVitals', {
  args: filtered,
  success: VitalsResponse,
  error: ApiFailure,
  staleTime: '30 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, AnalyticsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, res, f }) =>
          call(
            api.analytics.vitals({
              params: { app },
              query: { stage, ...apiWindow(window), res, ...filtersArg(f) },
            }),
          ),
    ),
  );
}

/** A dimension's values over the window (up to 50), each with its counts: a breakdown card's rows. */
export class GetBreakdown extends Query.Service<GetBreakdown>()('console/analytics/GetBreakdown', {
  args: {
    app: AppName,
    stage: StageName,
    window: WindowArgs,
    by: AnalyticsDimension,
    f: Schema.optional(AnalyticsFilters),
  },
  success: BreakdownResponse,
  error: ApiFailure,
  staleTime: '1 minute',
  refetchInterval: followLive,
  tags: [ConsoleTag, AnalyticsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, by, f }) =>
          call(
            api.analytics.breakdown({
              params: { app },
              query: { stage, ...apiWindow(window), by, ...filtersArg(f), limit: 50 },
            }),
          ),
    ),
  );
}

export const AnalyticsLive = Layer.mergeAll(GetAnalyticsSummary.layer, GetVitals.layer, GetBreakdown.layer);
