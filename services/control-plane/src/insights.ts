/**
 * The Logs Insights queries behind log search with structured filters, log
 * stats, trace lists and error occurrences, and the guard on members' own
 * queries. Pure, so every query string and its escaping is tested without AWS.
 *
 * Queries read the JSON fields Logs Insights discovers in a line: SDK lines
 * are one JSON object each (`_p`, `t`, `route`, `status`, `rev`, `trace`…),
 * and so are the Lambda runtime's records (`type: platform.*`). User values
 * reach a query only as a validated string literal (`str`) or an escaped
 * regex (`literalRegex`).
 */
import {
  type ErrorOccurrencesResponse,
  type FacetCount,
  fingerprint,
  JOB_PAYLOAD_PREVIEW_CHARS,
  JobKind,
  type JobEvent,
  type LogFilters,
  type LogLevelName,
  type LogLine,
  type LogStatsResponse,
  QUERY_RESOLUTION_MS,
  type QueryResolution,
  type RequestEvent,
  type StatusClass,
  type TelemetryEvent,
  type TraceFilters,
  type TraceSummary,
  UNQUOTABLE,
  type ViewEvent,
} from '@ericminassian/platform-core';
import { absurd, Schema } from 'effect';

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

/**
 * A string literal for a value that was validated first. Logs Insights'
 * escaping inside quotes isn't specified, so nothing that would need it gets
 * this far: a value that does is a bug in its validation.
 */
export function str(value: string): string {
  if (UNQUOTABLE.test(value)) throw new Error(`unquotable query value ${JSON.stringify(value)}`);
  return `"${value}"`;
}

const list = (values: ReadonlyArray<string>) => `[${values.map(str).join(', ')}]`;

/**
 * A regex literal that matches `text` as is: ASCII punctuation (the
 * delimiter `/`, `\`, quotes, `|`, metacharacters) is backslash-escaped, and
 * control characters are written as `\x{…}`, so the text can't end the
 * literal or the command. (`_` stays as is: it means itself, and some RE2
 * versions refuse `\_`.)
 */
export function literalRegex(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (/[A-Za-z0-9 _]/.test(ch) || (code > 0x7f && !UNQUOTABLE.test(ch))) out += ch;
    else if (code > 0x20 && code < 0x7f) out += `\\${ch}`;
    else out += `\\x{${code.toString(16)}}`;
  }
  return `/${out}/`;
}

/** The most rows a Logs Insights query answers with (`limit` at most). */
export const INSIGHTS_MAX_ROWS = 10_000;

/** A finite number as a query literal (no exponent notation). */
const num = (n: number) => String(Math.round(Math.min(Math.max(n, -1e12), 1e15) * 1000) / 1000);

/** Trace ids as the trace view accepts them (hex, with dashes). */
export const TRACE_ID_PATTERN = /^[0-9a-f-]{8,64}$/i;
/** Deployment ids, and `unknown` for lines written without one. */
const REV_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
/** Error group fingerprints (`fingerprint()` in core: 8 hex digits). */
export const FINGERPRINT_PATTERN = /^[0-9a-f]{8}$/;

const routeProblem = (route: string): string | undefined =>
  !route.startsWith('/') || route.length > 300 || UNQUOTABLE.test(route)
    ? `route ${JSON.stringify(route)} must be a path pattern like /api/items/:id`
    : undefined;

// ---------------------------------------------------------------------------
// Levels
// ---------------------------------------------------------------------------

const TELEMETRY = '`_p` = 1';

/**
 * The level the console shows a telemetry line at (`toLogLine`): a `log`
 * line's own, `error` for `err` lines (browser ones too) and 5xx requests,
 * a browser's failed call at `error` when the server answered 5xx and `warn`
 * when no answer came, `info` for the rest. `LEVEL_CONDITIONS` is the same
 * rule as a query.
 */
export function telemetryLevel(e: TelemetryEvent): Exclude<LogLevelName, 'system'> {
  switch (e.t) {
    case 'log':
      return e.level;
    case 'err':
      return 'error';
    case 'req':
      return e.status >= 500 ? 'error' : 'info';
    case 'call':
      return e.status >= 500 ? 'error' : 'warn';
    case 'job':
    case 'span':
    case 'metric':
    case 'limit':
    case 'env':
    case 'view':
    case 'leave':
    case 'track':
    case 'exposure':
    case 'replay':
    case 'coll':
      return 'info';
    default:
      return absurd(e);
  }
}

/** Kinds that are always `info`. */
const INFO_KINDS = [
  'job',
  'span',
  'metric',
  'limit',
  'env',
  'view',
  'leave',
  'track',
  'exposure',
  'replay',
  'coll',
];

/**
 * Selects the lines `toLogLine` labels with each level:
 * - `system`: the Lambda runtime's records (JSON with `type` `platform.*`
 *   that isn't an SDK line);
 * - `error`: `log` lines at error, `err` lines, requests answered 5xx;
 * - `warn`, `debug`: `log` lines at that level;
 * - `info`: `log` lines at info, requests answered below 500, and every
 *   `job`, `span`, `metric`, `limit` and `env` line (a failed job's `err`
 *   line is its error).
 * Other lines (plain text, other JSON) have no level, and no level selects them.
 */
