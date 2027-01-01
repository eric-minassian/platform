/**
 * Log search, stats, context, live tail, traces and Logs Insights over an app
 * stage's CloudWatch log groups (`/platform/apps/<app>/<stage>/{web,worker,browser}`:
 * `browser` holds the analytics ingest's lines). The Insights queries
 * themselves are built in insights.ts; the trace list reads its rows in the
 * telemetry table first (telemetry/lists.ts).
 */
import type {
  FilteredLogEvent,
  GetQueryResultsCommandOutput,
  LiveTailSessionLogEvent,
} from '@aws-sdk/client-cloudwatch-logs';
import {
  autoQueryResolution,
  type ErrorGroup,
  type ErrorOccurrencesResponse,
  fingerprint,
  type InsightsResponse,
  type LogContextResponse,
  type LogFilters,
  type LogLine,
  type LogStatsResponse,
  type LogStream,
  type LogsResponse,
  names,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  type TelemetryEvent,
  type TraceFilters,
  type TracesResponse,
} from '@ericminassian/platform-core';
import {
  BadRequest,
  NotFound,
  STAGE_STREAMS,
  type StageStream,
} from '@ericminassian/platform-core/platform-api';
import { absurd, Cache, Clock, Context, Effect, Exit, Layer, Option, Schedule, Schema, Stream } from 'effect';
import { Aws } from './aws/clients.ts';
import { AwsError, toAwsError } from './aws/error.ts';
import { pagedItems, pages as tokenPages } from './aws/paginate.ts';

import { Settings } from './config.ts';
import {
  checkLogFilters,
  checkTraceFilters,
  checkUserQuery,
  contextLines,
  decodeInsightsCursor,
  encodeInsightsCursor,
  type ErrorsOccurrences,
  errorsOccurrencesOf,
  errorsOccurrencesQuery,
  FINGERPRINT_PATTERN,
  fetchCount,
  filtersBut,
  hasStructuredFilters,
  INSIGHTS_MAX_ROWS,
  insightsTime,
  logStatsOf,
  matchesLogFilters,
  occurrencesOf,
  occurrencesQueries,
  pageRows,
  type Row,
  resultTable,
  rowKey,
  searchQuery,
  searchTerms,
  statsQueries,
  str,
  TRACE_ID_PATTERN,
  telemetryLevel,
  traceSummary,
  tracesQuery,
} from './insights.ts';
import { TelemetryTable } from './repos/telemetry.ts';
import { parseLogMessage } from './telemetry/aggregate.ts';
import { listTraces, orInsights, tableListReader } from './telemetry/lists.ts';

/** A stage's streams, each a log group. */
export const STREAMS = STAGE_STREAMS;
export type { StageStream };

const isStream = (name: string): name is StageStream => (STREAMS as ReadonlyArray<string>).includes(name);

/** What a request naming another stream is told. */
export const STREAM_MESSAGE = `stream must be ${STREAMS.slice(0, -1).join(', ')} or ${STREAMS.at(-1)}`;

/** The log group a stream is read from; none for a name that isn't one of the stage's streams. */
export function logGroupOf(app: string, stage: string, stream: LogStream): string | undefined {
  return isStream(stream) ? names.logGroup(app, stage, stream) : undefined;
}

/** The stream a log group belongs to, from its name or ARN (Live Tail reports either; Logs Insights' `@log` is `<account>:<name>`). */
export function streamOfLogGroup(group: string): LogStream {
  const m = /\/(worker|browser)(?::\*)?$/.exec(group);
  return m ? m[1]! : 'web';
}

/** The streams a search reads: those both `stream` and `filters.streams` allow (undefined: every one). */
export function selectedStreams(
  stream: LogStream | undefined,
  filters: LogFilters | undefined,
): ReadonlyArray<LogStream> | undefined {
  const listed = filters?.streams?.length ? [...new Set(filters.streams)] : undefined;
  if (stream === undefined) return listed;
  if (!listed) return [stream];
  return listed.includes(stream) ? [stream] : [];
}

/** Live Tail follows at most 10 log groups per session. */
const LIVE_TAIL_MAX_GROUPS = 10;

/** A Lambda runtime record as far as `runtimeRecord` reads it. */
const RuntimeRecord = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.String,
    record: Schema.optional(
      Schema.Struct({
        status: Schema.optional(Schema.Unknown),
        metrics: Schema.optional(Schema.Record(Schema.String, Schema.Finite)),
      }),
    ),
    _p: Schema.optional(Schema.Unknown),
  }),
);
const decodeRuntimeRecord = Schema.decodeUnknownOption(RuntimeRecord);

/**
 * The Lambda runtime writes its own JSON records (`platform.initReport`,
 * `platform.invokeSummary` every minute for Web Functions, `platform.report`
 * for workers) into the same log group. They are kept, but summarized as
 * `system` lines so the console and CLI can hide them by default. An SDK
 * line (`_p`) is never one, whatever fields it was logged with.
 */
export function runtimeRecord(message: string): string | undefined {
  if (!message.includes('"platform.')) return undefined;
  const decoded = decodeRuntimeRecord(message);
  if (Option.isNone(decoded)) return undefined;
  const rec = decoded.value;
  if (!rec.type.startsWith('platform.') || rec._p !== undefined) return undefined;
  const r = rec.record ?? {};
  const m = r.metrics ?? {};
  const mb = m.maxMemoryUsageMb ?? m.maxMemoryUsedMB;
  const mem = mb !== undefined ? `, ${mb} MB` : '';
  switch (rec.type) {
    case 'platform.invokeSummary':
      return `runtime: ${m.requests ?? 0} requests in the last minute, ${m.cpuTimeMs ?? 0} ms CPU${mem}`;
    case 'platform.initReport': {
      const status = typeof r.status === 'string' ? ` ${r.status}` : '';
      return `runtime: init${status} in ${m.totalDurationMs ?? m.initDurationMs ?? '?'} ms${mem}`;
    }
    case 'platform.report':
      return `runtime: invocation ${m.durationMs ?? '?'} ms (billed ${m.billedDurationMs ?? '?'} ms)${mem}`;
    default:
      return `runtime: ${rec.type.slice('platform.'.length)}`;
  }
}

/**
 * Turns one raw log message into a LogLine, unwrapping platform telemetry
 * when present. Its level is what log filters select (`LEVEL_CONDITIONS`).
 */
export function toLogLine(stream: LogStream, timestamp: number, message: string): LogLine {
  const runtime = runtimeRecord(message);
  if (runtime) return { ts: new Date(timestamp).toISOString(), stream, level: 'system', message: runtime };
  const event = parseLogMessage(message);
  if (!event) return { ts: new Date(timestamp).toISOString(), stream, message: message.trimEnd() };
  return {
    ts: new Date(event.ts || timestamp).toISOString(),
    stream,
    level: telemetryLevel(event),
    message: describe(event),
    ...(event.trace ? { trace: event.trace } : {}),
    // A CLI older than collection lines (0.15.0) refuses an answer holding an event it doesn't know.
    ...(event.t === 'coll' ? {} : { event }),
  };
}

