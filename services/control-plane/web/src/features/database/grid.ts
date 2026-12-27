/**
 * The documents as a grid to work in: the key's columns stay at the left, a click or the arrow keys
 * move the cursor, Enter or typing edits the cell under it, and what's queued shows where it is. It
 * draws and reports; `DataEditor.ts` decides.
 *
 * It's one tab stop (the ARIA grid pattern): Tab reaches the cursor's cell, and the arrow keys move
 * from there, up into the header to sort or resize a column. A row's checkbox and open button are the
 * pointer's; the keys do the same from the row's first cell.
 */
import { Effect, Queue, Schema, Stream } from 'effect';
import { Command, Component, Mount } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { type Change, isNew } from '#domain/change';
import { cellOf, type Document, type Field, isCode, statusTone, valueText } from '#domain/documents';
import { fmtCount } from '#domain/format';
import { editText, isRecord, type Shape, typeWords } from '#domain/shapes';
import { Icon } from '../../ui/Icon.ts';
import { withMod } from '../../ui/shortcut.ts';
import type { Sort } from '../../ui/table.ts';
import { type Cell, type Density, type Edit, EditorMessage, HEAD } from './editorModel.ts';
import { type Column, isAsked, KEY_COLUMN, LEAD, LEAD_WIDTH, type Row, shown } from './rows.ts';

type H = Html.H<EditorMessage>;

/** The grid's own id: what focus goes back to a cell of, from anywhere on the page. */
export const GRID_ID = 'data-grid';

const ROW_HEIGHT: Readonly<Record<Density, number>> = { compact: 32, comfortable: 40 };
/** How many rows Page Up and Page Down go: a screen's, less two that stay in view. */
export const pageOf = (height: number, density: Density): number =>
  Math.max(1, Math.floor(height / ROW_HEIGHT[density]) - 2);

/** The longest text a cell's one-line field edits; more opens in the document's panel. */
const LONGEST_EDIT = 2_000;

/**
 * Whether a value is edited where it stands; a list, an object and long or many-lined text open the document.
 */
export const editsInPlace = (field: Field, value: unknown): boolean => {
  const { kind } = field.shape;
  if (kind === 'list' || kind === 'object' || kind === 'union' || kind === 'any') return false;
  if (value === undefined || value === null) return true;
  return typeof value === 'string'
    ? value.length <= LONGEST_EDIT && !/[\n\r]/.test(value)
    : typeof value !== 'object';
};

/** What a cell's editor offers to pick from. */
export const choicesFor = (shape: Shape): ReadonlyArray<string> | undefined =>
  shape.kind === 'enum'
    ? (shape.choices ?? []).map(String)
    : shape.kind === 'boolean'
      ? ['true', 'false']
      : undefined;

/** A type and what's said of it, for a header's tip: `string, partition key`. */
export const fieldWords = (field: Field): string =>
  [
    typeWords(field.shape),
    field.role === undefined
      ? field.ttl
        ? 'TTL'
        : field.declared
          ? field.required
            ? 'required'
            : 'optional'
          : undefined
      : `${field.role} key`,
    field.sealed ? 'sealed' : undefined,
  ]
    .filter((w) => w !== undefined)
    .join(', ');

const KEYS = [
  'Arrow keys move between cells.',
  'Enter or F2 edits a cell and Escape leaves it.',
  'Space opens the document.',
  `Shift+Space selects the row, ${withMod('A')} every row.`,
  `${withMod('Z')} takes back the last edit queued.`,
].join(' ');
const READ_KEYS = 'Arrow keys move between cells. Enter or Space opens the document.';

export interface GridOptions {
  readonly collection: string;
  readonly rows: ReadonlyArray<Row>;
  readonly changes: ReadonlyMap<string, Change>;
  readonly columns: ReadonlyArray<Column>;
  readonly widths: Readonly<Record<string, number>>;
  readonly density: Density;
  readonly cursor: Cell | null;
  readonly edit: Edit | null;
  readonly left: ReadonlyArray<Cell>;
  readonly selected: ReadonlyArray<string>;
  /** The row whose document is open. */
  readonly open: string | undefined;
  readonly editable: boolean;
  /** Documents there are in all, when it's known. */
  readonly total: number | undefined;
  /** The column the read is ordered by, and which way; or the order picked here. */
  readonly sorted: Sort | null;
  /** The columns a press on their header orders by. */
  readonly sorts: (column: Column) => boolean;
  readonly dragging: string | undefined;
}