export const LEVEL_CONDITIONS: Record<LogLevelName, string> = {
  system: '(type like /^platform\\./ and not ispresent(`_p`))',
  error: `(${TELEMETRY} and ((t = "log" and level = "error") or t = "err" or (t in ["req", "call"] and status >= 500)))`,
  warn: `(${TELEMETRY} and ((t = "log" and level = "warn") or (t = "call" and status < 500)))`,
  info: `(${TELEMETRY} and ((t = "log" and level = "info") or (t = "req" and status < 500) or t in ${list(INFO_KINDS)}))`,
  debug: `(${TELEMETRY} and t = "log" and level = "debug")`,
};

/** The fields the stats query groups lines by to tell their level (`statsQueries`). */
export interface LevelRow {
  /** `_p`, or 0. */
  readonly tele: string;
  /** `t`, or empty. */
  readonly tkind: string;
  /** `level`, or empty. */
  readonly tlevel: string;
  /** `floor(status / 100)`, or 0. */
  readonly sclass: string;
  /** The start of `type`, or empty. */
  readonly rtype: string;
}

/** `LEVEL_CONDITIONS` over one group of the stats query. */
export function levelOfRow(r: LevelRow): LogLevelName | undefined {
  // `platform.` (or `platform`, should `substr` count from 1): only the runtime's records have one.
  if (r.tele !== '1') return r.rtype.startsWith('platform') ? 'system' : undefined;
  switch (r.tkind) {
    case 'log':
      return r.tlevel === 'error' || r.tlevel === 'warn' || r.tlevel === 'info' || r.tlevel === 'debug'
        ? r.tlevel
        : undefined;
    case 'err':
      return 'error';
    case 'req':
      return Number(r.sclass) >= 5 ? 'error' : 'info';
    case 'call':
      return Number(r.sclass) >= 5 ? 'error' : 'warn';
    default:
      return INFO_KINDS.includes(r.tkind) ? 'info' : undefined;
  }
}

// ---------------------------------------------------------------------------
// Log filters
// ---------------------------------------------------------------------------

/** Whether the filters need Logs Insights: `streams` only picks log groups, which a filter pattern search does too. */
export function hasStructuredFilters(f: LogFilters | undefined): boolean {
  return Boolean(
    f?.levels?.length || f?.routes?.length || f?.status?.length || f?.revs?.length || f?.trace || f?.error,
  );
}

/** Why the filters can't be queried, or undefined. Stream names are checked against the stage's log groups. */
export function checkLogFilters(f: LogFilters | undefined): string | undefined {
  for (const route of f?.routes ?? []) {
    const problem = routeProblem(route);
    if (problem) return problem;
  }
  for (const rev of f?.revs ?? []) {
    if (!REV_PATTERN.test(rev)) return `rev ${JSON.stringify(rev)} isn't a deployment id`;
  }
  if (f?.trace !== undefined && !TRACE_ID_PATTERN.test(f.trace)) return 'invalid trace id';
  if (f?.error !== undefined && !FINGERPRINT_PATTERN.test(f.error)) return 'invalid error fingerprint';
  return undefined;
}

const statusRange = (c: StatusClass) => {
  const n = Number(c[0]) * 100;
  return `(status >= ${n} and status < ${n + 100})`;
};

/** One condition per structured filter (all of them must hold). */
export function filterConditions(f: LogFilters | undefined): string[] {
  const conds: string[] = [];
  if (f?.levels?.length)
    conds.push(`(${[...new Set(f.levels)].map((l) => LEVEL_CONDITIONS[l]).join(' or ')})`);
  if (f?.routes?.length) conds.push(`route in ${list([...new Set(f.routes)])}`);
  if (f?.status?.length) conds.push(`(${[...new Set(f.status)].map(statusRange).join(' or ')})`);
  if (f?.revs?.length) conds.push(`rev in ${list([...new Set(f.revs)])}`);
  if (f?.trace) conds.push(`trace = ${str(f.trace)}`);
  if (f?.error) conds.push(`t = "err" and fingerprint = ${str(f.error)}`);
  return conds;
}

/** Whether a live line passes the filters: `filterConditions` (and `streams`) over a mapped line. */
export function matchesLogFilters(line: LogLine, f: LogFilters | undefined): boolean {
  if (!f) return true;
  const e: Readonly<Record<string, unknown>> = line.event ?? {};
  if (f.streams?.length && !f.streams.includes(line.stream)) return false;
  if (f.levels?.length && !f.levels.some((l) => l === line.level)) return false;
  if (f.routes?.length && !(typeof e.route === 'string' && f.routes.includes(e.route))) return false;
  if (f.status?.length) {
    const status = e.status;
    if (typeof status !== 'number' || !f.status.some((c) => Math.floor(status / 100) === Number(c[0])))
      return false;
  }
  if (f.revs?.length && !(typeof e.rev === 'string' && f.revs.includes(e.rev))) return false;
  if (f.trace && line.trace !== f.trace) return false;
  if (f.error && !(e.t === 'err' && e.fingerprint === f.error)) return false;
  return true;
}

