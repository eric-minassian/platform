import { expect, test } from 'vitest';
import { fmtVital, ratingOf } from './analytics.ts';

test('a vital just past a bound keeps the digits that show it, so it reads as rated', () => {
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
