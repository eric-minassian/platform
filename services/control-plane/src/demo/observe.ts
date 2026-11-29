/**
 * The demo API's observability answers: series, logs, traces, errors and
 * the rest, computed from `data.ts`'s functions of time.
 */
import {
  ALERT_LAG_MINUTES,
  type AlertRule,
  type AlertState,
  bucketPercentile,
  checkSeriesQuery,
  durationPercentile,
  isSampled,
  MIN_BUCKET_REQUESTS,
  nextAlertState,
  sampledResolution,
  widerSampledNote,
  type ErrorGroup,
  type LogFilters,
  type LogLine,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  type SeriesLine,
  type SeriesQuery,
  type SeriesResponse,
  seriesUnit,
  type StatusClass,
  type TelemetryEvent,
  type TraceFilters,
  type TraceSummary,
} from '@ericminassian/platform-core';
import {
  APPS,
  bucketTraffic,
  type DemoApp,
  type DemoRoute,
  deploymentsOf,
  diurnal,
  EDGE_PER_SERVER_REQUEST,
  INCIDENT,
  inIncident,
  jobBucket,
  jobFailures,
  jobMinute,
  jobRunsAt,
  type MinuteRoute,
  noise,
  nowMinute,
  PAGE_VIEW_SHARE,
  pct,
  routeMinute,
  stageScale,
  sumMinutes,
  T0,
} from './data.ts';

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

function scaled(m: MinuteRoute, k: number): MinuteRoute {
  if (k === 1) return m;
  const s = (n: number) => Math.round(n * k);
  return {
    req: s(m.req),
    s2xx: s(m.s2xx),
    s3xx: s(m.s3xx),
    s4xx: s(m.s4xx),
    s5xx: s(m.s5xx),
    cold: s(m.cold),
    hist: m.hist.map(s),
  };
}

const statusCount = (m: MinuteRoute, classes: readonly StatusClass[]) =>
  classes.reduce((n, c) => n + m[`s${c}`], 0);

/** The value a stat gives a bucket of requests. */
function requestValue(q: SeriesQuery, m: MinuteRoute, stepMs: number): number | null {
  const classes = q.filter?.status;
  const matched = classes?.length ? statusCount(m, classes) : m.req;
  if (q.stat === 'count') return q.metric === 'cold_starts' ? m.cold : matched;
  if (q.stat === 'rate') return matched / (stepMs / 1000);
  if (q.stat === 'percent') {
    // A share of a handful of requests is noise, as the API answers it.
    if (!m.req || (isSampled(q) && m.req < MIN_BUCKET_REQUESTS)) return null;
    if (q.metric === 'cold_starts') return (100 * m.cold) / m.req;
    return (100 * matched) / m.req;
  }
  if (q.stat === 'p50' || q.stat === 'p90' || q.stat === 'p95' || q.stat === 'p99')
    return bucketPercentile(m.hist, Number(q.stat.slice(1)));
  return null;
}