export const widthsOf = (
  columns: ReadonlyArray<Column>,
  widths: Readonly<Record<string, number>>,
): { readonly each: ReadonlyArray<number>; readonly all: number; readonly pinned: number } => {
  const each = columns.map((c) => widths[c.name] ?? c.width);
  const sum = (some: ReadonlyArray<number>) => some.reduce((all, w) => all + w, 0);
  return {
    each,
    all: LEAD_WIDTH + sum(each),
    pinned: LEAD_WIDTH + sum(each.filter((_, i) => columns[i]!.pin !== undefined)),
  };
};

/** Where each pinned column stands, as the table's own variables: a drag moves them without drawing a row. */
const pinOffsets = (columns: ReadonlyArray<Column>, each: ReadonlyArray<number>) => {
  const out: Record<string, string> = {};
  let left = LEAD_WIDTH;
  columns.forEach((column, i) => {
    if (column.pin === undefined) return;
    out[`--pin-${column.pin}`] = `${left}px`;
    left += each[i]!;
  });
  return out;
};

const pinClass = (column: Column) =>
  column.pin === undefined ? undefined : column.lastPin ? 'db-pin db-pin-last' : 'db-pin';
const pinStyle = (column: Column) => (column.pin === undefined ? {} : { left: `var(--pin-${column.pin})` });

/** The cell Tab reaches: the cursor's while its row is here, else the first row's first field. */
export const stopOf = (
  cursor: Cell | null,
  rows: ReadonlyArray<Row>,
  columns: ReadonlyArray<Column>,
): Cell | null => {
  if (
    cursor !== null &&
    (cursor.id === HEAD || rows.some((r) => r.id === cursor.id)) &&
    (cursor.field === LEAD || columns.some((c) => c.name === cursor.field))
  )
    return cursor;
  return rows[0] === undefined ? null : { id: rows[0].id, field: columns[0]?.name ?? LEAD };
};

/** The keys the grid acts on, whatever they do now: `DataEditor` answers each. */
const GRID_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  ' ',
  'Enter',
  'F2',
  'Delete',
  'Backspace',
]);
const gridKey = (
  { key, shift, ctrl, meta, alt, composing }: Html.KeyPayload,
  options: Pick<GridOptions, 'editable' | 'selected'>,
): EditorMessage | undefined => {
  const mod = ctrl || meta;
  if (alt || composing) return undefined;
  const typed = /^.$/u.test(key) && key !== ' ' && !mod && options.editable;
  const all = mod && !shift && key.toLowerCase() === 'a';
  const erases = key === 'Delete' || key === 'Backspace';
  return typed || all || (GRID_KEYS.has(key) && !(erases && options.selected.length === 0))
    ? EditorMessage.PressedGridKey({ key, shift, mod })
    : undefined;
};

