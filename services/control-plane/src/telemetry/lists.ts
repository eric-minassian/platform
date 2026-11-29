/**
 * The console's trace and session lists from rows of the telemetry table (`telemetryKeys.traceList`
 * and `sessionList`, `listKeys`) instead of Logs Insights: a day's rows are one key range, read
 * newest first, where Insights scans every line of the range. The telemetry processor writes a row
 * per root line and the analytics ingest keeps one per session; each list says since when it has
 * every row (`telemetryKeys.listedSince`), and which days may miss some (`listGaps`: a write that
 * failed or was given up on). A list that can't answer a request (a range from before then, or
 * over such a day; a stage whose lines don't all reach the processor; filters that would read more
 * rows than `LIST_BUDGET`; a row it can't read or judge; a failed or slow read) says so, and the
 * caller asks Logs Insights as before, for an answer of the same shape.
 */
import { BatchWriteCommand, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  BEACON_MAX_AGE_MS,
  fingerprint,
  JobKind,
  LISTED_SINCE_MARGIN_MS,
  LISTED_SINCE_SK,
  type ListName,
  listKeys,
  names,
  type PlatformConfig,
  parseSessionListView,
  routeHash,
  SESSION_MAX_MS,
  type SessionFilters,
  type SessionListRow,
  type SessionSummary,
  type TelemetryEvent,
  type TraceFilters,
  type TracesResponse,
  telemetryKeys,
  UNSUBSCRIBED_LOG_GROUPS,
  utcDay,
} from '@ericminassian/platform-core';
import { Cache, Clock, Duration, Effect, Exit, Option } from 'effect';
import { type Aws, AwsError, tryAws } from '../aws.ts';
import { analyticsRetentionDays, logRetentionDays } from '../config.ts';
import { rootMatches, rootSummary, type TraceRoot, traceRoot } from '../insights.ts';

type Item = Readonly<Record<string, unknown>>;

const DAY_MS = 86_400_000;

/**
 * Rows a list reads for one request at most before it leaves the request to Logs Insights: a
 * filter that few rows pass, over days of them. Trace rows are about 250 bytes and session rows
 * 400, so either budget is about a megabyte, 120 to 160 of the table's read units (eventually
 * consistent): seconds of its 25 a second, which its burst bucket (300 seconds' worth) covers.
 */
export const LIST_BUDGET = { traces: 5_000, sessions: 2_500 } as const;

/** Rows a filtered read asks a page for: most of them won't pass. */
const FILTERED_PAGE = 1_000;

/** Partitions a read asks for at once at most, after the first: a quiet stage's days are small. */
const WAVE = 8;

const STAGE_STREAMS = ['web', 'worker', 'browser'] as const;

// ---------------------------------------------------------------------------
// Trace rows (the telemetry processor's)
// ---------------------------------------------------------------------------

/** A trace list row as written: a root line's fields (`TraceRoot`), its key and its TTL. */
export type TraceListItem = TraceRoot & { readonly pk: string; readonly sk: string; readonly ttl: number };

/** A log event of a subscription batch, with the telemetry line it holds. */
export interface LoggedEvent {
  readonly id: string;
  /** The log event's time: what Logs Insights' `@timestamp` is, and the list's order. */
  readonly timestamp: number;
  readonly event: TelemetryEvent;
}

/** A stage's log group: its app, stage and stream; undefined for any other (`web.local`, the edge's). */
export function stageLogGroup(
  group: string,
):
  | { readonly app: string; readonly stage: string; readonly stream: (typeof STAGE_STREAMS)[number] }
  | undefined {
  const m = /^\/platform\/apps\/([^/]+)\/([^/]+)\/(web|worker|browser)$/.exec(group);
  if (!m) return undefined;
  return { app: m[1]!, stage: m[2]!, stream: m[3] as (typeof STAGE_STREAMS)[number] };
}

