/**
 * Reads of a stage's log lines: pages of a search, the volume and facet
 * counts beside them, the lines around one, a Logs Insights query, and the
 * live tail, folded into a capped buffer as the server pushes lines.
 */
import {
  InsightsResponse,
  LogContextResponse,
  LogFilters,
  LogLine,
  type LogsResponse,
  LogStatsResponse,
  QueryResolution,
} from '@ericminassian/platform-core';
import { AppName, StageName, StageStream, TailEvent } from '@ericminassian/platform-core/platform-api';
import { Clock, Duration, Effect, Layer, Option, Schema, Stream } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure, toApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { apiWindow, ConsoleTag, followLive, WindowArgs } from './window.ts';

export const LogsTag = Query.Tag('logs');

/** Whether the filters pick anything; none is one entry, whether a page passes `{}` or nothing. */
export const hasFilters = (f: LogFilters | undefined): f is LogFilters =>
  f !== undefined &&
  Object.values(f).some((v) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== ''));

const search = (q: string | undefined, f: LogFilters | undefined) => ({
  ...(q === undefined || q === '' ? {} : { q }),
  ...(hasFilters(f) ? { f } : {}),
});

const scope = {
  app: AppName,
  stage: StageName,
  window: WindowArgs,
  q: Schema.optional(Schema.String),
  f: Schema.optional(LogFilters),
};

/** A line with a key that tells it from an identical line beside it (same time, stream and message). */
export const KeyedLine = Schema.Struct({ key: Schema.String, line: LogLine });
export type KeyedLine = typeof KeyedLine.Type;

export const LogsPage = Schema.Struct({
  lines: Schema.Array(KeyedLine),
  nextToken: Schema.optional(Schema.String),
});
export type LogsPage = typeof LogsPage.Type;

/** A line's key: what it is, and which of several identical lines in its page. */
export const keyLines = (lines: ReadonlyArray<LogLine>, prefix = ''): ReadonlyArray<KeyedLine> => {
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const base = `${line.ts}|${line.stream}|${line.message}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { key: `${prefix}${base}#${n}`, line };
  });
};

/**
 * The first page from `cursor` on that has lines, or the search's last. A search of a busy stage can
 * run out of time before it finds any: that page is empty, and the search goes on from its token.
 */
export const pageWithLines = <E, R>(
  read: (cursor: string | undefined) => Effect.Effect<LogsResponse, E, R>,
  cursor: string | undefined,
): Effect.Effect<LogsResponse, E, R> =>
  Effect.filterOrElse(
    read(cursor),
    (page) => page.lines.length > 0 || page.nextToken === undefined,
    (page) => pageWithLines(read, page.nextToken),
  );

/**
 * A search's lines, newest first, 200 a page; the next page loads as the end of the list comes
 * into view. Not refreshed on its own: a refresh starts again from the first page, losing the place.
 */
export class ListLogs extends Query.InfiniteService<ListLogs>()('console/logs/ListLogs', {
  args: scope,
  page: LogsPage,
  items: (page) => page.lines,
  key: (line) => line.key,
  error: ApiFailure,
  cursor: Schema.String,
  next: (last) => Option.fromNullishOr(last.nextToken),
  staleTime: '1 minute',
  tags: [ConsoleTag, LogsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, q, f }, cursor) =>
          Effect.map(
            pageWithLines(
              (next) =>
                call(
                  api.observe.logs({
                    params: { app },
                    query: {
                      stage,
                      ...apiWindow(window),
                      ...search(q, f),
                      limit: 200,
                      ...(next === undefined ? {} : { next }),
                    },
                  }),
                ),
              Option.getOrUndefined(cursor),
            ),
            // A page's keys carry its cursor, so a line on two pages is two rows, as it was read.
            (page) => ({
              lines: keyLines(
                page.lines,
                Option.getOrElse(cursor, () => ''),
              ),
              ...(page.nextToken === undefined ? {} : { nextToken: page.nextToken }),
            }),
          ),
    ),
  );
}

/** Log stats, with when they were read: a moving window ends then, and its last bucket is still counting. */
export const LogStatsRead = Schema.Struct({ now: Schema.Finite, value: LogStatsResponse });
export type LogStatsRead = typeof LogStatsRead.Type;