export const grid = (h: H, options: GridOptions) => {
  const { rows, changes, columns, cursor, edit, selected, density } = options;
  const { each, all } = widthsOf(columns, options.widths);
  const stop = stopOf(cursor, rows, columns);
  const picked = new Set(selected);
  const selectable = rows.filter((r) => canSelect(changes.get(r.id)));
  const allSelected = selectable.length > 0 && selectable.every((r) => picked.has(r.id));
  return h.table
    .key('grid')
    .id(GRID_ID)
    .class('db-grid')
    .attrs({
      role: 'grid',
      'aria-label': `Documents in ${options.collection}`,
      'aria-description': options.editable ? KEYS : READ_KEYS,
      'aria-multiselectable': 'true',
      'aria-rowcount': String(options.total === undefined ? -1 : options.total + 1),
      'aria-colcount': String(columns.length + 1),
      'aria-readonly': options.editable ? undefined : 'true',
      'data-density': density,
    })
    .style({ width: `${all}px`, ...pinOffsets(columns, each) })
    .on('keydown', (key) => gridKey(key, options), { preventDefault: true })
    .children(
      colgroup(h, columns, each),
      h.thead.children(
        h.tr.attr('aria-rowindex', '1').children(
          h.th
            .key(LEAD)
            .class('db-check db-pin')
            .attrs({
              scope: 'col',
              tabindex: stop?.id === HEAD && stop.field === LEAD ? '0' : '-1',
              'data-cell': cellKey(HEAD, LEAD),
              'data-active': cursor?.id === HEAD && cursor.field === LEAD ? '' : undefined,
            })
            .children(
              h.span.class('db-lead').children(
                options.editable
                  ? h.input
                      .class('check')
                      .attrs({
                        type: 'checkbox',
                        tabindex: '-1',
                        'aria-label': 'Select all',
                        title: `Select all (${withMod('A')})`,
                      })
                      .prop('indeterminate', !allSelected && selected.length > 0)
                      .checked(allSelected)
                      .on('change', EditorMessage.ToggledAll())
                  : h.span.class('sr-only').children('Open'),
              ),
            ),
          columns.map((column) => headerCell(h, column, options, stop)),
        ),
      ),
      h.tbody.children(
        rows.map((row, i) =>
          h.lazy(
            rowView,
            row,
            changes.get(row.id),
            columns,
            i,
            cursor?.id === row.id ? cursor.field : null,
            stop?.id === row.id ? stop.field : null,
            picked.has(row.id),
            options.open === row.id,
            edit?.id === row.id ? edit : null,
            isNew(row.id) ? options.left : NONE_LEFT,
            // The last rows' lists and messages open upward, where there's room.
            rows.length > 6 && i >= rows.length - 5,
            options.editable,
          ),
        ),
      ),
    );
};

/** A row can be selected unless it's new (it's dropped, not deleted) or already marked. */
export const canSelect = (change: Change | undefined): boolean =>
  change === undefined || change.kind === 'update';

const colgroup = (h: H, columns: ReadonlyArray<Column>, each: ReadonlyArray<number>) =>
  h.colgroup.children(
    h.col.key(LEAD).style({ width: `${LEAD_WIDTH}px` }),
    columns.map((c, i) => h.col.key(c.name).style({ width: `${each[i]}px` })),
  );

const headerCell = (h: H, column: Column, options: GridOptions, stop: Cell | null) => {
  const { cursor, sorted } = options;
  const { field, name, label } = column;
  const sorts = options.sorts(column);
  const order = sorted?.key === name ? sorted : undefined;
  const here = cursor?.id === HEAD && cursor.field === name;
  const th = h.th
    .key(name)
    .class(pinClass(column))
    .style(pinStyle(column))
    .attrs({
      scope: 'col',
      title: `${label}: ${fieldWords(field)}`,
      tabindex: stop?.id === HEAD && stop.field === name ? '0' : '-1',
      'aria-sort': order === undefined ? undefined : order.desc ? 'descending' : 'ascending',
      'data-cell': cellKey(HEAD, name),
      'data-active': here ? '' : undefined,
      'data-number': field.shape.kind === 'number' ? '' : undefined,
      'data-sorts': sorts ? '' : undefined,
    });
  return (sorts ? th.on('click', EditorMessage.SortedBy({ field: name })) : th).children(
    h.div.class('db-th').children(
      field.role === undefined
        ? null
        : h.span
            .class('db-th-key')
            .attr('aria-hidden', 'true')
            .children(Icon(h, 'key', 's')),
      h.span.class('db-th-name').children(label),
      order === undefined
        ? null
        : h.span.class('db-th-sort').children(Icon(h, order.desc ? 'arrow-down' : 'arrow-up', 's')),
      h.span
        .class('db-th-resize')
        .attrs({ 'data-drag': options.dragging === name ? '' : undefined, 'aria-hidden': 'true' })
        .on('click', () => undefined)
        .on('pointerdown', ({ x }) => EditorMessage.StartedResize({ field: name, x }), {
          capturePointer: true,
          preventDefault: true,
        })
        .on('pointermove', ({ x }) =>
          options.dragging === name ? EditorMessage.MovedResize({ x }) : undefined,
        )
        .on('pointerup', EditorMessage.EndedResize())
        .on('pointercancel', EditorMessage.EndedResize())
        .on('dblclick', EditorMessage.ResetWidth({ field: name })),
    ),
  );
};

/** What the grid finds a cell by, to focus it. */
const cellKey = (id: string, field: string): string => `${field}\n${id}`;

