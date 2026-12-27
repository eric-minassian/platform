/**
 * How alert rules read, are filled in and preview: a condition in words, what a new rule can start
 * from, why one can't be saved yet, the buckets its window draws in, and when it would have fired
 * over a day.
 */
import {
  ALERT_WINDOWS,
  type AlertCondition,
  type AlertEvent,
  type AlertMissingData,
  type AlertRule,
  type AlertRuleInput,
  type AlertState,
  checkAlertThreshold,
  checkSeriesQuery,
  describeQuery,
  type NamedSeriesQuery,
  nextAlertState,
  type QueryResolution,
  type ResolvedManifest,
  type SeriesQuery,
  seriesUnit,
} from '@ericminassian/platform-core';
import type { StageName } from '@ericminassian/platform-core/platform-api';
import { exactLabel } from '../charts/axis.ts';
import { isStageName } from './deployments.ts';
import { counted, type Tone } from './format.ts';
import { sentenceCase } from './metrics.ts';
import { formatterFor, isAdditive } from './series.ts';
import { plainQuery } from './view.ts';

const STATE: Record<AlertRule['state'], { readonly tone: Tone; readonly label: string }> = {
  alarm: { tone: 'bad', label: 'Firing' },
  ok: { tone: 'ok', label: 'OK' },
  no_data: { tone: 'muted', label: 'No data' },
};

/** What a state change in the history is called. */
export const CHANGE: Record<AlertRule['state'], string> = {
  alarm: 'Fired',
  ok: 'Resolved',
  no_data: 'No data',
};

/** A window of this many minutes as the bucket size that draws it. */
export const WINDOW_RES: Record<(typeof ALERT_WINDOWS)[number], QueryResolution> = {
  1: '1m',
  5: '5m',
  10: '10m',
  15: '15m',
  30: '30m',
  60: '1h',
};

export const windowLabel = (m: number): string => (m === 60 ? '1 hour' : counted(m, 'minute'));

/** The same, short: "10 min", or "1 hour". */
export const windowShort = (m: number): string => (m === 60 ? '1 hour' : `${m} min`);

/** A threshold as it was set, as a chart's legend names it ("2%", "99.5%"), not as a column rounds it. */
export const thresholdText = (query: SeriesQuery, threshold: number): string =>
  exactLabel(formatterFor(seriesUnit(query)), threshold);

/**
 * What a query measures, apart from the one route or job it's of ("p95 latency", "GET /api/search"),
 * whose name is an identifier.
 */
export function watchedOf(query: SeriesQuery): {
  readonly what: string;
  readonly of?: string;
  readonly named?: boolean;
} {
  const text = describeQuery(query);
  const at = text.indexOf(' of ');
  if (at < 0 || text.startsWith('share of')) return { what: text };
  const { routes, jobs, names } = query.filter ?? {};
  const only = [routes, jobs, names].some((list) => list?.length === 1);
  return { what: text.slice(0, at), of: text.slice(at + 4), named: only };
}

/** What a chart calls a rule's threshold, before its value: "Fires above 3". */
export const firesLabel = (op: AlertCondition['op']): string => `Fires ${op}`;

/** What a window of minutes means for a query: a count adds up in it, a level holds for it. */
export const windowPhrase = (query: SeriesQuery, minutes: number): string =>
  `${isAdditive(query) ? 'in' : 'for'} ${windowShort(minutes)}`;

/** `above 2% over 5 minutes`. */
export function describeCondition(rule: {
  readonly query: SeriesQuery;
  readonly condition: AlertCondition;
}): string {
  const c = rule.condition;
  // The threshold as it was set, as the chart's legend names it ("2%", "99.5%"), not as a column rounds it.
  const threshold = exactLabel(formatterFor(seriesUnit(rule.query)), c.threshold);
  return `${c.op} ${threshold} over ${c.minutes === 60 ? 'an hour' : windowLabel(c.minutes)}`;
}

/** A rule's value at its last check, in its unit. */
export const valueOf = (r: AlertRule): string =>
  r.value === null || r.value === undefined ? '—' : formatterFor(seriesUnit(r.query))(r.value);

/** How a rule stands. One just made or changed waits for its next check, within a minute. */
export const standing = (
  r: AlertRule,
): { readonly tone: Tone; readonly label: string; readonly since?: string } =>
  !r.enabled
    ? { tone: 'muted', label: 'Paused' }
    : r.evaluatedAt === undefined
      ? { tone: 'muted', label: 'Not checked yet' }
      : { ...STATE[r.state], ...(r.stateSince === undefined ? {} : { since: r.stateSince }) };