/**
 * Whether every log group of the stage reaches the processor: one the account subscription leaves
 * out (the control plane's own worker) writes no rows, so the stage's trace list is never whole.
 */
export function stageListed(app: string, stage: string): boolean {
  return STAGE_STREAMS.every((s) => !UNSUBSCRIBED_LOG_GROUPS.includes(names.logGroup(app, stage, s)));
}

/**
 * The trace list rows of a batch of one log group's events: one per root line (`traceRoot`), in
 * the stage the log group is (as Logs Insights reads the stage's groups, whatever a line says it
 * is), at the log event's time. The key holds a hash of the event's id, which a redelivered batch
 * repeats, so writing it again puts the same row.
 */
export function traceListItems(
  group: string,
  events: ReadonlyArray<LoggedEvent>,
  platform: PlatformConfig,
): TraceListItem[] {
  const stage = stageLogGroup(group);
  if (!stage) return [];
  // Kept as long as the lines: browser groups keep theirs longer.
  const days =
    stage.stream === 'browser'
      ? analyticsRetentionDays(platform, stage.stage)
      : logRetentionDays(platform, stage.stage);
  const items = new Map<string, TraceListItem>();
  for (const { id, timestamp, event } of events) {
    const root = traceRoot(event);
    if (!root || !Number.isFinite(timestamp)) continue;
    const pk = telemetryKeys.traceList(stage.app, stage.stage, utcDay(timestamp));
    const sk = listKeys.sk(timestamp, fingerprint([id]));
    items.set(`${pk}\u0000${sk}`, { pk, sk, ...root, ttl: Math.floor(timestamp / 1000) + days * 86_400 });
  }
  return [...items.values()];
}

const str = (v: unknown): v is string => typeof v === 'string';
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
/** `{ [k]: v }` when `v` is a string (or a number, `numeric`), else nothing. */
const text = <K extends string>(k: K, v: unknown) => (str(v) ? { [k]: v } : {}) as { [P in K]?: string };
const numeric = <K extends string>(k: K, v: unknown) => (num(v) ? { [k]: v } : {}) as { [P in K]?: number };

const JOB_KINDS: ReadonlySet<unknown> = new Set(JobKind.literals);

/** Whether a row is past its TTL (`nowS`, epoch seconds): DynamoDB deletes those in its own time. */
const expired = (item: Item, nowS: number) => num(item.ttl) && item.ttl <= nowS;

/** A trace list row as its root; undefined for one that isn't a root this code can read. */
export function traceRootOfItem(item: Item): TraceRoot | undefined {
  const { t, trace, ts, rev } = item;
  if (!str(trace) || !num(ts) || !str(rev)) return undefined;
  const common = { trace, ts, rev, ...text('span', item.span) };
  if (t === 'req' && str(item.method) && str(item.route) && num(item.status) && num(item.dur))
    return {
      ...common,
      t,
      method: item.method,
      route: item.route,
      status: item.status,
      dur: item.dur,
      ...numeric('calls', item.calls),
    };
  if (
    t === 'job' &&
    JOB_KINDS.has(item.kind) &&
    str(item.name) &&
    (item.status === 'ok' || item.status === 'error') &&
    num(item.dur)
  )
    return {
      ...common,
      t,
      kind: item.kind as JobKind,
      name: item.name,
      status: item.status,
      dur: item.dur,
      ...numeric('calls', item.calls),
    };
  if (t === 'view' && str(item.route))
    return { ...common, t, route: item.route, ...numeric('fcp', item.fcp) };
  return undefined;
}

// ---------------------------------------------------------------------------
// Session rows (the ingest's)
// ---------------------------------------------------------------------------

/**
 * A session list row as read, with its session id; `pending` for one the first view's write hasn't
 * reached yet (another beacon's landed first: no view of it is written yet, so the list doesn't
 * show it); undefined for one this code can't read.
 */