/** One-line human summary of a telemetry event. */
export function describe(e: TelemetryEvent): string {
  switch (e.t) {
    case 'req':
      return `${e.method} ${e.path ?? e.route} ${e.status} ${e.dur}ms${e.cold ? ' (cold)' : ''}`;
    case 'err':
      return `${e.name}: ${e.message}`;
    case 'job':
      return `${e.kind} ${e.name} ${e.status} ${e.dur}ms`;
    case 'span':
      return `${e.op}${e.name ? ` ${e.name}` : ''} ${e.dur}ms ${e.status}`;
    case 'log':
      return e.msg;
    case 'metric':
      return `metric ${e.name}=${e.value}${e.unit ? ` ${e.unit}` : ''}`;
    case 'limit':
      return `limit ${e.name} ${e.ok ? 'ok' : 'over'}`;
    case 'env':
      return `${e.runtime} environment ${e.event}${e.initMs ? ` (init ${e.initMs}ms)` : ''}`;
    case 'view':
      return `view ${e.path}${e.n === 1 ? ` (new session${e.ref ? ` from ${e.ref}` : ''})` : ''}`;
    case 'leave': {
      const vitals = (['lcp', 'inp', 'cls'] as const)
        .filter((v) => e[v] !== undefined)
        .map((v) => `${v.toUpperCase()} ${v === 'cls' ? e[v] : `${Math.round(e[v]!)}ms`}`);
      return `leave ${e.path} after ${Math.round(e.ms / 100) / 10}s visible${vitals.length ? `, ${vitals.join(', ')}` : ''}`;
    }
    case 'track':
      return `track ${e.name}${e.props && Object.keys(e.props).length ? ` ${JSON.stringify(e.props)}` : ''}`;
    case 'call':
      return `${e.method} ${e.route} failed in the browser: ${e.status ? `${e.status}` : e.reason} after ${Math.round(e.ms)}ms`;
    case 'exposure':
      return `flag ${e.flag} = ${e.variant}`;
    case 'replay':
      return `replay chunk ${e.seq} (${e.bytes} bytes)`;
    case 'coll':
      return `collection ${e.def.name} in use`;
    default:
      return absurd(e);
  }
}

/** Plain text becomes a quoted term; `{ ... }` JSON patterns pass through. */
export function toFilterPattern(q: string | undefined): string | undefined {
  const s = q?.trim();
  if (!s) return undefined;
  if (s.startsWith('{') || s.startsWith('"') || s.startsWith('?')) return s;
  return `"${s.replace(/"/g, '\\"')}"`;
}

// ---------------------------------------------------------------------------
// Filter pattern search
// ---------------------------------------------------------------------------

/** Where a filter pattern search goes on in one stream. It reads back in time, from the newest line. */
const StreamPlace = Schema.Struct({
  /** The events at or before this time (epoch ms) are left, */
  to: Schema.Finite,
  /** but for those at that very time already answered (`LoggedEvent.key`), */
  seen: Schema.Array(Schema.String),
  /** from this CloudWatch page on: after pages with no match, only its token says how far the search got. */
  token: Schema.optional(Schema.String),
});
type StreamPlace = typeof StreamPlace.Type;

/**
 * Where a filter pattern search's next page starts (`next`, as base64url
 * JSON): the start of the range it began with, as a CloudWatch token is only
 * good for the request that made it, and the streams with more to read.
 */
const Cursor = Schema.fromJsonString(
  Schema.Struct({ from: Schema.Finite, streams: Schema.Record(Schema.String, StreamPlace) }),
);

const encodeCursor = (c: typeof Cursor.Type) => Buffer.from(JSON.stringify(c)).toString('base64url');
const decodeCursor = Schema.decodeUnknownEffect(Cursor);

interface LoggedEvent {
  readonly ts: number;
  readonly message: string;
  /** Tells it from the other events of its stream at the same millisecond. */
  readonly key: string;
}

/** How far a search has read one stream. */
interface StreamReading {
  readonly stream: LogStream;
  readonly group: string;
  /** Where this search began. */
  readonly start: StreamPlace;
  /** Where its next read goes on; undefined once the range is read to its start. */
  next: StreamPlace | undefined;
  /** The time it has read back to. */
  reached: number;
  /** The matches read, newest first. */
  readonly events: LoggedEvent[];
}

/** Whether what a stream has left to read can't be among the newest `limit` matches (pure). */
const isSettled = (reading: StreamReading, all: ReadonlyArray<StreamReading>, limit: number): boolean =>
  reading.next === undefined ||
  all.reduce((n, r) => n + r.events.filter((e) => e.ts >= reading.reached).length, 0) >= limit;

/**
 * The newest `limit` matches the streams have read, and each stream's place
 * after them: at its first match that didn't fit, else where its reading
 * stopped. No place for a stream with nothing left (pure).
 */
const pageOf = (readings: ReadonlyArray<StreamReading>, limit: number) => {
  const page = readings
    .flatMap((reading) => reading.events.map((event) => ({ reading, event })))
    .toSorted((a, b) => b.event.ts - a.event.ts)
    .slice(0, limit);
  const places: Record<LogStream, StreamPlace> = {};
  for (const reading of readings) {
    const answered = page.filter((p) => p.reading === reading).map((p) => p.event);
    const cut = reading.events[answered.length];
    const place = cut
      ? {
          to: cut.ts,
          seen: [
            ...(cut.ts === reading.start.to ? reading.start.seen : []),
            ...answered.filter((e) => e.ts === cut.ts).map((e) => e.key),
          ],
        }
      : reading.next;
    if (place) places[reading.stream] = place;
  }
  return { page, places };
};

/**
 * How long a filter pattern search reads on for lines. CloudWatch reads a
 * busy stage's range a part at a time, and answers a part without a match
 * with an empty page. CloudFront gives an origin 30 seconds to answer.
 */
const SEARCH_BUDGET = '20 seconds';

/** FilterLogEvents reads newest first only in ranges that start here or later. */
const NEWEST_FIRST_FROM = Date.UTC(2024, 0, 1);

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

/** A log event as FilterLogEvents returns it, with its time. */
export interface TimedEvent {
  readonly timestamp: number;
  readonly message: string;
}

/**
 * Reads up to `cap` events of one log group in `[start, end)`, oldest first;
 * `complete` when those were all of them.
 */
export type WindowReader<E> = (
  start: number,
  end: number,
  cap: number,
) => Effect.Effect<{ readonly events: ReadonlyArray<TimedEvent>; readonly complete: boolean }, E>;