/** Firing first, then no data, then OK, then paused: what needs a look comes first. */
export const stateRank = (r: AlertRule): number =>
  !r.enabled ? 3 : r.state === 'alarm' ? 0 : r.state === 'no_data' ? 1 : 2;

/**
 * Where the app's rules are when none are on `stage`, in parts: "prod has 3", "prod has 3 and pr-12
 * has 1", each stage's part naming it (`stage`, to link to it); past two stages, how many have them.
 */
export function rulesElsewhere(
  rules: ReadonlyArray<AlertRule>,
  stage: string,
): ReadonlyArray<{ readonly text: string; readonly stage?: StageName }> {
  const counts = new Map<string, number>();
  for (const r of rules) if (r.stage !== stage) counts.set(r.stage, (counts.get(r.stage) ?? 0) + 1);
  const stages = [...counts].toSorted(([a, x], [b, y]) => (a === 'prod' ? -1 : b === 'prod' ? 1 : y - x));
  if (stages.length > 2) return [{ text: `${stages.length} other stages have ${rules.length}` }];
  return stages.flatMap(([s, n], i) => [
    ...(i === 0 ? [] : [{ text: ' and ' }]),
    { text: `${s} has ${n}`, ...(isStageName(s) ? { stage: s } : {}) },
  ]);
}

/** A rule's settings, as the API takes them to save it again. */
export const inputOf = (r: AlertRule): AlertRuleInput => ({
  name: r.name,
  stage: r.stage,
  query: r.query,
  condition: r.condition,
  missing: r.missing,
  notify: r.notify,
  enabled: r.enabled,
});

// ---------------------------------------------------------------------------
// A rule being written
// ---------------------------------------------------------------------------

/** A rule as its page's fields hold it: the threshold is what's typed, a new rule starts without a series. */
export interface RuleDraft {
  readonly name: string;
  readonly query: NamedSeriesQuery | null;
  readonly op: AlertCondition['op'];
  readonly threshold: string;
  readonly minutes: (typeof ALERT_WINDOWS)[number];
  readonly missing: AlertMissingData;
  readonly notify: boolean;
}

const START_MINUTES = 10;

export const newDraft = (query: SeriesQuery | undefined): RuleDraft => ({
  name: '',
  query: query === undefined ? null : { ...query, id: 'a' },
  op: 'above',
  threshold: '',
  minutes: START_MINUTES,
  missing: 'ok',
  notify: true,
});

export const draftOf = (rule: AlertRule): RuleDraft => ({
  name: rule.name,
  query: { ...rule.query, id: 'a' },
  op: rule.condition.op,
  threshold: String(rule.condition.threshold),
  minutes: rule.condition.minutes,
  missing: rule.missing,
  notify: rule.notify,
});

/**
 * The number typed as a threshold, with either minus and with or without thousands separators; NaN for words.
 */
export const typedThreshold = (text: string): number | undefined => {
  const plain = text.trim().replace(/^[−–]/, '-').replaceAll(',', '');
  return plain === '' ? undefined : Number(plain);
};

/** Why what's typed can't be this query's threshold; undefined while nothing is typed, or when it can. */
export function thresholdProblem(query: SeriesQuery, text: string): string | undefined {
  const typed = typedThreshold(text);
  if (typed === undefined) return undefined;
  if (!Number.isFinite(typed)) return 'A threshold is a number, like 2.5.';
  const problem = checkAlertThreshold(query, typed);
  return problem === undefined ? undefined : `${sentenceCase(problem)}.`;
}

/** The threshold as the fields hold it, when it's one the query can take. */
export const thresholdOf = (draft: Pick<RuleDraft, 'query' | 'threshold'>): number | undefined =>
  draft.query === null || thresholdProblem(plainQuery(draft.query), draft.threshold) !== undefined
    ? undefined
    : typedThreshold(draft.threshold);

/** Which of a rule's fields differ from what's saved. */
export type RuleField = keyof RuleDraft;
export const editedFields = (draft: RuleDraft, saved: RuleDraft): ReadonlySet<RuleField> => {
  const same: Record<RuleField, boolean> = {
    name: draft.name.trim() === saved.name,
    query: JSON.stringify(settled(draft.query)) === JSON.stringify(settled(saved.query)),
    op: draft.op === saved.op,
    threshold: typedThreshold(draft.threshold) === typedThreshold(saved.threshold),
    minutes: draft.minutes === saved.minutes,
    missing: draft.missing === saved.missing,
    notify: draft.notify === saved.notify,
  };
  return new Set((Object.keys(same) as RuleField[]).filter((field) => !same[field]));
};

