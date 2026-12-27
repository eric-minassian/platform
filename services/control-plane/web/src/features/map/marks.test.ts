import { describe, expect, it } from 'vitest';
import { groupMarks, labelMarks, roundTimes } from './marks.ts';

const mark = (key: string, t: number, lasts?: true) => ({ key, t, ...(lasts ? { lasts } : {}) });
const keys = (groups: ReturnType<typeof groupMarks>) => groups.map((group) => group.marks.map((m) => m.key));

describe('the map’s timeline', () => {
  it('marks closer than a pointer can tell apart share a target', () => {
    const marks = [mark('c', 300), mark('a', 100), mark('b', 110)];
    expect(keys(groupMarks(marks, (t) => t, 1000, 8))).toEqual([['a', 'b'], ['c']]);
    expect(keys(groupMarks(marks, (t) => t, 1000, 4))).toEqual([['a'], ['b'], ['c']]);
  });

  it('a rule that fires to the end takes in what began after it', () => {
    const marks = [mark('firing', 100, true), mark('later', 700)];
    expect(keys(groupMarks(marks, (t) => t, 1000, 8))).toEqual([['firing', 'later']]);
  });

  it('a name goes right of its mark, else left, else nowhere; the last one has the first pick', () => {
    const at = (key: string, x: number) => ({ key, x, width: 60 });
    expect(labelMarks([at('a', 100), at('b', 960)], 1000)).toEqual([
      { key: 'b', side: 'left' },
      { key: 'a', side: 'right' },
    ]);
    // Between two others with no room either side.
    expect(labelMarks([at('a', 80), at('b', 120), at('c', 160)], 1000)).toEqual([
      { key: 'c', side: 'right' },
      { key: 'a', side: 'left' },
    ]);
    // A line its name would lie over: left of its mark, unless there's no room there.
    expect(labelMarks([at('a', 500)], 1000, 520)).toEqual([{ key: 'a', side: 'left' }]);
    expect(labelMarks([at('a', 500)], 1000, 900)).toEqual([{ key: 'a', side: 'right' }]);
    expect(labelMarks([at('a', 10)], 1000, 30)).toEqual([{ key: 'a', side: 'right' }]);
  });

  it('times are round, apart, and clear of the end', () => {
    const hour = 3_600_000;
    const from = Date.UTC(2026, 10, 20, 4, 12);
    const times = roundTimes(from, from + 24 * hour, 1000, true);
    expect(times.every(({ t }) => t % (2 * hour) === 0)).toBe(true);
    expect(times.length).toBeGreaterThan(8);
    expect(((times.at(-1)!.t - from) / (24 * hour)) * 1000).toBeLessThan(950);
    expect(roundTimes(from, from, 1000, true)).toEqual([]);
    // A week is told by its days, each once.
    const days = roundTimes(from, from + 7 * 24 * hour, 1400, true).map(({ text }) => text);
    expect(days).toEqual(['Nov 21', 'Nov 22', 'Nov 23', 'Nov 24', 'Nov 25', 'Nov 26']);
    // A window of the past ends with its date, which takes more room.
    const past = [Date.UTC(2026, 11, 22, 3), Date.UTC(2026, 11, 22, 6)] as const;
    const last = (end: string) => roundTimes(...past, 1000, true, end).at(-1)!.text;
    expect([last('06:00'), last('Dec 22, 06:00')]).toEqual(['05:45', '05:30']);
  });
});
