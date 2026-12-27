import { describe, expect, it } from '@effect/vitest';
import type { FlagState } from '@ericminassian/platform-core';
import {
  changed,
  differences,
  diffLines,
  doneText,
  left,
  says,
  serving,
  switched,
  titleOf,
  undoing,
  valueOf,
} from './settings.ts';

const ranking: FlagState = {
  enabled: true,
  rollout: 25,
  salt: 's',
  users: { 'demo@example.com': 'true' },
};
const off: FlagState = { enabled: false, rollout: 0, salt: 's' };
const layout: FlagState = { variants: ['list', 'cards'], enabled: false, rollout: 0, salt: 's' };

describe('says', () => {
  it('says what a stage serves', () => {
    expect(says(ranking)).toBe('on for 25%');
    expect(says({ ...ranking, rollout: 100 })).toBe('on for everyone');
    expect(says(off)).toBe('off');
    expect(says(layout)).toBe('list');
    expect(says({ ...layout, enabled: true, rollout: 100 })).toBe('cards');
    expect(says({ ...layout, enabled: true, rollout: 50 })).toBe('cards for 50%');
  });

  it('says an on/off flag that ships off is off, though it’s enabled', () => {
    expect(says({ ...ranking, rollout: 100, serve: 'false' })).toBe('off');
    expect(switched({ ...ranking, rollout: 100, serve: 'false' }, true)).toEqual({
      enabled: true,
      serve: 'true',
    });
  });

  it('says what a running experiment splits', () => {
    const split = { list: 1, cards: 3 };
    const experiment = { id: 'x', goal: { kind: 'event', name: 'item.saved' }, startedAt: 0 } as const;
    expect(says({ ...layout, enabled: true, rollout: 100, split, experiment })).toBe(
      'in an experiment, 25/75 list and cards',
    );
  });
});

describe('left', () => {
  it('counts what is served already as no change', () => {
    expect(left(ranking, { rollout: 25 })).toBeUndefined();
    expect(left(ranking, { rollout: 50, enabled: true })).toEqual({ rollout: 50 });
    expect(left(ranking, { users: { 'demo@example.com': 'true' } })).toBeUndefined();
  });

  it('drops the rollout a flag was going to have once it’s turned off', () => {
    expect(left(ranking, { rollout: 50, enabled: false })).toEqual({ enabled: false });
  });

  it('is put back by what each field was', () => {
    const change = left(ranking, { rollout: 50, users: {} })!;
    expect(changed(changed(ranking, change), undoing(ranking, change))).toEqual(ranking);
  });
});

describe('controls', () => {
  it('turns on a flag nobody is rolled out to for everyone', () => {
    expect(switched(off, true)).toEqual({ enabled: true, rollout: 100 });
    expect(switched({ ...off, rollout: 10 }, true)).toEqual({ enabled: true });
  });

  it('serves a variant by one choice, its default by turning it off', () => {
    const cards = changed(layout, serving(layout, 'cards'));
    expect(valueOf(cards)).toBe('cards');
    expect(says(cards)).toBe('cards');
    expect(valueOf(changed(cards, serving(cards, 'list')))).toBe('list');
  });
});

describe('a review', () => {
  it('says what changes, field by field', () => {
    expect(differences(ranking, { rollout: 50 })).toEqual([{ field: 'rollout', was: '25%', now: '50%' }]);
    expect(differences(ranking, { enabled: false })).toEqual([{ field: 'rollout', was: '25%', now: 'off' }]);
    expect(differences(layout, serving(layout, 'cards'))).toEqual([
      { field: 'value', was: 'list', now: 'cards' },
    ]);
    // Who's pinned, one by one: the others are left out.
    expect(
      differences(ranking, { users: { 'demo@example.com': 'true', 'jo-marsh@example.com': 'false' } }),
    ).toEqual([{ field: 'pinned', was: undefined, now: 'jo-marsh@example.com (off)' }]);
    expect(diffLines(ranking, { users: { 'demo@example.com': 'false' } })).toEqual([
      { kind: 'removed', field: 'pinned', value: 'demo@example.com' },
      { kind: 'added', field: 'pinned', value: 'demo@example.com (off)' },
    ]);
    expect(diffLines(ranking, { users: {} })).toEqual([
      { kind: 'removed', field: 'pinned', value: 'demo@example.com' },
    ]);
    expect(differences(off, { users: {} })).toEqual([]);
  });

  it('is named for what it does', () => {
    const title = (s: FlagState, change: Parameters<typeof titleOf>[2]) => titleOf('x', s, change);
    expect(title(ranking, { rollout: 50 })).toBe('Roll x out to 50%');
    expect(title(ranking, { rollout: 100 })).toBe('Roll x out to everyone');
    expect(title(ranking, { rollout: 5 })).toBe('Pull x back to 5%');
    expect(title(ranking, { enabled: false })).toBe('Turn off x');
    expect(title(off, { enabled: true, rollout: 10 })).toBe('Turn on x for 10%');
    expect(title(layout, serving(layout, 'cards'))).toBe('Set x to cards');
    expect(title(ranking, { users: {} })).toBe('Change who is pinned to x');
    expect(doneText('x', 'pr-41', off, { enabled: true, rollout: 100 })).toBe(
      'x is on for everyone on pr-41',
    );
  });
});
