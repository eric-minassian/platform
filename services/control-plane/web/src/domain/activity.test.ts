import { describe, expect, it } from '@effect/vitest';
import type { ActivityEvent } from '@ericminassian/platform-core';
import {
  activityExtent,
  activityIcon,
  activityLines,
  activityText,
  activityWords,
  textOf,
  revertCondition,
  splitIn,
} from './activity.ts';
import { dayHeadFormat } from './format.ts';

const event = (over: Partial<ActivityEvent>): ActivityEvent => ({
  id: 'e1',
  ts: '2026-12-10T12:00:00.000Z',
  app: 'atlas',
  stage: 'prod',
  actor: 'demo',
  kind: 'data.update',
  target: 'sources/src_31',
  ...over,
});

const paused = event({ changes: [{ path: 'status', before: 'ok', after: 'paused' }] });

describe('a change in words', () => {
  it('names the stage of a flag always, and of a document only away from prod', () => {
    const rollout = [{ path: 'rollout', before: 25, after: 50 }];
    expect(activityText(event({ kind: 'flag.update', target: 'new-ranking', changes: rollout }))).toBe(
      'demo set new-ranking to 50% on prod',
    );
    expect(activityText(paused)).toBe('demo edited sources/src_31');
    expect(activityText({ ...paused, stage: 'pr-41' })).toBe('demo edited sources/src_31 on pr-41');
  });

  it('says what an experiment splits its users over', () => {
    const over = (split: Record<string, number>) => splitIn([{ path: 'split', after: split }]);
    expect(over({ list: 50, cards: 50 })).toBe('50/50 list and cards');
    // Shares are of what's split, and a variant nobody gets isn't in it.
    expect(over({ list: 1, cards: 3, grid: 0 })).toBe('25/75 list and cards');
    expect(splitIn([{ path: 'rollout', after: 50 }])).toBeUndefined();
  });

  it('says a flag’s and a rule’s fields in words, not as they’re stored', () => {
    const detail = (over: Partial<ActivityEvent>) => textOf(activityWords(event(over)).detail ?? []);
    const flag = (path: string, before: unknown, after: unknown) =>
      detail({
        kind: 'flag.update',
        target: 'new-ranking',
        revertOf: 'e0',
        changes: [{ path, before, after }],
      });
    const rule = (path: string, before: unknown, after: unknown) =>
      detail({ kind: 'alert.update', target: 'Slow pages', changes: [{ path, before, after }] });
    expect(flag('serve', 'false', 'true')).toBe('serves: off → on');
    expect(flag('enabled', true, false)).toBe('state: on → off');
    // Who's pinned is named, not the record it's kept as.
    const pins = { 'demo@example.com': 'true' };
    expect(flag('users', undefined, pins)).toBe('pinned demo@example.com');
    expect(flag('users', pins, undefined)).toBe('unpinned demo@example.com');
    expect(
      detail({
        kind: 'flag.update',
        target: 'new-ranking',
        changes: [
          { path: 'users', after: pins },
          { path: 'rollout', before: 25, after: 50 },
        ],
      }),
    ).toBe('rollout: 25% → 50%, pinned demo@example.com');
    expect(rule('condition.threshold', 800, 600)).toBe('threshold: 800 → 600');
    expect(rule('condition.minutes', 5, 10)).toBe('window: 5 min → 10 min');
    // A document's field is the app's own word.
    expect(textOf(activityWords(paused).detail ?? [])).toBe('status: ok → paused');
    expect(splitIn([{ path: 'split', after: { false: 50, true: 50 } }])).toBe('50/50 off and on');
    expect(detail({ kind: 'experiment.stop', target: 'new-ranking', note: 'Shipped true' })).toBe(
      'everyone gets on',
    );
  });

  it('says one that put another back did that, with its own mark', () => {
    const back = event({ ...paused, revertOf: 'e0' });
    expect(activityText(back)).toBe('demo reverted sources/src_31');
    expect(activityIcon(back)).toBe('undo-2');
    expect(activityIcon(paused)).toBe('pencil');
  });

  it('tells a rollback from rolling forward again', () => {
    const rolled = (deployment: string, replaced: string) =>
      event({ kind: 'rollback', stage: 'prod', deployment, note: `Replaced ${replaced}` });
    const [back, forward] = [rolled('d1-older', 'd2-newer'), rolled('d2-newer', 'd1-older')];
    expect(activityText(back)).toBe('demo rolled prod back to d1-older');
    expect(activityIcon(back)).toBe('undo-2');
    expect(activityText(forward)).toBe('demo rolled prod forward to d2-newer');
    expect(activityIcon(forward)).toBe('redo-2');
  });
});

describe('a change’s lines', () => {
  it('take away what each field was and add what it is, and the other way round for a revert', () => {
    expect(activityLines(paused, false)).toEqual([
      { kind: 'removed', field: 'status', value: '"ok"' },
      { kind: 'added', field: 'status', value: '"paused"' },
    ]);
    expect(activityLines(paused, true).map(({ kind, value }) => `${kind} ${value}`)).toEqual([
      'removed "paused"',
      'added "ok"',
    ]);
  });

  it('have one side for a field that was added or removed', () => {
    const added = event({ kind: 'data.insert', changes: [{ path: 'id', after: 'src_42' }] });
    expect(activityLines(added, false)).toEqual([{ kind: 'added', field: 'id', value: '"src_42"' }]);
  });

  it('are counted by field, or by document when there were several', () => {
    expect(activityExtent(paused)).toBe('update · 1 field');
    expect(activityExtent(event({ kind: 'data.delete', target: 'items', count: 2 }))).toBe(
      'delete · 2 documents',
    );
  });
});

describe('what a revert checks', () => {
  it('is the field as the change left it, for one field of one document', () => {
    expect(revertCondition(paused)).toBe('Only if status is still "paused"');
  });

  it('is all of its fields for several, and nothing in a deleted one’s place', () => {
    const several = event({
      changes: [
        { path: 'status', before: 'ok', after: 'paused' },
        { path: 'title', before: 'a', after: 'b' },
      ],
    });
    expect(revertCondition(several)).toBe('Only if these fields haven’t changed since');
    expect(revertCondition(event({ kind: 'data.delete' }))).toBe('Only if nothing has taken its place since');
    expect(revertCondition(event({ kind: 'flag.update' }))).toBe('Only if nothing has changed it since');
  });
});

describe('a day over a list', () => {
  const now = Date.parse('2026-12-10T12:00:00.000Z');
  const day = dayHeadFormat(true, now);

  it('is today, yesterday, or its date, with the year only when it isn’t this one', () => {
    expect(day('2026-12-10T00:10:00.000Z')).toBe('Today');
    expect(day('2026-12-09T23:50:00.000Z')).toBe('Yesterday');
    expect(day('2026-12-01T10:00:00.000Z')).toBe('Tue, Dec 1');
    expect(day('2025-12-31T10:00:00.000Z')).toBe('Wed, Dec 31, 2025');
  });
});
