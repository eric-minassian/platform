/**
 * How alert rules read and preview: their condition in words, the buckets a
 * rule's window draws in, the threshold's unit, where a stage's missing rules
 * are, and when a rule would have fired over a day.
 */
import {
  type ALERT_WINDOWS,
  type AlertCondition,
  type AlertRule,
  type AlertRuleInput,
  breaches,
  type QueryResolution,
  type SeriesQuery,
  seriesUnit,
} from '@ericminassian/platform-core';
import type { Tone } from './format.ts';
import { formatterFor } from './series.ts';

export const STATE: Record<AlertRule['state'], { readonly tone: Tone; readonly label: string }> = {
  alarm: { tone: 'bad', label: 'Firing' },
  ok: { tone: 'ok', label: 'OK' },
  no_data: { tone: 'muted', label: 'No data' },
};

/** What a state change in the history is called. */
export const CHANGE: Record<AlertRule['state'], string> = {
  alarm: 'Fired',
  ok: 'Recovered',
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

export const windowLabel = (m: number): string =>
  m === 60 ? '1 hour' : `${m} ${m === 1 ? 'minute' : 'minutes'}`;

/** `above 2% over 5 minutes`. */
export function describeCondition(rule: {
  readonly query: SeriesQuery;
  readonly condition: AlertCondition;
}): string {
  const f = formatterFor(seriesUnit(rule.query));
  const c = rule.condition;
  return `${c.op} ${f(c.threshold)} over ${c.minutes === 60 ? 'an hour' : windowLabel(c.minutes)}`;
}

/** A rule's value at its last check, in its unit. */
export const valueOf = (r: AlertRule): string =>
  r.value === null || r.value === undefined ? '—' : formatterFor(seriesUnit(r.query))(r.value);

/** Firing first, then no data, then OK, then paused: what needs a look comes first. */
export const stateRank = (r: AlertRule): number =>
  !r.enabled ? 3 : r.state === 'alarm' ? 0 : r.state === 'no_data' ? 1 : 2;

/** Where the app's rules are when none are on `stage`: "prod has 3", "prod has 3 and pr-12 has 1". */
export function rulesElsewhere(rules: ReadonlyArray<AlertRule>, stage: string): string {
  const counts = new Map<string, number>();
  for (const r of rules) if (r.stage !== stage) counts.set(r.stage, (counts.get(r.stage) ?? 0) + 1);
  const stages = [...counts].toSorted(([a, x], [b, y]) => (a === 'prod' ? -1 : b === 'prod' ? 1 : y - x));
  if (stages.length > 2) return `${stages.length} other stages have ${rules.length}`;
  return stages.map(([s, n]) => `${s} has ${n}`).join(' and ');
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

/** What a threshold is in, and how finely it steps. */
export function thresholdUnit(query: SeriesQuery): {
  readonly hint: string;
  readonly step: number;
  readonly min?: number;
  readonly max?: number;
} {
  switch (seriesUnit(query)) {
    case 'percent':
      return { hint: 'Percent, 0 to 100', step: 0.1, min: 0, max: 100 };
    case 'ms':
      return { hint: 'Milliseconds', step: 1, min: 0 };
    case 'per_second':
      return { hint: 'Per second', step: 0.01, min: 0 };
    default:
      return query.metric === 'custom'
        ? { hint: 'In the metric’s own unit', step: 0.01 }
        : { hint: 'Count', step: 1, min: 0 };
  }
}

/**
 * Each `step` bucket's worst window for the rule, `windows` being the rule's
 * windows end to end: its highest for `above`, its lowest for `below`. A day
 * of 5-minute windows is 288 points, most of a quiet app's too few requests
 * to draw as a line; the worst of each half hour is what decides a firing.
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

/** How many times a rule would have started firing over `values`, its windows end to end. */
export function firings(
  values: ReadonlyArray<number | null>,
  condition: Pick<AlertCondition, 'op' | 'threshold'>,
): number {
  let count = 0;
  let firing = false;
  for (const v of values) {
    const now = v !== null && breaches(v, condition);
    if (now && !firing) count++;
    firing = now;
  }
  return count;
}
