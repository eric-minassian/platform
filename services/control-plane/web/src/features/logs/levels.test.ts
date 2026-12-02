import { expect, it as test } from '@effect/vitest';
import { LEVELS, levelRank } from './levels.ts';

test('levels sort most severe first, and a value that is not a level after them all', () => {
  const values = ['info', 'custom', 'system', 'error', 'debug', 'warn'];
  expect(values.toSorted((a, b) => levelRank(a) - levelRank(b))).toEqual([
    'error',
    'warn',
    'info',
    'debug',
    'system',
    'custom',
  ]);
  expect(levelRank('custom')).toBe(LEVELS.length);
});
