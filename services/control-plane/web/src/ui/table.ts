/**
 * Sortable tables: a column's header is a button that sorts by it. Numbers
 * start with the largest and text at A; a second press reverses, a third goes
 * back to the table's own order. `aria-sort` says which. The owner keeps the
 * sort in its Model and orders its rows with `sortedBy`.
 */
import { Schema } from 'effect';
import type { Html } from 'effect/ui/html';
import { Icon } from './Icon.ts';

export const Sort = Schema.Struct({ key: Schema.String, desc: Schema.Boolean });
export type Sort = typeof Sort.Type;

/** The order after a press on `key`'s header. */
export const nextSort = (sort: Sort | null, key: string, numeric = false): Sort | null =>
  sort?.key !== key ? { key, desc: numeric } : sort.desc === numeric ? { key, desc: !numeric } : null;

/** Rows in `sort`'s order by the column's value (numbers within text by value: app-2 before app-11); missing values last. */
export const sortedBy = <A>(
  rows: ReadonlyArray<A>,
  sort: Sort | null,
  value: (row: A, key: string) => string | number | null,
): ReadonlyArray<A> => {
  if (sort === null) return rows;
  return rows.toSorted((a, b) => {
    const x = value(a, sort.key);
    const y = value(b, sort.key);
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    const order =
      typeof x === 'number' && typeof y === 'number'
        ? x - y
        : String(x).localeCompare(String(y), undefined, { numeric: true });
    return sort.desc ? -order : order;
  });
};

export const SortHeader = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly key: string;
    readonly sort: Sort | null;
    readonly onSort: M;
    readonly numeric?: boolean | undefined;
  },
) => {
  const sorted = options.sort?.key === options.key;
  const desc = sorted && (options.sort?.desc ?? false);
  return h.th
    .key(options.key)
    .attrs({
      scope: 'col',
      'aria-sort': sorted ? (desc ? 'descending' : 'ascending') : undefined,
      'data-numeric': options.numeric ? '' : undefined,
    })
    .children(
      h.button
        .class('tbl-sort')
        .attrs({ type: 'button', 'data-sorted': sorted ? '' : undefined })
        .on('click', options.onSort)
        .children(options.label, Icon(h, desc ? 'arrow-down' : 'arrow-up', 's')),
    );
};
