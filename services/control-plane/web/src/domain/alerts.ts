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
  thresholdRange,
} from '@ericminassian/platform-core';
import { exactLabel } from '../charts/axis.ts';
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
  const c = rule.condition;
  // The threshold as it was set, as the chart's legend names it ("2%", "99.5%"), not as a column rounds it.
  const threshold = exactLabel(formatterFor(seriesUnit(rule.query)), c.threshold);
  return `${c.op} ${threshold} over ${c.minutes === 60 ? 'an hour' : windowLabel(c.minutes)}`;
}

/** A rule's value at its last check, in its unit. */
export const valueOf = (r: AlertRule): string =>
  r.value === null || r.value === undefined ? '—' : formatterFor(seriesUnit(r.query))(r.value);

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
): ReadonlyArray<{ readonly text: string; readonly stage?: string }> {
  const counts = new Map<string, number>();
  for (const r of rules) if (r.stage !== stage) counts.set(r.stage, (counts.get(r.stage) ?? 0) + 1);
  const stages = [...counts].toSorted(([a, x], [b, y]) => (a === 'prod' ? -1 : b === 'prod' ? 1 : y - x));
  if (stages.length > 2) return [{ text: `${stages.length} other stages have ${rules.length}` }];
  return stages.flatMap(([s, n], i) => [
    ...(i === 0 ? [] : [{ text: ' and ' }]),
    { text: `${s} has ${n}`, stage: s },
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

/**
 * What a threshold is in, how finely it steps, and the values it can take (`range` says them, as a
 * field's error does when one is outside them): a share is 0 to 100, a duration, rate, count or
 * score is never below 0, a custom metric's value can be anything.
 */
export function thresholdUnit(query: SeriesQuery): {
  readonly hint: string;
  readonly step: number;
  readonly min?: number;
  readonly max?: number;
  readonly range?: string;
} {
  // The range is the API's too (`thresholdRange`): what the editor lets through, the API takes.
  const { min, max } = thresholdRange(query);
  const range =
    max !== undefined ? `Between ${min ?? 0} and ${max}` : min !== undefined ? `${min} or more` : undefined;
  const bounds = {
    ...(min === undefined ? {} : { min }),
    ...(max === undefined ? {} : { max }),
    ...(range === undefined ? {} : { range }),
  };
  switch (seriesUnit(query)) {
    case 'percent':
      return { hint: 'Percent, 0 to 100', step: 0.1, ...bounds };
    case 'ms':
      return { hint: 'Milliseconds', step: 1, ...bounds };
    case 'per_second':
      return { hint: 'Per second', step: 0.01, ...bounds };
    case 'score':
      return { hint: 'Score, like 0.1', step: 0.01, ...bounds };
    default:
      return query.metric === 'custom'
        ? { hint: "In the metric's own unit", step: 0.01, ...bounds }
        : { hint: 'Count', step: 1, ...bounds };
  }
}

/** Whether a threshold is one its unit can take. */
export const inRange = (value: number, unit: ReturnType<typeof thresholdUnit>): boolean =>
  (unit.min === undefined || value >= unit.min) && (unit.max === undefined || value <= unit.max);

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