/** How far back context looks before a line: windows ever further from it, nearest first. */
export const CONTEXT_WINDOWS_MS = [60_000, 600_000, 3_600_000, 6 * 3_600_000, 24 * 3_600_000] as const;
/** How many events one read of a window may take before it is split. */
export const CONTEXT_READ_CAP = 1_000;

/**
 * The last `n` events before `end`, oldest first. `read` answers a window's
 * oldest events first, so it reads widening windows back from `end` (`CONTEXT_WINDOWS_MS`)
 * until it has `n`, and a window too busy to read in one go
 * (`CONTEXT_READ_CAP`) is split in halves, later half first.
 */
export const lastEventsBefore = <E>(
  read: WindowReader<E>,
  end: number,
  n: number,
): Effect.Effect<ReadonlyArray<TimedEvent>, E> => {
  const lastIn = (lo: number, hi: number, k: number): Effect.Effect<ReadonlyArray<TimedEvent>, E> =>
    Effect.gen(function* () {
      const { events, complete } = yield* read(lo, hi, CONTEXT_READ_CAP);
      // A single millisecond with more lines than a read takes keeps those it read.
      if (complete || hi - lo <= 1) return events.slice(-k);
      const mid = Math.floor((lo + hi) / 2);
      const later = yield* lastIn(mid, hi, k);
      if (later.length >= k) return later;
      return [...(yield* lastIn(lo, mid, k - later.length)), ...later];
    });
  return Effect.gen(function* () {
    // Each window's lines, nearest window first.
    const windows: Array<ReadonlyArray<TimedEvent>> = [];
    let have = 0;
    let hi = end;
    for (const back of CONTEXT_WINDOWS_MS) {
      if (have >= n) break;
      const lo = end - back;
      const found = yield* lastIn(lo, hi, n - have);
      windows.push(found);
      have += found.length;
      hi = lo;
    }
    return windows.toReversed().flat().slice(-n);
  });
};

/** How many lines past the requested time are read to find the line logged at it. */
const ANCHOR_SLACK = 20;

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

interface SearchOptions {
  readonly app: string;
  readonly stage: string;
  readonly from: number;
  readonly to: number;
  /** Free text or a CloudWatch filter pattern; with structured filters, text only. */
  readonly q?: string | undefined;
  readonly stream?: LogStream | undefined;
  /** Any but `streams` runs the search on Logs Insights. */
  readonly filters?: LogFilters | undefined;
  /** The stats' bucket size: the page's, so its volume chart reads like its other charts. */
  readonly res?: QueryResolution | undefined;
}

/** Logs Insights query states that won't change any more. */
const FINISHED = new Set(['Complete', 'Failed', 'Cancelled', 'Timeout']);

/**
 * When to ask whether a Logs Insights query finished: soon (a stage's queries
 * mostly take under a second), then less often, at most a second apart.
 */
const FIRST_POLL = '150 millis';
const NEXT_POLLS = Schedule.min([Schedule.exponential('150 millis', 1.5), Schedule.spaced('1 second')]).pipe(
  Schedule.jittered,
);
/**
 * GetQueryResults and FilterLogEvents each allow few calls a second for the
 * whole account, which a search's five facet queries polling at once, or its
 * streams read page after page, can go over: a throttled call waits and asks
 * again.
 */
const THROTTLED_RETRIES = 6;

/** When an error group was first and last seen (epoch ms), as its row in the telemetry table says. */
export interface Seen {
  readonly first: number;
  readonly last: number;
}

/** Undefined where the row's times don't read as times: the group could be anywhere in a range. */
export const seenOf = (g: Pick<ErrorGroup, 'firstSeen' | 'lastSeen'>): Seen | undefined => {
  const first = Date.parse(g.firstSeen);
  const last = Date.parse(g.lastSeen);
  return Number.isFinite(first) && Number.isFinite(last) ? { first, last } : undefined;
};

interface Span {
  readonly from: number;
  readonly to: number;
}

/**
 * The parts of `from`..`to` an error group's occurrences can be in, oldest
 * first: from a little before its first to a little after its last, which the
 * processor records within seconds of the line, and in a window that reaches
 * the present its last minutes too, as the newest may not be recorded yet.
 * The whole range when its sightings aren't known (pure).
 */
export function occurrenceSpans(from: number, to: number, seen: Seen | undefined, now: number): Span[] {
  if (!seen) return [{ from, to }];
  const start = Math.max(from, seen.first - SEEN_MARGIN_MS);
  const recorded = { from: start, to: Math.min(to, seen.last + SEEN_MARGIN_MS) };
  const live = to >= now - LIVE_EDGE_MS ? { from: Math.max(start, now - LIVE_EDGE_MS), to } : undefined;
  const spans =
    live && live.from <= recorded.to ? [{ from: start, to }] : [recorded, ...(live ? [live] : [])];
  return spans.filter((s) => s.from < s.to);
}

/** The part of `from`..`to` one read of an error group's occurrences covers (`occurrenceSpans`), if any (pure). */
export function occurrenceWindow(
  from: number,
  to: number,
  seen: Seen | undefined,
  now: number,
): Span | undefined {
  const spans = occurrenceSpans(from, to, seen, now);
  const first = spans[0];
  const last = spans.at(-1);
  return first && last ? { from: first.from, to: last.to } : undefined;
}

/**
 * How every error group's occurrences over `from`..`to` are read (pure): in
 * buckets of `res`, or the first wider ones at which a row for each group and
 * bucket its lines can be in (`occurrenceSpans`) comes to at most `maxRows`,
 * over the part of the range from where the first group's lines can be to
 * where the last's can. One part, unless even daily buckets don't fit: then
 * runs of days that each do, which together scan no more of the logs than
 * one part would. No parts when no group's lines can be in the range;
 * undefined when a single day could have more groups than `maxRows`.
 */
