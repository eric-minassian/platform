/**
 * The data editor's state and what happens in it. The grid, its toolbar and the editor itself share
 * these: the grid draws and reports, the editor decides (`DataEditor.ts`).
 */
import { DataDocument } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { Change } from '#domain/change';
import { DataQuery } from '#domain/data-query';
import { Sort } from '../../ui/table.ts';

/** The header, as the cursor's row: ↑ from the first row reaches it, to sort or resize a column. */
export const HEAD = '#head';

export const Cell = Schema.Struct({ id: Schema.String, field: Schema.String });
export type Cell = typeof Cell.Type;

/** A cell being edited: what's typed, and why it can't be kept. */
export const Edit = Schema.Struct({
  id: Schema.String,
  field: Schema.String,
  text: Schema.String,
  /** The text it opened with: left as it was, nothing changed. */
  was: Schema.String,
  problem: Schema.NullOr(Schema.String),
});
export type Edit = typeof Edit.Type;

export const Density = Schema.Literals(['compact', 'comfortable']);
export type Density = typeof Density.Type;

export const ExportOf = Schema.Struct({
  what: Schema.Literals(['shown', 'all']),
  as: Schema.Literals(['csv', 'json']),
});
export type ExportOf = typeof ExportOf.Type;

export const EditorMessage = UiSchema.TaggedEnum({
  // The grid
  PressedCell: Cell.fields,
  PressedCellTwice: Cell.fields,
  FocusedCell: Cell.fields,
  PressedGridKey: { key: Schema.String, shift: Schema.Boolean, mod: Schema.Boolean },
  TypedCell: { text: Schema.String },
  PressedEditKey: { key: Schema.String, shift: Schema.Boolean },
  LeftCell: {},
  PickedChoice: { text: Schema.String },
  ToggledRow: { id: Schema.String, range: Schema.Boolean },
  ToggledAll: {},
  OpenedRow: { id: Schema.String },
  KeptRow: { id: Schema.String },
  SortedBy: { field: Schema.String },
  StartedResize: { field: Schema.String, x: Schema.Finite },
  MovedResize: { x: Schema.Finite },
  EndedResize: {},
  ResetWidth: { field: Schema.String },
  MeasuredGrid: { height: Schema.Finite },
  ClickedMore: {},
  // The query and what it read
  ChangedDocuments: {},
  ChangedQuery: { query: DataQuery },
  ConfirmedScan: {},
  StoppedScan: {},
  ClickedCode: {},
  ClearedQuery: {},
  // The toolbar
  ToggledColumn: { field: Schema.String },
  ShowedColumns: {},
  PickedDensity: { density: Density },
  PickedExport: ExportOf.fields,
  /** Every document read for a file, and the file's text. */
  ReadExport: {
    name: Schema.String,
    type: Schema.String,
    text: Schema.String,
    as: ExportOf.fields.as,
    documents: Schema.Finite,
    whole: Schema.Boolean,
  },
  CompletedExport: {
    as: ExportOf.fields.as,
    documents: Schema.Finite,
    whole: Schema.Boolean,
    problem: Schema.NullOr(Schema.String),
  },
  CompletedCopy: { ok: Schema.Boolean, what: Schema.String },
  // Documents
  ClickedAdd: {},
  SeededAdd: { now: Schema.Finite, random: Schema.Array(Schema.Finite) },
  ClickedDuplicate: { ids: Schema.Array(Schema.String) },
  SeededDuplicate: {
    ids: Schema.Array(Schema.String),
    now: Schema.Finite,
    random: Schema.Array(Schema.Finite),
  },
  ClickedDelete: { ids: Schema.Array(Schema.String) },
  ClearedSelection: {},
  ClickedBulkEdit: {},
  ClosedBulkEdit: {},
  AppliedBulkEdit: { field: Schema.String, value: Schema.optional(Schema.Unknown) },
  QueuedDocument: { id: Schema.String, document: Schema.Record(Schema.String, Schema.Unknown) },
  ClosedDocument: {},
  // What the change bar did
  Saved: {
    changes: Schema.Array(Change),
    documents: Schema.Array(DataDocument),
    /** None of a save whose answer never came. */
    activity: Schema.optional(Schema.String),
  },
  Found: { documents: Schema.Array(DataDocument), gone: Schema.Array(Schema.String) },
  EmptiedQueue: {},
  FoundMissing: { cells: Schema.Array(Cell) },
  /** `Work` changed: an edit was taken back, a save was undone, or the documents have been read again. */
  ChangedWork: {},
  // The window
  ChangedPhone: { phone: Schema.Boolean },
});
export type EditorMessage = typeof EditorMessage.Type;

/** A column as it was drawn, for the next load to hold its place. */
export const HeldColumn = Schema.Struct({
  name: Schema.String,
  label: Schema.String,
  width: Schema.Finite,
  pinned: Schema.Boolean,
  number: Schema.Boolean,
  /** Its header has the mark of a key. */
  role: Schema.optional(Schema.Literals(['partition', 'sort'])),
});
export type HeldColumn = typeof HeldColumn.Type;

export const EditorModel = Schema.Struct({
  cursor: Schema.NullOr(Cell),
  edit: Schema.NullOr(Edit),
  /** Fields of new documents that were left empty (`rows.ts`'s `isAsked`). */
  left: Schema.Array(Cell),
  selected: Schema.Array(Schema.String),
  /** The row a shift-click selects from. */
  anchor: Schema.NullOr(Schema.String),
  density: Density,
  /** The fields hidden; null until someone picks. */
  hidden: Schema.NullOr(Schema.Array(Schema.String)),
  widths: Schema.Record(Schema.String, Schema.Finite),
  drag: Schema.NullOr(Schema.Struct({ field: Schema.String, from: Schema.Finite, width: Schema.Finite })),
  /** The columns drawn here last time. */
  held: Schema.Array(HeldColumn),
  /** The values asked for before, by the key they're for (an index's name, or none for its own). */
  recent: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  /** The grid's height, for how far Page Down goes. */
  height: Schema.Finite,
  /** The order of the rows here, once all of them are; null is the read's own. */
  sort: Schema.NullOr(Sort),
  /** The query its rows, cursor and selection are of. */
  query: Schema.String,
  /** The query whose scan someone agreed to. */
  confirmed: Schema.NullOr(Schema.String),
  /** The rows it's after: a scan that finds fewer in what it read goes on by itself. */
  target: Schema.Finite,
  /** The reads it made by itself since. */
  asked: Schema.Finite,
  stopped: Schema.Boolean,
  /** What was saved, over what was read before it. */
  written: Schema.Struct({
    documents: Schema.Array(DataDocument),
    /** Those of `documents` that are new: they stay, wherever the read would have them. */
    added: Schema.Array(Schema.String),
    gone: Schema.Array(Schema.String),
  }),
  /** Whether the rows have been read since the save: a read right after may show what was there before. */
  reread: Schema.Literals(['waiting', 'reading', 'done']),
  /** How often `Work` had read them when it was. */
  rereads: Schema.Finite,
  /** The saves `written` is of, by their ids in Activity. */
  saves: Schema.Array(Schema.String),
  /** The last of Ctrl+Z's edits it went to. */
  stepped: Schema.NullOr(Schema.Finite),
  /** The document opened from its row, which has it: no need to look it up. */
  here: Schema.NullOr(Schema.String),
  bulk: Schema.Boolean,
  /** What a key just did to the selection, for a screen reader. */
  said: Schema.String,
  phone: Schema.Boolean,
});
export type EditorModel = typeof EditorModel.Type;
