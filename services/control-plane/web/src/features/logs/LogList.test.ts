import { describe, expect, it } from '@effect/vitest';
import type { KeyedLine } from '../../queries/logs.ts';
import { dayAt, entriesOf, heldOffset, scrollToLine } from './LogList.ts';

const line = (key: string, ts: string): KeyedLine => ({
  key,
  line: { ts, stream: 'web', message: key },
});
// Today is Dec 3: its lines have no day.
const dayOf = (ts: string) => (ts.startsWith('2026-12-03') ? undefined : ts.slice(5, 10));
const rows = (entries: ReturnType<typeof entriesOf>) =>
  entries.map((e) => (e._tag === 'Day' ? `[${e.label}]` : e.keyed.key));

describe("the log list's rows", () => {
  it("today's lines alone have no day's row, and nothing held over them", () => {
    const entries = entriesOf([line('a', '2026-12-03T10:00:00Z'), line('b', '2026-12-03T09:00:00Z')], dayOf);
    expect(rows(entries)).toEqual(['a', 'b']);
    expect(dayAt(entries, 1)).toBeUndefined();
  });

  it("lines of more than one day have a row over each day, today's too", () => {
    const entries = entriesOf(
      [
        line('a', '2026-12-03T00:01:00Z'),
        line('b', '2026-12-03T00:00:00Z'),
        line('c', '2026-12-02T23:59:00Z'),
        line('d', '2026-12-02T23:58:00Z'),
      ],
      dayOf,
    );
    expect(rows(entries)).toEqual(['[Today]', 'a', 'b', '[12-02]', 'c', 'd']);
    // The day held at the top is that of the row in view there.
    expect([0, 1, 2, 3, 4, 5].map((first) => dayAt(entries, first))).toEqual([
      'Today',
      'Today',
      'Today',
      '12-02',
      '12-02',
      '12-02',
    ]);
  });

  it("a past day's lines alone have its row over them", () => {
    expect(rows(entriesOf([line('a', '2026-12-02T10:00:00Z')], dayOf))).toEqual(['[12-02]', 'a']);
  });
});

describe('bringing a line into view', () => {
  const entries = entriesOf(
    [line('a', '2026-12-03T00:01:00Z'), line('b', '2026-12-03T00:00:00Z'), line('c', '2026-12-02T23:59:00Z')],
    dayOf,
  );

  it('below the top, the nearest edge', () => {
    expect(scrollToLine(entries, 'c', 0, 1)).toEqual({
      target: { _tag: 'Key', key: 'c' },
      align: 'nearest',
      id: 1,
    });
  });

  it('at the top or above it, the row before it to the top, so the held day never covers it', () => {
    expect(scrollToLine(entries, 'b', 1, 1)).toEqual({
      target: { _tag: 'Key', key: 'a' },
      align: 'start',
      id: 1,
    });
    // Under its day's row, that row goes to the top.
    expect(scrollToLine(entries, 'c', 4, 2).target).toEqual({ _tag: 'Key', key: 'day:c' });
  });

  it('with no day held, the nearest edge', () => {
    const today = entriesOf([line('a', '2026-12-03T10:00:00Z'), line('b', '2026-12-03T09:00:00Z')], dayOf);
    expect(scrollToLine(today, 'b', 1, 1).align).toBe('nearest');
  });
});

describe('the held day as the next comes up', () => {
  it("is pushed up and out by another day's row arriving under it, never overlapped", () => {
    // Nothing near the top: it stays.
    expect(heldOffset('Today', [{ top: 300, label: 'Dec 2' }])).toBe(0);
    // Dec 2's row 10px down: Today rises 16px, its bottom on the row's top.
    expect(heldOffset('Today', [{ top: 10, label: 'Dec 2' }])).toBe(-16);
    // Past the top before the list names the new day: out, the row itself in view.
    expect(heldOffset('Today', [{ top: -4, label: 'Dec 2' }])).toBe(-26);
    // Once it names Dec 2, it covers that row at the top.
    expect(heldOffset('Dec 2', [{ top: -4, label: 'Dec 2' }])).toBe(0);
  });

  it('is out while it names a day whose row is still below the top (scrolling back up)', () => {
    expect(heldOffset('Dec 2', [{ top: 12, label: 'Dec 2' }])).toBe(-26);
    expect(heldOffset('Today', [{ top: 12, label: 'Dec 2' }])).toBe(-14);
  });
});