export function sessionOfItem(
  item: Item,
): { readonly sid: string; readonly row: SessionListRow } | 'pending' | undefined {
  if (!str(item.sk)) return undefined;
  if (item.start === undefined) return 'pending';
  if (!num(item.start) || (item.views !== undefined && !(item.views instanceof Set))) return undefined;
  const count = (v: unknown) => (num(v) ? v : 0);
  return {
    sid: listKeys.id(item.sk),
    row: {
      start: item.start,
      last: num(item.last) ? item.last : item.start,
      pages: count(item.pages),
      events: count(item.events),
      errors: count(item.errors),
      ...(item.replay === true ? { replay: true } : {}),
      entry: str(item.entry) ? item.entry : '',
      ...text('ch', item.ch),
      ...text('ref', item.ref),
      ...text('country', item.country),
      ...text('dev', item.dev),
      ...text('br', item.br),
      ...text('os', item.os),
      ...text('user', item.user),
      ...(item.views instanceof Set ? { views: new Set([...(item.views as Set<unknown>)].filter(str)) } : {}),
      ...(item.more === true ? { more: true } : {}),
      ttl: count(item.ttl),
    },
  };
}

/** What a session did in a range: its first view there, its views there and their routes. */
export interface SessionInRange {
  readonly start: number;
  readonly pages: number;
  /** `routeHash` of the routes viewed there; `partial` when its row didn't keep every view's. */
  readonly routes: ReadonlySet<string>;
  readonly partial: boolean;
}

/**
 * A session's views in `from`..`to`, as Logs Insights lists sessions (`sessionsQuery`: those with a
 * view in the range, by their first there): `none` when it had none; `unsure` when its row can't
 * tell (it had more views than it keeps, and isn't wholly in the range), with the latest its first
 * view there could be.
 */
export function sessionInRange(
  row: SessionListRow,
  from: number,
  to: number,
): SessionInRange | 'none' | { readonly unsure: number } {
  // Its views are between its first view and its last line.
  if (row.start > to || row.last < from) return 'none';
  const views = [...(row.views ?? [])]
    .flatMap((v) => parseSessionListView(v) ?? [])
    .toSorted((a, b) => a.ts - b.ts);
  const hits = views.filter((v) => v.ts >= from && v.ts <= to);
  if (!row.more) {
    if (hits.length === 0) return 'none';
    return {
      start: hits[0]!.ts,
      // Two views in one millisecond are one entry: a range with all of them has them all.
      pages: hits.length === views.length ? row.pages : hits.length,
      routes: new Set(hits.map((v) => v.route)),
      partial: false,
    };
  }
  // Views past the first `SESSION_LIST_VIEWS` aren't kept: a session wholly in the range has every one there.
  if (row.start >= from && row.last <= to)
    return { start: row.start, pages: row.pages, routes: new Set(views.map((v) => v.route)), partial: true };
  return { unsure: hits[0]?.ts ?? Math.min(to, row.last) };
}

/**
 * Whether a session passes session filters, as the Insights path selects them (`sessionsQuery`,
 * `sessionsWithQuery`): an error line, a replay line, the user, country and device its views carry,
 * a view of the page in the range. Undefined when the row can't tell (the page may be among the
 * views whose routes it didn't keep).
 */
export function sessionMatches(
  row: SessionListRow,
  seen: SessionInRange,
  f: SessionFilters | undefined,
): boolean | undefined {
  if (!f) return true;
  if (f.errors && !(row.errors > 0)) return false;
  if (f.replay && !row.replay) return false;
  if (f.user !== undefined && row.user !== f.user) return false;
  if (f.country !== undefined && row.country !== f.country) return false;
  if (f.device !== undefined && row.dev !== f.device) return false;
  if (f.page !== undefined && !seen.routes.has(routeHash(f.page))) return seen.partial ? undefined : false;
  return true;
}

/**
 * A session as the list shows it: what `sessionsOf` makes of the same session's lines in the range.
 * Its start and pages are its views in the range; its end its last line, cut at `to`; its counts
 * and replay the whole session's; and its referrer, carried by its first view, only when the range
 * has that view.
 */
