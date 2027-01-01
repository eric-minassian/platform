import {
  checkSeriesQuery,
  CustomMetricsResponse,
  DataCollections,
  DataPage,
  describeQuery,
  ErrorGroup,
  ErrorOccurrencesResponse,
  InsightsResponse,
  JobStats,
  LimitsResponse,
  LogContextResponse,
  type LogFilters,
  type LogLevelName,
  LogLine,
  LogsResponse,
  METRIC_STATS,
  MetricsResponse,
  QueryResolution,
  QueueStats,
  RealtimeStatsResponse,
  RouteStats,
  STATUS_CLASSES,
  type SeriesFilter,
  SeriesGroupBy,
  SeriesMetric,
  SeriesOutcome,
  type SeriesQuery,
  SeriesResponse,
  SeriesStat,
  SLOW_TRACE_MS,
  type StatusClass,
  StorageResponse,
  type TelemetryEvent,
  type TraceFilters,
  TraceResponse,
  TracesResponse,
  TRACE_SAMPLE_RATE,
  type Vital,
  VITALS,
} from '@ericminassian/platform-core';
import type { StageName, StageStream } from '@ericminassian/platform-core/platform-api';
import type { Command } from 'commander';
import { Effect, Schema, Stream } from 'effect';
import pc from 'picocolors';
import { Api } from '../api.ts';
import { formatDuration, formatEvent } from '../dev/pretty.ts';
import { targetApp, targetStage } from '../runtime/project.ts';
import { CliError, EXIT, formatBytes, Output, sparkline, table } from '../util/output.ts';
import { shortTime, sinceRange } from '../util/time.ts';
import { formatBrowserEvent } from './analytics.ts';
import { action, collect, type CommonOpts, oneOf, usage, wholeNumber, withTarget } from './common.ts';

/**
 * `plat metrics`' custom metrics: a `metrics.count` metric (unit `count`)
 * by its total, a `metrics.value` one by its average too, each over time.
 */
export function formatCustomMetrics(metrics: CustomMetricsResponse['metrics']): string[] {
  const n = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(2));
  return [
    pc.bold('custom metrics'),
    table(
      metrics.map((m) => {
        const count = m.unit === 'count';
        return {
          metric: m.name,
          unit: count ? '' : (m.unit ?? ''),
          total: n(m.sum),
          average: count || !m.count ? '-' : n(m.sum / m.count),
          recorded: m.count,
          'over time': sparkline(m.points.map((p) => (count ? p.sum : p.count ? p.sum / p.count : null))),
        };
      }),
    ),
  ];
}

/** `plat metrics`' rate limits: checks per limit, most denied first, with denials over time. */
export function formatLimits(limits: LimitsResponse['limits']): string[] {
  const pct = (denied: number, total: number) => (total ? `${((denied / total) * 100).toFixed(1)}%` : '-');
  return [
    pc.bold('rate limits'),
    table(
      limits.map((l) => ({
        limit: l.name,
        allowed: l.allowed,
        denied: l.denied ? pc.yellow(String(l.denied)) : 0,
        'denied %': pct(l.denied, l.allowed + l.denied),
        'denied over time': sparkline(l.points.map((p) => p.denied)),
      })),
    ),
  ];
}

/** The flags that make one explorer query (`plat metrics --metric`, `plat alerts create`). */
export interface SeriesFlags {
  metric?: string;
  stat?: string;
  filter?: string[];
  by?: string;
}

/**
 * `--filter key=value` flags as a query's filter: `route`, `status`, `job`
 * and `name` may repeat (any of them matches), `outcome`, `measure` and
 * `vital` can't.
 */
export const parseSeriesFilter = Effect.fnUntraced(function* (
  pairs: readonly string[],
): Effect.fn.Return<SeriesFilter | undefined, CliError> {
  const routes: string[] = [];
  const status: StatusClass[] = [];
  const jobs: string[] = [];
  const names: string[] = [];
  let outcome: SeriesOutcome | undefined;
  let measure: string | undefined;
  let vital: Vital | undefined;
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    const key = pair.slice(0, Math.max(at, 0)).trim();
    const value = pair.slice(at + 1).trim();
    if (at <= 0 || !value) return yield* usage(`--filter expects key=value, got "${pair}"`);
    if (key === 'route') routes.push(value);
    else if (key === 'status') status.push(yield* oneOf(STATUS_CLASSES, value, 'status'));
    else if (key === 'job') jobs.push(value);
    else if (key === 'name') names.push(value);
    else if ((key === 'outcome' && outcome) || (key === 'measure' && measure) || (key === 'vital' && vital))
      return yield* usage(`--filter ${key} can be given once`);
    else if (key === 'outcome') outcome = yield* oneOf(SeriesOutcome.literals, value, 'outcome');
    else if (key === 'measure') measure = value;
    else if (key === 'vital') vital = yield* oneOf(VITALS, value, 'vital');
    else
      return yield* usage(
        `--filter keys are route, status, job, name, outcome, measure and vital, not "${key}"`,
      );
  }
  const filter: SeriesFilter = {
    ...(routes.length ? { routes } : {}),
    ...(status.length ? { status } : {}),
    ...(jobs.length ? { jobs } : {}),
    ...(names.length ? { names } : {}),
    ...(outcome ? { outcome } : {}),
    ...(measure ? { measure } : {}),
    ...(vital ? { vital } : {}),
  };
  return Object.keys(filter).length ? filter : undefined;
});

