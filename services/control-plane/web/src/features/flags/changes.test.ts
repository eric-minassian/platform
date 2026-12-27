import type { FlagSummary } from '@ericminassian/platform-core';
import { describe, expect, it } from 'vitest';
import { askedOf, queuedFor } from './changes.ts';

const flag = (state: Partial<FlagSummary['state']>): FlagSummary => ({
  name: 'new-ranking',
  declared: true,
  exposures: {},
  state: { enabled: true, rollout: 50, salt: 's', ...state },
});

describe('a flag’s change waiting for review', () => {
  it('one that is served by now has nothing left to change', () => {
    const queued = { 'new-ranking': { rollout: 50 } };
    expect(queuedFor(flag({}), queued)).toBeUndefined();
    expect(queuedFor(flag({ rollout: 10 }), queued)).toEqual({ rollout: 50 });
    expect(queuedFor(flag({}), {})).toBeUndefined();
  });

  it('an experiment that began since leaves only the pins to change', () => {
    const experiment = {
      id: 'x_1',
      goal: { kind: 'event' as const, name: 'item.saved' },
      split: { false: 50, true: 50 },
      startedAt: 0,
    };
    const users = { 'demo@example.com': 'true' };
    expect(queuedFor(flag({ experiment }), { 'new-ranking': { rollout: 10 } })).toBeUndefined();
    expect(queuedFor(flag({ experiment }), { 'new-ranking': { rollout: 10, users } })).toEqual({ users });
  });

  it('a control shows its flag as asked', () => {
    expect(askedOf(flag({}), { enabled: false }).state).toMatchObject({ enabled: false, rollout: 50 });
    expect(askedOf(flag({}), null)).toEqual(flag({}));
  });
});