export function sessionSummaryOf(
  sid: string,
  row: SessionListRow,
  seen: SessionInRange,
  to: number,
): SessionSummary {
  const end = Math.max(seen.start, Math.min(row.last, to));
  const opt = (k: 'ch' | 'ref' | 'country' | 'dev' | 'br' | 'os' | 'user') => (row[k] ? { [k]: row[k] } : {});
  return {
    sid,
    start: new Date(seen.start).toISOString(),
    end: new Date(end).toISOString(),
    durationMs: end - seen.start,
    pages: seen.pages,
    entry: row.entry,
    ...opt('ch'),
    ...(seen.start === row.start ? opt('ref') : {}),
    ...opt('country'),
    ...opt('dev'),
    ...opt('br'),
    ...opt('os'),
    ...opt('user'),
    errors: row.errors,
    events: row.events,
    replay: row.replay === true,
  };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** One page of a partition's rows, newest first, and where the next starts. */
export interface ListPage {
  readonly items: ReadonlyArray<Item>;
  readonly next?: Record<string, unknown> | undefined;
}

/** The table's side of a list read. */
export interface ListReader {
  /** The list's `since` (epoch ms), or undefined while it has none. */
  readonly since: (list: ListName) => Effect.Effect<number | undefined, AwsError>;
  /** The days from `oldest` to `newest` (`YYYY-MM-DD`) the stage's list may miss rows of. */
  readonly gaps: (
    list: ListName,
    app: string,
    stage: string,
    oldest: string,
    newest: string,
  ) => Effect.Effect<ReadonlySet<string>, AwsError>;
  /** A partition's rows with sort keys in `between`, newest first. */
  readonly page: (o: {
    readonly pk: string;
    readonly between: readonly [string, string];
    readonly limit: number;
    readonly start?: Record<string, unknown> | undefined;
  }) => Effect.Effect<ListPage, AwsError>;
}

/**
 * Reads partitions' rows newest first, handing each to `take` until it answers false (`done`), or
 * there are none left (`done`), or `budget` rows were read first (`over`). Partitions are read in
 * order, a day's pages one after another; past the first, several days' first pages are asked for
 * at once (more each time, up to `WAVE`), so a quiet stage's week is a few round trips.
 */
export const readNewestFirst = (o: {
  readonly reader: ListReader;
  readonly partitions: ReadonlyArray<string>;
  readonly between: readonly [string, string];
  readonly budget: number;
  readonly pageSize: number;
  readonly take: (item: Item) => boolean;
}): Effect.Effect<'done' | 'over', AwsError> =>
  Effect.gen(function* () {
    let left = o.budget;
    let wave = 1;
    for (let i = 0; i < o.partitions.length;) {
      if (left <= 0) return 'over';
      const pks = o.partitions.slice(i, i + wave);
      const share = Math.max(1, Math.min(o.pageSize, Math.floor(left / pks.length)));
      const firsts = yield* Effect.forEach(
        pks,
        (pk) => o.reader.page({ pk, between: o.between, limit: share }),
        { concurrency: 'unbounded' },
      );
      for (const [j, pk] of pks.entries()) {
        let page = firsts[j]!;
        for (;;) {
          left -= page.items.length;
          for (const item of page.items) if (!o.take(item)) return 'done';
          if (!page.next) break;
          if (left <= 0) return 'over';
          page = yield* o.reader.page({
            pk,
            between: o.between,
            limit: Math.min(o.pageSize, left),
            start: page.next,
          });
        }
      }
      i += pks.length;
      wave = Math.min(wave * 2, WAVE);
    }
    return 'done';
  });

/** The days of `from`..`to` that can hold rows, newest first: none older than the longest a row is kept. */
const daysOf = (from: number, to: number, now: number, keepDays: number) =>
  listKeys.days(Math.max(from, now - (keepDays + 1) * DAY_MS), to);

/**
 * The list's `since`, and whether any of `days` is a gap (both read at once): what a read of them
 * needs before it can answer from the list.
 */
const coverage = (
  reader: ListReader,
  list: ListName,
  o: { readonly app: string; readonly stage: string },
  days: ReadonlyArray<string>,
) =>
  Effect.map(
    Effect.all(
      [
        reader.since(list),
        days.length ? reader.gaps(list, o.app, o.stage, days.at(-1)!, days[0]!) : Effect.succeed(new Set()),
      ],
      { concurrency: 'unbounded' },
    ),
    ([since, gaps]) => ({ since, gapped: days.some((d) => gaps.has(d)) }),
  );

/**
 * Root lines newest first, as `Logs.traces` answers them from Logs Insights (`tracesQuery`, the
 * `limit` newest, `truncated` when more matched), from the trace list; none when it can't answer.
 */
export const listTraces = Effect.fnUntraced(function* (
  reader: ListReader,
  platform: PlatformConfig,
  o: {
    readonly app: string;
    readonly stage: string;
    readonly from: number;
    readonly to: number;
    readonly filters?: TraceFilters | undefined;
    readonly limit: number;
  },
) {
  if (!stageListed(o.app, o.stage) || o.from > o.to) return Option.none<TracesResponse>();
  const now = yield* Clock.currentTimeMillis;
  const keep = Math.max(logRetentionDays(platform, o.stage), analyticsRetentionDays(platform, o.stage));
  const days = daysOf(o.from, o.to, now, keep);
  const { since, gapped } = yield* coverage(reader, 'traces', o, days);
  if (since === undefined || o.from < since || gapped) return Option.none<TracesResponse>();
  const matched: TraceRoot[] = [];
  const filtered = Object.values(o.filters ?? {}).some((v) => v !== undefined);
  let unreadable = false;
  const read = yield* readNewestFirst({
    reader,
    partitions: days.map((day) => telemetryKeys.traceList(o.app, o.stage, day)),
    between: listKeys.between(o.from, o.to),
    budget: LIST_BUDGET.traces,
    pageSize: filtered ? FILTERED_PAGE : o.limit + 1,
    take: (item) => {
      if (expired(item, now / 1000)) return true;
      const root = traceRootOfItem(item);
      // A row of a kind (or a shape) this code doesn't know: Insights reads its line.
      if (!root) {
        unreadable = true;
        return false;
      }
      if (rootMatches(root, o.filters)) matched.push(root);
      // One more than asked for tells whether there were more.
      return matched.length <= o.limit;
    },
  });
  if (read === 'over' || unreadable) return Option.none<TracesResponse>();
  return Option.some<TracesResponse>({
    traces: matched.slice(0, o.limit).map(rootSummary),
    truncated: matched.length > o.limit,
  });
});

/** The `size` latest of the items it's given by `start`, sorted, latest first. */
function latest<T extends { readonly start: number }>(size: number) {
  const items: T[] = [];
  return {
    items: (): ReadonlyArray<T> => items,
    /** The start an item needs to be among them: the `size`th latest's, none while there are fewer. */
    cut: () => (items.length < size ? Number.NEGATIVE_INFINITY : items.at(-1)!.start),
    add(item: T) {
      if (items.length >= size && item.start <= items.at(-1)!.start) return;
      let lo = 0;
      let hi = items.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (items[mid]!.start >= item.start) lo = mid + 1;
        else hi = mid;
      }
      items.splice(lo, 0, item);
      if (items.length > size) items.pop();
    },
  };
}

