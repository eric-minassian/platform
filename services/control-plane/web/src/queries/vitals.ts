/**
 * What is behind a stage's poor Core Web Vitals: the elements and interactions (web-vitals
 * attribution), and a page's slowest visits. The vitals themselves are `GetVitals`, which the
 * Overview reads too.
 */
import {
  AnalyticsFilters,
  VitalElementsResponse,
  VitalName,
  VitalVisitsResponse,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer, Schema } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { AnalyticsTag, filtersArg } from './analytics.ts';
import { apiWindow, ConsoleTag, followLive, WindowArgs } from './window.ts';

export const ElementVital = Schema.Literals(['lcp', 'inp', 'cls']);
export type ElementVital = typeof ElementVital.Type;

/** How many elements one read asks for, so a page's own are among them. */
const ELEMENTS = 100;

/** Up to 100 elements behind poor values of one vital, with their page, loads and p75. */
export class GetVitalElements extends Query.Service<GetVitalElements>()('console/vitals/GetVitalElements', {
  args: { app: AppName, stage: StageName, window: WindowArgs, vital: ElementVital },
  success: VitalElementsResponse,
  error: ApiFailure,
  staleTime: '2 minutes',
  refetchInterval: followLive,
  tags: [ConsoleTag, AnalyticsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, vital }) =>
          call(
            api.analytics.vitalElements({
              params: { app },
              query: { stage, ...apiWindow(window), vital, limit: ELEMENTS },
            }),
          ),
    ),
  );
}

/** A page's slowest visits by one vital, worst first, each session once. */
export class GetVitalVisits extends Query.Service<GetVitalVisits>()('console/vitals/GetVitalVisits', {
  args: {
    app: AppName,
    stage: StageName,
    window: WindowArgs,
    vital: VitalName,
    route: Schema.String,
    f: Schema.optional(AnalyticsFilters),
  },
  success: VitalVisitsResponse,
  error: ApiFailure,
  staleTime: '2 minutes',
  tags: [ConsoleTag, AnalyticsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, vital, route, f }) =>
          call(
            api.analytics.vitalVisits({
              params: { app },
              query: { stage, ...apiWindow(window), vital, route, ...filtersArg(f), limit: 5 },
            }),
          ),
    ),
  );
}

export const VitalsLive = Layer.mergeAll(GetVitalElements.layer, GetVitalVisits.layer);