export function occurrencesPlan(o: {
  readonly from: number;
  readonly to: number;
  readonly now: number;
  readonly res: QueryResolution;
  readonly seen: ReadonlyArray<Seen | undefined>;
  readonly maxRows: number;
}): { readonly res: QueryResolution; readonly parts: ReadonlyArray<Span> } | undefined {
  const groups = o.seen.map((seen) => occurrenceSpans(o.from, o.to, seen, o.now));
  const all = groups.flat();
  if (all.length === 0) return { res: o.res, parts: [] };
  const scan = {
    from: all.reduce((m, s) => Math.min(m, s.from), Number.POSITIVE_INFINITY),
    to: all.reduce((m, s) => Math.max(m, s.to), Number.NEGATIVE_INFINITY),
  };
  /** The most rows each bucket of `res` over the scan can have: the groups whose lines can be in it. */
  const rowsPerBucket = (res: QueryResolution) => {
    const step = QUERY_RESOLUTION_MS[res];
    const first = Math.floor(scan.from / step);
    const diff = Array.from({ length: Math.floor(scan.to / step) - first + 2 }, () => 0);
    for (const spans of groups) {
      // A group's spans can share a bucket: it has one row there.
      let next = 0;
      for (const s of spans) {
        const a = Math.max(Math.floor(s.from / step) - first, next);
        const b = Math.floor(s.to / step) - first;
        if (a > b) continue;
        diff[a]! += 1;
        diff[b + 1]! -= 1;
        next = b + 1;
      }
    }
    let run = 0;
    return { start: first * step, step, rows: diff.slice(0, -1).map((d) => (run += d)) };
  };
  const ladder = (Object.keys(QUERY_RESOLUTION_MS) as QueryResolution[])
    .filter((r) => QUERY_RESOLUTION_MS[r] >= QUERY_RESOLUTION_MS[o.res])
    .toSorted((a, b) => QUERY_RESOLUTION_MS[a] - QUERY_RESOLUTION_MS[b]);
  for (const res of ladder)
    if (rowsPerBucket(res).rows.reduce((n, r) => n + r, 0) <= o.maxRows) return { res, parts: [scan] };
  const days = rowsPerBucket('1d');
  if (days.rows.some((n) => n > o.maxRows)) return undefined;
  const parts: Span[] = [];
  let begin = scan.from;
  let rows = 0;
  days.rows.forEach((n, i) => {
    if (rows + n > o.maxRows) {
      // Query bounds take both ends: a part ends a millisecond before the next begins.
      const cut = days.start + i * days.step;
      parts.push({ from: begin, to: cut - 1 });
      begin = cut;
      rows = 0;
    }
    rows += n;
  });
  parts.push({ from: begin, to: scan.to });
  return { res: '1d', parts };
}
const SEEN_MARGIN_MS = 5 * 60_000;
const LIVE_EDGE_MS = 15 * 60_000;

/**
 * The rows `occurrencesPlan` lets an answer have: a tenth short of what one
 * holds, for groups whose first lines are too new to be in the table, which
 * no bound foresees.
 */
const OCCURRENCE_ROWS = INSIGHTS_MAX_ROWS * 0.9;

/** An error group's occurrences' buckets: `res` when it is wider than the range's own, never finer (pure). */
const occurrencesResolution = (
  from: number,
  to: number,
  now: number,
  res: QueryResolution | undefined,
): QueryResolution => {
  const auto = autoQueryResolution(from, to, now, Number.POSITIVE_INFINITY);
  return res && QUERY_RESOLUTION_MS[res] > QUERY_RESOLUTION_MS[auto] ? res : auto;
};

/** A stage's log groups appear with its first deploy and rarely change after. */
const LOG_GROUPS_TTL = '1 minute';

/** How long a request waits for its Logs Insights queries. */
const QUERY_TIMEOUT = '25 seconds';

const invalidStream = () => BadRequest.of(STREAM_MESSAGE);

export class Logs extends Context.Service<
  Logs,
  {
    /**
     * Newest first, across the stage's log groups (or those `stream` and
     * `filters.streams` name). Structured filters run it on Logs Insights.
     * Without them it may run out of time (`incomplete`): the lines are then
     * those found so far, and `nextToken` goes on from there.
     */
    search(
      options: SearchOptions & {
        readonly limit?: number | undefined;
        readonly nextToken?: string | undefined;
        /** Leaves out the Lambda runtime's records, which then don't count towards `limit`. */
        readonly hideRuntime?: boolean | undefined;
      },
    ): Effect.Effect<LogsResponse, BadRequest>;
    /** Lines per bucket by level and the commonest field values, for the same search (Logs Insights). */
    stats(options: SearchOptions): Effect.Effect<LogStatsResponse, BadRequest>;
    /** The lines around the one logged at `ts` (epoch ms) on one stream, oldest first. */
    context(options: {
      readonly app: string;
      readonly stage: string;
      readonly stream: LogStream;
      readonly ts: number;
      readonly before: number;
      readonly after: number;
    }): Effect.Effect<LogContextResponse, BadRequest | NotFound>;
    /**
     * New log lines as they arrive (CloudWatch Live Tail), for up to 15
     * minutes. `q` is Live Tail's filter pattern; `filters` apply to the lines.
     */
    tail(options: {
      readonly app: string;
      readonly stage: string;
      readonly q?: string | undefined;
      /** Only this stream's log group. */
      readonly stream?: LogStream | undefined;
      readonly filters?: LogFilters | undefined;
    }): Stream.Stream<LogLine, AwsError | BadRequest>;
    /** Every telemetry event carrying `trace`, oldest first (Logs Insights over every stream). */
    trace(options: {
      readonly app: string;
      readonly stage: string;
      readonly trace: string;
      readonly from: number;
      readonly to: number;
    }): Effect.Effect<ReadonlyArray<TelemetryEvent>, BadRequest>;
    /**
     * Requests, jobs and page views that started traces, newest first: the trace list's rows, or
     * Logs Insights over their root lines when the list can't answer.
     */
    traces(options: {
      readonly app: string;
      readonly stage: string;
      readonly from: number;
      readonly to: number;
      /** Text to find in their names, trace ids, and what a job was given or said. */
      readonly q?: string | undefined;
      readonly filters?: TraceFilters | undefined;
      readonly limit?: number | undefined;
    }): Effect.Effect<TracesResponse, BadRequest>;
    /** A member's Logs Insights query on every log group of the stage, and nothing else. */
    insights(options: {
      readonly app: string;
      readonly stage: string;
      readonly query: string;
      readonly from: number;
      readonly to: number;
    }): Effect.Effect<InsightsResponse, BadRequest>;
    /**
     * An error group's `err` lines per bucket and per deployment (Logs
     * Insights), in buckets of `res` when that is coarser than the range's own.
     */
    errorOccurrences(options: {
      readonly app: string;
      readonly stage: string;
      readonly fingerprint: string;
      readonly from: number;
      readonly to: number;
      readonly res?: QueryResolution | undefined;
      /** The group's first and last occurrence (epoch ms): only that part of the range is read. */
      readonly seen?: Seen | undefined;
    }): Effect.Effect<ErrorOccurrencesResponse, BadRequest>;
    /**
     * Every error group's `err` lines per bucket (Logs Insights), read only
     * where the stage's groups' lines can be: in one query, in wider buckets
     * than `res` when a row for each group's in those wouldn't fit in one
     * answer (`occurrencesPlan`). Refused rather than answered short.
     */
    errorsOccurrences(options: {
      readonly app: string;
      readonly stage: string;
      readonly from: number;
      readonly to: number;
      readonly res?: QueryResolution | undefined;
      /** Each of the stage's groups' first and last occurrence (epoch ms), or undefined when unknown. */
      readonly seen: ReadonlyArray<Seen | undefined>;
    }): Effect.Effect<ErrorsOccurrences, BadRequest>;
    /**
     * The rows of a Logs Insights query the control plane built from
     * validated values (never a member's text), over the stage's log groups
     * of `streams` that exist. `what` names it when it times out.
     */
    rows(options: {
      readonly app: string;
      readonly stage: string;
      readonly streams: ReadonlyArray<StageStream>;
      readonly from: number;
      readonly to: number;
      readonly query: string;
      readonly what: string;
    }): Effect.Effect<ReadonlyArray<Row>, BadRequest>;
  }