/**
 * Sessions with a view in `from`..`to`, latest first by their first view there, as
 * `Analytics.sessions` answers them from Logs Insights, from the session list; none when it can't
 * answer. A row's key is the ingest's time of the session's first view: a session with a view in
 * the range started up to `SESSION_MAX_MS` before it, and its first view line is up to
 * `BEACON_MAX_AGE_MS` before its key, so the read covers keys from that much before `from` to
 * that much after `to`.
 */
export const listSessions = Effect.fnUntraced(function* (
  reader: ListReader,
  platform: PlatformConfig,
  o: {
    readonly app: string;
    readonly stage: string;
    readonly from: number;
    readonly to: number;
    readonly filters?: SessionFilters | undefined;
    readonly limit: number;
  },
) {
  if (o.from > o.to) return Option.none<SessionSummary[]>();
  const now = yield* Clock.currentTimeMillis;
  const lo = o.from - SESSION_MAX_MS;
  const hi = o.to + BEACON_MAX_AGE_MS;
  const days = daysOf(lo, hi, now, analyticsRetentionDays(platform, o.stage));
  const { since, gapped } = yield* coverage(reader, 'sessions', o, days);
  if (since === undefined || lo < since || gapped) return Option.none<SessionSummary[]>();
  const listed = latest<{
    readonly start: number;
    readonly sid: string;
    readonly row: SessionListRow;
    readonly seen: SessionInRange;
  }>(o.limit);
  // The latest a session the row couldn't tell about may have had its first view in the range.
  let unsure: number | undefined;
  let unreadable = false;
  const read = yield* readNewestFirst({
    reader,
    partitions: days.map((day) => telemetryKeys.sessionList(o.app, o.stage, day)),
    between: listKeys.between(lo, hi),
    budget: LIST_BUDGET.sessions,
    // Every row of the keys' range is read: one that started long before can have the latest view.
    pageSize: FILTERED_PAGE,
    take: (item) => {
      if (expired(item, now / 1000)) return true;
      const found = sessionOfItem(item);
      if (found === undefined) {
        unreadable = true;
        return false;
      }
      if (found === 'pending') return true;
      const seen = sessionInRange(found.row, o.from, o.to);
      if (seen === 'none') return true;
      if ('unsure' in seen) {
        unsure = Math.max(unsure ?? seen.unsure, seen.unsure);
        return true;
      }
      const passes = sessionMatches(found.row, seen, o.filters);
      if (passes === undefined) unsure = Math.max(unsure ?? seen.start, seen.start);
      else if (passes) listed.add({ start: seen.start, sid: found.sid, row: found.row, seen });
      return true;
    },
  });
  // A session the list can't judge leaves the answer to Insights only if it could be in it.
  if (read === 'over' || unreadable || (unsure !== undefined && unsure >= listed.cut()))
    return Option.none<SessionSummary[]>();
  return Option.some(listed.items().map((s) => sessionSummaryOf(s.sid, s.row, s.seen, o.to)));
});