/**
 * The query the flags describe, checked as the API would (`alert`: as a
 * rule's). Over `base` (a rule being changed), what isn't given stays as it
 * was while the metric does.
 */
export const seriesQueryOf = Effect.fnUntraced(function* (
  flags: SeriesFlags,
  options: { readonly alert?: boolean; readonly base?: SeriesQuery } = {},
): Effect.fn.Return<SeriesQuery, CliError> {
  const { base } = options;
  const given = flags.metric ?? base?.metric;
  if (given === undefined) return yield* usage('--metric is required');
  const metric = yield* oneOf(SeriesMetric.literals, given, '--metric');
  const kept = metric === base?.metric ? base : undefined;
  const stat =
    flags.stat === undefined
      ? (kept?.stat ?? METRIC_STATS[metric][0]!)
      : yield* oneOf(SeriesStat.literals, flags.stat, '--stat');
  const filter = flags.filter?.length ? yield* parseSeriesFilter(flags.filter) : kept?.filter;
  const groupBy =
    flags.by === undefined ? kept?.groupBy : yield* oneOf(SeriesGroupBy.literals, flags.by, '--by');
  const query: SeriesQuery = { metric, stat, ...(filter ? { filter } : {}), ...(groupBy ? { groupBy } : {}) };
  const problem = checkSeriesQuery(query, options);
  if (problem) return yield* usage(problem);
  return query;
});

export const resolutionOf = (res: string): Effect.Effect<QueryResolution, CliError> =>
  oneOf(QueryResolution.literals, res, '--res');

const UNIT_SUFFIX: Record<string, string> = { percent: '%', ms: ' ms', per_second: '/s', count: '' };

/** A value with its unit: `2.5%`, `120 ms`, `0.4/s`, `12 usd`. */
export function formatSeriesValue(v: number | null | undefined, unit: string): string {
  if (v === null || v === undefined) return '-';
  const n = Number.isInteger(v) ? String(v) : String(Math.round(v * 100) / 100);
  return `${n}${UNIT_SUFFIX[unit] ?? ` ${unit}`}`;
}

/**
 * `plat metrics --metric`: what the query measures, then a line per series
 * with its total (counts and sums) or average, its highest bucket and a
 * sparkline, and why the answer differs from what was asked.
 */
export function formatSeries(r: SeriesResponse, query: SeriesQuery, heading: string): string {
  const additive = query.stat === 'count' || query.stat === 'sum' || query.stat === 'histogram';
  const unit = query.stat === 'histogram' ? 'count' : r.unit;
  const rows = r.series.map((s) => {
    const values = s.values.filter((v): v is number => v !== null);
    const total = values.reduce((a, b) => a + b, 0);
    return {
      series: s.key,
      [additive ? 'total' : 'avg']: values.length
        ? formatSeriesValue(additive ? total : total / values.length, unit)
        : '-',
      max: values.length ? formatSeriesValue(Math.max(...values), unit) : '-',
      'over time': sparkline([...s.values]),
    };
  });
  const lines = [
    heading,
    `${describeQuery(query)} ${pc.dim(`· ${r.res} buckets`)}`,
    '',
    rows.length ? table(rows) : pc.dim('(no data)'),
  ];
  if (query.stat === 'histogram') lines.push(pc.dim('each bucket’s latency histogram is in --json'));
  if (r.note) lines.push(pc.dim(`note: ${r.note}`));
  return lines.join('\n');
}

/** The epoch-ms range as the API's query takes it. */
const rangeQuery = (stage: StageName, range: { from: number; to: number }) => ({
  stage,
  from: String(range.from),
  to: String(range.to),
});

/** `plat metrics --json`: the stage's overview, each part as the API answered it. */
const MetricsDocument = Schema.Struct({
  metrics: MetricsResponse,
  routes: Schema.Array(RouteStats),
  jobs: Schema.Array(JobStats),
  queues: Schema.Array(QueueStats),
  realtime: Schema.optional(RealtimeStatsResponse),
  customMetrics: CustomMetricsResponse.fields.metrics,
  rateLimits: LimitsResponse.fields.limits,
});