/**
 * The search text as terms every line must contain: plain text is one term
 * (as a filter pattern search reads it), and quoted terms (`"a" "b"`) are
 * one each. The other filter patterns can't run on Logs Insights.
 */
export function searchTerms(
  q: string | undefined,
): { readonly terms: string[] } | { readonly error: string } {
  const s = q?.trim() ?? '';
  if (!s) return { terms: [] };
  if (s.startsWith('{') || s.startsWith('?')) {
    return { error: 'a filter pattern can’t be combined with structured filters; search for plain text' };
  }
  if (!s.startsWith('"')) return { terms: [s] };
  const terms: string[] = [];
  const quoted = /\s*"((?:[^"\\]|\\.)*)"\s*/y;
  let m: RegExpExecArray | null;
  while ((m = quoted.exec(s))) {
    terms.push(m[1]!.replace(/\\(.)/g, '$1'));
    if (quoted.lastIndex === s.length) return { terms };
  }
  return { error: 'quote each search term, or search for plain text' };
}

/** Lines from `from` to `to`, to the millisecond: a query's own range is in whole seconds. */
export const timeBounds = (from: number, to: number) =>
  `toMillis(@timestamp) >= ${Math.floor(from)} and toMillis(@timestamp) <= ${Math.ceil(to)}`;

/** The search's conditions: its time bounds, the structured filters and the text. */
const searchFilter = (o: {
  filters?: LogFilters | undefined;
  terms: ReadonlyArray<string>;
  from: number;
  to: number;
}) =>
  [
    timeBounds(o.from, o.to),
    ...filterConditions(o.filters),
    ...o.terms.map((t) => `@message like ${literalRegex(t)}`),
  ].join(' and ');

/** Lines of a filtered search, newest first; `to` is the page's upper bound (`InsightsCursor`). */
export function searchQuery(o: {
  readonly filters?: LogFilters | undefined;
  readonly terms: ReadonlyArray<string>;
  readonly from: number;
  readonly to: number;
  readonly limit: number;
}): string {
  return [
    `filter ${searchFilter(o)}`,
    'fields @timestamp, @message, @log, @logStream',
    'sort @timestamp desc',
    `limit ${Math.min(Math.max(1, Math.floor(o.limit)), INSIGHTS_MAX_ROWS)}`,
  ].join('\n| ');
}

/** Logs Insights `bin()` periods use the same units as the explorer's resolutions. */
export const insightsBin = (res: QueryResolution) => `bin(${res})`;

/** The filters without one facet's own: what that facet counts over (`statsQueries`). */
export function filtersBut(f: LogFilters | undefined, key: keyof LogFilters): LogFilters | undefined {
  if (!f?.[key]) return f;
  const { [key]: _own, ...rest } = f;
  return rest;
}

/**
 * The stats queries of a search: lines per bucket grouped by what decides
 * their level (`levelOfRow`), and counts by log group, route, status class
 * and deployment. Each facet counts lines that pass every filter but its own,
 * so a picked value's siblings stay listed with what picking them would add;
 * the levels query leaves out the level filter for the same reason and
 * `logStatsOf` applies it to the volume. (Streams pick log groups, not lines.)
 */
export function statsQueries(o: {
  readonly filters?: LogFilters | undefined;
  readonly terms: ReadonlyArray<string>;
  readonly from: number;
  readonly to: number;
  readonly res: QueryResolution;
}): {
  readonly levels: string;
  readonly streams: string;
  readonly routes: string;
  readonly status: string;
  readonly revs: string;
} {
  const where = (but?: keyof LogFilters) =>
    `filter ${searchFilter({ ...o, filters: but ? filtersBut(o.filters, but) : o.filters })}`;
  return {
    levels: [
      where('levels'),
      'fields coalesce(`_p`, 0) as tele, coalesce(t, "") as tkind, coalesce(level, "") as tlevel, coalesce(floor(status / 100), 0) as sclass, coalesce(substr(type, 0, 9), "") as rtype',
      `stats count(*) as n by ${insightsBin(o.res)} as bucket, tele, tkind, tlevel, sclass, rtype`,
    ].join('\n| '),
    streams: [where(), 'stats count(*) as n by @log'].join('\n| '),
    routes: [
      where('routes'),
      'filter ispresent(route)',
      'stats count(*) as n by route',
      'sort n desc',
      'limit 10',
    ].join('\n| '),
    status: [
      where('status'),
      'filter status >= 200 and status < 600',
      'fields floor(status / 100) as sclass',
      'stats count(*) as n by sclass',
    ].join('\n| '),
    revs: [
      where('revs'),
      'filter ispresent(rev)',
      'stats count(*) as n by rev',
      'sort n desc',
      'limit 10',
    ].join('\n| '),
  };
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

/** One result row by field name. */
export type Row = Readonly<Record<string, string>>;

/** Logs Insights writes times as `2026-11-16 16:30:00.123` (UTC); epoch ms, NaN when it isn't one. */
export function insightsTime(value: string | undefined): number {
  return value ? Date.parse(`${value.trim().replace(' ', 'T')}Z`) : Number.NaN;
}

/**
 * Bucket start times from `from`'s bucket to the last before `to`, as the series endpoints count
 * them (`seriesBuckets`): none starts at a fixed window's end.
 */
export function bucketTimes(from: number, to: number, res: QueryResolution): number[] {
  const step = QUERY_RESOLUTION_MS[res];
  const out: number[] = [];
  for (let t = Math.floor(from / step) * step; t < to && out.length < 2_000; t += step) out.push(t);
  return out;
}

/** The index of the bucket a `bucket` (`bin()`) value falls in, if it is one of `times`. */
const bucketIndex = (times: ReadonlyArray<number>, res: QueryResolution) => {
  const step = QUERY_RESOLUTION_MS[res];
  const index = new Map(times.map((t, i) => [t, i]));
  return (bucket: string | undefined) => index.get(Math.floor(insightsTime(bucket) / step) * step);
};

const count = (r: Row) => Number(r.n) || 0;

/** The commonest values first, at most `max`, without empty ones. */
export function topValues(counts: ReadonlyMap<string, number>, max = 10): FacetCount[] {
  return [...counts]
    .filter(([value, n]) => value !== '' && n > 0)
    .toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([value, n]) => ({ value, count: n }));
}

