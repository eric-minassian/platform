/**
 * The demo API's observability answers: series, logs, traces, errors and
 * the rest, computed from `data.ts`'s functions of time.
 */
import {
  ALERT_LAG_MINUTES,
  type AlertRule,
  type AlertState,
  durationPercentile,
  nextAlertState,
  type ErrorGroup,
  type LogFilters,
  type LogLine,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  type SeriesQuery,
  type SeriesResponse,
  type StatusClass,
  type TelemetryEvent,
  type TraceSummary,
} from '@ericminassian/platform-core';
import type { RealtimeMeasure } from '../jobs/realtime.ts';
import {
  APPS,
  type DemoApp,
  type DemoRoute,
  diurnal,
  INCIDENT,
  inIncident,
  jobBucket,
  jobFailures,
  jobMinute,
  type MinuteRoute,
  noise,
  nowMinute,
  pct,
  revAt,
  routeMinute,
  stageScale,
  sumMinutes,
  T0,
} from './data.ts';
import {
  byHandDetail,
  errorOf,
  jobEvent,
  passesTrace,
  type RunByHand,
  runError,
  runsAt,
  type TracePicks,
} from './jobs.ts';

const MIN = 60_000;
const HOUR = 3_600_000;

export interface Window {
  readonly from: number;
  readonly to: number;
}

/** The starts of a window's buckets of `res` that have begun: none after now. */
export function buckets(w: Window, res: QueryResolution): number[] {
  const step = QUERY_RESOLUTION_MS[res];
  const last = Math.min(w.to - 1, nowMinute());
  const out: number[] = [];
  for (let t = Math.floor(w.from / step) * step; t <= last && out.length < 2000; t += step) out.push(t);
  return out;
}

const routeKey = (r: DemoRoute) => `${r.method} ${r.route}`;

const statusCount = (m: MinuteRoute, classes: readonly StatusClass[]) =>
  classes.reduce((n, c) => n + m[`s${c}`], 0);

/**
 * A stage's realtime `measure` in buckets of `res` over `w` (a CloudWatch
 * metric on AWS): minute by minute, a fraction left over a whole one now and
 * then, so any bucket size sums to the same day.
 */
