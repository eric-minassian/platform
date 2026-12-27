/**
 * Reads of a stage's traces: the requests, jobs and page views that started
 * one over a window, and the stage's jobs (to filter by).
 */
import {
  FacetCount,
  JobsResponse,
  QUERY_RESOLUTION_MS,
  QueryResolution,
  type SeriesQuery,
  type SeriesResponse,
  type StatusClass,
  TraceFilters,
  TraceSummary,
  TracesResponse,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Clock, Effect, Layer, Option, Schema } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { resolveWindow } from '#domain/time';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { TracesTag } from './trace.ts';
import { apiWindow, ConsoleTag, followLive, shownUntil, WindowArgs } from './window.ts';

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
  tags: [ConsoleTag, TracesTag],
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
  tags: [ConsoleTag],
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

// ---------------------------------------------------------------------------
// Requests: every page of them, how many over the window, and by what
// ---------------------------------------------------------------------------

const requestArgs = {
  app: AppName,
  stage: StageName,
  window: WindowArgs,
  q: Schema.optional(Schema.String),
  f: Schema.optional(TraceFilters),
};

/** The search as the API takes it: nothing for no text or no filters. */
const search = (q: string | undefined, f: TraceFilters | undefined) => ({
  ...(q === undefined || q === '' ? {} : { q }),
  ...(hasTraceFilters(f) ? { f } : {}),
});

/** When a window read at `now` starts. */
const startOf = (window: WindowArgs, now: number) =>
  window.from === undefined ? resolveWindow({ range: window.range }, now).from : Number(window.from);

/** A row's identity: a page view, the requests its page made and the jobs they queued share a trace. */
export const requestId = (t: Pick<TraceSummary, 'trace' | 'kind' | 'ts'>): string =>
  t.kind === 'view' ? t.trace : `${t.trace}.${Date.parse(t.ts)}`;

/** When a row's line was written, which its page is read by: a request logs as it ends. */
const loggedAt = (t: TraceSummary) => Date.parse(t.ts) + (t.kind === 'view' ? 0 : Math.ceil(t.dur));

const REQUEST_PAGE = 50;

export const RequestsPage = Schema.Struct({
  traces: Schema.Array(TraceSummary),
  /** The moment the page after it is read up to; none when this is the last. */
  older: Schema.optional(Schema.Finite),
  /** What it answers (`requestsAsked`): held rows of another window or search are on their way out. */
  asked: Schema.String,
});

export const requestsAsked = (args: {
  readonly window: WindowArgs;
  readonly q?: string | undefined;
  readonly f?: TraceFilters | undefined;
}): string => {
  const { range, from, to } = args.window;
  return JSON.stringify([range, from, to, search(args.q, args.f)]);
};

/** Requests, runs and page views over the window, newest first, a page at a time. */
export class ListRequests extends Query.InfiniteService<ListRequests>()('console/traces/ListRequests', {
  args: requestArgs,
  page: RequestsPage,
  items: (page) => page.traces,
  key: (t) => requestId(t),
  error: ApiFailure,
  cursor: Schema.Finite,
  next: (last) => Option.fromNullishOr(last.older),
  staleTime: '30 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, TracesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(ConsoleClient, ({ api, call }) =>
      Effect.fnUntraced(function* ({ app, stage, window, q, f }, cursor) {
        const now = yield* Clock.currentTimeMillis;
        const asked = requestsAsked({ window, q, f });
        const until = Option.getOrUndefined(cursor);
        const { traces, truncated } = yield* call(
          api.observe.traces({
            params: { app },
            query: {
              stage,
              ...(until === undefined
                ? apiWindow(window)
                : { from: String(startOf(window, now)), to: String(until) }),
              ...search(q, f),
              limit: REQUEST_PAGE,
            },
          }),
        );
        const last = traces.at(-1);
        if (!truncated || last === undefined) return { traces, asked };
        // The window's ends are inclusive: a row of the same moment is read again and dropped by its
        // key, and a moment with more rows than a page is stepped over.
        const older = loggedAt(last);
        return { traces, asked, older: until === undefined ? older : Math.min(older, until - 1) };
      }),
    ),
  );
}

