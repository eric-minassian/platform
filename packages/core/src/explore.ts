/**
 * The explorer's query model. The control plane answers it (the series
 * endpoint) and evaluates alert rules with it; the console builds charts and
 * alert rules from it; the CLI sends it.
 *
 * Every metric is read from the rollups the telemetry processor writes
 * (`telemetryKeys`), except `realtime`, which comes from CloudWatch on
 * demand and so can't be watched by alert rules. Neither can
 * `page_views` and `edge_requests`: the router's access log they come from
 * arrives up to an hour late.
 */
import { Schema } from 'effect';
import { VITALS } from './analytics.ts';

const optional = Schema.optional;

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Bucket sizes a query can ask for. `1m`, `1h` and `1d` are stored; the
 * others are sums of stored rows (latency histograms add): 5m–30m of minute
 * rollups, so they reach back only as far as minute rollups are kept, and
 * 3h and 6h of hourly ones, so a week or two still charts as ~60 buckets.
 */
export const QueryResolution = Schema.Literals(['1m', '5m', '10m', '15m', '30m', '1h', '3h', '6h', '1d']);
export type QueryResolution = typeof QueryResolution.Type;

export const QUERY_RESOLUTION_MS: Record<QueryResolution, number> = {
  '1m': 60_000,
  '5m': 300_000,
  '10m': 600_000,
  '15m': 900_000,
  '30m': 1_800_000,
  '1h': 3_600_000,
  '3h': 10_800_000,
  '6h': 21_600_000,
  '1d': 86_400_000,
};

/** About this many buckets per chart when the caller doesn't pick a resolution. */
export const TARGET_POINTS = 150;

/**
 * The smallest resolution that keeps `from`..`to` within `maxPoints`
 * buckets (by default near `TARGET_POINTS`), given how far back minute
 * rollups reach (`minuteHorizonMs` before `now`): a range starting before
 * that horizon can't be built from 1-minute rows, so it uses hours or wider.
 */
export function autoQueryResolution(
  from: number,
  to: number,
  now: number,
  minuteHorizonMs: number,
  maxPoints = TARGET_POINTS * 1.5,
): QueryResolution {
  const span = Math.max(to - from, 60_000);
  const minuteOk = from >= now - minuteHorizonMs;
  const ladder: readonly QueryResolution[] = minuteOk
    ? ['1m', '5m', '10m', '15m', '30m', '1h', '3h', '6h', '1d']
    : ['1h', '3h', '6h', '1d'];
  for (const res of ladder) if (span / QUERY_RESOLUTION_MS[res] <= maxPoints) return res;
  return '1d';
}

/**
 * Whether a query's buckets are estimates from the requests in them: a
 * latency percentile, or a share of requests (a 5xx rate, a cold start
 * rate). From a handful of requests either is noise: the p95 of five is the
 * slowest one, and one error in eight is a 12% error rate. So they're
 * charted in buckets with the requests behind them (`sampledResolution`),
 * left out of a bucket without (`MIN_BUCKET_REQUESTS`, `percentileMinRequests`),
 * and answered with each bucket's requests (`SeriesLine.samples`).
 */
export function isSampled(q: { readonly metric: string; readonly stat: string }): boolean {
  return (
    (q.metric === 'latency' && /^p\d+$/.test(q.stat)) ||
    ((q.metric === 'requests' || q.metric === 'cold_starts') && q.stat === 'percent')
  );
}

/**
 * The bucket size a sampled query (`isSampled`) is charted at: the asked one
 * or, on a quiet app, the finest wider one (up to an hour) at which three in
 * four of the buckets that saw requests saw `minRequests` of them. Wider
 * buckets give each point the requests to mean something. `counts(res)` is
 * each bucket's requests at `res`.
 */
export function sampledResolution(
  asked: QueryResolution,
  counts: (res: QueryResolution) => readonly number[],
  minRequests: number,
): QueryResolution {
  const ladder: readonly QueryResolution[] = ['1m', '5m', '10m', '15m', '30m', '1h'];
  const start = ladder.indexOf(asked);
  if (start === -1) return asked;
  for (const res of ladder.slice(start)) {
    const busy = counts(res).filter((n) => n > 0);
    if (busy.filter((n) => n >= minRequests).length * 4 >= busy.length * 3) return res;
  }
  return '1h';
}