/** Resolves when the process gets SIGINT (Ctrl-C), which then no longer ends it. */
const interrupted = Effect.callback<void>((resume) => {
  const stop = () => resume(Effect.void);
  process.once('SIGINT', stop);
  return Effect.sync(() => process.off('SIGINT', stop));
});

export function registerObserve(program: Command): void {
  withTarget(
    program
      .command('logs')
      .description('search recent logs (web, worker and browser); --follow streams live')
      .option('--since <duration>', 'how far back', '1h')
      .option('--filter <text>', 'only lines containing this text / CloudWatch filter pattern')
      .option('--stream <name>', "only web, worker or browser (the analytics agent's lines)")
      .option('--level <level>', 'only error, warn, info, debug or system lines (repeatable)', collectList)
      .option('--route <pattern>', 'only lines of this route, e.g. /api/items/:id (repeatable)', collect)
      .option('--status <class>', 'only lines with a 2xx, 3xx, 4xx or 5xx status (repeatable)', collectList)
      .option('--rev <deployment>', 'only lines from this deployment (repeatable)', collect)
      .option('--trace <id>', 'only lines of this trace')
      .option('--limit <n>', 'max lines, the newest ones (up to 1000)', '200')
      .option('--cursor <cursor>', 'continue from a previous page, with the same options')
      .option('-f, --follow', 'stream new lines (live tail)')
      .option('--around <time>', 'the lines around the one at this time (ISO or epoch ms; needs --stream)')
      .option('--context <n>', 'lines on each side with --around (default 50, up to 200)')
      .option('--insights <query>', 'run a Logs Insights query on the stage over --since and print its table')
      .option('--runtime', "include the Lambda runtime's own records (hidden by default)"),
  ).action(
    action(
      Effect.fn('logs')(function* (
        opts: CommonOpts &
          LogFilterOpts & {
            since: string;
            filter?: string;
            stream?: string;
            limit: string;
            cursor?: string;
            follow?: boolean;
            around?: string;
            context?: string;
            insights?: string;
            runtime?: boolean;
          },
      ) {
        const stream = opts.stream === undefined ? undefined : yield* logStream(opts.stream);
        const filters = yield* logFilters(opts);
        const runtime = opts.runtime || filters.levels?.includes('system');
        const keep = (l: LogLine) => (runtime || l.level !== 'system') && (!stream || l.stream === stream);
        const api = yield* Api;
        const out = yield* Output;
        const app = yield* targetApp;
        const stage = yield* targetStage;
        // Structured filters as the API takes them: none rather than an empty set.
        const f = Object.keys(filters).length ? filters : undefined;
        if (opts.insights !== undefined) {
          const res = yield* api.observe.insights({
            params: { app },
            payload: { ...rangeQuery(stage, yield* sinceRange(opts.since)), query: opts.insights },
          });
          return yield* out.encoded(InsightsResponse, res, formatInsights);
        }
        if (opts.around !== undefined) {
          if (!stream) return yield* usage('--around needs --stream (web, worker or browser)');
          const lines =
            opts.context === undefined
              ? undefined
              : yield* wholeNumber(opts.context, '--context', { max: 200 });
          const res = yield* api.observe.logContext({
            params: { app },
            query: {
              stage,
              stream,
              ts: String(yield* lineTime(opts.around)),
              ...(lines === undefined ? {} : { before: lines, after: lines }),
            },
          });
          return yield* out.encoded(LogContextResponse, res, (r) =>
            formatContext(r, { runtime: Boolean(opts.runtime) }),
          );
        }
        if (opts.follow) {
          const lines = yield* api.observe.tail({
            params: { app },
            query: {
              stage,
              ...(opts.filter ? { q: opts.filter } : {}),
              ...(stream ? { stream } : {}),
              f,
            },
          });
          const encodeLine = Schema.encodeEffect(LogLine);
          return yield* lines.pipe(
            Stream.runForEach((e): Effect.Effect<void, CliError | Schema.SchemaError> => {
              // The tail ends with the reason it stopped.
              if (e.event === 'error') return Effect.fail(new CliError(e.data));
              if (!keep(e.data)) return Effect.void;
              return out.json
                ? Effect.flatMap(encodeLine(e.data), (line) => out.line(JSON.stringify(line)))
                : out.line(formatLogLine(e.data));
            }),
            Effect.catchTag(['SseError', 'Retry'], (e) =>
              Effect.fail(
                new CliError(
                  `the live tail stopped: ${e._tag === 'Retry' ? 'the API asked to reconnect' : e.message}`,
                ),
              ),
            ),
            // Ctrl-C ends the tail, and the command with it, as a success.
            Effect.raceFirst(interrupted),
          );
        }
        const res = yield* api.observe.logs({
          params: { app },
          query: {
            ...rangeQuery(stage, yield* sinceRange(opts.since)),
            limit: yield* wholeNumber(opts.limit, '--limit', { min: 1 }),
            ...(opts.filter ? { q: opts.filter } : {}),
            ...(stream ? { stream } : {}),
            f,
            ...(opts.cursor ? { next: opts.cursor } : {}),
            // Left out there, they don't take up the page; `keep` is for control planes that don't know this.
            ...(runtime ? {} : { hideRuntime: '1' as const }),
          },
        });
        const shown = { ...res, lines: res.lines.filter(keep) };
        return yield* out.encoded(LogsResponse, shown, formatLogs);
      }),
    ),
  );

  withTarget(
    program
      .command('metrics')
      .description(
        'requests, errors, latency, jobs, realtime, custom metrics and rate limits for a stage, or with --metric one query (a line per group)',
      )
      .option('--since <duration>', 'time range', '6h')
      .option('--metric <metric>', `query one metric: ${SeriesMetric.literals.join(', ')}`)
      .option('--stat <stat>', "how each bucket is summarized (default: the metric's own, e.g. count or p95)")
      .option(
        '--filter <key=value>',
        'route, status, job, name (repeatable), outcome, measure or vital',
        (value: string, previous: string[] | undefined) => [...(previous ?? []), value],
      )
      .option('--by <dimension>', `one line per ${SeriesGroupBy.literals.join(', ')}`)
      .option('--res <res>', `bucket size: ${QueryResolution.literals.join(', ')}`),
  ).action(
    action(
      Effect.fn('metrics')(function* (opts: CommonOpts & SeriesFlags & { since: string; res?: string }) {
        const api = yield* Api;
        const out = yield* Output;
        const app = yield* targetApp;
        const stage = yield* targetStage;
        if (opts.metric === undefined) {
          if (opts.stat || opts.filter?.length || opts.by || opts.res)
            return yield* usage('--stat, --filter, --by and --res go with --metric');
        } else {
          const query = yield* seriesQueryOf(opts);
          const res = opts.res === undefined ? undefined : yield* resolutionOf(opts.res);
          const r = yield* api.observe.series({
            params: { app },
            query: { ...rangeQuery(stage, yield* sinceRange(opts.since)), q: query, res },
          });
          return yield* out.encoded(SeriesResponse, r, (v) =>
            formatSeries(v, query, `${pc.bold(app)} ${pc.dim(`${stage} · last ${opts.since}`)}`),
          );
        }
        const range = yield* sinceRange(opts.since);
        const params = { app };
        const query = rangeQuery(stage, range);
        const [metrics, routes, jobs, realtime, custom, limits] = yield* Effect.all(
          [
            api.observe.metrics({ params, query: { ...query, res: range.res } }),
            api.observe.routes({ params, query }).pipe(Effect.orElseSucceed(() => [])),
            Effect.all(
              [api.observe.jobs({ params, query }), api.observe.queues({ params, query: { stage } })],
              { concurrency: 2 },
            ).pipe(
              Effect.map(([j, queues]) => ({ jobs: j.jobs, queues })),
              Effect.orElseSucceed(() => ({ jobs: [], queues: [] })),
            ),
            // Control planes from before realtime answer 404.
            api.observe
              .realtime({ params, query: { ...query, res: range.res } })
              .pipe(Effect.orElseSucceed(() => undefined)),
            // Likewise for custom metrics and rate limits.
            api.observe.customMetrics({ params, query }).pipe(Effect.orElseSucceed(() => undefined)),
            api.observe.limits({ params, query }).pipe(Effect.orElseSucceed(() => undefined)),
          ],
          { concurrency: 'unbounded' },
        );
        const shown = {
          metrics,
          routes,
          ...jobs,
          ...(realtime?.enabled ? { realtime } : {}),
          customMetrics: custom?.metrics ?? [],
          rateLimits: limits?.limits ?? [],
        };
        return yield* out.encoded(MetricsDocument, shown, (v) => {
          const pts = v.metrics.points;
          const total = pts.reduce((a, p) => a + p.req, 0);
          const errors = pts.reduce((a, p) => a + p.s5xx, 0);
          const p95s = pts.map((p) => p.p95).filter((x): x is number => x !== null);
          const lines = [
            `${pc.bold(app)} ${pc.dim(`${stage} · last ${opts.since} · ${v.metrics.res} buckets`)}`,
            '',
            `  requests  ${String(total).padStart(8)}  ${sparkline(pts.map((p) => p.req))}`,
            `  5xx       ${String(errors).padStart(8)}  ${pc.red(sparkline(pts.map((p) => p.s5xx)))}`,
            `  p95 (ms)  ${String(p95s.length ? Math.max(...p95s) : '-').padStart(8)}  ${sparkline(pts.map((p) => p.p95))}`,
            `  cold      ${String(pts.reduce((a, p) => a + p.cold, 0)).padStart(8)}  ${sparkline(pts.map((p) => p.cold))}`,
          ];
          if (v.routes.length) {
            lines.push(
              '',
              pc.bold('routes'),
              table(
                v.routes.map((r) => ({
                  method: r.method,
                  route: r.route,
                  req: r.req,
                  '5xx': r.s5xx,
                  '4xx': r.s4xx,
                  p50: r.p50 ?? '-',
                  p95: r.p95 ?? '-',
                })),
              ),
            );
          }
          if (v.jobs.length) {
            lines.push(
              '',
              pc.bold('jobs'),
              table(
                v.jobs.map((j) => ({
                  job: `${j.kind}:${j.name}`,
                  ok: j.ok,
                  error: j.error,
                  p95: j.p95 ?? '-',
                  last: j.lastRun ? shortTime(j.lastRun) : '-',
                })),
              ),
            );
          }
          if (v.realtime) {
            const rt = v.realtime;
            const rtPts = rt.points;
            lines.push(
              '',
              `${pc.bold('realtime')} ${pc.dim(`${rt.subscribe ?? 'public'} · ${rt.channels.join(', ')}`)}`,
              `  events    ${String(rt.totals.events).padStart(8)}  ${sparkline(rtPts.map((p) => p.events))}`,
              `  subscribes${String(rt.totals.subscribes).padStart(8)}  ${sparkline(rtPts.map((p) => p.subscribes))}`,
              `  errors    ${String(rt.totals.errors).padStart(8)}  ${pc.red(sparkline(rtPts.map((p) => p.errors)))}`,
            );
          }
          if (v.customMetrics.length) lines.push('', ...formatCustomMetrics(v.customMetrics));
          if (v.rateLimits.length) lines.push('', ...formatLimits(v.rateLimits));
          if (v.queues.length) {
            lines.push(
              '',
              pc.bold('queues'),
              table(
                v.queues.map((q) => ({
                  queue: q.name,
                  scheduled: q.scheduled,
                  dead: q.deadLetter,
                })),
              ),
            );
          }
          return lines.join('\n');
        });
      }),
    ),
  );

  withTarget(
    program
      .command('errors [fingerprint]')
      .description('grouped errors for a stage; with a fingerprint (the id column), that group')
      .option('--source <source>', "only the browser's errors, or only the server's")
      .option('--occurrences', 'how often the group happened over --since, and on which deployments')
      .option('--since <duration>', 'range for --occurrences', '7d'),
  ).action(
    action(
      Effect.fn('errors')(function* (
        fingerprint: string | undefined,
        opts: CommonOpts & { source?: string; occurrences?: boolean; since: string },
      ) {
        const source =
          opts.source === undefined ? undefined : yield* oneOf(ERROR_SOURCES, opts.source, '--source');
        const api = yield* Api;
        const out = yield* Output;
        const app = yield* targetApp;
        const stage = yield* targetStage;
        if (opts.occurrences) {
          if (!fingerprint)
            return yield* usage('--occurrences needs a fingerprint (the id `plat errors` lists)');
          const res = yield* api.observe.errorOccurrences({
            params: { app, fingerprint },
            query: rangeQuery(stage, yield* sinceRange(opts.since)),
          });
          return yield* out.encoded(ErrorOccurrencesResponse, res, (r) => formatOccurrences(r, opts.since));
        }
        const all = yield* api.observe.errors({ params: { app }, query: { stage } });
        const groups = source ? all.filter((g) => (g.source === 'browser') === (source === 'browser')) : all;
        if (fingerprint) {
          const group = groups.find((g) => g.fingerprint === fingerprint);
          if (!group)
            return yield* new CliError(`no error group ${fingerprint} on ${stage}`, {
              hint: 'see `plat errors` for the stage’s groups',
              exitCode: EXIT.notFound,
            });
          return yield* out.encoded(ErrorGroup, group, formatErrorGroup);
        }
        return yield* out.encoded(Schema.Array(ErrorGroup), groups, (g) =>
          table(
            g.map((e) => ({
              id: e.fingerprint,
              status: e.status === 'open' ? pc.red('open') : e.status,
              count: e.count,
              error: `${e.name}: ${e.message}`.slice(0, 80),
              where: e.sample.route ?? e.sample.job ?? e.sample.path ?? '',
              last: shortTime(e.lastSeen),
              trace: e.sample.trace ?? '',
            })),
          ),
        );
      }),
    ),
  );

  withTarget(
    program
      .command('traces [traceId]')
      .description(
        'requests and jobs that started traces, newest first; with an id, every event of that trace',
      )
      .option('--since <duration>', 'how far back to list', '1h')
      .option('--route <route>', 'only requests of this route, as "METHOD /pattern" (repeatable)', collect)
      .option('--job <job>', 'only runs of this job, as kind:name (repeatable)', collect)
      .option('--failed', 'only 5xx requests and failed jobs')
      .option('--min-ms <ms>', 'only those that took at least this long')
      .option('--recorded', 'only those whose calls were recorded (failed, slow or sampled)')
      .option('--limit <n>', 'max traces (up to 1000)', '100'),
  ).action(
    action(
      Effect.fn('traces')(function* (
        traceId: string | undefined,
        opts: CommonOpts & {
          since: string;
          route?: string[];
          job?: string[];
          failed?: boolean;
          minMs?: string;
          recorded?: boolean;
          limit: string;
        },
      ) {
        const api = yield* Api;
        const out = yield* Output;
        const app = yield* targetApp;
        const stage = yield* targetStage;
        if (traceId) {
          const t = yield* api.observe.trace({
            params: { app, trace: traceId },
            query: { stage },
          });
          yield* out.encoded(TraceResponse, t, (v) => formatTrace(v.events));
          return;
        }
        const filters: TraceFilters = {
          ...(opts.route?.length ? { routes: opts.route } : {}),
          ...(opts.job?.length ? { jobs: opts.job } : {}),
          ...(opts.failed ? { outcome: 'error' as const } : {}),
          ...(opts.minMs === undefined ? {} : { minMs: yield* wholeNumber(opts.minMs, '--min-ms') }),
          ...(opts.recorded ? { recorded: true } : {}),
        };
        const res = yield* api.observe.traces({
          params: { app },
          query: {
            ...rangeQuery(stage, yield* sinceRange(opts.since)),
            f: Object.keys(filters).length ? filters : undefined,
            limit: yield* wholeNumber(opts.limit, '--limit', { max: 1000 }),
          },
        });
        yield* out.encoded(TracesResponse, res, formatTraceList);
      }),
    ),
  );

  withTarget(
    program
      .command('data [collection]')
      .description('browse database collections or file stores')
      .option('--partition <k=v...>', 'partition key values (repeatable)')
      .option('--store <name>', 'list files in a storage store instead')
      .option('--prefix <prefix>', 'file key prefix (with --store)')
      .option('--cursor <cursor>', 'continue from a previous page')
      .option('--limit <n>', 'page size', '50'),
  ).action(
    action(
      Effect.fn('data')(function* (
        collection: string | undefined,
        opts: CommonOpts & {
          partition?: string[];
          store?: string;
          prefix?: string;
          cursor?: string;
          limit: string;
        },
      ) {
        const api = yield* Api;
        const out = yield* Output;
        const app = yield* targetApp;
        const stage = yield* targetStage;
        if (opts.store) {
          const r = yield* api.manage.storage({
            params: { app },
            query: {
              stage,
              store: opts.store,
              ...(opts.prefix ? { prefix: opts.prefix } : {}),
              ...(opts.cursor ? { cursor: opts.cursor } : {}),
            },
          });
          yield* out.encoded(StorageResponse, r, (v) =>
            // With `store`, the API lists its objects.
            'objects' in v
              ? `${table(v.objects.map((o) => ({ key: o.key, size: o.size, modified: o.lastModified ?? '' })))}${v.cursor ? `\n${pc.dim(`more: --cursor ${v.cursor}`)}` : ''}`
              : undefined,
          );
          return;
        }
        if (!collection) {
          const cols = yield* api.manage.collections({ params: { app }, query: { stage } });
          yield* out.encoded(DataCollections, cols, (c) => formatCollections(c, stage));
          return;
        }
        const page = yield* api.manage.items({
          params: { app },
          query: {
            stage,
            collection,
            limit: yield* wholeNumber(opts.limit, '--limit', { min: 1 }),
            ...(opts.partition ? { partition: yield* parsePartition(opts.partition) } : {}),
            ...(opts.cursor ? { cursor: opts.cursor } : {}),
          },
        });
        yield* out.encoded(
          DataPage,
          page,
          (v) =>
            `${v.items.map((i) => JSON.stringify(i)).join('\n') || pc.dim('(no items)')}${v.cursor ? `\n${pc.dim(`more: --cursor ${v.cursor}`)}` : ''}`,
        );
      }),
    ),
  );
}

