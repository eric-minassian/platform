/**
 * Reads of a stage's traces: the requests, jobs and page views that started
 * one over a window, the stage's jobs (to filter by), and one trace's events.
 */
import { JobsResponse, TraceFilters, TraceResponse, TracesResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Clock, Effect, Schema } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { apiWindow, ConsoleTag, followLive, WindowArgs, WindowTag } from './window.ts';

export const TracesTag = Query.Tag('traces');

/** Whether the filters pick anything: none is one cache entry, whether a page passes `{}` or nothing. */
export const hasTraceFilters = (f: TraceFilters | undefined): f is TraceFilters =>
  f !== undefined &&
  Object.values(f).some((v) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== false));

/** The window too: a kept read is drawn on its own window while a newer one loads. */
export const TracesRead = Schema.Struct({ at: Schema.Finite, window: WindowArgs, value: TracesResponse });
export type TracesRead = typeof TracesRead.Type;

/**
 * Traces started over the window that match the filters, newest first, at most `limit` of them
 * (`truncated` says when more matched), with when they were read: a moving window ends then.
 */
export class ListTraces extends Query.Service<ListTraces>()('console/traces/ListTraces', {
  args: {
    app: AppName,
    stage: StageName,
    window: WindowArgs,
    f: Schema.optional(TraceFilters),
    limit: Schema.Finite,
  },
  success: TracesRead,
  error: ApiFailure,
  staleTime: '30 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, WindowTag, TracesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, f, limit }) =>
          Effect.zipWith(
            Clock.currentTimeMillis,
            call(
              api.observe.traces({
                params: { app },
                query: { stage, ...apiWindow(window), ...(hasTraceFilters(f) ? { f } : {}), limit },
              }),
            ),
            (at, value) => ({ at, window, value }),
          ),
    ),
  );
}

/** The stage's jobs over the window, with their runs: the names a trace filter picks from. */
export class ListJobStats extends Query.Service<ListJobStats>()('console/traces/ListJobStats', {
  args: { app: AppName, stage: StageName, window: WindowArgs },
  success: JobsResponse,
  error: ApiFailure,
  staleTime: '30 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, WindowTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window }) =>
          call(api.observe.jobs({ params: { app }, query: { stage, ...apiWindow(window) } })),
    ),
  );
}

/** How far either side of a moment of a trace its events are looked for: a trace lasts minutes at most. */
const AROUND_MS = 30 * 60_000;

/**
 * One trace's events. Each read runs a Logs Insights query over the stage's logs in its window: the
 * half hour either side of `at` when a link says when it happened, else the week. A moment that's
 * off (a hand-edited link) finds nothing there, so the week is read instead. A finished trace
 * doesn't change.
 */
export class GetTrace extends Query.Service<GetTrace>()('console/traces/GetTrace', {
  args: { app: AppName, stage: StageName, trace: Schema.String, at: Schema.optional(Schema.Finite) },
  success: TraceResponse,
  error: ApiFailure,
  staleTime: '10 minutes',
  tags: [ConsoleTag, TracesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(ConsoleClient, ({ api, call }) => {
      const read = (app: AppName, stage: StageName, trace: string, window: ReturnType<typeof apiWindow>) =>
        call(api.observe.trace({ params: { app, trace }, query: { stage, ...window } }));
      const week = { range: '7d' };
      return ({ app, stage, trace, at }) =>
        at === undefined
          ? read(app, stage, trace, week)
          : read(app, stage, trace, { from: String(at - AROUND_MS), to: String(at + AROUND_MS) }).pipe(
              Effect.filterOrElse(
                (near) => near.events.length > 0,
                () => read(app, stage, trace, week),
              ),
            );
    }),
  );
}