const tally = (rows: ReadonlyArray<Row>, key: (r: Row) => string | undefined) => {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const k = key(r);
    if (k !== undefined) counts.set(k, (counts.get(k) ?? 0) + count(r));
  }
  return counts;
};

/**
 * A search's stats from the rows of its `statsQueries`; `streamOf` names a log
 * group's stream. The levels rows count every level: `picked` (the level
 * filter) keeps the volume and total to the search's lines.
 */
export function logStatsOf(o: {
  readonly res: QueryResolution;
  readonly from: number;
  readonly to: number;
  readonly picked?: ReadonlyArray<LogLevelName> | undefined;
  readonly levels: ReadonlyArray<Row>;
  readonly streams: ReadonlyArray<Row>;
  readonly routes: ReadonlyArray<Row>;
  readonly status: ReadonlyArray<Row>;
  readonly revs: ReadonlyArray<Row>;
  readonly streamOf: (logGroup: string) => string;
}): LogStatsResponse {
  const times = bucketTimes(o.from, o.to, o.res);
  const indexOf = bucketIndex(times, o.res);
  const levels = {
    error: times.map(() => 0),
    warn: times.map(() => 0),
    info: times.map(() => 0),
    debug: times.map(() => 0),
    system: times.map(() => 0),
  };
  const perLevel = new Map<string, number>();
  const picked = o.picked?.length ? new Set(o.picked) : undefined;
  let total = 0;
  for (const r of o.levels) {
    const n = count(r);
    const level = levelOfRow({
      tele: r.tele ?? '',
      tkind: r.tkind ?? '',
      tlevel: r.tlevel ?? '',
      sclass: r.sclass ?? '',
      rtype: r.rtype ?? '',
    });
    if (level) perLevel.set(level, (perLevel.get(level) ?? 0) + n);
    if (picked && !(level && picked.has(level))) continue;
    total += n;
    if (!level) continue;
    const i = indexOf(r.bucket);
    if (i !== undefined) levels[level][i]! += n;
  }
  const sclass = (r: Row) => {
    const c = Number(r.sclass);
    return c >= 2 && c <= 5 ? `${c}xx` : undefined;
  };
  return {
    res: o.res,
    timestamps: times.map((t) => new Date(t).toISOString()),
    levels,
    total,
    facets: {
      level: topValues(perLevel),
      stream: topValues(tally(o.streams, (r) => (r['@log'] ? o.streamOf(r['@log']) : undefined))),
      route: topValues(tally(o.routes, (r) => r.route)),
      status: topValues(tally(o.status, sclass)),
      rev: topValues(tally(o.revs, (r) => r.rev)),
    },
  };
}

// ---------------------------------------------------------------------------
// Paging
// ---------------------------------------------------------------------------

/**
 * Where a filtered search's next page starts (`next`, as base64url JSON):
 * `b` is the oldest line's timestamp (epoch ms), `s` the keys (`rowKey`) of
 * the lines at `b` already returned. The next page reads lines at or before
 * `b` and drops those, so lines that share a millisecond across pages are
 * neither repeated nor skipped.
 */
export const InsightsCursor = Schema.Struct({ b: Schema.Finite, s: Schema.Array(Schema.String) });
export type InsightsCursor = typeof InsightsCursor.Type;

const CursorJson = Schema.fromJsonString(InsightsCursor);
export const encodeInsightsCursor = (c: InsightsCursor): string =>
  Buffer.from(JSON.stringify(c)).toString('base64url');