>()('@ericminassian/platform-control-plane/Logs') {
  static readonly layer: Layer.Layer<Logs, never, Aws | Settings | TelemetryTable> = Layer.effect(
    Logs,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const settings = yield* Settings;
      const lists = yield* tableListReader(yield* TelemetryTable);

      /**
       * Every stream of the stage with its log group: web, worker and browser
       * when the stage has them. `web.local` (Web Function environments)
       * isn't one.
       */
      const describeStreams = Effect.fnUntraced(function* (key: string) {
        const [app = '', stage = ''] = key.split('/');
        const prefix = names.logGroupPrefix(app, stage);
        const groups = yield* pagedItems(
          (nextToken) =>
            aws.logs.send((m) => new m.DescribeLogGroupsCommand({ logGroupNamePrefix: prefix, nextToken })),
          (page) => page.nextToken,
          (page) => page.logGroups,
        ).pipe(Stream.runCollect);
        const streams: Array<{ stream: LogStream; group: string }> = [];
        for (const { logGroupName: group } of groups) {
          const stream = group?.slice(prefix.length);
          if (group && stream && isStream(stream)) streams.push({ stream, group });
        }
        return streams.toSorted((a, b) => a.stream.localeCompare(b.stream));
      });
      // Every search, facet and context read asks for them; a failed read isn't kept.
      const streamsCache = yield* Cache.makeWith(describeStreams, {
        capacity: 500,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? LOG_GROUPS_TTL : 0),
      });
      const stageStreams = (app: string, stage: string) => Cache.get(streamsCache, `${app}/${stage}`);

      /** Each named stream with its log group; a name that isn't a stream fails with `invalid`. */
      const withGroups = (
        app: string,
        stage: string,
        streams: ReadonlyArray<LogStream>,
        invalid: () => BadRequest,
      ) =>
        Effect.forEach(streams, (stream) => {
          const group = logGroupOf(app, stage, stream);
          return group ? Effect.succeed({ stream, group }) : Effect.fail(invalid());
        });

      /** The log groups of the stage that `selected` (undefined: every stream) names and that exist. */
      const existingGroups = Effect.fnUntraced(function* (
        app: string,
        stage: string,
        selected: ReadonlyArray<LogStream> | undefined,
      ) {
        if (selected) yield* withGroups(app, stage, selected, invalidStream);
        const streams = yield* stageStreams(app, stage);
        return streams.filter((s) => !selected || selected.includes(s.stream)).map((s) => s.group);
      });

      /**
       * Runs a Logs Insights QL query on log groups and waits for it. One that
       * is interrupted (its caller's time ran out) is stopped: it would hold
       * one of the account's concurrent queries until it finished.
       */
      const runQuery = Effect.fnUntraced(function* (o: {
        readonly groups: ReadonlyArray<string>;
        readonly from: number;
        readonly to: number;
        readonly query: string;
      }) {
        const empty: GetQueryResultsCommandOutput = { $metadata: {}, results: [], status: 'Complete' };
        if (o.groups.length === 0) return empty;
        const { queryId } = yield* aws.logs.send(
          (m) =>
            new m.StartQueryCommand({
              queryLanguage: 'CWLI',
              logGroupNames: [...o.groups],
              startTime: Math.floor(o.from / 1000),
              endTime: Math.ceil(o.to / 1000),
              queryString: o.query,
            }),
        );
        if (!queryId) return empty;
        const poll = aws.logs.send((m) => new m.GetQueryResultsCommand({ queryId }), {
          retries: THROTTLED_RETRIES,
        });
        const done = yield* Effect.sleep(FIRST_POLL).pipe(
          Effect.andThen(poll),
          Effect.repeat({ until: (res) => FINISHED.has(res.status ?? ''), schedule: NEXT_POLLS }),
          Effect.onInterrupt(() =>
            aws.logs.send((m) => new m.StopQueryCommand({ queryId })).pipe(Effect.ignore),
          ),
        );
        if (done.status !== 'Complete')
          return yield* BadRequest.of(`the Logs Insights query ended ${done.status}`);
        return done;
      });

      /** A query's rows by field name. */
      const rowsOf = (res: GetQueryResultsCommandOutput): Row[] =>
        (res.results ?? []).map((row) =>
          Object.fromEntries(row.flatMap((f) => (f.field ? [[f.field, f.value ?? '']] : []))),
        );

      const timedOut = (what: string) => () =>
        BadRequest.of(`${what} took longer than 25 s; narrow the range or filters`);

      /** The search's structured filters and text as query terms, checked. */
      const checkSearch = Effect.fnUntraced(function* (options: SearchOptions) {
        const problem = checkLogFilters(options.filters);
        if (problem) return yield* BadRequest.of(problem);
        const text = searchTerms(options.q);
        if ('error' in text) return yield* BadRequest.of(text.error);
        const selected = selectedStreams(options.stream, options.filters);
        if (selected) yield* withGroups(options.app, options.stage, selected, invalidStream);
        return { terms: text.terms, selected };
      });

      /** A search with filters a filter pattern can't express: Logs Insights, newest first. */
      const insightsSearch = Effect.fn('Logs.insightsSearch')(
        function* (
          options: SearchOptions & { readonly limit: number; readonly nextToken?: string | undefined },
        ) {
          const { terms, selected } = yield* checkSearch(options);
          const cursor = options.nextToken
            ? yield* decodeInsightsCursor(options.nextToken).pipe(
                Effect.mapError(() => BadRequest.of('invalid next token')),
              )
            : undefined;
          const groups = yield* existingGroups(options.app, options.stage, selected);
          const to = Math.min(options.to, cursor?.b ?? options.to);
          const done = yield* runQuery({
            groups,
            from: options.from,
            to,
            query: searchQuery({
              filters: options.filters,
              terms,
              from: options.from,
              to,
              limit: fetchCount(options.limit, cursor),
            }),
          }).pipe(Effect.timeoutOrElse({ duration: QUERY_TIMEOUT, orElse: timedOut('the search') }));
          const rows = rowsOf(done).map((r) => ({
            ts: insightsTime(r['@timestamp']),
            key: rowKey(r['@log'] ?? '', r['@logStream'] ?? '', r['@message'] ?? ''),
            log: r['@log'] ?? '',
            message: r['@message'] ?? '',
          }));
          const page = pageRows(rows, cursor, options.limit);
          return {
            lines: page.rows.map((r) => toLogLine(streamOfLogGroup(r.log), r.ts, r.message)),
            ...(page.next ? { nextToken: encodeInsightsCursor(page.next) } : {}),
          } satisfies LogsResponse;
        },
        // Logs Insights refuses some queries (a range too long, too many at once); the caller gets its reason.
        Effect.catchTag('AwsError', (e) => BadRequest.of(e.message)),
      );

      /**
       * A search CloudWatch filter patterns can express: FilterLogEvents on
       * each log group, page after page until the newest `limit` matches are
       * known, or its time is up (`SEARCH_BUDGET`).
       */
      const patternSearch = Effect.fn('Logs.patternSearch')(
        function* (
          options: SearchOptions & {
            readonly limit: number;
            readonly nextToken?: string | undefined;
            readonly hideRuntime?: boolean | undefined;
          },
        ) {
          const { app, stage, limit } = options;
          const selected = selectedStreams(options.stream, options.filters);
          const invalidToken = () => BadRequest.of('invalid next token');
          const cursor = options.nextToken
            ? yield* decodeCursor(Buffer.from(options.nextToken, 'base64url').toString()).pipe(
                Effect.mapError(invalidToken),
              )
            : undefined;
          const targets = cursor
            ? // A continued search only reads the streams that had more.
              yield* withGroups(
                app,
                stage,
                Object.keys(cursor.streams).filter((stream) => !selected || selected.includes(stream)),
                invalidToken,
              )
            : selected
              ? yield* withGroups(app, stage, selected, invalidStream)
              : yield* stageStreams(app, stage);
          const from = cursor?.from ?? Math.max(options.from, NEWEST_FIRST_FROM);
          // No line is older than that.
          if (!cursor && options.to < from) return { lines: [] } satisfies LogsResponse;
          const pattern = toFilterPattern(options.q);
          const readings = targets.map(({ stream, group }): StreamReading => {
            const start = cursor?.streams[stream] ?? { to: options.to, seen: [] };
            return { stream, group, start, next: start, reached: Number.POSITIVE_INFINITY, events: [] };
          });

          /** Reads a stream's next page into `reading`, whole or, when interrupted, not at all. */
          const readPage = Effect.fnUntraced(function* (reading: StreamReading, place: StreamPlace) {
            const res = yield* aws.logs
              .send(
                (m) =>
                  new m.FilterLogEventsCommand({
                    logGroupName: reading.group,
                    startTime: from,
                    endTime: place.to,
                    startFromHead: false,
                    limit: limit + place.seen.length,
                    ...(pattern ? { filterPattern: pattern } : {}),
                    ...(place.token ? { nextToken: place.token } : {}),
                  }),
                { retries: THROTTLED_RETRIES },
              )
              .pipe(
                // A stage that never logged on this stream has no log group (yet, or any more).
                Effect.catchIf(AwsError.is('ResourceNotFoundException'), () =>
                  Effect.succeed({ events: [] as FilteredLogEvent[], nextToken: undefined }),
                ),
              );
            for (const { timestamp: ts = 0, message = '', eventId } of res.events ?? []) {
              reading.reached = ts;
              const key = fingerprint([eventId ?? message]);
              if (ts === place.to && place.seen.includes(key)) continue;
              if (options.hideRuntime && runtimeRecord(message) !== undefined) continue;
              reading.events.push({ ts, message, key });
            }
            reading.next = res.nextToken ? { ...place, token: res.nextToken } : undefined;
          });

          const finished = yield* Effect.forEach(
            readings,
            Effect.fnUntraced(function* (reading) {
              while (reading.next && !isSettled(reading, readings, limit))
                yield* readPage(reading, reading.next);
            }),
            { concurrency: 'unbounded', discard: true },
          ).pipe(
            Effect.as(true),
            Effect.timeoutOrElse({ duration: SEARCH_BUDGET, orElse: () => Effect.succeed(false) }),
          );
          const { page, places } = pageOf(readings, limit);
          return {
            lines: page
              .map(({ reading, event }) => toLogLine(reading.stream, event.ts, event.message))
              .toSorted((a, b) => b.ts.localeCompare(a.ts)),
            ...(Object.keys(places).length > 0 ? { nextToken: encodeCursor({ from, streams: places }) } : {}),
            ...(finished ? {} : { incomplete: true }),
          } satisfies LogsResponse;
        },
        Effect.catchTag('AwsError', (e) =>
          // A filter pattern it can't read, or a cursor from over a day ago; the caller gets its reason.
          e.code === 'InvalidParameterException' ? BadRequest.of(e.message) : Effect.die(e),
        ),
      );

      const search = Effect.fn('Logs.search')(function* (
        options: SearchOptions & {
          readonly limit?: number | undefined;
          readonly nextToken?: string | undefined;
          readonly hideRuntime?: boolean | undefined;
        },
      ) {
        const limit = Math.max(1, Math.min(options.limit ?? 200, 1000));
        return hasStructuredFilters(options.filters)
          ? yield* insightsSearch({ ...options, limit })
          : yield* patternSearch({ ...options, limit });
      });

      const stats = Effect.fn('Logs.stats')(
        function* (options: SearchOptions) {
          const { terms, selected } = yield* checkSearch(options);
          const auto = autoQueryResolution(
            options.from,
            options.to,
            yield* Clock.currentTimeMillis,
            Number.POSITIVE_INFINITY,
          );
          // Finer buckets than the range's would only multiply the rows (Logs Insights returns 10,000).
          const res =
            options.res && QUERY_RESOLUTION_MS[options.res] > QUERY_RESOLUTION_MS[auto] ? options.res : auto;
          const groups = yield* existingGroups(options.app, options.stage, selected);
          // The stream facet counts every stream the other filters allow, as the other facets do (`statsQueries`).
          const unpicked = selectedStreams(options.stream, filtersBut(options.filters, 'streams'));
          const streamGroups = options.filters?.streams?.length
            ? yield* existingGroups(options.app, options.stage, unpicked)
            : groups;
          const queries = statsQueries({
            filters: options.filters,
            terms,
            from: options.from,
            to: options.to,
            res,
          });
          const run = (query: string, on = groups) =>
            Effect.map(runQuery({ groups: on, from: options.from, to: options.to, query }), rowsOf);
          const [levels, streams, routes, status, revs] = yield* Effect.all(
            [
              run(queries.levels),
              run(queries.streams, streamGroups),
              run(queries.routes),
              run(queries.status),
              run(queries.revs),
            ],
            { concurrency: 'unbounded' },
          ).pipe(Effect.timeoutOrElse({ duration: QUERY_TIMEOUT, orElse: timedOut('the log stats') }));
          return logStatsOf({
            res,
            from: options.from,
            to: options.to,
            picked: options.filters?.levels,
            levels,
            streams,
            routes,
            status,
            revs,
            streamOf: streamOfLogGroup,
          });
        },
        Effect.catchTag('AwsError', (e) => BadRequest.of(e.message)),
      );

      const context = Effect.fn('Logs.context')(
        function* (options: {
          readonly app: string;
          readonly stage: string;
          readonly stream: LogStream;
          readonly ts: number;
          readonly before: number;
          readonly after: number;
        }) {
          const group = logGroupOf(options.app, options.stage, options.stream);
          if (!group) return yield* invalidStream();
          const read: WindowReader<AwsError> = (start, end, cap) =>
            Effect.gen(function* () {
              const events: TimedEvent[] = [];
              let more = false;
              // FilterLogEvents can answer a page with no events and a token; a busy window stops at `cap`.
              yield* tokenPages(
                (nextToken) =>
                  aws.logs
                    .send(
                      (m) =>
                        new m.FilterLogEventsCommand({
                          logGroupName: group,
                          startTime: Math.max(0, start),
                          // Inclusive: [start, end) ends a millisecond before `end`.
                          endTime: end - 1,
                          limit: Math.min(Math.max(cap - events.length, 1), 10_000),
                          ...(nextToken ? { nextToken } : {}),
                        }),
                    )
                    .pipe(
                      Effect.catchIf(AwsError.is('ResourceNotFoundException'), () =>
                        Effect.succeed({ events: [] as FilteredLogEvent[], nextToken: undefined }),
                      ),
                    ),
                (res) => res.nextToken,
              ).pipe(
                Stream.take(50),
                Stream.tap((res) =>
                  Effect.sync(() => {
                    for (const e of res.events ?? [])
                      events.push({ timestamp: e.timestamp ?? 0, message: e.message ?? '' });
                    more = res.nextToken !== undefined;
                  }),
                ),
                Stream.takeUntil(() => events.length >= cap),
                Stream.runDrain,
              );
              return {
                events: events.toSorted((a, b) => a.timestamp - b.timestamp).slice(0, cap),
                complete: !more && events.length <= cap,
              };
            });
          // One more line on each side, in case the anchor is the last line before `ts`.
          const [earlier, later] = yield* Effect.all(
            [
              lastEventsBefore(read, options.ts, options.before + 1),
              Effect.map(
                read(options.ts, options.ts + 24 * 3_600_000, options.after + 1 + ANCHOR_SLACK),
                (r) => r.events,
              ),
            ],
            { concurrency: 'unbounded' },
          );
          const lines = (events: ReadonlyArray<TimedEvent>) =>
            events.map((e) => toLogLine(options.stream, e.timestamp, e.message));
          const found = contextLines(lines(earlier), lines(later), options.ts, options);
          if (!found)
            return yield* NotFound.of(
              `log lines around ${new Date(options.ts).toISOString()} on ${options.stream}`,
            );
          return found;
        },
        Effect.catchTag('AwsError', Effect.die),
      );

      const tail = (options: {
        readonly app: string;
        readonly stage: string;
        readonly q?: string | undefined;
        readonly stream?: LogStream | undefined;
        readonly filters?: LogFilters | undefined;
      }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const { accountId, region } = yield* settings.runtime;
            const problem = checkLogFilters(options.filters);
            if (problem) return yield* BadRequest.of(problem);
            const selected = selectedStreams(options.stream, options.filters);
            const groups = selected
              ? yield* withGroups(options.app, options.stage, selected, invalidStream)
              : yield* stageStreams(options.app, options.stage);
            if (groups.length === 0) return Stream.empty;
            const arn = (group: string) => `arn:aws:logs:${region}:${accountId}:log-group:${group}`;
            const pattern = toFilterPattern(options.q);
            // Aborted when the stream ends: the client went away, or 15 minutes passed.
            const session = yield* Effect.acquireRelease(
              Effect.sync(() => new AbortController()),
              (controller) => Effect.sync(() => controller.abort()),
            );
            const res = yield* aws.logs.send(
              (m) =>
                new m.StartLiveTailCommand({
                  logGroupIdentifiers: groups.slice(0, LIVE_TAIL_MAX_GROUPS).map(({ group }) => arn(group)),
                  ...(pattern ? { logEventFilterPattern: pattern } : {}),
                }),
              // Its events stream on after `send` returns: the session's end aborts them.
              { abortSignal: session.signal },
            );
            if (!res.responseStream) return Stream.empty;
            return Stream.fromAsyncIterable(res.responseStream, toAwsError).pipe(
              Stream.flatMap((event) => Stream.fromIterable(event.sessionUpdate?.sessionResults ?? [])),
              Stream.mapEffect((r: LiveTailSessionLogEvent) =>
                Effect.map(Clock.currentTimeMillis, (now) =>
                  toLogLine(
                    streamOfLogGroup(r.logGroupIdentifier ?? ''),
                    r.timestamp ?? now,
                    r.message ?? '',
                  ),
                ),
              ),
              Stream.filter((line) => matchesLogFilters(line, options.filters)),
            );
          }),
        ).pipe(Stream.interruptWhen(Effect.sleep('15 minutes')));

      const trace = Effect.fn('Logs.trace')(
        function* (options: {
          readonly app: string;
          readonly stage: string;
          readonly trace: string;
          readonly from: number;
          readonly to: number;
        }) {
          if (!TRACE_ID_PATTERN.test(options.trace)) return yield* BadRequest.of('invalid trace id');
          const groups = yield* existingGroups(options.app, options.stage, undefined);
          const done = yield* runQuery({
            groups,
            from: options.from,
            to: options.to,
            query: `fields @timestamp, @message | filter @message like ${str(options.trace)} | sort @timestamp asc | limit 1000`,
          }).pipe(
            Effect.timeoutOrElse({
              duration: QUERY_TIMEOUT,
              orElse: () => BadRequest.of('trace query timed out'),
            }),
          );
          const events: TelemetryEvent[] = [];
          for (const row of rowsOf(done)) {
            const e = row['@message'] ? parseLogMessage(row['@message']) : null;
            if (e && e.trace === options.trace) events.push(e);
          }
          return events.toSorted((a, b) => a.ts - b.ts);
        },
        // Logs Insights refuses some queries (an unknown log group, a range too
        // long); the caller gets its reason.
        Effect.catchTag('AwsError', (e) => BadRequest.of(e.message)),
      );

      const traces = Effect.fn('Logs.traces')(
        function* (options: {
          readonly app: string;
          readonly stage: string;
          readonly from: number;
          readonly to: number;
          readonly q?: string | undefined;
          readonly filters?: TraceFilters | undefined;
          readonly limit?: number | undefined;
        }) {
          const problem = checkTraceFilters(options.filters);
          if (problem) return yield* BadRequest.of(problem);
          const text = searchTerms(options.q);
          if ('error' in text) return yield* BadRequest.of(text.error);
          const { terms } = text;
          const limit = Math.max(1, Math.min(options.limit ?? 200, 1000));
          const listed = yield* orInsights(
            listTraces(lists, settings.platform, { ...options, terms, limit }),
            'trace',
          );
          if (Option.isSome(listed)) return listed.value;
          const groups = yield* existingGroups(options.app, options.stage, undefined);
          const done = yield* runQuery({
            groups,
            from: options.from,
            to: options.to,
            // One more than asked for tells whether there were more.
            query: tracesQuery({
              filters: options.filters,
              terms,
              from: options.from,
              to: options.to,
              limit: limit + 1,
            }),
          }).pipe(Effect.timeoutOrElse({ duration: QUERY_TIMEOUT, orElse: timedOut('the trace list') }));
          const rows = rowsOf(done);
          const summaries = rows.flatMap((r) => {
            const e = r['@message'] ? parseLogMessage(r['@message']) : null;
            const summary = e ? traceSummary(e) : undefined;
            return summary ? [summary] : [];
          });
          return {
            traces: summaries.slice(0, limit),
            truncated: rows.length > limit,
          } satisfies TracesResponse;
        },
        Effect.catchTag('AwsError', (e) => BadRequest.of(e.message)),
      );

      const insights = Effect.fn('Logs.insights')(
        function* (options: {
          readonly app: string;
          readonly stage: string;
          readonly query: string;
          readonly from: number;
          readonly to: number;
        }) {
          const problem = checkUserQuery(options.query);
          if (problem) return yield* BadRequest.of(problem);
          const groups = yield* existingGroups(options.app, options.stage, undefined);
          const done = yield* runQuery({
            groups,
            from: options.from,
            to: options.to,
            query: options.query,
          }).pipe(Effect.timeoutOrElse({ duration: QUERY_TIMEOUT, orElse: timedOut('the query') }));
          const { columns, rows } = resultTable(done.results ?? []);
          return {
            columns,
            rows,
            recordsMatched: done.statistics?.recordsMatched ?? 0,
            recordsScanned: done.statistics?.recordsScanned ?? 0,
            bytesScanned: done.statistics?.bytesScanned ?? 0,
          } satisfies InsightsResponse;
        },
        // A query Logs Insights refuses (bad syntax, too long a range) comes back with its reason.
        Effect.catchTag('AwsError', (e) => BadRequest.of(e.message)),
      );

      const errorOccurrences = Effect.fn('Logs.errorOccurrences')(
        function* (options: {
          readonly app: string;
          readonly stage: string;
          readonly fingerprint: string;
          readonly from: number;
          readonly to: number;
          readonly res?: QueryResolution | undefined;
          readonly seen?: { readonly first: number; readonly last: number } | undefined;
        }) {
          if (!FINGERPRINT_PATTERN.test(options.fingerprint))
            return yield* BadRequest.of('invalid fingerprint');
          const { from, to } = options;
          const now = yield* Clock.currentTimeMillis;
          // A narrow chart asks for wider buckets; finer ones than the range's would only multiply them.
          const res = occurrencesResolution(from, to, now, options.res);
          const scan = occurrenceWindow(from, to, options.seen, now);
          if (!scan) return occurrencesOf({ res, from, to, buckets: [], revs: [] });
          const groups = yield* existingGroups(options.app, options.stage, undefined);
          const queries = occurrencesQueries({ fingerprint: options.fingerprint, ...scan, res });
          const run = (query: string) => Effect.map(runQuery({ groups, ...scan, query }), rowsOf);
          const [buckets, revs] = yield* Effect.all([run(queries.buckets), run(queries.revs)], {
            concurrency: 'unbounded',
          }).pipe(
            Effect.timeoutOrElse({ duration: QUERY_TIMEOUT, orElse: timedOut('the error’s occurrences') }),
          );
          return occurrencesOf({ res, from, to, buckets, revs });
        },
        Effect.catchTag('AwsError', (e) => BadRequest.of(e.message)),
      );

      const errorsOccurrences = Effect.fn('Logs.errorsOccurrences')(
        function* (options: {
          readonly app: string;
          readonly stage: string;
          readonly from: number;
          readonly to: number;
          readonly res?: QueryResolution | undefined;
          readonly seen: ReadonlyArray<Seen | undefined>;
        }) {
          const { from, to } = options;
          const now = yield* Clock.currentTimeMillis;
          const tooMany = () =>
            BadRequest.of('too many errors in this range to count each one’s events; narrow the range');
          const plan = occurrencesPlan({
            from,
            to,
            now,
            res: occurrencesResolution(from, to, now, options.res),
            seen: options.seen,
            maxRows: OCCURRENCE_ROWS,
          });
          if (!plan) return yield* tooMany();
          const groups = plan.parts.length
            ? yield* existingGroups(options.app, options.stage, undefined)
            : [];
          const parts = yield* Effect.forEach(
            plan.parts,
            (part) =>
              Effect.map(
                runQuery({ groups, ...part, query: errorsOccurrencesQuery({ ...part, res: plan.res }) }),
                rowsOf,
              ),
            // More than one part only past a row per group and day; two at a time leaves the
            // account's other queries room.
            { concurrency: 2 },
          ).pipe(Effect.timeoutOrElse({ duration: QUERY_TIMEOUT, orElse: timedOut('the errors’ counts') }));
          const answer = errorsOccurrencesOf({ res: plan.res, from, to, parts });
          return answer ?? (yield* tooMany());
        },
        Effect.catchTag('AwsError', (e) => BadRequest.of(e.message)),
      );

      const rows = Effect.fn('Logs.rows')(
        function* (options: {
          readonly app: string;
          readonly stage: string;
          readonly streams: ReadonlyArray<StageStream>;
          readonly from: number;
          readonly to: number;
          readonly query: string;
          readonly what: string;
        }) {
          const groups = yield* existingGroups(options.app, options.stage, options.streams);
          const done = yield* runQuery({
            groups,
            from: options.from,
            to: options.to,
            query: options.query,
          }).pipe(Effect.timeoutOrElse({ duration: QUERY_TIMEOUT, orElse: timedOut(options.what) }));
          return rowsOf(done);
        },
        Effect.catchTag('AwsError', (e) => BadRequest.of(e.message)),
      );

      return Logs.of({
        search,
        stats,
        context,
        tail,
        trace,
        traces,
        insights,
        errorOccurrences,
        errorsOccurrences,
        rows,
      });
    }),
  );
}