/**
 * How long a list read may take: a few of its queries take tens of milliseconds, but a throttled
 * table's reads are retried with backoff (`Aws.ddb`), which Logs Insights answers faster.
 */
const LIST_READ_TIMEOUT = '3 seconds';

/** A list read that failed or took too long: the caller asks Logs Insights, and it is logged. */
export const orInsights = <A, R>(
  read: Effect.Effect<Option.Option<A>, AwsError, R>,
  what: string,
): Effect.Effect<Option.Option<A>, never, R> =>
  read.pipe(
    Effect.timeoutOrElse({
      duration: LIST_READ_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new AwsError({ code: 'Timeout', message: `took over ${LIST_READ_TIMEOUT}`, cause: undefined }),
        ),
    }),
    Effect.catchTag('AwsError', (e) =>
      Effect.as(
        Effect.logWarning(`the ${what} list failed; reading Logs Insights`).pipe(
          Effect.annotateLogs({ code: e.code, err: e.message }),
        ),
        Option.none<A>(),
      ),
    ),
  );

/** A `since` once read stays (it never changes); a missing one is asked again after this. */
const UNLISTED_TTL = Duration.minutes(1);

/** The telemetry table's side of list reads (`ListReader`), with `since` remembered. */
export const tableListReader = Effect.fnUntraced(function* (
  aws: Aws['Service'],
  table: Effect.Effect<string>,
) {
  const sinceCache = yield* Cache.makeWith(
    (list: ListName) =>
      Effect.flatMap(table, (TableName) =>
        tryAws(() =>
          aws.ddb().send(
            new GetCommand({
              TableName,
              Key: { pk: telemetryKeys.listedSince(list), sk: LISTED_SINCE_SK },
            }),
          ),
        ),
      ).pipe(Effect.map((res) => (num(res.Item?.since) ? res.Item.since : undefined))),
    {
      capacity: 2,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value !== undefined
          ? Duration.infinity
          : Exit.isSuccess(exit)
            ? UNLISTED_TTL
            : Duration.zero,
    },
  );
  const query = (o: {
    readonly pk: string;
    readonly between: readonly [string, string];
    readonly limit?: number;
    readonly newestFirst: boolean;
    readonly start?: Record<string, unknown> | undefined;
  }) =>
    Effect.flatMap(table, (TableName) =>
      tryAws(() =>
        aws.ddb().send(
          new QueryCommand({
            TableName,
            KeyConditionExpression: 'pk = :pk AND sk BETWEEN :a AND :b',
            ExpressionAttributeValues: { ':pk': o.pk, ':a': o.between[0], ':b': o.between[1] },
            ScanIndexForward: !o.newestFirst,
            ...(o.limit ? { Limit: o.limit } : {}),
            ...(o.start ? { ExclusiveStartKey: o.start } : {}),
          }),
        ),
      ),
    );
  return {
    since: (list) => Cache.get(sinceCache, list),
    // A stage's gaps are a few rows at most, one page.
    gaps: (list, app, stage, oldest, newest) =>
      Effect.map(
        query({
          pk: telemetryKeys.listGaps(list, app, stage),
          between: [oldest, newest],
          newestFirst: false,
        }),
        (res) => new Set((res.Items ?? []).map((i) => String(i.sk))),
      ),
    page: (o) =>
      Effect.map(query({ ...o, newestFirst: true }), (res) => ({
        items: res.Items ?? [],
        next: res.LastEvaluatedKey,
      })),
  } satisfies ListReader;
});

