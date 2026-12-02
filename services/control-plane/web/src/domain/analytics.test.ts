import { describe, expect, it } from '@effect/vitest';
import { fmtVital, ratingOf, stepKey, stepOf, toggleFilter } from './analytics.ts';

describe('analytics', () => {
  it('a vital just past a bound keeps the digits that show it, so it reads as rated', () => {
    expect(fmtVital('lcp', 2410)).toBe('2.41s');
    // "Needs improvement" beside "good up to 2.5s" never reads 2.50s.
    expect(ratingOf('lcp', 2503)).toBe('needs-improvement');
    expect(fmtVital('lcp', 2503)).toBe('2.503s');
    expect(fmtVital('lcp', 2500)).toBe('2.50s');
    expect(fmtVital('lcp', 4001.5)).toBe('4.002s');
    expect(fmtVital('inp', 200.4)).toBe('200.4ms');
    expect(fmtVital('inp', 180)).toBe('180ms');
    expect(fmtVital('cls', 0.1004)).toBe('0.1004');
    expect(fmtVital('cls', 0.08)).toBe('0.08');
    expect(fmtVital('cls', 0.004)).toBe('< 0.01');
    expect(fmtVital('lcp', null)).toBe('—');
  });

  it('a filter is one value per dimension: another replaces it, the same one takes it off', () => {
    const de = { dim: 'country' as const, value: 'DE' };
    const us = { dim: 'country' as const, value: 'US' };
    const mobile = { dim: 'device' as const, value: 'mobile' };
    expect(toggleFilter([], de)).toEqual([de]);
    expect(toggleFilter([de, mobile], us)).toEqual([mobile, us]);
    expect(toggleFilter([de, mobile], de)).toEqual([mobile]);
  });

  it('a step round-trips through its select value', () => {
    for (const step of [
      { kind: 'event' as const, name: 'list.shared' },
      { kind: 'page' as const, route: '/board' },
    ])
      expect(stepOf(stepKey(step))).toEqual(step);
    expect(stepOf('event:')).toBeUndefined();
    expect(stepOf('page:board')).toBeUndefined();
  });
});