export function realtimeSeries(
  app: DemoApp,
  stage: string,
  measure: RealtimeMeasure,
  w: Window,
  res: QueryResolution,
): SeriesResponse {
  const k = stageScale(stage);
  // As many publishes as saving a note makes (`uses.ts`), some of them with several events.
  const per = { events: 13, publishes: 6.7, subscribes: 6, errors: 0.05 }[measure];
  const salt = measure.length;
  const minute = (t: number) => {
    const x = per * diurnal(t) * (0.6 + 0.8 * noise(t, 11 + salt)) * k;
    return Math.floor(x) + (noise(t, 12 + salt) < x - Math.floor(x) ? 1 : 0);
  };
  const step = QUERY_RESOLUTION_MS[res];
  const ts = buckets(w, res);
  return {
    res,
    timestamps: ts.map((t) => new Date(t).toISOString()),
    unit: 'count',
    series: [
      {
        key: 'all',
        values: app.realtime
          ? ts.map((t) => {
              let n = 0;
              for (let m = t; m < Math.min(t + step, nowMinute() + MIN); m += MIN) n += minute(m);
              return n;
            })
          : [],
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Alert rules, evaluated over the same minutes
// ---------------------------------------------------------------------------

interface WindowPart {
  /** What the stat counts: matching requests or runs. */
  num: number;
  /** What a share is of: all of them. */
  den: number;
  hist: number[];
  /** Runs' summed durations, ms; undefined for requests, whose rows keep none. */
  dur: number | undefined;
}

/** A minute's part of a rule's window, for the families the demo's rules watch (none for the rest). */
function minutePart(app: DemoApp, stage: string, q: SeriesQuery, t: number): WindowPart | undefined {
  // A week of minutes is read for each rule: durations only when the stat is one of theirs.
  const withHist = /^p\d+$/.test(q.stat);
  if (q.metric === 'requests' || q.metric === 'latency' || q.metric === 'cold_starts') {
    const routes = q.filter?.routes?.length
      ? app.routes.filter((r) => q.filter!.routes!.includes(routeKey(r)))
      : app.routes;
    const m = sumMinutes(routes.map((r) => routeMinute(app, r, t, stage, withHist)));
    const classes = q.filter?.status;
    const num = q.metric === 'cold_starts' ? m.cold : classes?.length ? statusCount(m, classes) : m.req;
    return { num, den: m.req, hist: m.hist, dur: undefined };
  }
  if (q.metric === 'jobs' || q.metric === 'job_duration') {
    const jobs = q.filter?.jobs?.length
      ? app.jobs.filter((j) => q.filter!.jobs!.includes(`${j.kind}:${j.name}`))
      : app.jobs;
    const part: WindowPart = { num: 0, den: 0, hist: [], dur: 0 };
    for (const j of jobs) {
      const b = withHist ? jobBucket(j, t, MIN, stage) : { ...jobMinute(j, t, stage), hist: [], dur: 0 };
      part.num +=
        q.filter?.outcome === 'error' ? b.error : q.filter?.outcome === 'ok' ? b.ok : b.ok + b.error;
      part.den += b.ok + b.error;
      part.hist = b.hist.map((n, i) => n + (part.hist[i] ?? 0));
      part.dur! += b.dur;
    }
    return part;
  }
  return undefined;
}

/** The stat of a window's parts, as the platform's `windowValue` reads it. */
function partValue(w: WindowPart, stat: SeriesQuery['stat'], seconds: number): number | null {
  const tidy = (v: number) => Number(v.toPrecision(6));
  if (stat === 'count') return w.num;
  if (stat === 'rate') return tidy(w.num / seconds);
  if (stat === 'percent') return w.den ? tidy((100 * w.num) / w.den) : null;
  if (/^p\d+$/.test(stat)) return durationPercentile(w.hist, Number(stat.slice(1)), w.dur);
  return null;
}

export interface AlertTimeline {
  readonly state: AlertState;
  readonly value: number | null;
  /** When it last changed state; none when it didn't in the span. */
  readonly since: number | undefined;
  readonly changes: ReadonlyArray<{
    readonly ts: number;
    readonly from: AlertState;
    readonly to: AlertState;
    readonly value: number | null;
  }>;
}

/**
 * A rule evaluated every minute from `from` on, the way the platform's
 * evaluator does it (`alertWindow`, `nextAlertState`), starting OK. Each call
 * carries the evaluation on to the minute of `to`, so the demo's rules keep
 * being checked while it runs: their state and value then, when each was last
 * checked, and each change on the way. It reads the minutes every chart sums,
 * so a firing rule's chart shows why.
 */
export function alertEvaluator(
  app: DemoApp,
  rule: Pick<AlertRule, 'stage' | 'query' | 'condition' | 'missing'>,
  from: number,
): (to: number) => AlertTimeline & { readonly evaluatedAt: number } {
  const { minutes } = rule.condition;
  // The minute evaluated next, and the window it reads: the `minutes` ending the lag before it.
  let next = Math.floor(from / MIN) * MIN;
  let window: WindowPart[] = [];
  const part = (t: number) => minutePart(app, rule.stage, rule.query, t);
  for (let t = next - (ALERT_LAG_MINUTES + minutes) * MIN; t < next - ALERT_LAG_MINUTES * MIN; t += MIN) {
    const p = part(t);
    if (!p) {
      window = [];
      break;
    }
    window.push(p);
  }
  if (window.length === 0) {
    return () => ({ state: 'no_data', value: null, since: undefined, changes: [], evaluatedAt: next });
  }
  const win: WindowPart = {
    num: 0,
    den: 0,
    hist: window[0]!.hist.map(() => 0),
    dur: window[0]!.dur === undefined ? undefined : 0,
  };
  const add = (p: WindowPart, sign: 1 | -1) => {
    win.num += sign * p.num;
    win.den += sign * p.den;
    p.hist.forEach((n, i) => (win.hist[i] = (win.hist[i] ?? 0) + sign * n));
    if (win.dur !== undefined) win.dur += sign * (p.dur ?? 0);
  };
  for (const p of window) add(p, 1);
  let state: AlertState = 'ok';
  let value: number | null = null;
  const changes: Array<AlertTimeline['changes'][number]> = [];
  return (to) => {
    for (; next <= to; next += MIN) {
      value = partValue(win, rule.query.stat, minutes * 60);
      const after = nextAlertState(state, value, rule);
      if (after !== state) changes.push({ ts: next, from: state, to: after, value });
      state = after;
      // Slide to the next evaluation's window: one minute out at the old end, one in at the new.
      add(window.shift()!, -1);
      const p = part(next - ALERT_LAG_MINUTES * MIN)!;
      window.push(p);
      add(p, 1);
    }
    return { state, value, since: changes.at(-1)?.ts, changes: [...changes], evaluatedAt: next - MIN };
  };
}

// ---------------------------------------------------------------------------
// Requests as log lines and traces
// ---------------------------------------------------------------------------

export interface DemoRequest {
  readonly trace: string;
  readonly ts: number;
  readonly route: DemoRoute;
  readonly status: number;
  readonly dur: number;
  readonly rev: string;
  readonly recorded: boolean;
  readonly calls: number;
  /** What it threw, by its error group; one that failed without it answered for a call that did. */
  readonly threw?: Thrown;
}

interface Thrown {
  readonly fingerprint: string;
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
}

/** A trace id that encodes its request: minute, route and sequence, so the trace endpoint can rebuild it. */
const traceId = (ts: number, routeIndex: number, seq: number) =>
  `${Math.floor(ts / MIN)
    .toString(16)
    .padStart(
      10,
      '0',
    )}${routeIndex.toString(16).padStart(2, '0')}${seq.toString(16).padStart(4, '0')}${'0'.repeat(16)}`;

export function decodeTrace(trace: string): { minute: number; routeIndex: number; seq: number } | undefined {
  if (!/^[0-9a-f]{32}$/.test(trace)) return undefined;
  return {
    minute: Number.parseInt(trace.slice(0, 10), 16) * MIN,
    routeIndex: Number.parseInt(trace.slice(10, 12), 16),
    seq: Number.parseInt(trace.slice(12, 16), 16),
  };
}

/** `n` moments from `first` to `last`, those two among them, about as far apart as each other. */
const spread = (first: number, last: number, n: number, salt: number): number[] =>
  Array.from({ length: n }, (_, i) => {
    const at = i === 0 || i === n - 1 ? i : i + noise(first + i * MIN, salt) - 0.5;
    return Math.round(first + ((last - first) * at) / (n - 1));
  });

/** As its dead letter has it too: the route runs the job's own code. */
const FEED_URL: Thrown = {
  fingerprint: 'fp_feedurl',
  ...errorOf("TypeError: Cannot read properties of undefined (reading 'feedUrl')"),
};
const RANKING: Thrown = {
  fingerprint: 'fp_timeout',
  name: 'TimeoutError',
  message: 'search ranking took longer than 5000ms',
  stack:
    'TimeoutError: search ranking took longer than 5000ms\n    at rank (src/search/rank.ts:61:9)\n    at search (src/routes/search.ts:28:18)',
};

/**
 * Atlas's searches whose ranking timed out, since soon after the deployment that changed it, by their minute.
 */
const TIMED_OUT = new Map(
  spread(T0 - 3 * HOUR + 23 * MIN, T0 - 40 * MIN, 6, 10).map((at) => [Math.floor(at / MIN) * MIN, at]),
);
const SEARCH = '/api/search';

/** The requests of one minute, a sample of at most `cap` per route. */
export function requestsAt(app: DemoApp, stage: string, minute: number, cap = 6): DemoRequest[] {
  const out: DemoRequest[] = [];
  app.routes.forEach((route, ri) => {
    const m = routeMinute(app, route, minute, stage);
    const n = Math.min(m.req, cap);
    for (let i = 0; i < n; i++) {
      const salt = ri * 1000 + i;
      const failed = i < Math.round((m.s5xx / Math.max(m.req, 1)) * n);
      const median = pct(m.hist, 50) ?? route.median;
      const dur = Math.round(median * Math.exp((noise(minute, salt) - 0.5) * 1.6) * (failed ? 1.7 : 1));
      out.push({
        trace: traceId(minute, ri, i),
        ts: minute + Math.floor(noise(minute, salt + 500) * 59_000),
        route,
        status: failed ? 500 : route.route === '/' && noise(minute, salt + 9) < 0.1 ? 304 : 200,
        dur,
        rev: revAt(app.record.name, stage, minute),
        recorded: failed || dur >= 1000 || noise(minute, salt + 77) < 0.05,
        calls: 2 + Math.floor(noise(minute, salt + 31) * 6),
        ...(failed && route.broken && inIncident(minute) ? { threw: FEED_URL } : {}),
      });
    }
    const timedOut = TIMED_OUT.get(minute);
    const first = out.find((r) => r.route === route);
    if (timedOut !== undefined && route.route === SEARCH && stage === 'prod' && first !== undefined)
      out[out.indexOf(first)] = {
        ...first,
        ts: timedOut,
        status: 500,
        dur: 5_012,
        recorded: true,
        threw: RANKING,
      };
  });
  return out;
}

export function traceSummaries(
  app: DemoApp,
  stage: string,
  w: Window,
  picks: TracePicks,
  limit: number,
): { traces: TraceSummary[]; truncated: boolean } {
  const out: TraceSummary[] = [];
  const { f } = picks;
  const end = Math.min(w.to, Date.now());
  if (f?.kind === 'job' || (f?.jobs?.length && !f.routes?.length)) return { traces: [], truncated: false };
  // Sample whole minutes newest first; long ranges step over minutes to stay quick.
  const minutes = Math.max(1, Math.floor((end - w.from) / MIN));
  const stride = Math.max(1, Math.floor(minutes / 400));
  for (let m = Math.floor(end / MIN) * MIN; m >= w.from && out.length < limit + 1; m -= stride * MIN) {
    for (const r of requestsAt(app, stage, m, 3)) {
      const name = `${r.route.method} ${r.route.route}`;
      if (f?.routes?.length && !f.routes.includes(name) && !f.routes.includes(r.route.route)) continue;
      if (f?.status?.length && !f.status.some((c) => Math.floor(r.status / 100) === Number(c[0]))) continue;
      if (f?.outcome === 'error' && r.status < 500) continue;
      if (f?.outcome === 'ok' && r.status >= 500) continue;
      if (f?.minMs !== undefined && r.dur < f.minMs) continue;
      if (f?.recorded && !r.recorded) continue;
      const row: TraceSummary = {
        trace: r.trace,
        ts: new Date(r.ts - r.dur).toISOString(),
        kind: 'req',
        name,
        status: r.status,
        failed: r.status >= 500,
        dur: r.dur,
        recorded: r.recorded,
        ...(r.recorded ? {} : { calls: r.calls }),
        rev: r.rev,
      };
      if (passesTrace(row, picks)) out.push(row);
    }
  }
  out.sort((a, b) => b.ts.localeCompare(a.ts));
  return { traces: out.slice(0, limit), truncated: out.length > limit };
}

const base = (app: string, stage: string, ts: number, rev: string, trace: string) => ({
  _p: 1 as const,
  ts,
  app,
  stage,
  rev,
  trace,
});

/** The trace endpoint's requests of a minute: the sample `traceEvents` rebuilds a trace from. */
const tracedRequestsAt = (app: DemoApp, stage: string, minute: number) => requestsAt(app, stage, minute, 6);

/** A request's own event, as its trace and its log line carry it. */
function requestEvent(app: DemoApp, stage: string, r: DemoRequest): TelemetryEvent {
  return {
    ...base(app.record.name, stage, r.ts, r.rev, r.trace),
    t: 'req',
    method: r.route.method,
    route: r.route.route,
    status: r.status,
    dur: r.dur,
    span: `${r.trace.slice(0, 15)}0`,
    ...(r.recorded ? {} : { calls: r.calls, callMs: Math.round(r.dur * 0.6) }),
  };
}

export function traceEvents(app: DemoApp, stage: string, trace: string): TelemetryEvent[] {
  const d = decodeTrace(trace);
  if (!d) return [];
  const r = tracedRequestsAt(app, stage, d.minute).find((x) => x.trace === trace);
  if (!r) return [];
  const start = r.ts - r.dur;
  const b = (ts: number) => base(app.record.name, stage, ts, r.rev, trace);
  const failed = r.status >= 500;
  const events: TelemetryEvent[] = [requestEvent(app, stage, r)];
  if (r.recorded) {
    const parent = `${trace.slice(0, 15)}0`;
    const spans: Array<[string, string, number, number, 'ok' | 'error']> = r.route.broken
      ? [
          ['db.get', 'sources', 0.01, 0.01, 'ok'],
          ['fetch', 'news.example.org/feed.xml', 0.03, 0.82, 'ok'],
          ['db.query', 'items', 0.86, 0.03, 'ok'],
          ['storage.put', 'feeds/src_19.xml', 0.9, 0.04, failed ? 'error' : 'ok'],
        ]
      : r.threw === RANKING
        ? [
            ['db.get', 'session', 0.001, 0.003, 'ok'],
            ['db.query', 'items by title', 0.005, 0.025, 'ok'],
            ['fetch', 'api.example.net/rank', 0.032, 0.965, 'error'],
          ]
        : [
            ['db.get', 'session', 0.02, 0.05, 'ok'],
            ['db.query', r.route.route.includes('search') ? 'items by title' : 'items', 0.1, 0.55, 'ok'],
            ['fetch', 'api.example.net/rank', 0.68, 0.25, failed ? 'error' : 'ok'],
          ];
    spans.forEach(([op, name, s, dur, status], i) =>
      events.push({
        ...b(start + Math.round((s + dur) * r.dur)),
        t: 'span',
        op,
        name,
        dur: Math.round(dur * r.dur),
        status,
        start: Math.round(s * r.dur),
        span: `${trace.slice(0, 15)}${i + 1}`,
        parent,
      }),
    );
    events.push({
      ...b(start + Math.round(0.95 * r.dur)),
      t: 'log',
      level: failed ? 'error' : 'info',
      msg: !failed ? 'served from index' : r.threw === undefined ? UPSTREAM_FAILED : 'the request failed',
      parent,
    });
  }
  if (r.threw !== undefined)
    events.push({ ...b(r.ts - 2), t: 'err', source: 'http', ...r.threw, route: r.route.route });
  return events.toSorted((a, c) => a.ts - c.ts);
}

/** What a request that failed without throwing logged. */
const UPSTREAM_FAILED = 'api.example.net answered 503';

// ---------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------

/** `traced` is the request as its trace rebuilds it (`tracedRequestsAt`), whose event the line carries. */
function lineFor(app: DemoApp, stage: string, r: DemoRequest, traced: DemoRequest | undefined): LogLine[] {
  const event = traced && requestEvent(app, stage, traced);
  const lines: LogLine[] = [
    {
      ts: new Date(r.ts).toISOString(),
      stream: 'web',
      level: r.status >= 500 ? 'error' : 'info',
      message: `${r.route.method} ${r.route.route} → ${r.status} · ${r.dur >= 1000 ? `${(r.dur / 1000).toFixed(2)}s` : `${r.dur}ms`}`,
      trace: r.trace,
      ...(event ? { event } : {}),
    },
  ];
  if (r.status >= 500) {
    const at = { ...base(app.record.name, stage, r.ts + 3, r.rev, r.trace) };
    lines.push({
      ts: new Date(r.ts + 3).toISOString(),
      stream: 'web',
      level: 'error',
      message: r.threw === undefined ? UPSTREAM_FAILED : `${r.threw.name}: ${r.threw.message}`,
      trace: r.trace,
      event:
        r.threw === undefined
          ? { ...at, t: 'log', level: 'error', msg: UPSTREAM_FAILED }
          : { ...at, t: 'err', source: 'http', ...r.threw, route: r.route.route },
    });
  }
  return lines;
}

/** `byHand` are the runs started from the console that finished in this minute. */
function workerLines(
  app: DemoApp,
  stage: string,
  minute: number,
  byHand: ReadonlyArray<RunByHand>,
): LogLine[] {
  const now = Date.now();
  const started = byHand
    .filter((r) => r.at >= minute && r.at < minute + MIN && r.at <= now)
    .map(byHandDetail);
  const out = [...runsAt(app, stage, minute), ...started].flatMap((run): ReadonlyArray<LogLine> => {
    const took = run.dur >= 1000 ? `${(run.dur / 1000).toFixed(2)}s` : `${run.dur}ms`;
    const error = runError(app, stage, run);
    const line = (at: number, rest: Pick<LogLine, 'level' | 'message' | 'event'>): LogLine => ({
      ts: new Date(at).toISOString(),
      stream: 'worker',
      trace: run.trace,
      ...rest,
    });
    return [
      ...(error === undefined
        ? []
        : [line(run.at - 2, { level: 'error', message: run.said ?? '', event: error })]),
      // A failed run's error is the line before it: its own is `info`, as the platform reads it.
      line(run.at, {
        level: 'info',
        message: `${run.kind} ${run.name} → ${run.failed ? 'failed' : 'ok'} · ${took}${run.next === 'retry' ? ' · retrying in 30s' : ''}`,
        event: jobEvent(app, stage, run),
      }),
    ];
  });
  if (noise(minute, 61) < 0.08) {
    out.push({
      ts: new Date(minute + 59_000).toISOString(),
      stream: 'web',
      level: 'system',
      message:
        'REPORT Duration: 182.41 ms Billed Duration: 183 ms Memory Size: 512 MB Max Memory Used: 141 MB',
    });
  }
  if (noise(minute, 71) < 0.02) {
    out.push({
      ts: new Date(minute + 12_000).toISOString(),
      stream: 'web',
      level: 'warn',
      message: 'search: query took 1.2s, falling back to prefix match',
    });
  }
  return out;
}

const STATUS_RE = /→ (\d{3})/;

export function matchesLine(
  l: LogLine,
  q: string | undefined,
  stream: string | undefined,
  f: LogFilters | undefined,
): boolean {
  if (stream && l.stream !== stream) return false;
  if (q && !l.message.toLowerCase().includes(q.toLowerCase())) return false;
  if (!f) return true;
  if (f.levels?.length && !f.levels.includes((l.level ?? 'info') as never)) return false;
  if (f.streams?.length && !f.streams.includes(l.stream)) return false;
  const event = l.event as { route?: string; rev?: string } | undefined;
  if (f.routes?.length && !f.routes.some((r) => event?.route === r || l.message.includes(` ${r} `)))
    return false;
  if (f.revs?.length && !f.revs.includes(event?.rev ?? '')) return false;
  if (f.trace && l.trace !== f.trace) return false;
  if (f.error && !(l.event?.t === 'err' && l.event.fingerprint === f.error)) return false;
  if (f.status?.length) {
    const s = STATUS_RE.exec(l.message)?.[1];
    if (!s || !f.status.includes(`${s[0]}xx` as StatusClass)) return false;
  }
  return true;
}

/** Log lines of a window, newest first. `before` continues a page. */
export function logLines(
  app: DemoApp,
  stage: string,
  w: Window,
  opts: {
    q?: string | undefined;
    stream?: string | undefined;
    f?: LogFilters | undefined;
    limit: number;
    before?: number | undefined;
    /** Runs started from the console. */
    byHand?: ReadonlyArray<RunByHand> | undefined;
    /** More lines of a minute (the browser's). */
    extra?: ((minute: number) => LogLine[]) | undefined;
  },
): { lines: LogLine[]; next?: number } {
  const lines: LogLine[] = [];
  const end = Math.min(opts.before ?? w.to, Date.now());
  let m = Math.floor(end / MIN) * MIN;
  let scanned = 0;
  while (m >= w.from && lines.length < opts.limit && scanned < 3000) {
    // Built once a minute, not once a line: the facet stats read thousands of minutes a request.
    const traced = new Map(tracedRequestsAt(app, stage, m).map((r) => [r.trace, r]));
    const minute = [
      ...requestsAt(app, stage, m, 3).flatMap((r) => lineFor(app, stage, r, traced.get(r.trace))),
      ...workerLines(app, stage, m, opts.byHand ?? []),
      ...(opts.extra?.(m) ?? []),
    ]
      .filter((l) => Date.parse(l.ts) < end && matchesLine(l, opts.q, opts.stream, opts.f))
      .toSorted((a, b) => b.ts.localeCompare(a.ts));
    lines.push(...minute);
    m -= MIN;
    scanned++;
  }
  const page = lines.slice(0, opts.limit);
  const last = page.at(-1);
  return { lines: page, ...(m >= w.from && last ? { next: Date.parse(last.ts) } : {}) };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * When atlas's refresh failed on the feed host's 429s, from three days before
 * the server started until now: every failed run outside the incident. Kept
 * for the minute.
 */
let throttleCache: { readonly minute: number; readonly times: number[] } | undefined;
function throttledFailures(): number[] {
  const minute = nowMinute();
  if (throttleCache?.minute !== minute) {
    const refresh = APPS.find((a) => a.record.name === 'atlas')!.jobs.find((j) => j.name === 'refresh')!;
    const times = jobFailures(refresh, T0 - 3 * 86_400_000, minute + MIN, 'prod').filter(
      (t) => !inIncident(t),
    );
    throttleCache = { minute, times };
  }
  return throttleCache.times;
}

export function errorGroups(app: DemoApp, stage: string): ErrorGroup[] {
  if (stage !== 'prod') return [];
  const groups: ErrorGroup[] = [];
  if (app.record.name === 'atlas') {
    const throttled = throttledFailures();
    const last = Math.floor(throttled.at(-1)! / MIN) * MIN;
    const lastRun = runsAt(app, stage, last).find((run) => run.at === throttled.at(-1));
    const timeouts = [...TIMED_OUT.values()];
    const throttledError = errorOf('FetchError: news.example.org answered 429 Too Many Requests');
    groups.push(
      {
        fingerprint: FEED_URL.fingerprint,
        stage,
        name: FEED_URL.name,
        message: FEED_URL.message,
        source: 'http',
        count: 214,
        firstSeen: new Date(INCIDENT.from + 60_000).toISOString(),
        lastSeen: new Date(INCIDENT.to - 30_000).toISOString(),
        status: 'resolved',
        sample: {
          ...(FEED_URL.stack === undefined ? {} : { stack: FEED_URL.stack }),
          route: '/api/sources/:id/refresh',
          trace: traceId(INCIDENT.from + 20 * MIN, 3, 0),
          rev: revAt('atlas', 'prod', INCIDENT.from + MIN),
        },
      },
      {
        fingerprint: 'fp_fetch429',
        stage,
        name: throttledError.name,
        message: throttledError.message,
        source: 'job',
        count: throttled.length,
        firstSeen: new Date(throttled[0]!).toISOString(),
        lastSeen: new Date(throttled.at(-1)!).toISOString(),
        status: 'open',
        sample: {
          stack: throttledError.stack,
          job: 'queue:refresh',
          ...(lastRun === undefined ? {} : { trace: lastRun.trace }),
          rev: revAt('atlas', 'prod', throttled.at(-1)!),
        },
      },
      {
        fingerprint: RANKING.fingerprint,
        stage,
        name: RANKING.name,
        message: RANKING.message,
        source: 'http',
        count: timeouts.length,
        firstSeen: new Date(timeouts[0]!).toISOString(),
        lastSeen: new Date(timeouts.at(-1)!).toISOString(),
        status: 'open',
        sample: {
          route: SEARCH,
          trace: traceId(
            timeouts.at(-1)!,
            app.routes.findIndex((r) => r.route === SEARCH),
            0,
          ),
          rev: revAt('atlas', 'prod', timeouts.at(-1)!),
          stack: RANKING.stack!,
        },
      },
    );
  }
  if (app.record.name === 'inbox') {
    groups.push({
      fingerprint: 'fp_smtp',
      stage,
      name: 'EmailNotSent',
      message: 'recipient is on the suppression list',
      source: 'job',
      count: 3,
      firstSeen: new Date(T0 - 5 * 86_400_000).toISOString(),
      lastSeen: new Date(T0 - 40 * 3_600_000).toISOString(),
      status: 'ignored',
      sample: { job: 'queue:send' },
    });
  }
  return groups;
}

/**
 * When each of an error group's events happened: its count spread between
 * its first and last sighting, so the occurrences chart and the per-deployment
 * counts add up to the group's own count.
 */
export function errorEventTimes(group: ErrorGroup): number[] {
  // The feed host's 429s are failed job runs: their own times, as the Jobs page counts them.
  if (group.fingerprint === 'fp_fetch429') return [...throttledFailures()];
  if (group.fingerprint === RANKING.fingerprint) return [...TIMED_OUT.values()];
  const first = Date.parse(group.firstSeen);
  const last = Date.parse(group.lastSeen);
  if (group.count < 2) return group.count === 1 ? [last] : [];
  return spread(first, last, group.count, group.fingerprint.length);
}

export { APPS };