/**
 * Whether the stage's rollups count what the filters pick. They have a request's route and status
 * and a job's name and outcome, by the minute; not its text, deployment, duration or trace, nor a
 * route by any method.
 */
export const rollupsCount = (q: string | undefined, f: TraceFilters | undefined): boolean =>
  (q === undefined || q === '') &&
  !f?.revs?.length &&
  f?.trace === undefined &&
  f?.next === undefined &&
  f?.minMs === undefined &&
  !f?.recorded &&
  !f?.routes?.some((route) => route.startsWith('/'));

/** The most rows read to be counted, where the rollups can't. */
const COUNTED_ROWS = 1_000;

/** The kinds of row the filters leave, as the trace list picks them. */
const kindsOf = (f: TraceFilters) => {
  const named = Boolean(f.routes?.length || f.jobs?.length);
  const wants = (kind: TraceSummary['kind']) => f.kind === undefined || f.kind === kind;
  return {
    req: wants('req') && (!named || Boolean(f.routes?.length)),
    job: wants('job') && !f.status?.length && (!named || Boolean(f.jobs?.length)),
    view: wants('view') && !named && !f.status?.length && f.outcome === undefined,
  };
};

const isFailedClass = (status: string) => status === '5xx';
/** Whether the status and outcome filters leave a class of request. */
const classPasses = (f: TraceFilters, status: string) =>
  (!f.status?.length || f.status.includes(status as StatusClass)) &&
  (f.outcome === undefined || (f.outcome === 'error') === isFailedClass(status));

export const RequestVolume = Schema.Struct({
  /** The moment the window runs to, and now, as it was read. */
  at: Schema.Finite,
  now: Schema.Finite,
  res: QueryResolution,
  timestamps: Schema.Array(Schema.Finite),
  /** Per bucket: what failed (5xx requests and failed runs), and the rest. */
  failed: Schema.Array(Schema.Finite),
  rest: Schema.Array(Schema.Finite),
  /** Counted from the newest rows alone, back to this moment: more matched than were read. */
  since: Schema.NullOr(Schema.Finite),
});
export type RequestVolume = typeof RequestVolume.Type;

/**
 * How many requests, runs and page views the window has, by whether they failed: from the stage's
 * rollups, or, for filters those can't answer, from the rows themselves (`COUNTED_ROWS` at most).
 */
