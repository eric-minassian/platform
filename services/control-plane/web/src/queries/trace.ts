/** One trace's events. */
import { TraceResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { type apiWindow, ConsoleTag } from './window.ts';

export const TracesTag = Query.Tag('traces');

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

export const TraceLive = GetTrace.layer;
