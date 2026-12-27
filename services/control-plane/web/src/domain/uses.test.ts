import { describe, expect, it } from '@effect/vitest';
import { callBuckets } from './uses.ts';

const at = (time: string) => `2026-12-10T${time}:00.000Z`;
const calls = (time: string, n: number) => ({ time: at(time), n });
const n = (row: { readonly n: number }) => row.n;

describe('a part’s calls over time', () => {
  it('have every bucket, those without a call too', () => {
    const { res, timestamps, values } = callBuckets({ from: at('10:00'), to: at('13:20'), res: '1h' });
    expect([res, timestamps.map((t) => new Date(t).toISOString())]).toEqual([
      '1h',
      ['10:00', '11:00', '12:00', '13:00'].map(at),
    ]);
    expect(values([calls('11:00', 4), calls('13:00', 2)], n)).toEqual([0, 4, 0, 2]);
    expect(values([], n)).toEqual([0, 0, 0, 0]);
  });

  it('add up to the chart’s own steps, and never to finer ones than were read', () => {
    const minutes = { from: at('10:02'), to: at('10:13'), res: '1m' } as const;
    const fives = callBuckets(minutes, '5m');
    expect([fives.res, fives.timestamps.length]).toEqual(['5m', 3]);
    expect(fives.values([calls('10:02', 1), calls('10:04', 2), calls('10:11', 5)], n)).toEqual([3, 0, 5]);
    expect(callBuckets({ from: at('10:00'), to: at('12:00'), res: '1h' }, '5m').res).toBe('1h');
  });
});