// ---------------------------------------------------------------------------
// Writing (the telemetry processor's trace rows)
// ---------------------------------------------------------------------------

/** BatchWriteItem takes 25 writes a call. */
const BATCH = 25;
/** Tries of a batch's writes DynamoDB leaves unprocessed (a throttled burst), with backoff between. */
const UNPROCESSED_TRIES = 8;
/** How long a log batch's trace list writes may take: those not done by then are given up on. */
const LIST_WRITE_TIMEOUT = '20 seconds';

/**
 * Records that the trace list has every root line from shortly after now (`LISTED_SINCE_MARGIN_MS`),
 * unless an earlier processor did: what its first rows are written after.
 */
export const markTracesListed = Effect.fnUntraced(function* (aws: Aws['Service'], table: string) {
  const Key = { pk: telemetryKeys.listedSince('traces'), sk: LISTED_SINCE_SK };
  // Read first: each warm processor asks once, and a read costs less of the table's capacity than
  // a conditional write that fails.
  if ((yield* tryAws(() => aws.ddb().send(new GetCommand({ TableName: table, Key })))).Item) return;
  const since = (yield* Clock.currentTimeMillis) + LISTED_SINCE_MARGIN_MS;
  yield* tryAws(() =>
    aws.ddb().send(
      new PutCommand({
        TableName: table,
        Item: { ...Key, since },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    ),
  ).pipe(Effect.catchIf(AwsError.is('ConditionalCheckFailedException'), () => Effect.void));
});

/**
 * Puts trace list rows, 25 a call, again for those DynamoDB leaves unprocessed (a throttled
 * burst). Never fails: answers the rows it couldn't put, or gave up on after `LIST_WRITE_TIMEOUT`
 * (a call's 25 whole, as some may be in), and the last error.
 */
export const writeTraceList = (aws: Aws['Service'], table: string, items: ReadonlyArray<TraceListItem>) => {
  const chunks: TraceListItem[][] = [];
  for (let i = 0; i < items.length; i += BATCH) chunks.push(items.slice(i, i + BATCH));
  const written = new Set<number>();
  let error: AwsError | undefined;
  const put = (chunk: ReadonlyArray<TraceListItem>) =>
    Effect.gen(function* () {
      let pending: ReadonlyArray<Record<string, unknown>> = chunk.map((Item) => ({ PutRequest: { Item } }));
      for (let attempt = 1; pending.length > 0 && attempt <= UNPROCESSED_TRIES; attempt++) {
        if (attempt > 1) yield* Effect.sleep(backoff(attempt));
        const res = yield* tryAws(() =>
          aws.ddb().send(new BatchWriteCommand({ RequestItems: { [table]: pending as never } })),
        );
        pending = res.UnprocessedItems?.[table] ?? [];
      }
      return pending.length;
    }).pipe(
      Effect.flatMap((left) =>
        left === 0
          ? Effect.void
          : Effect.fail(
              new AwsError({
                code: 'UnprocessedItems',
                message: `DynamoDB left ${left} trace list rows unprocessed after ${UNPROCESSED_TRIES} tries`,
                cause: undefined,
              }),
            ),
      ),
    );
  return Effect.forEach(
    chunks,
    (chunk, i) =>
      put(chunk).pipe(
        Effect.tap(() => Effect.sync(() => written.add(i))),
        Effect.catchTag('AwsError', (e) => Effect.sync(() => void (error = e))),
      ),
    { concurrency: 4, discard: true },
  ).pipe(
    Effect.timeoutOrElse({
      duration: LIST_WRITE_TIMEOUT,
      orElse: () =>
        Effect.sync(() => {
          error = new AwsError({
            code: 'Timeout',
            message: `took over ${LIST_WRITE_TIMEOUT}`,
            cause: undefined,
          });
        }),
    }),
    Effect.map(() => ({ unwritten: chunks.filter((_, i) => !written.has(i)).flat(), error })),
  );
};

/** A row of `telemetryKeys.listGaps`: a day of a stage's list that may miss rows. */
export interface ListGap {
  readonly pk: string;
  /** The day, `YYYY-MM-DD`. */
  readonly sk: string;
  /** Epoch seconds: past the TTL of every row of that day it covers. */
  readonly ttl: number;
}

/** The gaps trace list rows that weren't written leave: their stages' days. */
export function traceListGaps(items: ReadonlyArray<TraceListItem>): ListGap[] {
  const gaps = new Map<string, ListGap>();
  for (const item of items) {
    const [, app = '', stage = '', day = ''] = item.pk.split('#');
    const pk = telemetryKeys.listGaps('traces', app, stage);
    const key = `${pk}\u0000${day}`;
    const ttl = Math.max(gaps.get(key)?.ttl ?? 0, item.ttl + 86_400);
    gaps.set(key, { pk, sk: day, ttl });
  }
  return [...gaps.values()];
}

/** Puts gap rows (each is idempotent). */
export const writeListGaps = (aws: Aws['Service'], table: string, gaps: ReadonlyArray<ListGap>) =>
  Effect.forEach(
    gaps,
    (Item) => tryAws(() => aws.ddb().send(new PutCommand({ TableName: table, Item: { ...Item } }))),
    { concurrency: 4, discard: true },
  );

/** The wait before a batch's `attempt`th try: exponential from 50 ms, at most 2 s, jittered. */
const backoff = (attempt: number) =>
  Duration.millis(Math.min(2_000, 50 * 2 ** (attempt - 2)) * (0.5 + Math.random() / 2));