export function series(
  app: DemoApp,
  stage: string,
  q: SeriesQuery,
  w: Window,
  asked: QueryResolution,
): SeriesResponse {
  const problem = checkSeriesQuery(q);
  if (problem) throw new Error(problem);
  const k = stageScale(stage);
  const routes = q.filter?.routes?.length
    ? app.routes.filter((r) => q.filter!.routes!.includes(routeKey(r)))
    : app.routes;
  // As the API answers it: a quiet app's percentiles and shares in buckets with the requests behind them.
  const sampled = isSampled(q);
  const res = sampled
    ? sampledResolution(
        asked,
        (r) => buckets(w, r).map((t) => bucketTraffic(app, routes, t, QUERY_RESOLUTION_MS[r], stage).req),
        MIN_BUCKET_REQUESTS,
      )
    : asked;
  const step = QUERY_RESOLUTION_MS[res];
  // With each bucket's requests when sampled, like the API's.
  const line = (key: string, traffic: readonly MinuteRoute[], query = q): SeriesLine => ({
    key,
    values: traffic.map((m) => requestValue(query, m, step)),
    ...(sampled ? { samples: traffic.map((m) => m.req) } : {}),
  });
  const ts = buckets(w, res);
  const timestamps = ts.map((t) => new Date(t).toISOString());
  const unit =
    q.metric === 'custom'
      ? (app.metrics.find((m) => q.filter?.names?.includes(m.name))?.unit ?? 'count')
      : seriesUnit(q);
  const lines: SeriesLine[] = [];
  let histogram: number[][] | undefined;

  if (q.metric === 'requests' || q.metric === 'latency' || q.metric === 'cold_starts') {
    if (q.groupBy === 'route') {
      for (const r of routes) {
        lines.push(
          line(
            routeKey(r),
            ts.map((t) => bucketTraffic(app, [r], t, step, stage)),
          ),
        );
      }
    } else {
      const traffic = ts.map((t) => bucketTraffic(app, routes, t, step, stage));
      if (q.stat === 'histogram') histogram = traffic.map((m) => m.hist);
      else if (q.groupBy === 'status') {
        for (const c of ['2xx', '3xx', '4xx', '5xx'] as const)
          lines.push(line(c, traffic, { ...q, filter: { ...q.filter, status: [c] } }));
      } else lines.push(line('all', traffic));
    }
  } else if (q.metric === 'page_views' || q.metric === 'edge_requests') {
    const traffic = ts.map((t) =>
      scaled(bucketTraffic(app, app.routes, t, step, stage), EDGE_PER_SERVER_REQUEST),
    );
    if (q.metric === 'page_views') {
      const views = traffic.map((m) => Math.round(m.req * PAGE_VIEW_SHARE));
      lines.push({ key: 'all', values: q.stat === 'rate' ? views.map((v) => v / (step / 1000)) : views });
    } else if (q.groupBy === 'status') {
      for (const c of ['2xx', '3xx', '4xx', '5xx'] as const) {
        lines.push({
          key: c,
          values: traffic.map((m) => requestValue({ ...q, filter: { ...q.filter, status: [c] } }, m, step)),
        });
      }
    } else lines.push({ key: 'all', values: traffic.map((m) => requestValue(q, m, step)) });
  } else if (q.metric === 'jobs' || q.metric === 'job_duration') {
    const jobs = q.filter?.jobs?.length
      ? app.jobs.filter((j) => q.filter!.jobs!.includes(`${j.kind}:${j.name}`))
      : app.jobs;
    type Bucket = ReturnType<typeof jobBucket>;
    const value = (b: Bucket) => {
      const total = b.ok + b.error;
      const matched = q.filter?.outcome === 'error' ? b.error : q.filter?.outcome === 'ok' ? b.ok : total;
      if (q.stat === 'count') return matched;
      if (q.stat === 'rate') return matched / (step / 1000);
      if (q.stat === 'percent') return total ? (100 * matched) / total : null;
      return durationPercentile(b.hist, Number(q.stat.slice(1)), b.dur);
    };
    const sum = (bs: Bucket[]): Bucket => ({
      ok: bs.reduce((n, b) => n + b.ok, 0),
      error: bs.reduce((n, b) => n + b.error, 0),
      dur: bs.reduce((n, b) => n + b.dur, 0),
      hist: bs[0]?.hist.map((_, i) => bs.reduce((n, b) => n + (b.hist[i] ?? 0), 0)) ?? [],
    });
    if (q.groupBy === 'job') {
      for (const j of jobs)
        lines.push({
          key: `${j.kind}:${j.name}`,
          values: ts.map((t) => value(jobBucket(j, t, step, stage))),
        });
    } else if (q.groupBy === 'outcome') {
      for (const outcome of ['ok', 'error'] as const) {
        lines.push({
          key: outcome,
          values: ts.map((t) => {
            const b = sum(jobs.map((j) => jobBucket(j, t, step, stage)));
            return outcome === 'ok' ? b.ok : b.error;
          }),
        });
      }
    } else {
      const all = ts.map((t) => sum(jobs.map((j) => jobBucket(j, t, step, stage))));
      if (q.stat === 'histogram') histogram = all.map((b) => b.hist);
      else lines.push({ key: 'all', values: all.map(value) });
    }
  } else if (q.metric === 'custom') {
    const metrics = q.filter?.names?.length
      ? app.metrics.filter((m) => q.filter!.names!.includes(m.name))
      : app.metrics;
    for (const m of metrics) {
      lines.push({
        key: q.groupBy === 'name' ? m.name : 'all',
        values: ts.map((t) => {
          const count = Math.round(
            m.perMinute * (step / MIN) * diurnal(t) * (0.7 + 0.6 * noise(t, m.name.length)) * k,
          );
          const each = m.value ?? 1;
          if (q.stat === 'count') return count;
          if (q.stat === 'sum') return count * each;
          if (q.stat === 'avg') return count ? each * (0.8 + 0.4 * noise(t, 7)) : null;
          return count ? each * 1.9 : null;
        }),
      });
    }
  } else if (q.metric === 'rate_limit') {
    const limits = q.filter?.names?.length
      ? app.limits.filter((l) => q.filter!.names!.includes(l))
      : app.limits;
    const bucket = (t: number, salt: number) => {
      const allowed = Math.round(
        app.peak * 0.3 * (step / MIN) * diurnal(t) * (0.7 + 0.6 * noise(t, salt)) * k,
      );
      const denied = Math.round(allowed * (inIncident(t) ? 0.08 : 0.005) * (noise(t, salt + 1) * 2));
      return { allowed, denied };
    };
    const value = (b: { allowed: number; denied: number }, outcome = q.filter?.outcome) => {
      const total = b.allowed + b.denied;
      const matched = outcome === 'denied' ? b.denied : outcome === 'allowed' ? b.allowed : total;
      return q.stat === 'percent' ? (total ? (100 * (outcome ? matched : b.denied)) / total : null) : matched;
    };
    if (q.groupBy === 'outcome') {
      for (const outcome of ['allowed', 'denied'] as const) {
        lines.push({ key: outcome, values: ts.map((t) => value(bucket(t, 3), outcome)) });
      }
    } else {
      for (const [i, l] of limits.entries()) {
        lines.push({ key: q.groupBy === 'name' ? l : 'all', values: ts.map((t) => value(bucket(t, 3 + i))) });
      }
    }
  } else {
    const measure = q.filter?.measure ?? 'events';
    const per = { events: 90, publishes: 30, subscribes: 6, errors: 0.05 }[measure] ?? 1;
    const salt = measure.length;
    // Minute by minute, a fraction left over a whole one now and then, so any bucket size sums to the same day.
    const minute = (t: number) => {
      const x = per * diurnal(t) * (0.6 + 0.8 * noise(t, 11 + salt)) * k;
      return Math.floor(x) + (noise(t, 12 + salt) < x - Math.floor(x) ? 1 : 0);
    };
    lines.push({
      key: 'all',
      values: app.realtime
        ? ts.map((t) => {
            let n = 0;
            for (let m = t; m < Math.min(t + step, nowMinute() + MIN); m += MIN) n += minute(m);
            return n;
          })
        : [],
    });
  }

  const ranked = lines
    .map((l) => ({ l, total: l.values.reduce<number>((n, v) => n + (v ?? 0), 0) }))
    .toSorted((a, b) => b.total - a.total);
  const cut = q.groupBy && ranked.length > 10;
  const notes = [
    ...(res !== asked ? [widerSampledNote(res)] : []),
    ...(cut ? [`Showing the 10 largest of ${ranked.length} groups.`] : []),
  ];
  return {
    res,
    timestamps,
    unit,
    series: q.groupBy ? ranked.slice(0, 10).map((r) => r.l) : lines,
    ...(histogram ? { histogram } : {}),
    ...(notes.length ? { note: notes.join('; ') } : {}),
  };
}

