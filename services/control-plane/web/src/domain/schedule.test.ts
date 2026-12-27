import { describe, expect, it } from 'vitest';
import { aheadText, runsAhead, runsBetween, scheduleWords } from './schedule.ts';

describe('a schedule in words', () => {
  it.each([
    ['0 7 * * *', undefined, 'Every day at 07:00 UTC'],
    ['30 18 * * *', 'America/New_York', 'Every day at 18:30 America/New_York'],
    ['0 8 * * 1', undefined, 'Mondays at 08:00 UTC'],
    ['0 8 * * sun', undefined, 'Sundays at 08:00 UTC'],
    ['0 9 * * 1-5', undefined, 'Weekdays at 09:00 UTC'],
    ['0 0 1 * *', undefined, 'Day 1 of each month at 00:00 UTC'],
    ['* * * * *', undefined, 'Every minute'],
    ['*/5 * * * *', undefined, 'Every 5 minutes'],
    ['0 * * * *', undefined, 'Every hour'],
    ['15 */6 * * *', undefined, 'Every 6 hours at :15'],
    ['rate(1 hour)', undefined, 'Every hour'],
    ['rate(10 minutes)', undefined, 'Every 10 minutes'],
    // What has more to it is as it's written.
    ['0 8,20 * * *', undefined, '0 8,20 * * * UTC'],
    ['0 8 * 1-3 *', undefined, '0 8 * 1-3 * UTC'],
  ])('%s', (schedule, timezone, words) => {
    expect(scheduleWords(schedule, timezone)).toBe(words);
  });
});

describe('the runs ahead', () => {
  const now = Date.parse('2026-12-04T16:00:00Z');
  const iso = (at: number) => new Date(at).toISOString();

  it('are the schedule’s, in its time zone', () => {
    expect(runsAhead('0 7 * * *', undefined, now, 2).map(iso)).toEqual([
      '2026-12-05T07:00:00.000Z',
      '2026-12-06T07:00:00.000Z',
    ]);
    expect(runsAhead('0 7 * * *', 'America/New_York', now, 1).map(iso)).toEqual(['2026-12-05T12:00:00.000Z']);
    expect(runsAhead('rate(1 hour)', undefined, now, 3)).toEqual([]);
  });

  it('between two moments, up to a number', () => {
    const day = 86_400_000;
    expect(runsBetween('0 7 * * *', undefined, now - 2 * day, now + day, 50).map(iso)).toEqual([
      '2026-12-03T07:00:00.000Z',
      '2026-12-04T07:00:00.000Z',
      '2026-12-05T07:00:00.000Z',
    ]);
    expect(runsBetween('* * * * *', undefined, now - day, now, 10)).toHaveLength(10);
  });

  it('say how far off they are', () => {
    expect(aheadText(now + 20_000, now)).toBe('in 1m');
    expect(aheadText(now + 15 * 3_600_000, now)).toBe('in 15h');
    expect(aheadText(now + 71 * 3_600_000, now)).toBe('in 3d');
  });
});
