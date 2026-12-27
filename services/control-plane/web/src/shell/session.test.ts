import { describe, expect, it } from '@effect/vitest';
import { beginSession, endSession, isTheirs, type Tab } from './session.ts';

/** A tab whose history is at `entry`. */
const tabAt = (entry: number | undefined) => {
  const kept = new Map<string, string>();
  const tab: Tab & { at: number | undefined } = {
    at: entry,
    storage: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    },
    entry: () => tab.at,
  };
  return tab;
};

describe('what a tab’s history kept', () => {
  it('is drawn again on Back for who read it, from where they signed in', () => {
    const tab = tabAt(3);
    beginSession('demo', tab);
    tab.at = 5;
    // Read again on every page: it's the same session.
    beginSession('demo', tab);
    expect(isTheirs(tab)).toBe(true);
    tab.at = 3;
    expect(isTheirs(tab)).toBe(true);
    tab.at = 2;
    expect(isTheirs(tab)).toBe(false);
  });

  it('isn’t once they’ve signed out, nor for who signs in next', () => {
    const tab = tabAt(3);
    beginSession('demo', tab);
    tab.at = 4;
    endSession(tab);
    expect(isTheirs(tab)).toBe(false);
    beginSession('jo-marsh', tab);
    expect(isTheirs(tab)).toBe(true);
    tab.at = 3;
    expect(isTheirs(tab)).toBe(false);
  });

  it('is theirs for as long as they’re signed in, where the browser doesn’t number its entries', () => {
    const tab = tabAt(undefined);
    expect(isTheirs(tab)).toBe(false);
    beginSession('demo', tab);
    expect(isTheirs(tab)).toBe(true);
  });

  it('isn’t kept in a tab without storage', () => {
    const tab: Tab = { storage: undefined, entry: () => 1 };
    beginSession('demo', tab);
    expect(isTheirs(tab)).toBe(false);
    endSession(tab);
  });
});