export function formatCollections(d: DataCollections, stage: string): string {
  if (!d.database) return pc.dim(`(no database on ${stage}; set db: true in plat.config.ts and deploy)`);
  return d.collections.length ? d.collections.map((c) => c.name).join('\n') : pc.dim('(no collections yet)');
}

/** `["userId=1", "kind=a"]` → `{ userId: '1', kind: 'a' }`. */
export function parsePartition(pairs: string[]): Effect.Effect<Record<string, string>, CliError> {
  const values = new Map<string, string>();
  for (const p of pairs) {
    const i = p.indexOf('=');
    if (i <= 0) return Effect.fail(usage(`--partition expects key=value, got "${p}"`));
    const field = p.slice(0, i);
    if (values.has(field)) return Effect.fail(usage(`--partition takes one value for ${field}`));
    values.set(field, p.slice(i + 1));
  }
  return Effect.succeed(Object.fromEntries(values));
}

export function logStream(name: string): Effect.Effect<StageStream, CliError> {
  if (name === 'web' || name === 'worker' || name === 'browser') return Effect.succeed(name);
  return Effect.fail(usage(`--stream takes web, worker or browser, got "${name}"`));
}

export function formatLogLine(l: LogLine): string {
  const ts = pc.dim(shortTime(l.ts));
  const body = l.event
    ? ((l.stream === 'browser' ? formatBrowserEvent(l.event) : undefined) ??
      formatEvent(l.event, { spans: true }) ??
      l.message)
    : l.message;
  return `${ts} ${streamLabel(l.stream)} ${body}`;
}