/** A row that isn't new isn't drawn again for what new ones lack. */
const NONE_LEFT: ReadonlyArray<Cell> = [];

const rowView = (
  h: H,
  row: Row,
  change: Change | undefined,
  columns: ReadonlyArray<Column>,
  index: number,
  cursor: string | null,
  stop: string | null,
  selected: boolean,
  open: boolean,
  edit: Edit | null,
  left: ReadonlyArray<Cell>,
  up: boolean,
  editable: boolean,
) => {
  const { id } = row;
  const document = shown(row, change);
  const called = isNew(id) ? 'the new document' : id;
  const marked = change !== undefined && change.kind !== 'update' ? change.kind : undefined;
  return h.tr
    .key(id)
    .attrs({
      'aria-rowindex': String(index + 2),
      'aria-selected': selected ? 'true' : 'false',
      'data-item': id,
      'data-cur': cursor === null ? undefined : '',
      'data-open': open ? '' : undefined,
      'data-change': marked,
    })
    .children(
      leadCell(h, row, called, marked, { cursor, stop, selected, editable }),
      columns.map((column) =>
        edit?.field === column.name
          ? editCell(h, column, edit, up)
          : cell(h, row, column, document, change, left, cursor === column.name, stop === column.name),
      ),
    );
};

const leadCell = (
  h: H,
  row: Row,
  called: string,
  marked: 'insert' | 'delete' | undefined,
  at: {
    readonly cursor: string | null;
    readonly stop: string | null;
    readonly selected: boolean;
    readonly editable: boolean;
  },
) => {
  const { id } = row;
  const td = h.td
    .key(LEAD)
    .class('db-check db-pin')
    .attrs({
      role: 'gridcell',
      tabindex: at.stop === LEAD ? '0' : '-1',
      'data-cell': cellKey(id, LEAD),
      'data-active': at.cursor === LEAD ? '' : undefined,
      'data-row-main': at.cursor === LEAD ? '' : undefined,
    })
    .on('click', EditorMessage.PressedCell({ id, field: LEAD }))
    .on('dblclick', EditorMessage.PressedCellTwice({ id, field: LEAD }));
  return (at.stop === LEAD ? focuses(td, { id, field: LEAD }) : td).children(
    h.span.class('db-lead').children(
      marked === 'insert'
        ? h.span
            .class('db-mark')
            .attrs({
              'data-kind': 'insert',
              title: 'New document',
              role: 'img',
              'aria-label': 'New document',
            })
            .children('+')
        : marked === 'delete'
          ? h.button
              .class('db-mark')
              .attrs({
                type: 'button',
                tabindex: '-1',
                'data-kind': 'delete',
                title: 'Marked for deletion. Keep it (Space)',
                'aria-label': `${called} is marked for deletion. Keep it`,
              })
              .on('click', EditorMessage.KeptRow({ id }))
              .children('−')
          : at.editable
            ? h.input
                .class('check')
                .attrs({ type: 'checkbox', tabindex: '-1', 'aria-label': `Select ${called}` })
                .checked(at.selected)
                .on('click', ({ shift }) => EditorMessage.ToggledRow({ id, range: shift }))
            : null,
      h.button
        .class('db-row-open')
        .attrs({
          type: 'button',
          tabindex: '-1',
          title: 'Open document (Space)',
          'aria-label': `Open ${called}`,
        })
        .on('click', EditorMessage.OpenedRow({ id }))
        .children(Icon(h, 'maximize-2', 's')),
    ),
  );
};

/** Tab into the grid makes the cell it lands on the cursor; a press does that itself. */
const focuses = <
  E extends { on: (event: 'focus', handler: (f: Html.FocusPayload) => EditorMessage | undefined) => E },
>(
  element: E,
  at: Cell,
): E => element.on('focus', ({ focusVisible }) => (focusVisible ? EditorMessage.FocusedCell(at) : undefined));

/** A value beside the dot that says how it stands, for a status. */
export const statusValue = (h: H, field: Field, value: unknown, text: string) => {
  const tone = statusTone(field, value);
  return tone === undefined
    ? text
    : h.span
        .class('db-status')
        .children(
          h.span
            .class('dot')
            .attrs({ 'data-tone': tone === 'muted' ? undefined : tone, 'aria-hidden': 'true' }),
          text,
        );
};