export const decodeInsightsCursor = (token: string) =>
  Schema.decodeEffect(CursorJson)(Buffer.from(token, 'base64url').toString());

/** A line's identity within a millisecond: its log group, log stream and text. */
export const rowKey = (log: string, logStream: string, message: string) =>
  fingerprint([log, logStream, message]);

/** A result line of a filtered search. */
export interface SearchRow {
  readonly ts: number;
  readonly key: string;
}

/**
 * How many lines to ask for: the page, the lines at the boundary that will be
 * dropped, and one more to tell whether there are more.
 */
export const fetchCount = (limit: number, cursor: InsightsCursor | undefined) =>
  Math.min(limit + (cursor?.s.length ?? 0) + 1, INSIGHTS_MAX_ROWS);

/** One page of rows (newest first) after `cursor`, and the cursor after it. */
export function pageRows<R extends SearchRow>(
  rows: ReadonlyArray<R>,
  cursor: InsightsCursor | undefined,
  limit: number,
): { readonly rows: R[]; readonly next?: InsightsCursor } {
  const seen = new Map<string, number>();
  for (const k of cursor?.s ?? []) seen.set(k, (seen.get(k) ?? 0) + 1);
  const fresh = rows.filter((r) => {
    if (!cursor) return true;
    if (r.ts > cursor.b) return false;
    if (r.ts < cursor.b) return true;
    const left = seen.get(r.key) ?? 0;
    if (left === 0) return true;
    seen.set(r.key, left - 1);
    return false;
  });
  const page = fresh.slice(0, limit);
  const last = page.at(-1);
  if (fresh.length <= limit || !last) return { rows: page };
  const atBoundary = page.filter((r) => r.ts === last.ts).map((r) => r.key);
  return {
    rows: page,
    next: { b: last.ts, s: cursor?.b === last.ts ? [...cursor.s, ...atBoundary] : atBoundary },
  };
}

// ---------------------------------------------------------------------------
// Traces
// ---------------------------------------------------------------------------

const JOB_KINDS: ReadonlySet<string> = new Set(JobKind.literals);
const ROUTE_KEY = /^([A-Z]{1,16}) (\/.*)$/;

/** Why trace filters can't be queried, or undefined. */
export function checkTraceFilters(f: TraceFilters | undefined): string | undefined {
  for (const r of f?.routes ?? []) {
    const m = ROUTE_KEY.exec(r);
    if (!m && !r.startsWith('/'))
      return `route ${JSON.stringify(r)} must be METHOD /pattern, e.g. GET /api/items/:id`;
    const problem = routeProblem(m ? m[2]! : r);
    if (problem) return problem;
  }
  for (const j of f?.jobs ?? []) {
    const i = j.indexOf(':');
    const name = j.slice(i + 1);
    if (i < 0 || !JOB_KINDS.has(j.slice(0, i)) || !name || name.length > 200 || UNQUOTABLE.test(name)) {
      return `job ${JSON.stringify(j)} must be kind:name, e.g. queue:refresh`;
    }
  }
  for (const rev of f?.revs ?? []) {
    if (!REV_PATTERN.test(rev)) return `rev ${JSON.stringify(rev)} isn't a deployment id`;
  }
  if (f?.trace !== undefined && !TRACE_ID_PATTERN.test(f.trace)) return 'invalid trace id';
  if (f?.minMs !== undefined && f.minMs < 0) return 'minMs can’t be negative';
  return undefined;
}

/** Whether trace filters pick requests and jobs by what they did (so page views can't match). */
const narrowsCalls = (f: TraceFilters) =>
  Boolean(
    f.routes?.length ||
    f.jobs?.length ||
    f.status?.length ||
    f.outcome ||
    f.next ||
    f.minMs !== undefined ||
    f.recorded,
  );

/**
 * A search term as a condition on a root line: its text in the name a trace list shows for it, its
 * trace's id, or what a job was given (as much as a list has of it) or said.
 */
const termCondition = (term: string) => {
  const like = `like ${literalRegex(term)}`;
  return `(${[
    `trace ${like}`,
    `(t = "req" and concat(method, " ", route) ${like})`,
    `(t = "view" and concat("view ", route) ${like})`,
    `(t = "job" and (concat(kind, " ", name) ${like} or said ${like} or substr(payload, 0, ${JOB_PAYLOAD_PREVIEW_CHARS}) ${like}))`,
  ].join(' or ')})`;
};

/**
 * Root lines of traces, newest first, one row each: page views (a page load's
 * calls share its trace), requests and jobs. A trace shows as each of its
 * root lines, as a request and the job it queued always have: a page load as
 * its view and its requests, which name the view as `parent`. Filters on
 * routes, jobs, status, outcome, duration or recorded spans select requests and jobs.
 *
 * `recorded` keeps lines that name their own `span` id: the SDK writes it
 * exactly when the request or job kept its spans (it failed, took
 * `SLOW_TRACE_MS` or longer, logged an `err` line, or its trace is sampled;
 * `endRoot` in the SDK), and SDKs from before span sampling always wrote it
 * with every span.
 */