/** `plat logs`' lines, and how to go on when the search has more or stopped early. */
export function formatLogs(r: LogsResponse): string {
  const out = r.lines.map(formatLogLine);
  if (r.nextToken === undefined) return out.length ? out.join('\n') : pc.dim('(no log lines)');
  // Control planes from before `incomplete` answer no lines and a token when they stop early.
  if (r.incomplete || out.length === 0)
    out.push(pc.yellow('the search is incomplete: part of the range is still to be searched'));
  out.push(pc.dim(`more: the same command with --cursor ${r.nextToken}`));
  return out.join('\n');
}

function streamLabel(stream: string): string {
  if (stream === 'web') return pc.green('web    ');
  if (stream === 'worker') return pc.yellow('worker ');
  if (stream === 'browser') return pc.cyan('browser');
  return stream.padEnd(7);
}

export function formatTrace(events: readonly TelemetryEvent[]): string {
  if (events.length === 0) return pc.dim('(no events for this trace)');
  const sorted = events.toSorted((a, b) => a.ts - b.ts);
  const t0 = sorted[0]!.ts;
  const lines = sorted.map((e) => {
    const offset = `+${String(e.ts - t0).padStart(5)}ms`;
    const line = `${pc.dim(offset)} ${formatEvent(e, { spans: true }) ?? e.t}`;
    const note = unrecordedCalls(e);
    return note ? `${line}\n${' '.repeat(offset.length + 3)}${pc.dim(note)}` : line;
  });
  if (sorted.some((e) => unrecordedCalls(e)))
    lines.push(
      pc.dim(
        `calls are recorded for requests and jobs that fail or take ${SLOW_TRACE_MS / 1_000}s or longer, and for 1 in ${Math.round(1 / TRACE_SAMPLE_RATE)} traces`,
      ),
    );
  return lines.join('\n');
}