const cell = (
  h: H,
  row: Row,
  column: Column,
  document: Document,
  change: Change | undefined,
  left: ReadonlyArray<Cell>,
  active: boolean,
  stop: boolean,
) => {
  const { field, name } = column;
  const at = { id: row.id, field: name };
  const value = document[name];
  const read = name === KEY_COLUMN ? { text: row.id, look: 'key' as const } : cellOf(field, value);
  const { text, look } =
    read.look === 'missing' && isAsked(left, row.id, name)
      ? { text: 'required', look: 'none' as const }
      : read;
  const touched =
    change?.kind === 'update' && (Object.hasOwn(change.set, name) || change.remove.includes(name));
  const td = h.td
    .key(name)
    .class(pinClass(column))
    .style(pinStyle(column))
    .attrs({
      role: 'gridcell',
      tabindex: stop ? '0' : '-1',
      'aria-readonly': field.role === undefined ? undefined : 'true',
      title: touched ? `Was ${valueText(row.document[name])}` : undefined,
      'data-cell': cellKey(row.id, name),
      'data-look': look,
      'data-number': field.shape.kind === 'number' ? '' : undefined,
      'data-active': active ? '' : undefined,
      'data-row-main': active ? '' : undefined,
      'data-changed': touched ? '' : undefined,
    })
    .on('click', EditorMessage.PressedCell(at));
  const twice =
    field.role === undefined && editsInPlace(field, value)
      ? td
      : td.on('dblclick', EditorMessage.PressedCellTwice(at));
  return (stop ? focuses(twice, at) : twice).children(
    look === 'missing'
      ? [Icon(h, 'circle-exclamation-point', 's'), text]
      : statusValue(h, field, value, text),
  );
};

const editCell = (h: H, column: Column, edit: Edit, up: boolean) => {
  const { field } = column;
  const choices = choicesFor(field.shape);
  const listId = 'db-cell-choices';
  const problemId = 'db-cell-problem';
  const at = choices?.indexOf(edit.text) ?? -1;
  return h.td
    .key(column.name)
    .class('db-cell-edit', pinClass(column))
    .style(pinStyle(column))
    .attrs({
      role: 'gridcell',
      'data-cell': cellKey(edit.id, column.name),
      'data-prose': isCode(field) ? undefined : '',
      'data-up': up ? '' : undefined,
    })
    .children(
      h.input
        .class('db-cell-input')
        .attrs({
          'aria-label': column.label,
          autocomplete: 'off',
          spellcheck: 'false',
          inputmode: field.shape.kind === 'number' ? 'decimal' : undefined,
          'aria-invalid': edit.problem === null ? undefined : 'true',
          'aria-describedby': edit.problem === null ? undefined : problemId,
          role: choices === undefined ? undefined : 'combobox',
          'aria-expanded': choices === undefined ? undefined : 'true',
          'aria-controls': choices === undefined ? undefined : listId,
          'aria-activedescendant': at < 0 ? undefined : `${listId}-${at}`,
        })
        .value(edit.text)
        .onMount(StartsEditing())
        .on('input', ({ value }) => EditorMessage.TypedCell({ text: value }))
        .on(
          'keydown',
          ({ key, shift, ctrl, meta, alt, composing }) =>
            composing || ctrl || meta || alt
              ? undefined
              : key === 'Enter' ||
                  key === 'Tab' ||
                  key === 'Escape' ||
                  (choices !== undefined && (key === 'ArrowDown' || key === 'ArrowUp'))
                ? EditorMessage.PressedEditKey({ key, shift })
                : undefined,
          { preventDefault: true },
        )
        .on('blur', EditorMessage.LeftCell()),
      edit.problem !== null
        ? h.div
            .class('db-cell-note')
            .attrs({ id: problemId, role: 'alert' })
            .children(Icon(h, 'circle-exclamation-point', 's'), edit.problem)
        : choices === undefined
          ? null
          : h.div
              .class('pop db-cell-choices')
              .attrs({ role: 'listbox', id: listId, 'aria-label': column.label })
              .children(
                choices.map((choice, i) =>
                  h.div
                    .key(choice)
                    .class('menu-item')
                    .attrs({
                      role: 'option',
                      id: `${listId}-${i}`,
                      'aria-selected': choice === edit.text ? 'true' : 'false',
                    })
                    // On the press, before the field loses focus to it.
                    .on('pointerdown', EditorMessage.PickedChoice({ text: choice }), { preventDefault: true })
                    .children(
                      h.span.class('min-w-0 flex-1 truncate').children(statusValue(h, field, choice, choice)),
                      choice === edit.text ? Icon(h, 'check', 's') : null,
                    ),
                ),
              ),
    );
};