export function tracesQuery(o: {
  readonly filters?: TraceFilters | undefined;
  readonly terms?: ReadonlyArray<string> | undefined;
  readonly from: number;
  readonly to: number;
  readonly limit: number;
}): string {
  const f = o.filters ?? {};
  const kinds = f.kind ? [f.kind] : narrowsCalls(f) ? ['req', 'job'] : ['view', 'req', 'job'];
  const conds = [
    timeBounds(o.from, o.to),
    TELEMETRY,
    kinds.length === 1 ? `t = ${str(kinds[0]!)}` : `t in ${list(kinds)}`,
    'ispresent(trace)',
  ];
  const which = [
    ...(f.routes ?? []).map((r) => {
      const [, method, route] = ROUTE_KEY.exec(r) ?? [];
      return method === undefined
        ? `(t = "req" and route = ${str(r)})`
        : `(t = "req" and method = ${str(method)} and route = ${str(route!)})`;
    }),
    ...(f.jobs ?? []).map((j) => {
      const i = j.indexOf(':');
      return `(t = "job" and kind = ${str(j.slice(0, i))} and name = ${str(j.slice(i + 1))})`;
    }),
  ];
  if (which.length) conds.push(`(${which.join(' or ')})`);
  if (f.status?.length)
    conds.push(`(t = "req" and (${[...new Set(f.status)].map(statusRange).join(' or ')}))`);
  if (f.revs?.length) conds.push(`rev in ${list([...new Set(f.revs)])}`);
  if (f.trace) conds.push(`trace = ${str(f.trace)}`);
  if (f.outcome === 'error')
    conds.push('((t = "req" and status >= 500) or (t = "job" and status = "error"))');
  if (f.outcome === 'ok') conds.push('((t = "req" and status < 500) or (t = "job" and status = "ok"))');
  if (f.next) conds.push(`(t = "job" and next = ${str(f.next)})`);
  if (f.minMs !== undefined) conds.push(`dur >= ${num(f.minMs)}`);
  if (f.recorded) conds.push('ispresent(span)');
  conds.push(...(o.terms ?? []).map(termCondition));
  return [
    `filter ${conds.join(' and ')}`,
    'fields @timestamp, @message',
    'sort @timestamp desc',
    `limit ${Math.min(Math.max(1, Math.floor(o.limit)), INSIGHTS_MAX_ROWS)}`,
  ].join('\n| ');
}

/**
 * What a trace list needs of a root line: what `traceSummary` shows and `tracesQuery` filters by.
 * The trace list's rows (`telemetryKeys.traceList`) are these fields of their lines.
 */
export type TraceRoot = { readonly trace: string } & (
  | Pick<RequestEvent, 't' | 'ts' | 'rev' | 'span' | 'method' | 'route' | 'status' | 'dur' | 'calls'>
  | Pick<
      JobEvent,
      | 't'
      | 'ts'
      | 'rev'
      | 'span'
      | 'kind'
      | 'name'
      | 'status'
      | 'dur'
      | 'calls'
      | 'attempt'
      | 'next'
      | 'said'
      | 'payload'
    >
  | Pick<ViewEvent, 't' | 'ts' | 'rev' | 'span' | 'route' | 'fcp'>
);

/** A root line's `TraceRoot`; undefined for any other line (`tracesQuery` selects none of them). */
export function traceRoot(e: TelemetryEvent): TraceRoot | undefined {
  if (!e.trace) return undefined;
  const common = { trace: e.trace, ts: e.ts, rev: e.rev, ...(e.span !== undefined ? { span: e.span } : {}) };
  if (e.t === 'req')
    return {
      ...common,
      t: 'req',
      method: e.method,
      route: e.route,
      status: e.status,
      dur: e.dur,
      ...(e.calls !== undefined ? { calls: e.calls } : {}),
    };
  if (e.t === 'job')
    return {
      ...common,
      t: 'job',
      kind: e.kind,
      name: e.name,
      status: e.status,
      dur: e.dur,
      ...(e.calls !== undefined ? { calls: e.calls } : {}),
      ...(e.attempt !== undefined ? { attempt: e.attempt } : {}),
      ...(e.next !== undefined ? { next: e.next } : {}),
      ...(e.said !== undefined ? { said: e.said } : {}),
      // A list shows its start, and a row of one stays within a write unit.
      ...(e.payload !== undefined ? { payload: e.payload.slice(0, JOB_PAYLOAD_PREVIEW_CHARS) } : {}),
    };
  if (e.t === 'view')
    return { ...common, t: 'view', route: e.route, ...(e.fcp !== undefined ? { fcp: e.fcp } : {}) };
  return undefined;
}

/**
 * Whether a root line passes trace filters: `tracesQuery`'s conditions, for the trace list's rows.
 * Numbers compare with the literal the query would carry (`num`).
 */
