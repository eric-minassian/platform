/**
 * The elements and interactions behind a stage's poor Core Web Vitals (web-vitals
 * attribution): the Vitals page's "Behind poor scores". The vitals themselves are
 * `GetVitals`, which the Overview reads too.
 */
import { VitalElementsResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { AnalyticsTag } from './analytics.ts';
import { apiWindow, ConsoleTag, followLive, WindowArgs, WindowTag } from './window.ts';

export const ElementVital = Schema.Literals(['lcp', 'inp', 'cls']);
export type ElementVital = typeof ElementVital.Type;

/** Up to 20 elements behind poor values of one vital, with their page, loads and p75. */
export class GetVitalElements extends Query.Service<GetVitalElements>()('console/vitals/GetVitalElements', {
  args: { app: AppName, stage: StageName, window: WindowArgs, vital: ElementVital },
  success: VitalElementsResponse,
  error: ApiFailure,
  staleTime: '2 minutes',
  refetchInterval: followLive,
  tags: [ConsoleTag, WindowTag, AnalyticsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, vital }) =>
          call(
            api.analytics.vitalElements({
              params: { app },
              query: { stage, ...apiWindow(window), vital, limit: 20 },
            }),
          ),
    ),
  );
}