/** What opening an editor on `value` shows, or `typed` when a key started it. */
export const textToEdit = (field: Field, value: unknown): string =>
  isRecord(value) || Array.isArray(value) ? JSON.stringify(value) : editText(field.shape, value);

/** The rows while they're read: the header, where it's known, over quiet bars as long as values are. */
export const gridLoading = (h: H, options: Pick<GridOptions, 'columns' | 'widths' | 'density'>) => {
  const { columns, density } = options;
  const known = columns.length > 0;
  const { each, all } = known
    ? widthsOf(columns, options.widths)
    : { each: UNKNOWN_WIDTHS, all: LEAD_WIDTH + UNKNOWN_WIDTHS.reduce((a, b) => a + b, 0) };
  const pins = known ? pinOffsets(columns, each) : {};
  const bar = (share: number) => h.span.class('skeleton block h-2.5').style({ width: `${share * 100}%` });
  return h.table
    .key('loading')
    .class('db-grid')
    .attrs({ 'data-density': density, 'aria-hidden': 'true' })
    .style({ width: `${all}px`, ...pins })
    .children(
      known
        ? colgroup(h, columns, each)
        : h.colgroup.children(
            h.col.key(LEAD).style({ width: `${LEAD_WIDTH}px` }),
            each.map((w, i) => h.col.key(String(i)).style({ width: `${w}px` })),
          ),
      h.thead.children(
        h.tr.children(
          h.th.key(LEAD).class('db-check db-pin'),
          known
            ? columns.map((column) =>
                h.th
                  .key(column.name)
                  .class(pinClass(column))
                  .style(pinStyle(column))
                  .attr('data-number', column.field.shape.kind === 'number' ? '' : undefined)
                  .children(
                    h.div
                      .class('db-th')
                      .children(
                        column.field.role === undefined
                          ? null
                          : h.span.class('db-th-key').children(Icon(h, 'key', 's')),
                        h.span.class('db-th-name').children(column.label),
                      ),
                  ),
              )
            : each.map((_, i) => h.th.key(String(i)).children(bar(0.4))),
        ),
      ),
      h.tbody.children(
        Array.from({ length: 16 }, (_, row) =>
          h.tr.key(String(row)).children(
            h.td.key(LEAD).class('db-check db-pin'),
            known
              ? columns.map((column, i) =>
                  h.td
                    .key(column.name)
                    .class(pinClass(column))
                    .style(pinStyle(column))
                    .children(bar(BAR_SHARES[(row + i) % BAR_SHARES.length]!)),
                )
              : each.map((_width, i) =>
                  h.td.key(String(i)).children(bar(BAR_SHARES[(row + i) % BAR_SHARES.length]!)),
                ),
          ),
        ),
      ),
    );
};
const BAR_SHARES = [0.62, 0.8, 0.45, 0.7, 0.55, 0.75, 0.5, 0.66];
/** Before the collection's definition is read, there's no telling its columns: a few, as wide as most are. */
const UNKNOWN_WIDTHS = [150, 260, 260, 110, 180, 120, 180, 180, 180, 180];

/** The line under the rows: the next page's button, and how many of how many are here. */
export const countWords = (rows: number, total: number | undefined, exact: boolean): string =>
  total === undefined
    ? `${fmtCount(rows)} shown`
    : `${fmtCount(rows)} of ${exact ? '' : '~'}${fmtCount(total)}`;

// ---------------------------------------------------------------------------
// The browser's part
// ---------------------------------------------------------------------------

