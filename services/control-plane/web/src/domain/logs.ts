/**
 * What narrows Logs, shared by its views: requests take a `TraceFilters`, lines a `LogFilters`, and
 * the address keeps the two in one `f`. A filter picked in one view still holds in the other where
 * the other has it in its own words: a request's failed outcome is an error line, its kind the
 * stream that wrote it, its route the same route without the method.
 */
import {
  LogFilters,
  LogLevelName,
  StatusClass,
  TraceFilters,
  type TraceSummary,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { fmtMs, shortId, shortTraceId } from './format.ts';

export type LogsFilters = LogFilters & TraceFilters;
/** Which of the two a view reads. */
export type LogsRows = 'requests' | 'lines';

/** Where a row was written: the kind of trace it starts, and the stream its lines are on. */
export const SOURCES = [
  { value: 'server', label: 'Server', kind: 'req', stream: 'web' },
  { value: 'worker', label: 'Worker', kind: 'job', stream: 'worker' },
  { value: 'browser', label: 'Browser', kind: 'view', stream: 'browser' },
] as const;

export const sourceOfKind = (kind: TraceSummary['kind']): string =>
  SOURCES.find((s) => s.kind === kind)?.label ?? kind;
/** A stream in the same words; one there's no name for keeps its own. */
export const sourceOfStream = (stream: string): string =>
  SOURCES.find((s) => s.stream === stream)?.label ?? stream;

/** Durations a request can be asked to have taken, ms. */
export const MIN_DURATIONS = [100, 500, 1_000, 5_000] as const;

export const isStatusClass = Schema.is(StatusClass);
const isLevel = Schema.is(LogLevelName);

const some = <A>(list: ReadonlyArray<A> | undefined): list is ReadonlyArray<A> =>
  list !== undefined && list.length > 0;
const unique = <A>(list: ReadonlyArray<A>): ReadonlyArray<A> => [...new Set(list)];

/** The filters as requests read them, without what only lines have. */
export const requestFilters = (f: LogsFilters | undefined): TraceFilters => {
  if (f === undefined) return {};
  const source = f.streams?.length === 1 ? SOURCES.find((s) => s.stream === f.streams![0]) : undefined;
  const kind = f.kind ?? source?.kind;
  const errors = (f.levels?.length === 1 && f.levels[0] === 'error') || f.error !== undefined;
  const outcome = f.outcome ?? (errors ? 'error' : undefined);
  return {
    ...(kind === undefined ? {} : { kind }),
    ...(some(f.routes) ? { routes: f.routes } : {}),
    ...(some(f.jobs) ? { jobs: f.jobs } : {}),
    ...(some(f.status) ? { status: f.status } : {}),
    ...(some(f.revs) ? { revs: f.revs } : {}),
    ...(f.trace === undefined ? {} : { trace: f.trace }),
    ...(outcome === undefined ? {} : { outcome }),
    ...(f.minMs === undefined ? {} : { minMs: f.minMs }),
    ...(f.recorded ? { recorded: true } : {}),
  };
};

/** The filters as lines read them, without what only requests have. */
export const lineFilters = (f: LogsFilters | undefined): LogFilters => {
  if (f === undefined) return {};
  const source = SOURCES.find((s) => s.kind === f.kind);
  const levels = some(f.levels) ? f.levels : f.outcome === 'error' ? (['error'] as const) : undefined;
  const streams = some(f.streams) ? f.streams : source === undefined ? undefined : [source.stream];
  return {
    ...(levels === undefined ? {} : { levels }),
    ...(streams === undefined ? {} : { streams }),
    ...(some(f.routes) ? { routes: unique(f.routes.map((r) => r.replace(/^[A-Z]+ /, ''))) } : {}),
    ...(some(f.status) ? { status: f.status } : {}),
    ...(some(f.revs) ? { revs: f.revs } : {}),
    ...(f.trace === undefined ? {} : { trace: f.trace }),
    ...(f.error === undefined ? {} : { error: f.error }),
  };
};

/** `queue:refresh` as a request list names a job: `queue refresh`. */
export const jobLabel = (job: string): string => job.replace(':', ' ');

// ---------------------------------------------------------------------------
// The filters as chips
// ---------------------------------------------------------------------------

/** One condition in force: what it's on, its value in words and in full, and the filters without it. */
export interface Chip {
  readonly key: string;
  readonly field: string;
  readonly value: string;
  readonly full: string;
  readonly without: LogsFilters;
}

const without = (f: LogsFilters, key: keyof LogsFilters): LogsFilters => {
  const { [key]: _dropped, ...rest } = f;
  return rest;
};

/** The filters with `value` in the list at `key`, or out of it when it was there. */
export const toggled = (
  f: LogsFilters,
  key: 'levels' | 'streams' | 'routes' | 'status' | 'revs' | 'jobs',
  value: string,
): LogsFilters => {
  const list: ReadonlyArray<string> = f[key] ?? [];
  const next = list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
  return next.length === 0 ? without(f, key) : { ...f, [key]: next };
};

const listed = (
  f: LogsFilters,
  key: Parameters<typeof toggled>[1],
  field: string,
  words: (value: string) => string = (v) => v,
): ReadonlyArray<Chip> =>
  (f[key] ?? []).map((value) => ({
    key: `${key}:${value}`,
    field,
    value: words(value),
    full: value,
    without: toggled(f, key, value),
  }));

/**
 * The conditions in force, in the order the filters list them; `f` is one view's own. `thrown` names the
 * error it's narrowed to, which the address has the fingerprint of.
 */
export const chipsOf = (f: LogsFilters, thrown?: string): ReadonlyArray<Chip> => {
  const one = (key: keyof LogsFilters, field: string, value: string, full = value): Chip => ({
    key,
    field,
    value,
    full,
    without: without(f, key),
  });
  return [
    ...(f.trace === undefined ? [] : [one('trace', 'trace', shortTraceId(f.trace), f.trace)]),
    ...(f.error === undefined ? [] : [one('error', 'error', thrown ?? f.error, f.error)]),
    ...(f.outcome === undefined
      ? []
      : [one('outcome', 'outcome', f.outcome === 'error' ? 'failed' : 'succeeded')]),
    ...listed(f, 'levels', 'level'),
    ...listed(f, 'status', 'status'),
    ...(f.kind === undefined ? [] : [one('kind', 'source', sourceOfKind(f.kind).toLowerCase())]),
    ...listed(f, 'streams', 'source', (s) => sourceOfStream(s).toLowerCase()),
    ...listed(f, 'routes', 'route'),
    ...listed(f, 'jobs', 'job', jobLabel),
    ...listed(f, 'revs', 'deployment', shortId),
    ...(f.minMs === undefined ? [] : [one('minMs', 'duration', `≥ ${fmtMs(f.minMs)}`)]),
    ...(f.recorded ? [one('recorded', 'spans', 'kept')] : []),
  ];
};

/** How many conditions the Filters menu holds: a trace or an error is pinned by a link, not picked there. */
export const picksIn = (f: LogsFilters): number =>
  chipsOf(f).filter((chip) => chip.key !== 'trace' && chip.key !== 'error').length;

// ---------------------------------------------------------------------------
// What's typed
// ---------------------------------------------------------------------------

/** What a typed value is looked up in, where the address needs its whole name. */
export interface Known {
  readonly deployments: ReadonlyArray<string>;
  /** `kind:name`. */
  readonly jobs: ReadonlyArray<string>;
}

const TYPED =
  /(^|\s)(route|status|level|source|stream|deployment|deploy|rev|job|trace|outcome|duration):(?:"([^"]*)"|((?:[A-Z]{3,7}\s+(?=\/))?\S+))/g;