/** Lines over the window by level, and each field's commonest values (one Logs Insights answer). */
export class GetLogStats extends Query.Service<GetLogStats>()('console/logs/GetLogStats', {
  args: { ...scope, res: QueryResolution },
  success: LogStatsRead,
  error: ApiFailure,
  staleTime: '30 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, LogsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, res, q, f }) =>
          Effect.zipWith(
            Clock.currentTimeMillis,
            call(
              api.observe.logStats({
                params: { app },
                query: { stage, ...apiWindow(window), res, ...search(q, f) },
              }),
            ),
            (now, value) => ({ now, value }),
          ),
    ),
  );
}

/** The 40 lines either side of one, in its stream. They don't change. */
export class GetLogContext extends Query.Service<GetLogContext>()('console/logs/GetLogContext', {
  args: { app: AppName, stage: StageName, stream: StageStream, ts: Schema.Finite },
  success: LogContextResponse,
  error: ApiFailure,
  staleTime: '5 minutes',
  tags: [ConsoleTag, LogsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, stream, ts }) =>
          call(
            api.observe.logContext({
              params: { app },
              query: { stage, stream, ts: String(ts), before: 40, after: 40 },
            }),
          ),
    ),
  );
}

/**
 * An answer, the query it's to (one is held while the next is read), when it was asked and how long it
 * took to come, in ms.
 */
export const InsightsRead = Schema.Struct({
  query: Schema.String,
  now: Schema.Finite,
  took: Schema.Finite,
  value: InsightsResponse,
});
export type InsightsRead = typeof InsightsRead.Type;

/**
 * A Logs Insights query over the window, run when the page asks (Run, ⌘↵, or a link that carries
 * it). `run` counts the presses, so asking again reads again rather than answering from the cache.
 */
export class RunInsights extends Query.Service<RunInsights>()('console/logs/RunInsights', {
  args: { app: AppName, stage: StageName, window: WindowArgs, query: Schema.String, run: Schema.Finite },
  success: InsightsRead,
  error: ApiFailure,
  // It costs per GB scanned: it runs again only when asked.
  staleTime: 'Infinity',
  tags: [ConsoleTag, LogsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, window, query }) =>
          Effect.zipWith(
            Clock.currentTimeMillis,
            Effect.timed(
              call(
                api.observe.insights({ params: { app }, payload: { stage, query, ...apiWindow(window) } }),
              ),
            ),
            (now, [took, value]) => ({ query, now, took: Duration.toMillis(took), value }),
          ),
    ),
  );
}

/** The most lines a tail keeps; older ones drop off the end. */
export const TAIL_LIMIT = 5000;

export const Tail = Schema.Struct({
  /** Newest first. */
  lines: Schema.Array(KeyedLine),
  /** Why the tail stopped, as the server said. */
  error: Schema.NullOr(Schema.String),
  /** Lines received so far, for keys that stay unique as old lines drop off. */
  received: Schema.Finite,
  /** When it started listening. */
  since: Schema.Finite,
});
export type Tail = typeof Tail.Type;

/**
 * A live tail of the stage's lines, as CloudWatch Live Tail delivers them over server-sent events,
 * folded into a buffer of the newest `TAIL_LIMIT`. Every view of one search shares the stream, and
 * it closes a while after the last leaves.
 */
export class TailLogs extends Query.StreamService<TailLogs>()('console/logs/TailLogs', {
  args: { app: AppName, stage: StageName, q: Schema.optional(Schema.String), f: Schema.optional(LogFilters) },
  success: Tail,
  error: ApiFailure,
  idleTimeToLive: '30 seconds',
  tags: [ConsoleTag, LogsTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api }) =>
        ({ app, stage, q, f }) =>
          Stream.unwrap(
            Effect.map(Clock.currentTimeMillis, (since) => {
              const none: Tail = { lines: [], error: null, received: 0, since };
              return Stream.unwrap(
                api.observe.tail({ params: { app }, query: { stage, ...search(q, f) } }),
              ).pipe(
                Stream.mapError(toApiFailure),
                Stream.mapAccum(
                  () => none,
                  (tail, event: typeof TailEvent.Type) => {
                    const next: Tail =
                      event.event === 'line'
                        ? {
                            lines: [
                              { key: `${tail.received}`, line: event.data },
                              ...tail.lines.slice(0, TAIL_LIMIT - 1),
                            ],
                            error: tail.error,
                            received: tail.received + 1,
                            since: tail.since,
                          }
                        : { ...tail, error: event.data };
                    return [next, [next]] as const;
                  },
                ),
                // The tail shows at once, empty, before its first line.
                Stream.prepend([none]),
              );
            }),
          ),
    ),
  );
}

export const LogsLive = Layer.mergeAll(
  ListLogs.layer,
  GetLogStats.layer,
  GetLogContext.layer,
  RunInsights.layer,
  TailLogs.layer,
);