/**
 * Each route's traffic in a window, as the API's route summaries read it:
 * the hours (days, past two weeks) from the one the window starts in, each
 * the route series' minutes summed. Routes without a request are left out,
 * as they have no rows.
 */
export function routeTraffic(
  app: DemoApp,
  stage: string,
  w: Window,
): Array<{ readonly route: DemoRoute; readonly traffic: MinuteRoute }> {
  const res: QueryResolution = w.to - w.from <= 14 * 24 * HOUR ? '1h' : '1d';
  const starts = buckets(w, res);
  return app.routes
    .map((route) => ({
      route,
      traffic: sumMinutes(starts.map((t) => bucketTraffic(app, [route], t, QUERY_RESOLUTION_MS[res], stage))),
    }))
    .filter((r) => r.traffic.req > 0);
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
}

/**
 * A stage's succeeded deployments, newest first, with when each went live. Every request line
 * asks for its `rev`, so these are built once rather than as records each time (the demo's
 * deployments never change while it runs).
 */
const liveDeployments = new Map<string, ReadonlyArray<{ readonly at: number; readonly id: string }>>();

/** The live deployment's id at `ts`, for `rev` fields. */
export function revAt(app: string, stage: string, ts: number): string {
  const key = `${app}/${stage}`;
  let live = liveDeployments.get(key);
  if (!live) {
    live = deploymentsOf(app, stage)
      .filter((d) => d.status === 'succeeded')
      .map((d) => ({ at: Date.parse(d.finishedAt ?? d.createdAt), id: d.id }));
    liveDeployments.set(key, live);
  }
  return live.find((d) => d.at <= ts)?.id ?? 'dep_unknown';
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
      });
    }
  });
  return out;
}