/** The `note` of a sampled query answered in wider buckets than asked (`sampledResolution`): `1-hour buckets (low traffic)`. */
export const widerSampledNote = (res: QueryResolution): string => {
  const unit = { m: 'minute', h: 'hour', d: 'day' }[res.slice(-1)] ?? res.slice(-1);
  return `${Number.parseInt(res, 10)}-${unit} buckets (low traffic)`;
};

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * What a query measures:
 * - `requests`: HTTP requests (stage-wide, or of routes) the stage's server handled
 * - `page_views`: pages the router served for the stage's host (`isPageView`)
 * - `edge_requests`: every request the router served for it: files, server, stores
 * - `latency`: their duration
 * - `cold_starts`: requests served by a fresh server process
 * - `jobs`: queue, event, cron and invoke runs
 * - `job_duration`: their duration
 * - `custom`: the app's `Metrics.count`/`value` series
 * - `rate_limit`: `RateLimits` checks
 * - `realtime`: AppSync Events activity (CloudWatch)
 *
 * Browser analytics (`analytics`), from the agent's lines:
 * - `visitors`: visitors first seen in the bucket (a day's are distinct; days add up as visitor-days)
 * - `sessions`: sessions started
 * - `browser_views`: page views the agent reported (SPA route changes included)
 * - `browser_errors`: JavaScript errors in pages
 * - `failed_calls`: same-origin calls that failed in the browser
 * - `vitals`: a Core Web Vital (`filter.vital`), from fixed-bucket histograms
 * - `events`: `track()` events, by name
 */
export const SeriesMetric = Schema.Literals([
  'requests',
  'page_views',
  'edge_requests',
  'latency',
  'cold_starts',
  'jobs',
  'job_duration',
  'custom',
  'rate_limit',
  'realtime',
  'visitors',
  'sessions',
  'browser_views',
  'browser_errors',
  'failed_calls',
  'vitals',
  'events',
]);
export type SeriesMetric = typeof SeriesMetric.Type;

/**
 * How each bucket is summarized:
 * - `count`: how many (requests, runs, checks, recorded values)
 * - `rate`: `count` per second
 * - `percent`: the share, 0–100, of the metric's events that match the
 *   status or outcome filter, among all of them in the bucket (5xx % of
 *   requests, failed % of runs, denied % of checks)
 * - `sum`, `avg`, `max`: of recorded values (custom metrics, realtime)
 * - `p50`…`p99`: latency percentiles, from the rollups' fixed-bucket histograms
 *   (each is the upper bound of the bucket holding it); `p75` is the vitals'
 *   usual one (interpolated within its bucket)
 * - `histogram`: every latency bucket's count, for heatmaps
 */
export const SeriesStat = Schema.Literals([
  'count',
  'rate',
  'percent',
  'sum',
  'avg',
  'max',
  'p50',
  'p75',
  'p90',
  'p95',
  'p99',
  'histogram',
]);
export type SeriesStat = typeof SeriesStat.Type;

export const StatusClass = Schema.Literals(['2xx', '3xx', '4xx', '5xx']);
export type StatusClass = typeof StatusClass.Type;
export const STATUS_CLASSES: readonly StatusClass[] = ['2xx', '3xx', '4xx', '5xx'];

/** Splits a query into one line per value of this dimension. */
export const SeriesGroupBy = Schema.Literals(['status', 'route', 'job', 'outcome', 'name']);
export type SeriesGroupBy = typeof SeriesGroupBy.Type;

export const SeriesOutcome = Schema.Literals(['ok', 'error', 'allowed', 'denied']);
export type SeriesOutcome = typeof SeriesOutcome.Type;

const nonEmpty = Schema.String.check(Schema.isNonEmpty());

export const SeriesFilter = Schema.Struct({
  /** Routes as rollups key them: `METHOD /pattern`, e.g. `GET /api/items/:id`. */
  routes: optional(Schema.Array(nonEmpty)),
  /** `requests` and `edge_requests` only. */
  status: optional(Schema.Array(StatusClass)),
  /** Jobs as `kind:name`, e.g. `queue:refresh`, `cron:digest`. */
  jobs: optional(Schema.Array(nonEmpty)),
  /** Custom metric names or rate limit names. */
  names: optional(Schema.Array(nonEmpty)),
  /** `jobs`: `ok` or `error`; `rate_limit`: `allowed` or `denied`. */
  outcome: optional(SeriesOutcome),
  /** `realtime`: `events`, `publishes`, `subscribes` or `errors`. */
  measure: optional(nonEmpty),
  /** `vitals`: which one. */
  vital: optional(Schema.Literals(VITALS)),
});
export type SeriesFilter = typeof SeriesFilter.Type;

export const SeriesQuery = Schema.Struct({
  metric: SeriesMetric,
  stat: SeriesStat,
  filter: optional(SeriesFilter),
  groupBy: optional(SeriesGroupBy),
  /** Another stage than the page's. */
  stage: optional(nonEmpty),
});
export type SeriesQuery = typeof SeriesQuery.Type;

/** The statistics each metric answers; the first is its default. */
export const METRIC_STATS: Record<SeriesMetric, readonly SeriesStat[]> = {
  requests: ['count', 'rate', 'percent'],
  page_views: ['count', 'rate'],
  edge_requests: ['count', 'rate', 'percent'],
  latency: ['p95', 'p50', 'p90', 'p99', 'histogram'],
  cold_starts: ['count', 'percent'],
  jobs: ['count', 'rate', 'percent'],
  job_duration: ['p95', 'p50', 'p90', 'p99', 'histogram'],
  custom: ['sum', 'avg', 'count', 'max'],
  rate_limit: ['count', 'percent'],
  realtime: ['sum'],
  visitors: ['count'],
  sessions: ['count', 'rate'],
  browser_views: ['count', 'rate'],
  browser_errors: ['count', 'rate'],
  failed_calls: ['count', 'rate'],
  vitals: ['p75', 'p50', 'p90', 'p95', 'p99', 'histogram'],
  events: ['count', 'rate'],
};

/** The dimensions each metric can be grouped by. */
export const METRIC_GROUP_BY: Record<SeriesMetric, readonly SeriesGroupBy[]> = {
  requests: ['status', 'route'],
  page_views: [],
  edge_requests: ['status'],
  latency: ['route'],
  cold_starts: [],
  jobs: ['job', 'outcome'],
  job_duration: ['job'],
  custom: ['name'],
  rate_limit: ['name', 'outcome'],
  realtime: [],
  visitors: [],
  sessions: [],
  browser_views: [],
  browser_errors: [],
  failed_calls: [],
  vitals: [],
  events: ['name'],
};

/** Metrics alert rules can watch: those read from rollups written as their events happen. */
export const ALERT_METRICS: readonly SeriesMetric[] = [
  'requests',
  'latency',
  'cold_starts',
  'jobs',
  'job_duration',
  'custom',
  'rate_limit',
  'sessions',
  'browser_views',
  'browser_errors',
  'failed_calls',
  'vitals',
  'events',
];

export const REALTIME_MEASURES = ['events', 'publishes', 'subscribes', 'errors'] as const;

/**
 * Why a query can't be answered, or undefined when it can. `alert` also
 * refuses what an alert rule can't watch: CloudWatch metrics, histograms,
 * groups, and another stage than the rule's.
 */
export function checkSeriesQuery(
  q: SeriesQuery,
  options: { readonly alert?: boolean } = {},
): string | undefined {
  if (!METRIC_STATS[q.metric].includes(q.stat)) {
    return `${q.metric} answers ${METRIC_STATS[q.metric].join(', ')}, not ${q.stat}`;
  }
  if (q.groupBy && !METRIC_GROUP_BY[q.metric].includes(q.groupBy)) {
    const groups = METRIC_GROUP_BY[q.metric];
    return groups.length
      ? `${q.metric} can be grouped by ${groups.join(' or ')}, not ${q.groupBy}`
      : `${q.metric} can't be grouped`;
  }
  const f = q.filter ?? {};
  if (f.status?.length && q.metric !== 'requests' && q.metric !== 'edge_requests') {
    return 'only requests and edge requests filter by status';
  }
  if (f.routes?.length && q.metric !== 'requests' && q.metric !== 'latency' && q.metric !== 'cold_starts') {
    return 'only requests, latency and cold starts filter by route';
  }
  if (f.jobs?.length && q.metric !== 'jobs' && q.metric !== 'job_duration') return 'only jobs filter by job';
  if (f.outcome) {
    const allowed =
      q.metric === 'jobs' ? ['ok', 'error'] : q.metric === 'rate_limit' ? ['allowed', 'denied'] : [];
    if (!allowed.includes(f.outcome)) {
      return allowed.length
        ? `${q.metric} outcomes are ${allowed.join(' or ')}`
        : `${q.metric} doesn't filter by outcome`;
    }
  }
  if (f.names?.length && q.metric !== 'custom' && q.metric !== 'rate_limit' && q.metric !== 'events') {
    return 'only custom metrics, rate limits and events filter by name';
  }
  if (q.metric === 'vitals' && !f.vital) return `a vitals query names its vital: ${VITALS.join(', ')}`;
  if (q.metric !== 'vitals' && f.vital) return 'only vitals queries take a vital';
  if (q.metric === 'custom' && !f.names?.length && q.groupBy !== 'name') {
    return 'a custom metric query names its metric, or groups by name';
  }
  if (q.metric === 'realtime' && !REALTIME_MEASURES.some((m) => m === f.measure)) {
    return `realtime measures one of ${REALTIME_MEASURES.join(', ')}`;
  }
  if (q.metric !== 'realtime' && f.measure) return 'only realtime queries take a measure';
  if (options.alert) {
    if (!ALERT_METRICS.includes(q.metric)) return `alert rules can't watch ${q.metric}`;
    if (q.stat === 'histogram') return 'alert rules watch one number, not a histogram';
    if (q.groupBy) return 'alert rules watch one series; filter instead of grouping';
    if (q.stage) return "an alert rule's query reads the rule's own stage";
  }
  return undefined;
}

/** The unit a query's values are in (a custom metric's own unit comes with its series). */
const STAT_UNIT: Record<SeriesStat, string> = {
  count: 'count',
  rate: 'per_second',
  percent: 'percent',
  sum: 'count',
  avg: 'count',
  max: 'count',
  p50: 'ms',
  p75: 'ms',
  p90: 'ms',
  p95: 'ms',
  p99: 'ms',
  histogram: 'ms',
};

export function seriesUnit(q: Pick<SeriesQuery, 'metric' | 'stat' | 'filter'>): string {
  // CLS is a score, not a duration.
  if (q.metric === 'vitals' && q.filter?.vital === 'cls' && q.stat !== 'count') return 'score';
  return STAT_UNIT[q.stat];
}

const METRIC_NOUN: Record<SeriesMetric, string> = {
  requests: 'requests',
  page_views: 'page views',
  edge_requests: 'edge requests',
  latency: 'latency',
  cold_starts: 'cold starts',
  jobs: 'job runs',
  job_duration: 'job duration',
  custom: 'custom metric',
  rate_limit: 'rate limit checks',
  realtime: 'realtime',
  visitors: 'visitors',
  sessions: 'sessions',
  browser_views: 'browser page views',
  browser_errors: 'browser errors',
  failed_calls: 'failed calls',
  vitals: 'vitals',
  events: 'events',
};

/** A share's subset as its rate is named: `job failure rate`, `rate limit denial rate`. */
const OUTCOME_RATE: Record<SeriesOutcome, string> = {
  ok: 'success',
  error: 'failure',
  allowed: 'pass',
  denied: 'denial',
};

const RATE_PREFIX: Partial<Record<SeriesMetric, string>> = {
  edge_requests: 'edge ',
  jobs: 'job ',
  rate_limit: 'rate limit ',
};

/**
 * A short label for a query, as charts, alert emails and the CLI show it:
 * `5xx rate`, `p95 latency of GET /api/x`, `job failure rate`.
 */
export function describeQuery(q: SeriesQuery): string {
  const f = q.filter ?? {};
  const noun = METRIC_NOUN[q.metric];
  const scope = [
    f.routes?.length ? (f.routes.length === 1 ? f.routes[0] : `${f.routes.length} routes`) : undefined,
    // A job by its name, as its list does: `refresh`, of `queue:refresh`.
    f.jobs?.length
      ? f.jobs.length === 1
        ? f.jobs[0]!.slice(f.jobs[0]!.indexOf(':') + 1)
        : `${f.jobs.length} jobs`
      : undefined,
  ].filter(Boolean);
  const of = scope.length ? ` of ${scope.join(', ')}` : '';
  const by = q.groupBy ? ` by ${q.groupBy}` : '';
  const where = q.stage ? ` (${q.stage})` : '';
  const subset = f.status?.length
    ? f.status.join('+')
    : f.outcome === 'error'
      ? 'failed'
      : f.outcome
        ? f.outcome
        : undefined;
  // A share reads as the rate of its subset, as the console's charts title it; unfiltered, it
  // only makes sense split by a group: `share of requests by route`.
  const share = (fallback?: string): string => {
    const what = f.status?.length ? f.status.join('+') : f.outcome ? OUTCOME_RATE[f.outcome] : fallback;
    return what ? `${RATE_PREFIX[q.metric] ?? ''}${what} rate` : `share of ${noun}`;
  };
  const generic = (): string => {
    if (q.stat === 'percent') return share();
    if (q.stat === 'rate') return `${subset ? `${subset} ` : ''}${noun} per second`;
    if (q.stat === 'count') return `${subset ? `${subset} ` : ''}${noun}`;
    if (q.stat === 'histogram') return `${noun} distribution`;
    return `${q.stat} ${noun}`;
  };
  let head: string;
  switch (q.metric) {
    case 'custom':
      head = `${q.stat} of ${f.names?.length ? f.names.join(', ') : 'custom metrics'}`;
      break;
    case 'realtime':
      head = `realtime ${f.measure ?? 'events'}`;
      break;
    case 'rate_limit':
      // Without an outcome the server answers the denied share.
      head =
        q.stat === 'percent' ? share(OUTCOME_RATE.denied) : `${subset ? `${subset} ` : ''}rate limit checks`;
      if (f.names?.length) head += ` (${f.names.join(', ')})`;
      break;
    case 'vitals':
      head = `${q.stat === 'histogram' ? '' : `${q.stat} `}${(f.vital ?? 'vital').toUpperCase()}${q.stat === 'histogram' ? ' distribution' : ''}`;
      break;
    case 'events':
      head = `${q.stat === 'rate' ? 'events per second' : 'events'}${f.names?.length ? ` (${f.names.join(', ')})` : ''}`;
      break;
    case 'requests':
    case 'page_views':
    case 'edge_requests':
    case 'latency':
    case 'cold_starts':
    case 'jobs':
    case 'job_duration':
    case 'visitors':
    case 'sessions':
    case 'browser_views':
    case 'browser_errors':
    case 'failed_calls':
      head = generic();
      break;
  }
  return `${head}${of}${by}${where}`;
}

// ---------------------------------------------------------------------------
// Charts and filters
// ---------------------------------------------------------------------------

/** A query of an explorer chart, with the id expressions refer to it by (`a`, `b`, …). */
export const NamedSeriesQuery = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9]{0,7}$/)),
  ...SeriesQuery.fields,
  label: optional(Schema.String),
  /** Charted only through expressions. */
  hidden: optional(Schema.Boolean),
});
export type NamedSeriesQuery = typeof NamedSeriesQuery.Type;