export class GetRequestVolume extends Query.Service<GetRequestVolume>()('console/traces/GetRequestVolume', {
  args: { ...requestArgs, res: QueryResolution },
  success: RequestVolume,
  error: ApiFailure,
  staleTime: '30 seconds',
  refetchInterval: followLive,
  tags: [ConsoleTag, TracesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(ConsoleClient, ({ api, call }) =>
      Effect.fnUntraced(function* ({ app, stage, window, res, q, f = {} }) {
        const now = yield* Clock.currentTimeMillis;
        const at = shownUntil(window, now);
        const step = QUERY_RESOLUTION_MS[res];
        if (!rollupsCount(q, f)) {
          const { traces, truncated } = yield* call(
            api.observe.traces({
              params: { app },
              query: { stage, ...apiWindow(window), ...search(q, f), limit: COUNTED_ROWS },
            }),
          );
          const first = Math.floor(startOf(window, now) / step) * step;
          const buckets = Math.max(1, Math.ceil((at - first) / step));
          const failed = Array.from({ length: buckets }, () => 0);
          const rest = Array.from({ length: buckets }, () => 0);
          for (const t of traces) {
            const i = Math.floor((loggedAt(t) - first) / step);
            if (i < 0 || i >= buckets) continue;
            const counts = t.failed ? failed : rest;
            counts[i] = counts[i]! + 1;
          }
          const last = traces.at(-1);
          return {
            at,
            now,
            res,
            timestamps: Array.from({ length: buckets }, (_, i) => first + i * step),
            failed,
            rest,
            since: truncated && last !== undefined ? loggedAt(last) : null,
          };
        }
        const read = (query: SeriesQuery) =>
          call(
            api.observe.series({ params: { app }, query: { stage, ...apiWindow(window), res, q: query } }),
          );
        const kinds = kindsOf(f);
        const [requests, jobs, views] = yield* Effect.all(
          [
            kinds.req
              ? read({
                  metric: 'requests',
                  stat: 'count',
                  groupBy: 'status',
                  ...(f.routes?.length ? { filter: { routes: f.routes } } : {}),
                })
              : Effect.succeed(undefined),
            kinds.job
              ? read({
                  metric: 'jobs',
                  stat: 'count',
                  groupBy: 'outcome',
                  ...(f.jobs?.length ? { filter: { jobs: f.jobs } } : {}),
                })
              : Effect.succeed(undefined),
            kinds.view ? read({ metric: 'browser_views', stat: 'count' }) : Effect.succeed(undefined),
          ],
          { concurrency: 'unbounded' },
        );
        const answered: SeriesResponse | undefined = requests ?? jobs ?? views;
        // Minutes are kept for days and hours for months, so an old window is answered in wider buckets
        // than asked: all of them alike, as they're one stage's over one window.
        const buckets = answered?.res ?? res;
        const timestamps = (answered?.timestamps ?? []).map((t) => Date.parse(t));
        const failed = timestamps.map(() => 0);
        const rest = timestamps.map(() => 0);
        const add = (answer: SeriesResponse | undefined, passes: (key: string) => boolean, bad: string) => {
          for (const line of answer?.series ?? []) {
            if (!passes(line.key)) continue;
            const counts = line.key === bad ? failed : rest;
            line.values.forEach((n, i) => {
              if (i < counts.length) counts[i] = counts[i]! + (n ?? 0);
            });
          }
        };
        add(requests, (key) => classPasses(f, key), '5xx');
        add(jobs, (key) => f.outcome === undefined || f.outcome === key, 'error');
        add(views, () => true, '');
        return { at, now, res: buckets, timestamps, failed, rest, since: null };
      }),
    ),
  );
}

/** What the filters' values would each leave, each list counted without its own filter. */
export const RequestFacets = Schema.Struct({
  outcomes: Schema.Array(FacetCount),
  status: Schema.Array(FacetCount),
  /** By the kind of trace: `req`, `job`, `view`. */
  kinds: Schema.Array(FacetCount),
  routes: Schema.Array(FacetCount),
  jobs: Schema.Array(FacetCount),
});
export type RequestFacets = typeof RequestFacets.Type;

/**
 * The values requests can be filtered by, with how many rows of the window each would leave, from
 * the stage's rollups. Filters those don't count by are left out of the figures; the page leaves
 * the figures out then (`rollupsCount`).
 */
export class GetRequestFacets extends Query.Service<GetRequestFacets>()('console/traces/GetRequestFacets', {
  args: { app: AppName, stage: StageName, window: WindowArgs, f: Schema.optional(TraceFilters) },
  success: RequestFacets,
  error: ApiFailure,
  staleTime: '30 seconds',
  tags: [ConsoleTag, TracesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(ConsoleClient, ({ api, call }) =>
      Effect.fnUntraced(function* ({ app, stage, window, f = {} }) {
        const at = { params: { app }, query: { stage, ...apiWindow(window) } };
        const read = (query: SeriesQuery) =>
          call(api.observe.series({ params: at.params, query: { ...at.query, q: query } }));
        const byRoute = f.routes?.filter((route) => !route.startsWith('/')) ?? [];
        const [routes, jobs, statuses, views] = yield* Effect.all(
          [
            call(api.observe.routes(at)),
            call(api.observe.jobs(at)),
            read({
              metric: 'requests',
              stat: 'count',
              groupBy: 'status',
              ...(byRoute.length ? { filter: { routes: byRoute } } : {}),
            }),
            read({ metric: 'browser_views', stat: 'count' }),
          ],
          { concurrency: 'unbounded' },
        );
        // A route's 2xx and 3xx aren't told apart in its figures: asked for one alone, it's counted.
        const split = (f.status ?? []).some((c) => c === '2xx') !== (f.status ?? []).some((c) => c === '3xx');
        const passing = split
          ? yield* read({
              metric: 'requests',
              stat: 'count',
              groupBy: 'route',
              filter: { status: f.status! },
            })
          : undefined;
        const sum = (values: ReadonlyArray<number | null>) =>
          values.reduce<number>((n, v) => n + (v ?? 0), 0);
        const named = Boolean(f.routes?.length || f.jobs?.length);
        const wants = (kind: TraceSummary['kind']) => f.kind === undefined || f.kind === kind;
        const calls = f.status?.length ? 0 : 1;

        const status = statuses.series.map((line) => ({ value: line.key, count: sum(line.values) }));
        const requests = !named || f.routes?.length ? status : [];
        const runs = jobs.jobs.filter((j) => !named || (f.jobs ?? []).includes(`${j.kind}:${j.name}`));
        const total = (counts: ReadonlyArray<{ readonly count: number }>) =>
          counts.reduce((n, c) => n + c.count, 0);
        const ran = (outcome: TraceFilters['outcome'], list = runs) =>
          list.reduce((n, j) => n + (outcome === 'ok' ? 0 : j.error) + (outcome === 'error' ? 0 : j.ok), 0);
        const outcome = (failed: boolean) =>
          (wants('req')
            ? total(
                requests.filter(
                  (c) =>
                    isFailedClass(c.value) === failed &&
                    (!f.status?.length || f.status.includes(c.value as StatusClass)),
                ),
              )
            : 0) + (wants('job') ? calls * ran(failed ? 'error' : 'ok') : 0);
        return {
          outcomes: [
            { value: 'error', count: outcome(true) },
            { value: 'ok', count: outcome(false) },
          ],
          status: ['2xx', '3xx', '4xx', '5xx'].map((value) => ({
            value,
            count:
              wants('req') && (f.outcome === undefined || (f.outcome === 'error') === isFailedClass(value))
                ? (requests.find((c) => c.value === value)?.count ?? 0)
                : 0,
          })),
          kinds: [
            { value: 'req', count: total(requests.filter((c) => classPasses(f, c.value))) },
            { value: 'job', count: calls * ran(f.outcome) },
            {
              value: 'view',
              count:
                named || f.status?.length || f.outcome !== undefined
                  ? 0
                  : total(views.series.map((line) => ({ count: sum(line.values) }))),
            },
          ],
          routes: routes.flatMap((r) => {
            const value = `${r.method} ${r.route}`;
            if (!wants('req')) return [{ value, count: 0 }];
            if (passing !== undefined) {
              const line = passing.series.find((s) => s.key === value);
              // The busiest ten are counted; past those, how many isn't known.
              return line === undefined && passing.series.length >= 10
                ? []
                : [{ value, count: line === undefined ? 0 : sum(line.values) }];
            }
            const classes: Array<readonly [boolean, number]> = [
              [classPasses(f, '2xx'), r.req - r.s4xx - r.s5xx],
              [classPasses(f, '4xx'), r.s4xx],
              [classPasses(f, '5xx'), r.s5xx],
            ];
            return [{ value, count: classes.reduce((n, [passes, count]) => n + (passes ? count : 0), 0) }];
          }),
          jobs: jobs.jobs.map((j) => ({
            value: `${j.kind}:${j.name}`,
            count: wants('job') ? calls * ran(f.outcome, [j]) : 0,
          })),
        };
      }),
    ),
  );
}

export const TracesLive = Layer.mergeAll(
  ListTraces.layer,
  ListJobStats.layer,
  ListRequests.layer,
  GetRequestVolume.layer,
  GetRequestFacets.layer,
);
