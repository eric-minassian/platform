import { describe, expect, it } from '@effect/vitest';
import type { ActivityEvent } from '@ericminassian/platform-core';
import { flagWords, markOf } from './words.ts';

type Change = Partial<Pick<ActivityEvent, 'kind' | 'changes' | 'note' | 'revertOf'>>;

const said = (event: Change) =>
  flagWords({ kind: 'flag.update', ...event })
    .map((part) => (typeof part === 'string' ? part : part.id))
    .join('');

describe('flagWords', () => {
  it('says how the rules moved', () => {
    const on = [
      { path: 'enabled', before: false, after: true },
      { path: 'rollout', before: 0, after: 25 },
    ];
    expect(said({ changes: on })).toBe('off → on for 25%');
    expect(said({ changes: [on[0]!] })).toBe('off → on');
    expect(said({ changes: [on[0]!, { path: 'rollout', before: 0, after: 100 }] })).toBe(
      'off → on for everyone',
    );
    expect(
      said({ changes: [on[0]!, { path: 'rollout', after: 100 }, { path: 'serve', after: 'cards' }] }),
    ).toBe('off → cards for everyone');
    expect(said({ changes: [{ path: 'enabled', before: true, after: false }] })).toBe('on → off');
    expect(said({ changes: [{ path: 'rollout', before: 25, after: 50 }] })).toBe('25% → 50%');
    expect(said({ changes: [{ path: 'serve', before: 'list', after: 'cards' }] })).toBe('list → cards');
  });

  it('says who was pinned and unpinned, one at a time or several at once', () => {
    expect(said({ changes: [{ path: 'users.demo@example.com', after: 'true' }] })).toBe(
      'pinned demo@example.com',
    );
    expect(
      said({
        changes: [
          { path: 'users', after: { 'a@example.com': 'true', 'b@example.com': 'false' } },
          { path: 'rollout', before: 5, after: 10 },
        ],
      }),
    ).toBe('5% → 10%, pinned a@example.com, b@example.com to off');
    expect(said({ changes: [{ path: 'users', before: { 'a@example.com': 'true' } }] })).toBe(
      'unpinned a@example.com',
    );
  });

  it('says what an experiment and a revert did', () => {
    expect(
      said({ kind: 'experiment.start', changes: [{ path: 'split', after: { list: 50, cards: 50 } }] }),
    ).toBe('started an experiment, 50/50 list and cards');
    expect(said({ kind: 'experiment.stop', note: 'Shipped cards' })).toBe(
      'stopped the experiment, everyone gets cards',
    );
    expect(said({ kind: 'experiment.stop' })).toBe('stopped the experiment, turned off');
    expect(said({ kind: 'flag.remove' })).toBe('deleted its rules');
    expect(said({ revertOf: 'ev_1', changes: [{ path: 'rollout', before: 50, after: 25 }] })).toBe(
      'reverted: 50% → 25%',
    );
  });

  it('marks a chart with the value a change left', () => {
    const mark = (changes: ActivityEvent['changes']) => markOf({ kind: 'flag.update', changes });
    expect(mark([{ path: 'rollout', before: 0, after: 25 }])).toBe('25%');
    expect(mark([{ path: 'enabled', before: true, after: false }])).toBe('off');
    expect(mark([{ path: 'users', after: { 'a@example.com': 'true' } }])).toBeUndefined();
  });
});
