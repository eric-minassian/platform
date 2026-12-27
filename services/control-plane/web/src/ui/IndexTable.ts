/**
 * An index page's table: one row for each thing the page lists, the whole row
 * a link to that thing's own page. The one frame every index uses, with its
 * states built in:
 *
 * - while it's read, as many rows as this browser last saw there (`held`),
 *   each at the height it had (`ui/held.ts`);
 * - a failed read, one row where the first would be, with Retry;
 * - nothing to list, `empty` in the frame, once, without the header;
 * - `more`, a "Show more" at its end whose press moves focus on to the first
 *   row it brought (`ShowMore`).
 *
 * On a phone the same rows are cards: the name and the `card: 'end'` cell on
 * the first line, what's beside the name and its `sub` under it, then `lines`,
 * which only a phone shows: the columns worth keeping, as their cells draw them; a `card: 'line'`
 * cell has a line of its own at the end.
 *
 * Every column says how wide it is and the name takes the rest, so the columns stand where they will
 * before any row is read, whatever the rows say. Where the frame can't hold them all they give way
 * whole, in the order they say (`yields`), at the width where what's left stops fitting: a cell cuts
 * its own text, and the frame never cuts a cell.
 *
 *   IndexTable(h, {
 *     label: 'Collections',
 *     noun: 'the collections',
 *     held: `${app}/${stage}`,
 *     rows: collections,
 *     failure: failureOf(result),
 *     id: (c) => c.name,
 *     name: {
 *       label: 'Collection', mono: true,
 *       href: (c) => collectionHref(app, here, c.name),
 *       text: (c) => c.name,
 *       sub: (c) => c.schema,
 *     },
 *     columns: [
 *       { key: 'documents', label: 'Documents', width: 106, end: true, sort: 'number', cell: (c) => fmtNum(c.documents) },
 *       { key: 'indexes', label: 'Indexes', width: 144, yields: 1, cell: indexesOf },
 *     ],
 *     lines: (c) => [`${fmtNum(c.documents)} documents`],
 *     sort: { by: sortOf(route.search.sort), on: (sort) => Message.Sorted({ sort }) },
 *     empty: EmptyState(h, …),
 *     foot: ['3 collections'],
 *   })
 */