/** `3 calls, 12ms, not recorded` for a request or job that counted its spans instead of writing them. */
function unrecordedCalls(e: TelemetryEvent): string | undefined {
  if ((e.t !== 'req' && e.t !== 'job') || !e.calls) return undefined;
  // A line that names its own span id wrote some spans: these are the ones past the cap.
  const calls = `${e.calls} ${e.span ? 'more ' : ''}${e.calls === 1 ? 'call' : 'calls'}`;
  return `${calls}, ${formatDuration(e.callMs ?? 0)}, not recorded`;
}

// ---------------------------------------------------------------- log filters, Logs Insights, traces

/** A repeatable option that also takes comma-separated values. */
export function collectList(value: string, previous: string[] = []): string[] {
  return [
    ...previous,
    ...value
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean),
  ];
}

const LEVELS: readonly LogLevelName[] = ['error', 'warn', 'info', 'debug', 'system'];

/** `--source`: a browser error is `source: 'browser'`; every other source is the server's. */
const ERROR_SOURCES = ['browser', 'server'] as const;

interface LogFilterOpts {
  level?: string[];
  route?: string[];
  status?: string[];
  rev?: string[];
  trace?: string;
}

/** `--level`, `--route`, `--status`, `--rev` and `--trace` as the API's structured filters. */
export const logFilters = Effect.fnUntraced(function* (opts: LogFilterOpts) {
  const { level = [], route = [], status = [], rev = [] } = opts;
  const levels: LogLevelName[] = [];
  for (const l of level) {
    const known = LEVELS.find((name) => name === l);
    if (known === undefined) return yield* usage(`--level takes ${LEVELS.join(', ')}, got "${l}"`);
    levels.push(known);
  }
  const classes: StatusClass[] = [];
  for (const c of status) {
    const known = STATUS_CLASSES.find((s) => s === c);
    if (known === undefined) return yield* usage(`--status takes ${STATUS_CLASSES.join(', ')}, got "${c}"`);
    classes.push(known);
  }
  const filters: LogFilters = {
    ...(levels.length ? { levels } : {}),
    ...(route.length ? { routes: route } : {}),
    ...(classes.length ? { status: classes } : {}),
    ...(rev.length ? { revs: rev } : {}),
    ...(opts.trace ? { trace: opts.trace } : {}),
  };
  return filters;
});

