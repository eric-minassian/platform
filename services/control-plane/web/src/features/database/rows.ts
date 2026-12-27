/**
 * What the data editor's grid lists: a collection's columns and its rows, the queued changes among
 * them. Each is kept while what it's made from is the same, so a render draws only the rows that
 * changed (`h.lazy` in `grid.ts`), however many the page holds.
 */
import type { CollectionDefinition, DataDocument } from '@ericminassian/platform-core';
import { type Change, isNew } from '#domain/change';
import {
  changed,
  documentId,
  type Document,
  type Field,
  nameOf,
  type Structure,
  structureOf,
  widthOf,
} from '#domain/documents';
import { type Sort, sortedBy } from '../../ui/table.ts';

/**
 * Whether a field a document needs and doesn't have is asked for rather than wrong: it's a new one's,
 * and nobody has left it empty (`left`) yet.
 */
export const isAsked = (
  left: ReadonlyArray<{ readonly id: string; readonly field: string }>,
  id: string,
  field: string,
): boolean => isNew(id) && !left.some((at) => at.id === id && at.field === field);

// ---------------------------------------------------------------------------
// Columns
// ---------------------------------------------------------------------------

export interface Column {
  /** The field's name, or `KEY_COLUMN`. */
  readonly name: string;
  readonly label: string;
  readonly field: Field;
  /** Its place among the columns that stay at the left: the key's. */
  readonly pin: number | undefined;
  readonly lastPin: boolean;
  /** The width it has until someone drags it. */
  readonly width: number;
}

/** The column of a document's whole key, for a collection whose key fields aren't known. */
export const KEY_COLUMN = '#key';
/** The first column: a row's checkbox and the button that opens it. */
export const LEAD = '';
export const LEAD_WIDTH = 68;
export const MIN_WIDTH = 72;

const wholeKey: Field = {
  name: KEY_COLUMN,
  shape: { kind: 'string', label: 'string', nullable: false, schema: {} },
  role: 'partition',
  indexed: [],
  ttl: false,
  required: true,
  declared: false,
  sealed: false,
};

/** Columns drawn before someone picks: a wider document's later fields wait in the Columns menu. */
const FIRST_COLUMNS = 14;

/** The fields hidden until someone says otherwise: past the first few, and what every document lacks. */
export const hiddenAtFirst = (structure: Structure): ReadonlyArray<string> =>
  structure.fields.filter((f, i) => i >= FIRST_COLUMNS && f.role === undefined).map((f) => f.name);

let lastColumns:
  | {
      readonly structure: Structure;
      readonly hidden: ReadonlyArray<string>;
      readonly columns: ReadonlyArray<Column>;
    }
  | undefined;

/** The columns shown, the key's first and pinned. */
export function columnsOf(structure: Structure, hidden: ReadonlyArray<string>): ReadonlyArray<Column> {
  if (lastColumns?.structure === structure && lastColumns.hidden === hidden) return lastColumns.columns;
  const fields = structure.fields.filter((f) => f.role !== undefined || !hidden.includes(f.name));
  const all = structure.definition === undefined ? [wholeKey, ...fields] : fields;
  const pinned = all.filter((f) => f.role !== undefined);
  const columns = all.map((field): Column => {
    const pin = pinned.indexOf(field);
    return {
      name: field.name,
      label: field === wholeKey ? 'key' : field.name,
      field,
      pin: pin < 0 ? undefined : pin,
      lastPin: pin >= 0 && pin === pinned.length - 1,
      width: field === wholeKey ? 220 : widthOf(field),
    };
  });
  lastColumns = { structure, hidden, columns };
  return columns;
}

let lastStructure:
  | {
      readonly definition: CollectionDefinition | undefined;
      readonly documents: ReadonlyArray<DataDocument>;
      readonly structure: Structure;
    }
  | undefined;