import { Schema } from 'effect';
import { Command, type View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type { ApiFailure } from '#domain/errors';
import { ErrorState } from './ErrorState.ts';
import { focusFromBar } from './focus.ts';
import { heldHeight, heldHeights, HoldsHeights } from './held.ts';
import { Icon, type IconName } from './Icon.ts';
import { Skeleton, SkeletonText, StageName } from './parts.ts';
import { LinkRow, RowName } from './rows.ts';
import { nextSort, type Sort, SortHeader } from './table.ts';

export interface IndexColumn<M, A, R = never> {
  readonly key: string;
  readonly label: string;
  readonly cell: (row: A) => View.Input<M, R>;
  /** Figures: at the column's right. */
  readonly end?: boolean | undefined;
  /** The header sorts by it: numbers start with the largest, text at A. */
  readonly sort?: 'text' | 'number' | undefined;
  /**
   * px, its padding included. `[least, most]` grows from the one to the other once the names have their
   * `room`.
   */
  readonly width: number | readonly [least: number, most: number];
  /** Where the frame can't hold every column, which goes first, from 1; one that doesn't say always shows. */
  readonly yields?: number | undefined;
  /** px: what the names have before this one shows, where it's more than their `least`. */
  readonly after?: number | undefined;
  /**
   * On a phone's card: `end`, at the end of the name's line; `line`, on a line of its own under it,
   * led by the column's label (a control to work there). The other columns go: `lines` says what
   * matters of them.
   */
  readonly card?: 'end' | 'line' | undefined;
  /** The label is a stage's name: its dot goes before it. */
  readonly stage?: boolean | undefined;
  /** What the column is, on its header's hover. */
  readonly title?: string | undefined;
}

export interface IndexName<M, A, R = never> {
  readonly label: string;
  readonly href: (row: A) => string;
  readonly text: (row: A) => string;
  /** The link leaves the console: it opens in a new tab. */
  readonly external?: boolean | undefined;
  /** The name is an identifier. */
  readonly mono?: boolean | undefined;
  readonly sort?: 'text' | undefined;
  readonly icon?: ((row: A) => IconName) | undefined;
  /** A column has the icon: it's before the name on a phone's card alone. */
  readonly iconOnCard?: boolean | undefined;
  /** The icon's tone, where it says how the thing fares. */
  readonly tone?: ((row: A) => 'ok' | 'warn' | 'bad' | undefined) | undefined;
  /** Beside the name: a status, a badge. */
  readonly beside?: ((row: A) => View.Input<M, R>) | undefined;
  /** The muted line under the name. */
  readonly sub?: ((row: A) => View.Input<M, R>) | undefined;
  /** Sentences rather than names: each takes up to three lines, and the one under it two, before it’s cut. */
  readonly wraps?: boolean | undefined;
  /** px: the least the names have before a column gives way to them, `NAME_LEAST` unless said. */
  readonly least?: number | undefined;
  /** px: the most they have before a column that can grow does, `NAME_ROOM` unless said. */
  readonly room?: number | undefined;
}

export interface IndexTableOptions<M, A, R = never> {
  /** The table's name for a screen reader: "Collections". */
  readonly label: string;
  /** What a failed read couldn't load: "the collections". */
  readonly noun: string;
  /** Whose rows: `app/stage`, for the skeleton's size. */
  readonly held: string;
  /** Undefined until the first answer. */
  readonly rows: ReadonlyArray<A> | undefined;
  readonly failure?: ApiFailure | undefined;
  /**
   * Some of what the rows say is read after them: until it's all here each row is as tall as it last was with
   * it.
   */
  readonly filling?: boolean | undefined;
  /** A newer answer is on its way for other filters: what's shown fades until it lands. */
  readonly waiting?: boolean | undefined;
  readonly id: (row: A) => string;
  readonly name: IndexName<M, A, R>;
  readonly columns: ReadonlyArray<IndexColumn<M, A, R>>;
  /** A phone's muted facts under the name, side by side where they fit. */
  readonly lines?: ((row: A) => ReadonlyArray<View.Input<M, R>>) | undefined;
  /** How many lines those facts usually take on a phone, for a first visit's rows: one, unless it says. */
  readonly usualLines?: number | undefined;
  /** A row that's over and done with (a resolved issue): its name in the text's weight. */
  readonly done?: ((row: A) => boolean) | undefined;
  readonly sort?: { readonly by: Sort | null; readonly on: (sort: Sort | null) => M } | undefined;
  /** In the frame, when there's nothing to list: an `EmptyState` that says why or what to do. */
  readonly empty: View.Input<M, R>;
  /** The frame's last line: what the rows add up to. */
  readonly foot?: ReadonlyArray<View.Input<M, R>> | undefined;
}

/** px. A column gives way before the names have less. */
const NAME_LEAST = 160;
const NAME_ROOM = 180;

/** px. The widths a column can give way at: `index.css` has a class for each. */
export const YIELDS = { from: 300, to: 1200, step: 10 };

interface Shape {
  readonly name: Pick<IndexName<never, never>, 'least' | 'room'>;
  readonly columns: ReadonlyArray<Pick<IndexColumn<never, never>, 'width' | 'yields' | 'after'>>;
}
const leastOf = ({ width }: Pick<IndexColumn<never, never>, 'width'>): number =>
  typeof width === 'number' ? width : width[0];
const sumOf = (columns: Shape['columns']): number =>
  columns.reduce((sum, column) => sum + leastOf(column), 0);

/**
 * px: the narrowest frame that holds the names, a column that yields, and every column that goes after
 * it; without one, the names and the columns that never do.
 */
const roomFor = (
  { name, columns }: Shape,
  { yields = Number.POSITIVE_INFINITY, after = 0 }: Pick<IndexColumn<never, never>, 'yields' | 'after'> = {},
): number =>
  Math.max(name.least ?? NAME_LEAST, after) +
  sumOf(columns.filter((each) => (each.yields ?? Number.POSITIVE_INFINITY) >= yields));

const stepUp = (width: number): number => Math.ceil(width / YIELDS.step) * YIELDS.step;

/** What takes a column out of the header and of every row where the frame can't hold it. */
const goneAt = (shape: Shape, column: Shape['columns'][number]): string | undefined =>
  column.yields === undefined ? undefined : `md:@max-[${stepUp(roomFor(shape, column))}px]/index:hidden`;

/**
 * A column's width: its own, or as much as the frame has over what the names and the other columns
 * take. A column that has given way takes nothing: under the width it goes at, its clamp is all of
 * its own width, given back, and none of it above.
 */
const widthIn = (shape: Shape, column: Shape['columns'][number]): string => {
  if (typeof column.width === 'number') return `${column.width}px`;
  const [least, most] = column.width;
  const { name } = shape;
  const others = shape.columns.filter((each) => each !== column);
  const taken = sumOf(others) + Math.max(name.room ?? NAME_ROOM, name.least ?? NAME_LEAST);
  const given = others.flatMap((each) =>
    each.yields === undefined
      ? []
      : [`clamp(0px, (${stepUp(roomFor(shape, each))}px - 100cqi) * 9999, ${leastOf(each)}px)`],
  );
  return `clamp(${least}px, ${[`100cqi - ${taken}px`, ...given].join(' + ')}, ${most}px)`;
};

/** A sort's order for `on`: what a press on this header does. */
const pressed = (by: Sort | null, key: string, kind: 'text' | 'number') =>
  nextSort(by, key, kind === 'number');

const headers = <M, A, R>(h: Html.H<M>, options: IndexTableOptions<M, A, R>) => {
  const { name, columns, sort } = options;
  const header = (column: Pick<IndexColumn<M, A, R>, 'key' | 'label' | 'end' | 'sort' | 'stage'>) =>
    sort === undefined || column.sort === undefined
      ? h.th
          .key(column.key)
          .attrs({ scope: 'col', 'data-numeric': column.end ? '' : undefined })
          .children(column.stage ? StageName(h, column.label) : column.label)
      : SortHeader(h, {
          label: column.label,
          key: column.key,
          sort: sort.by,
          onSort: sort.on(pressed(sort.by, column.key, column.sort)),
          numeric: column.end,
        });
  return h.thead.children(
    h.tr.children(
      header({ key: 'name', label: name.label, sort: name.sort }),
      ...columns.map((column) =>
        header(column)
          .class(goneAt(options, column))
          .attr('title', column.title)
          .style({ width: widthIn(options, column) }),
      ),
    ),
  );
};

/** Focus to a row's link, once what had it (a bar of changes to it) has gone. */
export const FocusRow = Command.make('FocusRow', { args: { id: Schema.String } }, ({ id }) =>
  focusFromBar(() =>
    [...document.querySelectorAll<HTMLElement>('[data-item]')].find((row) => row.dataset['item'] === id),
  ),
);

const line = <M, A, R>(
  h: Html.H<M>,
  options: IndexTableOptions<M, A, R>,
  row: A,
  room: number | undefined,
) => {
  const { name, columns, lines } = options;
  const id = options.id(row);
  const icon = name.icon?.(row);
  const sub = name.sub?.(row);
  const beside = name.beside?.(row);
  return LinkRow(h)
    .key(id)
    .attrs({
      'data-item': id,
      'data-done': options.done?.(row) ? '' : undefined,
      'data-room': room === undefined ? undefined : '',
    })
    .style({ '--room': room === undefined ? undefined : `${room}px` })
    .children(
      h.td.class('index-name').children(
        h.div
          .class('index-name-box')
          .attr('data-wraps', name.wraps ? '' : undefined)
          .children(
            icon === undefined
              ? null
              : h.span
                  .class('index-icon')
                  .attrs({
                    'data-tone': name.tone?.(row),
                    'data-card-only': name.iconOnCard ? '' : undefined,
                  })
                  .children(Icon(h, icon)),
            h.div.class('index-name-text').children(
              h.div.class('index-name-line').children(
                RowName(h, name.href(row))
                  .attrs({
                    'data-mono': name.mono ? '' : undefined,
                    target: name.external ? '_blank' : undefined,
                    rel: name.external ? 'noreferrer' : undefined,
                  })
                  .children(name.text(row)),
                beside ?? null,
              ),
              sub === undefined || sub === null ? null : h.div.class('index-sub').children(sub),
              lines === undefined
                ? null
                : h.div
                    .class('index-lines')
                    .children(lines(row).map((words, i) => h.div.key(String(i)).children(words))),
            ),
          ),
      ),
      columns.map((column) =>
        h.td
          .key(column.key)
          .class(goneAt(options, column))
          .attrs({
            'data-numeric': column.end ? '' : undefined,
            'data-card': column.card,
            'data-label': column.card === 'line' ? column.label : undefined,
          })
          .children(column.cell(row)),
      ),
    );
};

/** What the frame's heights are kept of. */
const ROWS = 'tbody > tr';

/** A row at the height it lands at: its name, the line under it, and a bar for each column. */
const shimmer = <M, A, R>(
  h: Html.H<M>,
  options: IndexTableOptions<M, A, R>,
  at: number,
  height: number | undefined,
) =>
  h.tr
    .key(String(at))
    .style({ height: height === undefined ? undefined : `${height}px` })
    .children(
      h.td.class('index-name').children(
        h.div.class('index-name-box').children(
          options.name.icon === undefined
            ? null
            : h.span
                .class('index-icon')
                .attr('data-card-only', options.name.iconOnCard ? '' : undefined)
                .children(Skeleton(h, 'size-4')),
          h.div.class('index-name-text').children(
            h.div.class('index-shim-name').children(Skeleton(h, at % 3 === 1 ? 'h-2.5 w-20' : 'h-2.5 w-28')),
            options.name.sub === undefined
              ? null
              : h.div
                  .key('sub')
                  .class('index-shim-sub')
                  .children(Skeleton(h, at % 2 === 0 ? 'h-2 w-40' : 'h-2 w-32')),
            options.lines === undefined
              ? null
              : h.div
                  .key('lines')
                  .class('index-lines')
                  .children(
                    Array.from({ length: options.usualLines ?? 1 }, (_, i) =>
                      h.div
                        .key(String(i))
                        .class('w-full')
                        .children(
                          SkeletonText(h, i % 2 === 0 ? '1.2K a day · 3 fields' : 'by source and date'),
                        ),
                    ),
                  ),
          ),
        ),
      ),
      options.columns.map((column) =>
        h.td
          .key(column.key)
          .class(goneAt(options, column))
          .attrs({
            'data-numeric': column.end ? '' : undefined,
            'data-card': column.card,
            'data-label': column.card === 'line' ? column.label : undefined,
          })
          .children(Skeleton(h, column.end ? 'ml-auto h-2.5 w-10' : 'h-2.5 w-16')),
      ),
    );

export const IndexTable = <M, A, R = never>(h: Html.H<M>, options: IndexTableOptions<M, A, R>) => {
  const { rows, failure, label } = options;
  const key = `${label}:${options.held}`;
  const frame = h.section.class('index').attrs({
    'aria-label': label,
    'aria-busy': rows === undefined && failure === undefined ? 'true' : undefined,
    'data-dimmed': options.waiting ? '' : undefined,
  });
  if (rows !== undefined && rows.length === 0)
    return frame
      .attr('data-empty', '')
      .children(options.empty)
      .onMount(HoldsHeights({ key, parts: ROWS }));
  // A first visit holds four rows, at a row's own height.
  const kept = heldHeights(key);
  const held = kept ?? Array.from({ length: 4 }, () => undefined);
  const footHeld = held.length > 0 ? heldHeight(`${key}:foot`) : undefined;
  const table = h.table
    .class('tbl index-table')
    .attr('aria-label', label)
    .style({ '--least': `${roomFor(options)}px` })
    .children(
      headers(h, options),
      h.tbody.children(
        rows !== undefined
          ? rows.map((row, at) => line(h, options, row, options.filling ? kept?.[at] : undefined))
          : failure !== undefined
            ? h.tr.key('failed').children(
                h.td
                  .attr('colspan', String(options.columns.length + 1))
                  .class('index-failed')
                  .children(
                    ErrorState(h, {
                      key: 'failed',
                      props: { title: `Couldn’t load ${options.noun}`, failure, inline: true },
                    }),
                  ),
              )
            : (held.length === 0 ? [undefined] : held).map((height, at) => shimmer(h, options, at, height)),
      ),
    );
  const framed = frame.children(
    table,
    rows === undefined
      ? failure === undefined && footHeld !== undefined
        ? h.footer.class('index-foot').style({ height: footHeld }).children(Skeleton(h, 'h-2.5 w-40'))
        : null
      : options.foot === undefined
        ? null
        : h.footer
            .class('index-foot')
            .children(options.foot.map((words, i) => h.span.key(String(i)).children(words)))
            .onMount(HoldsHeights({ key: `${key}:foot` })),
  );
  return rows === undefined
    ? framed
    : framed.onMount(HoldsHeights({ key, parts: ROWS, reading: options.filling === true }));
};

/** The row over an index's table: its filter, and what its things are declared in. */
export const IndexTools = <M, C extends View.Input<M, unknown>, E extends View.Input<M, unknown> = undefined>(
  h: Html.H<M>,
  options: { readonly children: C; readonly end?: E | undefined },
) =>
  h.div
    .class('index-tools')
    .children(
      options.children,
      options.end === undefined ? null : h.div.class('index-tools-end').children(options.end),
    );

/** The count at the tools' end while it's read, in the line it'll take. */
export const CountLoading = <M>(h: Html.H<M>) =>
  h.span.class('t-secondary').children(SkeletonText(h, '100 changes'));

/** A cell of two lines: what it is, and a muted line under it. */
export const TwoLines = <M>(h: Html.H<M>, first: View.Input<M>, second: View.Input<M>) => [
  h.div.key('first').children(first),
  h.div.key('second').class('index-sub').children(second),
];