/** Arithmetic over other queries' values in the same bucket, e.g. `100 * a / b` (evaluated by the console). */
export const SeriesExpression = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9]{0,7}$/)),
  expr: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  label: optional(Schema.String),
  hidden: optional(Schema.Boolean),
});
export type SeriesExpression = typeof SeriesExpression.Type;

export const ChartKind = Schema.Literals(['line', 'area', 'bar', 'heatmap']);
export type ChartKind = typeof ChartKind.Type;

export const MetricsView = Schema.Struct({
  kind: Schema.Literal('metrics'),
  queries: Schema.Array(NamedSeriesQuery).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  expressions: optional(Schema.Array(SeriesExpression).check(Schema.isMaxLength(8))),
  chart: ChartKind,
  scale: optional(Schema.Literals(['linear', 'log'])),
  /** A line drawn across the chart, e.g. an alert threshold. */
  threshold: optional(Schema.Finite),
});
export type MetricsView = typeof MetricsView.Type;

export const LogLevelName = Schema.Literals(['error', 'warn', 'info', 'debug', 'system']);
export type LogLevelName = typeof LogLevelName.Type;

/**
 * Structured log filters. Any of them makes a search run on Logs Insights
 * (CloudWatch filter patterns can't combine text with JSON fields).
 */
export const LogFilters = Schema.Struct({
  levels: optional(Schema.Array(LogLevelName)),
  /** `web` or `worker`. */
  streams: optional(Schema.Array(nonEmpty)),
  /** Route patterns (without the method), e.g. `/api/items/:id`. */
  routes: optional(Schema.Array(nonEmpty)),
  status: optional(Schema.Array(StatusClass)),
  /** Deployment ids. */
  revs: optional(Schema.Array(nonEmpty)),
  trace: optional(nonEmpty),
  /** An error's fingerprint: the lines that say it was thrown. */
  error: optional(nonEmpty),
});
export type LogFilters = typeof LogFilters.Type;