export function traceSummaries(
  app: DemoApp,
  stage: string,
  w: Window,
  f: TraceFilters | undefined,
  limit: number,
): { traces: TraceSummary[]; truncated: boolean } {
  const out: TraceSummary[] = [];
  const end = Math.min(w.to, Date.now());
  // Sample whole minutes newest first; long ranges step over minutes to stay quick.
  const minutes = Math.max(1, Math.floor((end - w.from) / MIN));
  const stride = Math.max(1, Math.floor(minutes / 400));
  for (let m = Math.floor(end / MIN) * MIN; m >= w.from && out.length < limit + 1; m -= stride * MIN) {
    if (f?.kind === 'job') break;
    for (const r of requestsAt(app, stage, m, 3)) {
      const name = `${r.route.method} ${r.route.route}`;
      if (f?.routes?.length && !f.routes.includes(name)) continue;
      if (f?.outcome === 'error' && r.status < 500) continue;
      if (f?.outcome === 'ok' && r.status >= 500) continue;
      if (f?.minMs !== undefined && r.dur < f.minMs) continue;
      if (f?.recorded && !r.recorded) continue;
      out.push({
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
      });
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
      : [
          ['db.get', 'session', 0.02, 0.05, 'ok'],
          ['db.query', r.route.route.includes('search') ? 'items by title' : 'items', 0.1, 0.55, 'ok'],
          ['fetch', 'api.example.net/rank', 0.68, 0.25, 'ok'],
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
      msg: failed ? 'refresh failed' : 'served from index',
      parent,
    });
  }
  if (failed) {
    events.push({
      ...b(r.ts - 2),
      t: 'err',
      source: 'http',
      name: 'TypeError',
      message: "Cannot read properties of undefined (reading 'feedUrl')",
      stack: ERROR_STACK,
      route: r.route.route,
      fingerprint: 'fp_feedurl',
    });
  }
  return events.toSorted((a, c) => a.ts - c.ts);
}