/** A query with its parts in one order, and without the filters that hold nothing. */
const settled = (query: NamedSeriesQuery | null) => {
  if (query === null) return null;
  const { metric, stat, filter = {} } = plainQuery(query);
  const held = Object.entries(filter)
    .filter(([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0))
    .toSorted(([a], [b]) => a.localeCompare(b));
  return [metric, stat, held];
};

/** What a rule still needs, the first of it in the order its page is filled in, and which field that is. */
export function missingFrom(
  draft: RuleDraft,
): { readonly field: RuleField; readonly why: string } | undefined {
  if (draft.query === null) return { field: 'query', why: 'Choose a series.' };
  const query = plainQuery(draft.query);
  const unwatchable = checkSeriesQuery(query, { alert: true });
  if (unwatchable !== undefined) return { field: 'query', why: `${sentenceCase(unwatchable)}.` };
  if (draft.name.trim() === '') return { field: 'name', why: 'Name the rule.' };
  if (draft.threshold.trim() === '') return { field: 'threshold', why: 'Set a threshold.' };
  const problem = thresholdProblem(query, draft.threshold);
  return problem === undefined ? undefined : { field: 'threshold', why: problem };
}

/** The rule to save; undefined while it still needs something. */
export function inputFrom(draft: RuleDraft, stage: AlertRuleInput['stage'], enabled: boolean) {
  const threshold = thresholdOf(draft);
  if (draft.query === null || threshold === undefined || missingFrom(draft) !== undefined) return undefined;
  return {
    name: draft.name.trim(),
    stage,
    query: plainQuery(draft.query),
    condition: { op: draft.op, threshold, minutes: draft.minutes },
    missing: draft.missing,
    notify: draft.notify,
    enabled,
  } satisfies AlertRuleInput;
}

/** What a threshold is in, at its field's end: "%", "ms", "runs". */
export function thresholdSuffix(query: SeriesQuery): string | undefined {
  switch (seriesUnit(query)) {
    case 'percent':
      return '%';
    case 'ms':
      return 'ms';
    case 'per_second':
      return '/s';
    default:
      return query.metric === 'jobs' ? 'runs' : query.metric === 'requests' ? 'requests' : undefined;
  }
}

/**
 * Whether a window can have nothing to judge: a share, a percentile or an average with nothing
 * behind it, a custom metric nobody recorded. A count is then 0, which is a value.
 */
export const canBeMissing = (query: SeriesQuery): boolean => query.metric === 'custom' || !isAdditive(query);

export const MISSING: Record<AlertMissingData, { readonly label: string; readonly says: string }> = {
  ok: { label: 'Counts as OK', says: 'counts as OK' },
  alarm: { label: 'Fires', says: 'fires' },
  keep: { label: 'Keeps the state', says: 'keeps the state' },
};

/** A series a new rule can start from. */
export interface Starter {
  readonly key: string;
  readonly label: string;
  readonly group: 'Platform' | 'In the browser' | 'Custom metrics';
  readonly query: SeriesQuery;
}

/**
 * What's worth an alert on a stage that runs `manifest`, and the metrics its code records. Routes
 * and jobs are narrowed to after.
 */
export function startersOf(
  manifest: ResolvedManifest | undefined,
  custom: ReadonlyArray<string>,
): ReadonlyArray<Starter> {
  const has = (declared: unknown) => manifest === undefined || Boolean(declared);
  const starter = (group: Starter['group'], label: string, query: SeriesQuery): Starter => ({
    key: `${group}:${label}`,
    label,
    group,
    query,
  });
  return [
    ...(has(manifest?.web?.server)
      ? [
          starter('Platform', '5xx rate', {
            metric: 'requests',
            stat: 'percent',
            filter: { status: ['5xx'] },
          }),
          starter('Platform', 'p95 latency', { metric: 'latency', stat: 'p95' }),
          starter('Platform', 'Requests', { metric: 'requests', stat: 'count' }),
          starter('Platform', 'Cold starts', { metric: 'cold_starts', stat: 'count' }),
          starter('Platform', 'Denied by rate limits', {
            metric: 'rate_limit',
            stat: 'count',
            filter: { outcome: 'denied' },
          }),
        ]
      : []),
    ...(has(manifest?.worker)
      ? [
          starter('Platform', 'Failed job runs', {
            metric: 'jobs',
            stat: 'count',
            filter: { outcome: 'error' },
          }),
          starter('Platform', 'p95 job duration', { metric: 'job_duration', stat: 'p95' }),
        ]
      : []),
    ...(has(manifest?.analytics)
      ? [
          starter('In the browser', 'Browser errors', { metric: 'browser_errors', stat: 'count' }),
          starter('In the browser', 'Failed calls', { metric: 'failed_calls', stat: 'count' }),
          starter('In the browser', 'Sessions', { metric: 'sessions', stat: 'count' }),
          starter('In the browser', 'p75 LCP', { metric: 'vitals', stat: 'p75', filter: { vital: 'lcp' } }),
        ]
      : []),
    ...custom.map((name) =>
      starter('Custom metrics', name, { metric: 'custom', stat: 'sum', filter: { names: [name] } }),
    ),
  ];
}

// ---------------------------------------------------------------------------
// When it fires
// ---------------------------------------------------------------------------

/** A stretch a rule fires over; `to` is null while it still does. */
export interface Firing {
  readonly from: number;
  readonly to: number | null;
  /** The furthest it went past the threshold; null when nothing was measured. */
  readonly peak: number | null;
}

/**
 * When a rule would have fired, from what each of its checks read, oldest first. `since` is when the
 * rule itself started, where it's firing: before the first of the checks, that's when it began.
 */
export function firingsOf(
  rule: { readonly condition: AlertCondition; readonly missing: AlertMissingData },
  checks: {
    readonly timestamps: ReadonlyArray<number>;
    readonly values: ReadonlyArray<number | null>;
  },
  since: number | null = null,
): ReadonlyArray<Firing> {
  const { op } = rule.condition;
  const spans: Firing[] = [];
  let state: AlertState = 'no_data';
  let open: { from: number; peak: number | null } | undefined;
  checks.timestamps.forEach((t, i) => {
    const value = checks.values[i] ?? null;
    state = nextAlertState(state, value, rule);
    if (state !== 'alarm') {
      if (open !== undefined) spans.push({ ...open, to: t });
      open = undefined;
      return;
    }
    open ??= { from: t, peak: null };
    if (value !== null && (open.peak === null || (op === 'above' ? value > open.peak : value < open.peak)))
      open.peak = value;
  });
  if (open !== undefined) {
    const began =
      open.from === checks.timestamps[0] && since !== null ? Math.min(since, open.from) : open.from;
    spans.push({ ...open, from: began, to: null });
  }
  return spans;
}

/**
 * Each `step` bucket's worst window for the rule, `windows` being what each of its checks read: its
 * highest for `above`, its lowest for `below`, which is what decides a firing.
 */
export function worstWindows(
  timestamps: ReadonlyArray<number>,
  windows: ReadonlyArray<number | null>,
  step: number,
  op: AlertCondition['op'],
): { timestamps: number[]; values: Array<number | null> } {
  const starts: number[] = [];
  const values: Array<number | null> = [];
  timestamps.forEach((t, i) => {
    const start = Math.floor(t / step) * step;
    if (starts.at(-1) !== start) {
      starts.push(start);
      values.push(null);
    }
    const v = windows[i] ?? null;
    const worst = values.at(-1) ?? null;
    if (v !== null && (worst === null || (op === 'above' ? v > worst : v < worst)))
      values[values.length - 1] = v;
  });
  return { timestamps: starts, values };
}

// ---------------------------------------------------------------------------
// What happened
// ---------------------------------------------------------------------------

/** A state change in the log, with what the one before it says about it. */
export interface LoggedChange {
  readonly event: AlertEvent;
  /** For a rule that resolved: how long it had fired, where the log goes back that far. */
  readonly firedForMs?: number;
}

/**
 * A value that went past a threshold, and the threshold as it was set, in `unit`. A value so close
 * that rounding would make them one (2.54% past 2.5%) keeps the digits that tell them apart.
 */
export function pastText(
  unit: string,
  value: number,
  threshold: number,
): { value: string; threshold: string } {
  const fmt = formatterFor(unit);
  const limit = exactLabel(fmt, threshold);
  const same = (text: string) => text === limit || text === fmt(threshold);
  const digits = [2, 3, 4, 5, 6].find((n) => !same(exactLabel(fmt, Number(value.toPrecision(n)))));
  return {
    value:
      same(fmt(value)) && digits !== undefined
        ? exactLabel(fmt, Number(value.toPrecision(digits)))
        : fmt(value),
    threshold: limit,
  };
}

/** A log's changes, newest first, each resolved one with how long the rule had been firing. */
export function loggedChanges(events: ReadonlyArray<AlertEvent>): ReadonlyArray<LoggedChange> {
  const newest = events.toSorted((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  return newest.map((event, i) => {
    if (event.from !== 'alarm') return { event };
    const fired = newest.slice(i + 1).find((e) => e.rule === event.rule && e.to === 'alarm');
    return fired === undefined
      ? { event }
      : { event, firedForMs: Date.parse(event.ts) - Date.parse(fired.ts) };
  });
}