export const TraceFilters = Schema.Struct({
  /** The root's kind: a request, a job, or a page view (whose trace holds the calls it made). */
  kind: optional(Schema.Literals(['req', 'job', 'view'])),
  /** `METHOD /pattern`, or `/pattern` for it by any method (as `LogFilters` names a route). */
  routes: optional(Schema.Array(nonEmpty)),
  /** `kind:name`. */
  jobs: optional(Schema.Array(nonEmpty)),
  /** Status classes, of requests. */
  status: optional(Schema.Array(StatusClass)),
  /** Deployment ids. */
  revs: optional(Schema.Array(nonEmpty)),
  /** One trace: a page view, the requests its page made and the jobs those queued. */
  trace: optional(nonEmpty),
  /** `error`: 5xx requests and failed jobs; `ok`: the rest. */
  outcome: optional(Schema.Literals(['ok', 'error'])),
  /** Failed jobs by what comes next for them: another attempt, or none left. */
  next: optional(Schema.Literals(['retry', 'dead'])),
  minMs: optional(Schema.Finite),
  /** Only traces whose spans were written (failed, slow or sampled). */
  recorded: optional(Schema.Boolean),
});
export type TraceFilters = typeof TraceFilters.Type;

// ---------------------------------------------------------------------------
// Alert rules
// ---------------------------------------------------------------------------

