import { describe, expect, it } from '@effect/vitest';
import { IDLE_AFTER_MS, makePresence } from './presence.ts';

describe('presence', () => {
  it('a page nobody touched for ten minutes is away until the next input', () => {
    let now = 0;
    let visible = true;
    const presence = makePresence({ now: () => now, visible: () => visible });
    const seen: Array<boolean> = [];
    presence.signal.subscribe((present) => seen.push(present));
    expect(presence.signal.get()).toBe(true);
    now += IDLE_AFTER_MS - 1000;
    presence.input();
    // Input keeps it present.
    now += IDLE_AFTER_MS - 1000;
    presence.check();
    expect(presence.signal.get()).toBe(true);
    now += 2000;
    presence.check();
    expect(presence.signal.get()).toBe(false);
    presence.input();
    expect(presence.signal.get()).toBe(true);
    // Only the changes were told: away, then back.
    expect(seen).toEqual([false, true]);
    // A hidden tab is away, and coming back to it counts as input.
    visible = false;
    presence.visibility();
    expect(presence.signal.get()).toBe(false);
    now += IDLE_AFTER_MS * 2;
    visible = true;
    presence.visibility();
    expect(presence.signal.get()).toBe(true);
  });
});