export function rootMatches(
  r: TraceRoot,
  filters: TraceFilters | undefined,
  terms: ReadonlyArray<string> = [],
): boolean {
  const f = filters ?? {};
  const kinds = f.kind ? [f.kind] : narrowsCalls(f) ? ['req', 'job'] : ['view', 'req', 'job'];
  if (!kinds.includes(r.t)) return false;
  if (f.routes?.length || f.jobs?.length) {
    const route =
      r.t === 'req' && (f.routes ?? []).some((x) => x === r.route || x === `${r.method} ${r.route}`);
    const job = r.t === 'job' && (f.jobs ?? []).includes(`${r.kind}:${r.name}`);
    if (!route && !job) return false;
  }
  if (
    f.outcome === 'error' &&
    !((r.t === 'req' && r.status >= 500) || (r.t === 'job' && r.status === 'error'))
  )
    return false;
  if (f.outcome === 'ok' && !((r.t === 'req' && r.status < 500) || (r.t === 'job' && r.status === 'ok')))
    return false;
  if (f.next && !(r.t === 'job' && r.next === f.next)) return false;
  if (f.minMs !== undefined && !(r.t !== 'view' && r.dur >= Number(num(f.minMs)))) return false;
  if (f.recorded && r.span === undefined) return false;
  if (
    f.status?.length &&
    !(r.t === 'req' && f.status.some((c) => Math.floor(r.status / 100) === Number(c[0])))
  )
    return false;
  if (f.revs?.length && !f.revs.includes(r.rev)) return false;
  if (f.trace && r.trace !== f.trace) return false;
  if (terms.length === 0) return true;
  const texts =
    r.t === 'req'
      ? [`${r.method} ${r.route}`]
      : r.t === 'view'
        ? [`view ${r.route}`]
        : [`${r.kind} ${r.name}`, r.said ?? '', (r.payload ?? '').slice(0, JOB_PAYLOAD_PREVIEW_CHARS)];
  return terms.every((term) => [r.trace, ...texts].some((text) => text.includes(term)));
}

/**
 * A trace list's row for a root line (a request, job or page view). A page view lasts until its
 * first contentful paint (0 for a route change in a single-page app), and its calls are rows of
 * their own.
 */
export function rootSummary(r: TraceRoot): TraceSummary {
  if (r.t === 'view')
    return {
      trace: r.trace,
      ts: new Date(r.ts).toISOString(),
      kind: 'view',
      name: `view ${r.route}`,
      failed: false,
      dur: Math.round(r.fcp ?? 0),
      recorded: true,
      rev: r.rev,
    };
  const common = {
    trace: r.trace,
    ts: new Date(Math.round(r.ts - r.dur)).toISOString(),
    dur: r.dur,
    recorded: r.span !== undefined,
    ...(r.calls ? { calls: r.calls } : {}),
    rev: r.rev,
  };
  return r.t === 'req'
    ? { ...common, kind: 'req', name: `${r.method} ${r.route}`, status: r.status, failed: r.status >= 500 }
    : {
        ...common,
        kind: 'job',
        name: `${r.kind} ${r.name}`,
        failed: r.status === 'error',
        ...(r.attempt !== undefined ? { attempt: r.attempt } : {}),
        ...(r.next !== undefined ? { next: r.next } : {}),
        ...(r.said !== undefined ? { said: r.said } : {}),
        ...(r.payload !== undefined ? { payload: r.payload } : {}),
      };
}

/** `rootSummary` of a line that is a root (a request, job or page view with a trace). */
export function traceSummary(e: TelemetryEvent): TraceSummary | undefined {
  const root = traceRoot(e);
  return root ? rootSummary(root) : undefined;
}

// ---------------------------------------------------------------------------
// Error occurrences
// ---------------------------------------------------------------------------

/** An error group's `err` lines per bucket and per deployment. */
export function occurrencesQueries(o: {
  readonly fingerprint: string;
  readonly from: number;
  readonly to: number;
  readonly res: QueryResolution;
}): { readonly buckets: string; readonly revs: string } {
  if (!FINGERPRINT_PATTERN.test(o.fingerprint)) throw new Error(`invalid fingerprint ${o.fingerprint}`);
  const where = `filter ${timeBounds(o.from, o.to)} and ${TELEMETRY} and t = "err" and fingerprint = ${str(o.fingerprint)}`;
  return {
    buckets: [where, `stats count(*) as n by ${insightsBin(o.res)} as bucket`].join('\n| '),
    revs: [where, 'stats count(*) as n by rev', 'sort n desc', 'limit 50'].join('\n| '),
  };
}

/** An error group's occurrences from the rows of its `occurrencesQueries`. */
export function occurrencesOf(o: {
  readonly res: QueryResolution;
  readonly from: number;
  readonly to: number;
  readonly buckets: ReadonlyArray<Row>;
  readonly revs: ReadonlyArray<Row>;
}): ErrorOccurrencesResponse {
  const times = bucketTimes(o.from, o.to, o.res);
  const indexOf = bucketIndex(times, o.res);
  const counts = times.map(() => 0);
  for (const r of o.buckets) {
    const i = indexOf(r.bucket);
    if (i !== undefined) counts[i]! += count(r);
  }
  return {
    res: o.res,
    timestamps: times.map((t) => new Date(t).toISOString()),
    counts,
    revs: topValues(
      tally(o.revs, (r) => r.rev),
      50,
    ),
  };
}