export const AlertState = Schema.Literals(['ok', 'alarm', 'no_data']);
export type AlertState = typeof AlertState.Type;

/** Minutes an alert rule's window can cover. */
export const ALERT_WINDOWS = [1, 5, 10, 15, 30, 60] as const;
/**
 * How long the evaluator waits for a minute's telemetry to arrive before reading it. A line reaches
 * its rollups about 80 s after it's written (the log subscription, `TELEMETRY_BUFFER_SECONDS` in
 * Firehose, whose interval is a hint it can overrun, then the processor), so 2 minutes would leave a
 * window's last lines some 40 s to spare.
 */
export const ALERT_LAG_MINUTES = 3;
/**
 * The window a rule checked at `now` reads: the `minutes` whole minutes that
 * end `ALERT_LAG_MINUTES` before the current one, so their telemetry is in.
 */
export function alertWindow(now: number, minutes: number): { readonly from: number; readonly to: number } {
  const to = (Math.floor(now / 60_000) - ALERT_LAG_MINUTES) * 60_000;
  return { from: to - minutes * 60_000, to };
}
export const MAX_ALERT_RULES_PER_APP = 25;
/** How long alert state changes are kept. */
export const ALERT_HISTORY_DAYS = 90;

const name = Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(80));

export const AlertCondition = Schema.Struct({
  op: Schema.Literals(['above', 'below']),
  threshold: Schema.Finite,
  /** The query is summarized over the last this many minutes (sums, shares and histograms of the window). */
  minutes: Schema.Literals(ALERT_WINDOWS),
});
export type AlertCondition = typeof AlertCondition.Type;

