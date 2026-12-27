import { describe, expect, it } from '@effect/vitest';
import type { UsesResponse } from '@ericminassian/platform-core';
import { Duration } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { usesPace } from './uses.ts';
import { followLive, shownUntil, windowArgs } from './window.ts';

describe('the time window a read takes', () => {
  it("a window that moves with now carries the viewer's refresh pace, and refreshes on it", () => {
    const live = windowArgs({ range: '6h' }, 30_000);
    expect(live).toEqual({ range: '6h', live: 30_000 });
    expect(followLive(undefined, { window: live })).toEqual(Duration.millis(30_000));
    // No range is the default day.
    expect(windowArgs({}, 30_000)).toEqual({ range: '24h', live: 30_000 });
  });

  it('a fixed window never changes, so it never refreshes; nor does a moving one with refresh off', () => {
    const fixed = windowArgs({ from: 1_700_000_000_000, to: 1_700_003_600_000 }, 30_000);
    expect(fixed).toEqual({ from: '1700000000000', to: '1700003600000', live: 0 });
    expect(followLive(undefined, { window: fixed })).toBeUndefined();
    expect(followLive(undefined, { window: windowArgs({ range: '1h' }, 0) })).toBeUndefined();
  });

  it('calls told by the day are asked for less often, and never when nothing else is', () => {
    const by = (res: UsesResponse['res']) => AsyncResult.success({ res } as UsesResponse);
    const live = { window: windowArgs({ range: '7d' }, 30_000) };
    expect(usesPace(by('1h'), live)).toEqual(Duration.seconds(30));
    expect(usesPace(by('1d'), live)).toEqual(Duration.minutes(5));
    expect(usesPace(by('1d'), { window: windowArgs({ range: '7d' }, 900_000) })).toEqual(
      Duration.minutes(15),
    );
    expect(usesPace(by('1d'), { window: windowArgs({ range: '7d' }, 0) })).toBeUndefined();
  });

  it("an answer runs to now, or to a fixed window's end once that has passed", () => {
    const now = 1_700_010_000_000;
    expect(shownUntil(windowArgs({ range: '6h' }, 30_000), now)).toBe(now);
    expect(shownUntil(windowArgs({ from: 1_700_000_000_000, to: 1_700_003_600_000 }, 0), now)).toBe(
      1_700_003_600_000,
    );
    // A window ending later than now (picked to run past it) is still counting.
    expect(shownUntil(windowArgs({ from: 1_700_000_000_000, to: 1_700_020_000_000 }, 0), now)).toBe(now);
  });
});
