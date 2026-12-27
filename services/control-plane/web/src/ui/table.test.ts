import { describe, expect, it } from '@effect/vitest';
import { nextSort, sortedBy, sortOf, sortParam } from './table.ts';

describe('a table’s sort', () => {
  it('is kept in the address as the column, with a dash for the largest first', () => {
    for (const sort of [null, { key: 'name', desc: false }, { key: 'cost', desc: true }])
      expect(sortOf(sortParam(sort))).toEqual(sort);
    expect(sortParam({ key: 'cost', desc: true })).toBe('-cost');
    expect(sortOf('')).toBeNull();
    expect(sortOf('-')).toBeNull();
  });

  it("starts figures with the largest and text at A, then reverses, then is the table's own order", () => {
    const largest = nextSort(null, 'cost', true);
    expect(largest).toEqual({ key: 'cost', desc: true });
    const smallest = nextSort(largest, 'cost', true);
    expect(smallest).toEqual({ key: 'cost', desc: false });
    expect(nextSort(smallest, 'cost', true)).toBeNull();
    expect(nextSort(smallest, 'name')).toEqual({ key: 'name', desc: false });
  });

  it('orders numbers in text by value, and keeps what has no value last either way', () => {
    const rows = [{ name: 'app-11' }, { name: null }, { name: 'app-2' }];
    const names = (desc: boolean) =>
      sortedBy(rows, { key: 'name', desc }, (row) => row.name).map((row) => row.name);
    expect(names(false)).toEqual(['app-2', 'app-11', null]);
    expect(names(true)).toEqual(['app-11', 'app-2', null]);
    // A column the table doesn't have leaves its order.
    expect(sortedBy(rows, { key: 'gone', desc: true }, () => null)).toEqual(rows);
  });
});