/**
 * A window with no data (no requests behind a percentage or percentile, no
 * values of a custom metric): `ok` and `alarm` treat it as that state,
 * `keep` keeps the current one. Counts are never missing: no events is 0.
 */
export const AlertMissingData = Schema.Literals(['ok', 'alarm', 'keep']);
export type AlertMissingData = typeof AlertMissingData.Type;

export const AlertRuleInput = Schema.Struct({
  name,
  stage: nonEmpty,
  query: SeriesQuery,
  condition: AlertCondition,
  missing: AlertMissingData,
  /** Email the platform's alerts topic when the rule fires and when it recovers. */
  notify: Schema.Boolean,
  enabled: Schema.Boolean,
});
export type AlertRuleInput = typeof AlertRuleInput.Type;

export const AlertRule = Schema.Struct({
  id: Schema.String,
  app: Schema.String,
  ...AlertRuleInput.fields,
  state: AlertState,
  /** When `state` last changed. */
  stateSince: optional(Schema.String),
  /** The window's value at the last evaluation (null: no data). */
  value: optional(Schema.NullOr(Schema.Finite)),
  evaluatedAt: optional(Schema.String),
  createdBy: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type AlertRule = typeof AlertRule.Type;

export const AlertEvent = Schema.Struct({
  ts: Schema.String,
  rule: Schema.String,
  name: Schema.String,
  stage: Schema.String,
  from: AlertState,
  to: AlertState,
  value: Schema.NullOr(Schema.Finite),
  threshold: Schema.Finite,
  /**
   * The unit the value and threshold are in (`seriesUnit` of the rule's query as it was), so the
   * change reads in it after the rule is edited or deleted. Absent on changes recorded before it.
   */
  unit: optional(Schema.String),
});
export type AlertEvent = typeof AlertEvent.Type;

export const AlertHistoryResponse = Schema.Struct({ events: Schema.Array(AlertEvent) });
export type AlertHistoryResponse = typeof AlertHistoryResponse.Type;

/**
 * The values an alert rule's threshold can take in its query's unit: a percentage is 0 to 100; a
 * duration, rate, score or count is never negative; a custom metric's own unit can be anything.
 */
export function thresholdRange(q: Pick<SeriesQuery, 'metric' | 'stat' | 'filter'>): {
  readonly min?: number;
  readonly max?: number;
} {
  const unit = seriesUnit(q);
  if (unit === 'percent') return { min: 0, max: 100 };
  return unit === 'count' && q.metric === 'custom' ? {} : { min: 0 };
}

/** What a threshold in each unit is called, in a refusal. */
const THRESHOLD_NOUN: Record<string, string> = {
  percent: 'percentage',
  ms: 'duration',
  per_second: 'rate',
  score: 'score',
  count: 'count',
};

/**
 * Why a rule's threshold doesn't fit its query's unit ("5xx rate above 500%"), or undefined when
 * it does. The console's editor holds the same range; the API refuses what gets past it.
 */
export function checkAlertThreshold(
  q: Pick<SeriesQuery, 'metric' | 'stat' | 'filter'>,
  threshold: number,
): string | undefined {
  const { min, max } = thresholdRange(q);
  if ((min === undefined || threshold >= min) && (max === undefined || threshold <= max)) return undefined;
  const noun = THRESHOLD_NOUN[seriesUnit(q)] ?? 'count';
  const range = max === undefined ? `${min} or more` : `between ${min} and ${max}`;
  return `a ${noun} threshold is ${range}, not ${threshold}`;
}

export const breaches = (value: number, c: Pick<AlertCondition, 'op' | 'threshold'>): boolean =>
  c.op === 'above' ? value > c.threshold : value < c.threshold;

/** The state a rule moves to given its window's value (null: no data). */
export function nextAlertState(
  current: AlertState,
  value: number | null,
  rule: { readonly condition: AlertCondition; readonly missing: AlertMissingData },
): AlertState {
  if (value === null) {
    if (rule.missing === 'ok') return 'ok';
    if (rule.missing === 'alarm') return 'alarm';
    return current === 'alarm' || current === 'ok' ? current : 'no_data';
  }
  return breaches(value, rule.condition) ? 'alarm' : 'ok';
}