const durationOf = (text: string): number | undefined => {
  const m = /^(?:>=|≥|>)?(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(text);
  if (m === null) return undefined;
  return Math.round(Number(m[1]) * { ms: 1, s: 1_000, m: 60_000 }[(m[2] ?? 'ms') as 'ms' | 's' | 'm']);
};

/** `f` with a typed `key:value` in it, or undefined when it says nothing this view can filter by. */
const withTyped = (
  rows: LogsRows,
  f: LogsFilters,
  key: string,
  value: string,
  known: Known,
): LogsFilters | undefined => {
  const add = (list: Parameters<typeof toggled>[1], item: string): LogsFilters => {
    const held: ReadonlyArray<string> = f[list] ?? [];
    return held.includes(item) ? f : toggled(f, list, item);
  };
  const word = value.toLowerCase();
  switch (key) {
    case 'route': {
      const route = value.replace(/^([A-Z]+)\s+/, '$1 ');
      if (!/^([A-Z]+ )?\//.test(route)) return undefined;
      return add('routes', rows === 'lines' ? route.replace(/^[A-Z]+ /, '') : route);
    }
    case 'status': {
      const status = /^[2-5](\d\d|xx)$/.test(word) ? `${word[0]}xx` : undefined;
      return isStatusClass(status) ? add('status', status) : undefined;
    }
    case 'level': {
      const level = word === 'warning' ? 'warn' : word;
      if (!isLevel(level)) return undefined;
      return rows === 'lines'
        ? add('levels', level)
        : level === 'error'
          ? { ...f, outcome: 'error' }
          : undefined;
    }
    case 'outcome':
      if (rows === 'lines') return /^(failed|error)$/.test(word) ? add('levels', 'error') : undefined;
      return /^(failed|error)$/.test(word)
        ? { ...f, outcome: 'error' }
        : /^(succeeded|ok)$/.test(word)
          ? { ...f, outcome: 'ok' }
          : undefined;
    case 'source':
    case 'stream': {
      const source = SOURCES.find((s) => s.value === word || s.stream === word);
      if (source === undefined) return undefined;
      return rows === 'lines' ? add('streams', source.stream) : { ...f, kind: source.kind };
    }
    case 'deployment':
    case 'deploy':
    case 'rev': {
      const id = known.deployments.find((d) => d === value || shortId(d) === value);
      return id === undefined ? undefined : add('revs', id);
    }
    case 'job': {
      if (rows === 'lines') return undefined;
      const job = known.jobs.find((j) => j === value || j.slice(j.indexOf(':') + 1) === value);
      return job === undefined ? undefined : add('jobs', job);
    }
    case 'trace':
      return /^[0-9a-f-]{8,64}$/i.test(value) ? { ...f, trace: value } : undefined;
    case 'duration': {
      const minMs = rows === 'requests' ? durationOf(word) : undefined;
      return minMs === undefined ? undefined : { ...f, minMs };
    }
    default:
      return undefined;
  }
};

/**
 * What was typed, its `key:value` parts as filters (`status:5xx`, `route:GET /api/search`) and the
 * rest as the text to find. A part that names no filter of this view, or no value it could have, stays text.
 */
export const readTyped = (
  rows: LogsRows,
  typed: string,
  f: LogsFilters,
  known: Known,
): { readonly q: string; readonly f: LogsFilters } => {
  let next = f;
  const text = typed.replace(TYPED, (whole, space: string, key: string, quoted?: string, bare?: string) => {
    const with_ = withTyped(rows, next, key, quoted ?? bare ?? '', known);
    if (with_ === undefined) return whole;
    next = with_;
    return space;
  });
  return { q: text.replace(/\s+/g, ' ').trim(), f: next };
};

/** What the list was asked for, in words: `“timeout” · status 5xx`. */
export const askedFor = (q: string | undefined, f: LogsFilters, window?: string): string =>
  [
    ...(q === undefined || q === '' ? [] : [`“${q}”`]),
    ...chipsOf(f).map((chip) => `${chip.field} ${chip.value}`),
    ...(window === undefined ? [] : [window]),
  ].join(' · ');

/**
 * A CloudWatch filter pattern (`{ $.status >= 500 }`, `?a ?b`) rather than text: only the line search reads
 * one.
 */
export const isPattern = (q: string | undefined): boolean => /^\s*[{?]/.test(q ?? '');

/** The most rows a bar on a list's duration column is measured against, on a log scale: 10 s fills it. */
export const durationShare = (ms: number): number =>
  Math.min(1, Math.max(0.03, Math.log10(Math.max(1, ms)) / 4));

/** What a failed job said it failed with, by the error's name (`FetchError: 429` is a FetchError). */
export const failedWith = (said: string | undefined): string | undefined =>
  said === undefined ? undefined : (/^([A-Za-z_$][\w$.]*)(?::|$)/.exec(said)?.[1] ?? said);