export const ERROR_STACK = `TypeError: Cannot read properties of undefined (reading 'feedUrl')
    at refreshSource (src/sources/refresh.ts:42:31)
    at handler (src/routes/sources.ts:88:12)
    at processTicksAndRejections (node:internal/process/task_queues:95:5)`;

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
    lines.push({
      ts: new Date(r.ts + 3).toISOString(),
      stream: 'web',
      level: 'error',
      message: "TypeError: Cannot read properties of undefined (reading 'feedUrl')",
      trace: r.trace,
      event: {
        ...base(app.record.name, stage, r.ts + 3, r.rev, r.trace),
        t: 'err',
        source: 'http',
        name: 'TypeError',
        message: "Cannot read properties of undefined (reading 'feedUrl')",
        stack: ERROR_STACK,
        route: r.route.route,
        fingerprint: 'fp_feedurl',
      },
    });
  }
  return lines;
}

function workerLines(app: DemoApp, stage: string, minute: number): LogLine[] {
  const out: LogLine[] = [];
  for (const job of app.jobs) {
    for (const run of jobRunsAt(job, minute, stage)) {
      const trace = `${Math.floor(run.at / MIN)
        .toString(16)
        .padStart(10, '0')}ff0000${'0'.repeat(16)}`;
      out.push({
        ts: new Date(run.at).toISOString(),
        stream: 'worker',
        level: run.failed ? 'error' : 'info',
        message: !run.failed
          ? `${job.kind} ${job.name} → ok · ${run.dur >= 1000 ? `${(run.dur / 1000).toFixed(2)}s` : `${run.dur}ms`}`
          : inIncident(run.at)
            ? `${job.kind} ${job.name} failed: TypeError: Cannot read properties of undefined (reading 'feedUrl') · retrying`
            : `${job.kind} ${job.name} failed: news.example.org answered 429 Too Many Requests · retrying in 30s`,
        trace,
      });
    }
  }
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
      ...workerLines(app, stage, m),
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
    groups.push(
      {
        fingerprint: 'fp_feedurl',
        stage,
        name: 'TypeError',
        message: "Cannot read properties of undefined (reading 'feedUrl')",
        source: 'http',
        count: 214,
        firstSeen: new Date(INCIDENT.from + 60_000).toISOString(),
        lastSeen: new Date(INCIDENT.to - 30_000).toISOString(),
        status: 'resolved',
        sample: {
          stack: ERROR_STACK,
          route: '/api/sources/:id/refresh',
          trace: traceId(INCIDENT.from + 20 * MIN, 3, 0),
          rev: revAt('atlas', 'prod', INCIDENT.from + MIN),
        },
      },
      {
        fingerprint: 'fp_fetch429',
        stage,
        name: 'FetchError',
        message: 'news.example.org answered 429 Too Many Requests',
        source: 'job',
        count: throttled.length,
        firstSeen: new Date(throttled[0]!).toISOString(),
        lastSeen: new Date(throttled.at(-1)!).toISOString(),
        status: 'open',
        sample: {
          stack:
            'FetchError: news.example.org answered 429 Too Many Requests\n    at fetchFeed (src/sources/fetch.ts:19:11)\n    at refreshSource (src/sources/refresh.ts:30:22)',
          job: 'queue:refresh',
          rev: revAt('atlas', 'prod', throttled.at(-1)!),
        },
      },
      {
        fingerprint: 'fp_timeout',
        stage,
        name: 'TimeoutError',
        message: 'search ranking took longer than 5000ms',
        source: 'http',
        count: 6,
        firstSeen: new Date(T0 - 26 * 3_600_000).toISOString(),
        lastSeen: new Date(T0 - 2 * 3_600_000).toISOString(),
        status: 'open',
        sample: {
          route: '/api/search',
          rev: revAt('atlas', 'prod', T0 - 2 * 3_600_000),
          stack:
            'TimeoutError: search ranking took longer than 5000ms\n    at rank (src/search/rank.ts:61:9)',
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
  const first = Date.parse(group.firstSeen);
  const last = Date.parse(group.lastSeen);
  if (group.count < 2) return group.count === 1 ? [last] : [];
  const salt = group.fingerprint.length;
  return Array.from({ length: group.count }, (_, i) => {
    const at = i === 0 || i === group.count - 1 ? i : i + noise(first + i * 60_000, salt) - 0.5;
    return Math.round(first + ((last - first) * at) / (group.count - 1));
  });
}

export { APPS };