/** Focus into a cell's field as it opens: all of it selected, or after the key that opened it. */
const StartsEditing = Mount.make('StartsEditing', {}, (input: HTMLInputElement) =>
  Effect.sync(() => {
    input.focus({ preventScroll: true });
    // A key's own character is in the field already; what's typed next goes after it.
    if (input.value.length === 1) input.setSelectionRange(1, 1);
    else input.select();
    revealCell(input.closest('td'), false);
    return Component.noop;
  }),
);

/** Where a grid's columns stood before `revealCell` moved them, and where that left them. */
const moved = new WeakMap<HTMLElement, { readonly from: number; readonly to: number }>();

/**
 * Scrolls `target` clear of what covers the grid's cells: the header, the pinned columns and the
 * change bar are its scroll padding. `home` shows the row from its first column.
 */
export const revealCell = (target: HTMLElement | null, home: boolean): void => {
  const wrap = target?.closest<HTMLElement>('.db-grid-wrap');
  if (target === null || wrap === null || wrap === undefined) return;
  const style = getComputedStyle(wrap);
  const pad = (side: string) => Number.parseFloat(style.getPropertyValue(`scroll-padding-${side}`)) || 0;
  const box = wrap.getBoundingClientRect();
  const at = target.getBoundingClientRect();
  if (target.closest('thead') === null) {
    const top = box.top + pad('top');
    const bottom = box.top + wrap.clientHeight - pad('bottom');
    if (at.top < top) wrap.scrollTop -= top - at.top;
    else if (at.bottom > bottom) wrap.scrollTop += Math.min(at.bottom - bottom, at.top - top);
  }
  const before = wrap.scrollLeft;
  if (home) wrap.scrollLeft = 0;
  else if (!target.classList.contains('db-pin')) {
    const left = box.left + pad('left');
    const right = box.left + wrap.clientWidth;
    if (at.left < left) wrap.scrollLeft -= left - at.left;
    else if (at.right > right) wrap.scrollLeft += Math.min(at.right - right, at.left - left);
  }
  if (wrap.scrollLeft === before) return;
  const last = moved.get(wrap);
  moved.set(wrap, { from: last?.to === before ? last.from : before, to: wrap.scrollLeft });
};

/**
 * The columns back where they stood before the cell with the cursor was brought into view, once
 * there's more room for them (a closed document's), unless someone has scrolled them since.
 */
export const putBack = (wrap: HTMLElement): void => {
  const last = moved.get(wrap);
  if (last === undefined) return;
  moved.delete(wrap);
  if (wrap.scrollLeft !== last.to) return;
  wrap.scrollLeft = last.from;
  revealCell(wrap.querySelector<HTMLElement>('[data-cell][tabindex="0"]'), false);
};

/** Focus to a cell, once it's drawn, and the cell into view. */
export const ShowCell = Command.make(
  'ShowCell',
  {
    args: {
      grid: Schema.String,
      cell: Schema.Struct({ id: Schema.String, field: Schema.String }),
      home: Schema.optional(Schema.Boolean),
    },
  },
  ({ grid: id, cell: at, home }) =>
    Effect.callback<void>((resume) => {
      if (globalThis.document === undefined) return resume(Effect.void);
      const frame = requestAnimationFrame(() => {
        const target = document
          .getElementById(id)
          ?.querySelector<HTMLElement>(`[data-cell="${CSS.escape(cellKey(at.id, at.field))}"]`);
        if (target !== null && target !== undefined) {
          // One that's being edited takes it in its field.
          const field = target.querySelector<HTMLElement>('.db-cell-input');
          (field ?? target).focus({ preventScroll: true });
          revealCell(target, home === true);
        }
        resume(Effect.void);
      });
      return Effect.sync(() => cancelAnimationFrame(frame));
    }),
);

/** The grid's size as it changes: its height is how far Page Down goes. */
export const MeasuresGrid = Mount.makeStream('MeasuresGrid', {}, (wrap: HTMLElement) =>
  Stream.callback<EditorMessage>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let width = wrap.clientWidth;
        const observer = new ResizeObserver(() => {
          if (wrap.clientWidth > width) putBack(wrap);
          width = wrap.clientWidth;
          Queue.offerUnsafe(queue, EditorMessage.MeasuredGrid({ height: wrap.clientHeight }));
        });
        observer.observe(wrap);
        return observer;
      }),
      (observer) => Effect.sync(() => observer.disconnect()),
    ),
  ),
);