/** `--around`: epoch milliseconds, or an ISO time. */
export function lineTime(value: string): Effect.Effect<number, CliError> {
  const t = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(t))
    return Effect.fail(usage(`--around takes an ISO time or epoch milliseconds, got "${value}"`));
  return Effect.succeed(t);
}

/** The lines around one line, that one marked; runtime records hidden unless asked for (or the anchor). */
export function formatContext(r: LogContextResponse, opts: { runtime: boolean }): string {
  if (r.lines.length === 0) return pc.dim('(no log lines)');
  return r.lines
    .flatMap((l, i) =>
      i === r.anchor
        ? [`${pc.cyan('>')} ${formatLogLine(l)}`]
        : opts.runtime || l.level !== 'system'
          ? [`  ${formatLogLine(l)}`]
          : [],
    )
    .join('\n');
}

/** A Logs Insights result as a table, with what the query read. */
export function formatInsights(r: InsightsResponse): string {
  const stats = pc.dim(
    `${r.recordsMatched} matched, ${r.recordsScanned} scanned (${formatBytes(r.bytesScanned)})`,
  );
  if (r.rows.length === 0) return `${pc.dim('(no results)')}\n${stats}`;
  const rows = r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i] ?? ''])));
  return `${table(rows, [...r.columns])}\n${stats}`;
}

