import type { AlertEvent, AlertRule, SeriesQuery } from '@ericminassian/platform-core';
import { describe, expect, it } from 'vitest';
import {
  canBeMissing,
  draftOf,
  editedFields,
  firingsOf,
  inputFrom,
  loggedChanges,
  missingFrom,
  newDraft,
  pastText,
  rulesElsewhere,
  standing,
  startersOf,
  thresholdProblem,
  typedThreshold,
  watchedOf,
  windowPhrase,
  worstWindows,
} from './alerts.ts';

const MIN = 60_000;
const rate: SeriesQuery = { metric: 'requests', stat: 'percent', filter: { status: ['5xx'] } };
const failed: SeriesQuery = {
  metric: 'jobs',
  stat: 'count',
  filter: { jobs: ['queue:refresh'], outcome: 'error' },
};
const rule: AlertRule = {
  id: 'a_1',
  app: 'atlas',
  name: 'Requests failing',
  stage: 'prod',
  query: rate,
  condition: { op: 'above', threshold: 2.5, minutes: 10 },
  missing: 'ok',
  notify: true,
  enabled: true,
  state: 'ok',
  stateSince: '2026-12-01T00:00:00.000Z',
  evaluatedAt: '2026-12-01T01:00:00.000Z',
  createdBy: 'demo',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

describe('how a rule reads', () => {
  it('names what it watches apart from the one route or job it is of', () => {
    expect(watchedOf(failed)).toEqual({ what: 'failed job runs', of: 'refresh', named: true });
    expect(watchedOf(rate)).toEqual({ what: '5xx rate' });
    expect(watchedOf({ metric: 'latency', stat: 'p95' })).toEqual({ what: 'p95 latency' });
  });

  it('a count adds up in its window, a level holds for it', () => {
    expect(windowPhrase(failed, 15)).toBe('in 15 min');
    expect(windowPhrase(rate, 60)).toBe('for 1 hour');
  });

  it('one just made waits for its first check, and a paused one says only that', () => {
    expect(standing(rule)).toEqual({ tone: 'ok', label: 'OK', since: rule.stateSince });
    const { evaluatedAt: _checked, ...unchecked } = { ...rule, state: 'no_data' as const };
    expect(standing(unchecked)).toEqual({ tone: 'muted', label: 'Not checked yet' });
    expect(standing({ ...rule, state: 'alarm', enabled: false })).toEqual({ tone: 'muted', label: 'Paused' });
  });

  it('a stage without rules says where the others are', () => {
    const on = (stage: string) => ({ ...rule, stage });
    expect(
      rulesElsewhere([on('prod'), on('pr-12'), on('prod')], 'pr-41')
        .map((p) => p.text)
        .join(''),
    ).toBe('prod has 2 and pr-12 has 1');
    expect(rulesElsewhere([on('prod'), on('pr-12'), on('pr-13')], 'pr-41')).toEqual([
      { text: '3 other stages have 3' },
    ]);
  });
});

describe('a rule being written', () => {
  it('needs a series, a name, then a threshold its unit can take', () => {
    const empty = newDraft(undefined);
    expect(missingFrom(empty)?.field).toBe('query');
    const started = newDraft(rate);
    expect(missingFrom(started)?.field).toBe('name');
    const named = { ...started, name: ' Slow ' };
    expect(missingFrom(named)).toEqual({ field: 'threshold', why: 'Set a threshold.' });
    expect(missingFrom({ ...named, threshold: '800' })?.why).toMatch(/between 0 and 100/);
    expect(inputFrom({ ...named, threshold: '800' }, 'prod', true)).toBeUndefined();
    expect(inputFrom({ ...named, threshold: '2.5' }, 'prod', true)).toEqual({
      name: 'Slow',
      stage: 'prod',
      query: rate,
      condition: { op: 'above', threshold: 2.5, minutes: 10 },
      missing: 'ok',
      notify: true,
      enabled: true,
    });
  });

  it('reads a threshold as people type one', () => {
    expect(typedThreshold('1,500')).toBe(1_500);
    expect(typedThreshold('−2')).toBe(-2);
    expect(typedThreshold('  ')).toBeUndefined();
    expect(thresholdProblem(rate, '')).toBeUndefined();
    expect(thresholdProblem(rate, 'abc')).toBe('A threshold is a number, like 2.5.');
  });

  it('knows which fields differ from what is saved, and which only look different', () => {
    const saved = draftOf(rule);
    expect([...editedFields({ ...saved, name: 'Requests failing ', threshold: '2.50' }, saved)]).toEqual([]);
    const narrowed = { ...saved, query: { ...rate, id: 'a', filter: { ...rate.filter, routes: [] } } };
    expect([...editedFields(narrowed, saved)]).toEqual([]);
    expect([...editedFields({ ...saved, op: 'below', minutes: 5 }, saved)]).toEqual(['op', 'minutes']);
  });

  it('starts from what the stage runs, and the metrics its code records', () => {
    const labels = (custom: ReadonlyArray<string>) => startersOf(undefined, custom).map((s) => s.label);
    expect(labels([])).toContain('Failed job runs');
    expect(labels(['items_indexed']).at(-1)).toBe('items_indexed');
    expect(canBeMissing(rate)).toBe(true);
    expect(canBeMissing(failed)).toBe(false);
  });
});

describe('when it would have fired', () => {
  const checks = (values: ReadonlyArray<number | null>) => ({
    timestamps: values.map((_, i) => i * MIN),
    values,
  });

  it('is each stretch of checks past the threshold, with how far it went', () => {
    expect(firingsOf(rule, checks([1, 3, 5, 4, 1, 3]))).toEqual([
      { from: MIN, to: 4 * MIN, peak: 5 },
      { from: 5 * MIN, to: null, peak: 3 },
    ]);
  });

  it('a check with nothing to judge ends it, fires, or keeps the state, as the rule says', () => {
    const gap = checks([5, null, 1]);
    expect(firingsOf({ ...rule, missing: 'ok' }, gap)).toEqual([{ from: 0, to: MIN, peak: 5 }]);
    expect(firingsOf({ ...rule, missing: 'keep' }, gap)).toEqual([{ from: 0, to: 2 * MIN, peak: 5 }]);
    expect(firingsOf({ ...rule, missing: 'alarm' }, checks([null, 1]))).toEqual([
      { from: 0, to: MIN, peak: null },
    ]);
  });

  it('one under way since before the first check began when the rule says', () => {
    expect(firingsOf(rule, checks([4, 9]), -30 * MIN)).toEqual([{ from: -30 * MIN, to: null, peak: 9 }]);
    expect(firingsOf(rule, checks([1, 9]), -30 * MIN)).toEqual([{ from: MIN, to: null, peak: 9 }]);
  });

  it('draws the worst window of each wider bucket', () => {
    const times = [0, 5, 10, 15].map((m) => m * MIN);
    expect(worstWindows(times, [1, 4, null, 2], 10 * MIN, 'above')).toEqual({
      timestamps: [0, 10 * MIN],
      values: [4, 2],
    });
    expect(worstWindows(times, [1, 4, null, null], 10 * MIN, 'below').values).toEqual([1, null]);
  });
});

describe('the log', () => {
  const event = (minute: number, from: AlertEvent['from'], to: AlertEvent['to'], of = 'a_1'): AlertEvent => ({
    ts: new Date(minute * MIN).toISOString(),
    rule: of,
    name: of,
    stage: 'prod',
    from,
    to,
    value: 4,
    threshold: 3,
  });

  it('is newest first, each recovery with how long the rule had fired', () => {
    const changes = loggedChanges([
      event(0, 'ok', 'alarm'),
      event(5, 'ok', 'alarm', 'a_2'),
      event(30, 'alarm', 'ok'),
      event(60, 'ok', 'alarm'),
    ]);
    expect(changes.map(({ event: e, firedForMs }) => [e.to, firedForMs])).toEqual([
      ['alarm', undefined],
      ['ok', 30 * MIN],
      ['alarm', undefined],
      ['alarm', undefined],
    ]);
  });

  it('never writes a value past a threshold as the threshold', () => {
    expect(pastText('percent', 2.54, 2.5)).toEqual({ value: '2.54%', threshold: '2.5%' });
    expect(pastText('percent', 2.9, 2.5)).toEqual({ value: '2.9%', threshold: '2.5%' });
    expect(pastText('count', 4, 3)).toEqual({ value: '4', threshold: '3' });
    expect(pastText('ms', 600, 600)).toEqual({ value: '600ms', threshold: '600ms' });
  });
});