/** The collection's structure, from its definition and the documents read. */
export function structureFor(
  definition: CollectionDefinition | undefined,
  documents: ReadonlyArray<DataDocument>,
): Structure {
  if (
    lastStructure !== undefined &&
    lastStructure.definition === definition &&
    lastStructure.documents === documents
  )
    return lastStructure.structure;
  const next = structureOf(
    definition,
    documents.map((d) => d.document),
  );
  // Another page of the same fields: the columns, and every row drawn from them, stay as they are.
  const last = lastStructure?.definition === definition ? lastStructure?.structure : undefined;
  const same =
    last !== undefined &&
    last.fields.length === next.fields.length &&
    last.fields.every(
      (f, i) =>
        f.name === next.fields[i]!.name &&
        f.shape.kind === next.fields[i]!.shape.kind &&
        f.shape.label === next.fields[i]!.shape.label,
    );
  const structure = same ? last : next;
  lastStructure = { definition, documents, structure };
  return structure;
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export interface Row {
  readonly id: string;
  /** As stored; none while it's only queued. */
  readonly source: DataDocument | undefined;
  /** The document before what's queued on it. */
  readonly document: Document;
}

const stored = new WeakMap<DataDocument, Row>();
export const rowOf = (collection: string, source: DataDocument): Row => {
  const kept = stored.get(source);
  if (kept !== undefined) return kept;
  const row = { id: documentId(collection, source.key), source, document: source.document };
  stored.set(source, row);
  return row;
};

const queued = new WeakMap<Change, Row>();
const rowOfInsert = (change: Extract<Change, { kind: 'insert' }>): Row => {
  const kept = queued.get(change);
  if (kept !== undefined) return kept;
  const row = { id: change.id, source: undefined, document: change.document };
  queued.set(change, row);
  return row;
};

export interface Written {
  /** What was saved, over what was read before it. */
  readonly documents: ReadonlyArray<DataDocument>;
  /** The ids of those of them that are new. */
  readonly added: ReadonlyArray<string>;
  /** The ids of the documents that were deleted. */
  readonly gone: ReadonlyArray<string>;
}
export const NOTHING_WRITTEN: Written = { documents: [], added: [], gone: [] };

interface RowsFrom {
  readonly collection: string;
  readonly documents: ReadonlyArray<DataDocument>;
  readonly written: Written;
  readonly changes: ReadonlyArray<Change>;
  readonly sort: Sort | null;
}
/** What's left to show of a save once the documents are read again: the new ones it added. */
export const afterReread = (
  written: Written,
  collection: string,
  documents: ReadonlyArray<DataDocument>,
): Written => {
  const read = new Set(documents.map((d) => documentId(collection, d.key)));
  const kept = written.documents.filter((d) => {
    const id = documentId(collection, d.key);
    return written.added.includes(id) && !read.has(id);
  });
  return kept.length === 0
    ? NOTHING_WRITTEN
    : { documents: kept, added: kept.map((d) => documentId(collection, d.key)), gone: [] };
};

let lastRows: (RowsFrom & { readonly rows: ReadonlyArray<Row> }) | undefined;

/**
 * The rows: new documents first, the last added on top, then what was read, with what was saved
 * since. A document changed from another query's rows isn't one of these.
 */
export function rowsOf(from: RowsFrom): ReadonlyArray<Row> {
  const { collection, documents, written, changes, sort } = from;
  if (
    lastRows !== undefined &&
    lastRows.collection === collection &&
    lastRows.documents === documents &&
    lastRows.written === written &&
    lastRows.changes === changes &&
    lastRows.sort === sort
  )
    return lastRows.rows;
  const saved = new Map(written.documents.map((d) => [documentId(collection, d.key), d]));
  const gone = new Set(written.gone);
  const read: Array<Row> = [];
  for (const source of documents) {
    const row = rowOf(collection, source);
    if (gone.has(row.id)) continue;
    const after = saved.get(row.id);
    saved.delete(row.id);
    read.push(after === undefined ? row : rowOf(collection, after));
  }
  const inserts = changes
    .filter((c) => c.kind === 'insert')
    .map(rowOfInsert)
    .toReversed();
  const rows = [
    ...inserts,
    ...written.added.flatMap((id) => {
      const document = saved.get(id);
      return document === undefined ? [] : [rowOf(collection, document)];
    }),
    ...sortedBy(read, sort, (row, field) => sortValue(row.document[field])),
  ];
  lastRows = { ...from, rows };
  return rows;
}

const sortValue = (value: unknown): string | number | null =>
  typeof value === 'number' || typeof value === 'string'
    ? value
    : value === undefined || value === null
      ? null
      : (JSON.stringify(value) ?? null);

let lastChanges:
  | { readonly changes: ReadonlyArray<Change>; readonly byId: ReadonlyMap<string, Change> }
  | undefined;
/** The queued changes by the row they're on. */
export function changesById(changes: ReadonlyArray<Change>): ReadonlyMap<string, Change> {
  if (lastChanges?.changes === changes) return lastChanges.byId;
  const byId = new Map(changes.map((c) => [c.id, c]));
  lastChanges = { changes, byId };
  return byId;
}

/** A row's document as it would be once `change` is saved. */
export const shown = (row: Row, change: Change | undefined): Document =>
  change === undefined || change.kind === 'insert' ? row.document : changed(change, row.document);

/** What a row is called: its document's `id`, or its key. */
export const rowName = (row: Row, structure: Structure): string =>
  nameOf(row.document, structure.definition, row.id.startsWith('+') ? 'New document' : row.id);

/** The row a link's `item` means: its id, or the document's own name. */
export const findRow = (rows: ReadonlyArray<Row>, item: string, structure: Structure): Row | undefined =>
  rows.find((r) => r.id === item) ?? rows.find((r) => rowName(r, structure) === item);