/**
 * Every error group's `err` lines per bucket: a row for each group and bucket that had any, as
 * many as a query answers with (`errorsOccurrencesOf` tells a full answer from a whole one).
 */
export function errorsOccurrencesQuery(o: {
  readonly from: number;
  readonly to: number;
  readonly res: QueryResolution;
}): string {
  return [
    `filter ${timeBounds(o.from, o.to)} and ${TELEMETRY} and t = "err"`,
    `stats count(*) as n by fingerprint, ${insightsBin(o.res)} as bucket`,
    `limit ${INSIGHTS_MAX_ROWS}`,
  ].join('\n| ');
}

/** Every error group's events per bucket: the groups that had any, each with a count per timestamp. */
export interface ErrorsOccurrences {
  readonly res: QueryResolution;
  readonly timestamps: ReadonlyArray<string>;
  readonly groups: ReadonlyArray<{ readonly fingerprint: string; readonly counts: ReadonlyArray<number> }>;
}

/**
 * Every error group's occurrences from the rows of its `errorsOccurrencesQuery` (one per part of
 * the range it was read in): the groups with any, by fingerprint. Undefined when a part's answer
 * is full, as it may be missing rows: counts short of some would pass for whole ones.
 */
export function errorsOccurrencesOf(o: {
  readonly res: QueryResolution;
  readonly from: number;
  readonly to: number;
  readonly parts: ReadonlyArray<ReadonlyArray<Row>>;
}): ErrorsOccurrences | undefined {
  if (o.parts.some((rows) => rows.length >= INSIGHTS_MAX_ROWS)) return undefined;
  const times = bucketTimes(o.from, o.to, o.res);
  const indexOf = bucketIndex(times, o.res);
  const groups = new Map<string, number[]>();
  for (const r of o.parts.flat()) {
    const i = indexOf(r.bucket);
    const fp = r.fingerprint;
    if (i === undefined || fp === undefined || !FINGERPRINT_PATTERN.test(fp)) continue;
    const counts = groups.get(fp) ?? times.map(() => 0);
    counts[i]! += count(r);
    groups.set(fp, counts);
  }
  return {
    res: o.res,
    timestamps: times.map((t) => new Date(t).toISOString()),
    groups: [...groups]
      .filter(([, counts]) => counts.some((n) => n > 0))
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([fp, counts]) => ({ fingerprint: fp, counts })),
  };
}

// ---------------------------------------------------------------------------
// Members' own queries
// ---------------------------------------------------------------------------

/**
 * Why a member's own query can't run, or undefined. It runs on the stage's
 * log groups only (`logGroupNames`); the `SOURCE` command picks log groups in
 * the query instead, which would reach other apps' logs, so it is refused in
 * any command position and so is its `logGroups(…)` argument anywhere.
 * Matching uppercases first: `ſ` is an `S` to a case-insensitive parser.
 */
export function checkUserQuery(query: string): string | undefined {
  const upper = query.toUpperCase();
  if (/(^|[|\n\r;(])\s*SOURCE\b/.test(upper) || /\bLOGGROUPS\s*\(/.test(upper)) {
    return 'queries run on the stage’s own log groups: SOURCE isn’t allowed (quote a field named source as `source`)';
  }
  return undefined;
}

/** A finished query's results as columns (in the order fields first appear, without `@ptr`) and rows. */
export function resultTable(
  results: ReadonlyArray<
    ReadonlyArray<{ readonly field?: string | undefined; readonly value?: string | undefined }>
  >,
) {
  const columns: string[] = [];
  for (const row of results)
    for (const { field } of row)
      if (field && field !== '@ptr' && !columns.includes(field)) columns.push(field);
  const rows = results.map((row) => {
    const byField = new Map(row.map((f) => [f.field, f.value]));
    return columns.map((c) => byField.get(c) ?? null);
  });
  return { columns, rows };
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

/**
 * The lines around `ts` from the lines before it and those at or after it
 * (both oldest first): the anchor is the line logged at `ts` (lines carry
 * their own time, a little before CloudWatch's), else the first one after
 * it, else the last one before it.
 */
export function contextLines(
  before: ReadonlyArray<LogLine>,
  after: ReadonlyArray<LogLine>,
  ts: number,
  counts: { readonly before: number; readonly after: number },
): { readonly lines: LogLine[]; readonly anchor: number } | undefined {
  const all = [...before, ...after];
  if (all.length === 0) return undefined;
  const iso = new Date(ts).toISOString();
  const exact = after.findIndex((l) => l.ts === iso);
  const anchor = exact >= 0 ? before.length + exact : after.length ? before.length : before.length - 1;
  const start = Math.max(0, anchor - counts.before);
  return { lines: all.slice(start, anchor + counts.after + 1), anchor: anchor - start };
}