/** The trace list: when each started, what it was, how it ended and whether its calls were recorded. */
export function formatTraceList(r: TracesResponse): string {
  if (r.traces.length === 0) return pc.dim('(no traces)');
  const lines = [
    table(
      r.traces.map((t) => ({
        started: shortTime(t.ts),
        what: t.name,
        status:
          t.kind === 'req'
            ? (t.failed ? pc.red : (t.status ?? 0) >= 400 ? pc.yellow : pc.green)(String(t.status ?? ''))
            : t.failed
              ? pc.red('error')
              : 'ok',
        took: formatDuration(t.dur),
        calls: t.recorded
          ? `recorded${t.calls ? ` (+${t.calls} not)` : ''}`
          : t.calls
            ? pc.dim(`${t.calls} not recorded`)
            : '',
        trace: t.trace,
      })),
    ),
  ];
  if (r.truncated) lines.push(pc.dim('more traces matched; narrow --since or the filters to see them'));
  return lines.join('\n');
}

/** One error group: what, where, how often, and its sample. */
export function formatErrorGroup(g: ErrorGroup): string {
  const rows: Array<[string, string]> = [
    ['status', g.status === 'open' ? pc.red('open') : g.status],
    ['count', String(g.count)],
    ['first', shortTime(g.firstSeen)],
    ['last', shortTime(g.lastSeen)],
    ['source', g.source],
  ];
  if (g.sample.route) rows.push(['route', g.sample.route]);
  if (g.sample.job) rows.push(['job', g.sample.job]);
  if (g.sample.path) rows.push(['page', g.sample.path]);
  const client = [
    g.sample.br && g.sample.os ? `${g.sample.br} on ${g.sample.os}` : (g.sample.br ?? g.sample.os),
    g.sample.dev,
  ]
    .filter(Boolean)
    .join(', ');
  if (client) rows.push(['browser', client]);
  if (g.sample.sid) rows.push(['session', g.sample.sid]);
  if (g.sample.rev) rows.push(['rev', g.sample.rev]);
  if (g.sample.trace) rows.push(['trace', g.sample.trace]);
  return [
    pc.bold(`${g.name}: ${g.message}`),
    ...rows.map(([k, v]) => `  ${k.padEnd(9)}${v}`),
    ...(g.sample.stack ? ['', pc.dim(g.sample.stack)] : []),
  ].join('\n');
}

/** An error group's occurrences over time and by deployment. */
export function formatOccurrences(r: ErrorOccurrencesResponse, since: string): string {
  const total = r.counts.reduce((a, n) => a + n, 0);
  const lines = [
    `${total} in the last ${since} ${pc.dim(`(${r.res} buckets)`)}  ${pc.red(sparkline([...r.counts]))}`,
  ];
  if (r.revs.length) lines.push('', table(r.revs.map((v) => ({ deployment: v.value, count: v.count }))));
  return lines.join('\n');
}
