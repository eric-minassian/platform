/** What a store's Files view holds and hears (`StoreFiles`). */
import { StoredObjectInfo } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { UiSchema } from 'effect/ui';
import { stageMemory } from '../../queries/remembered.ts';
import { AppRoute } from '../../routes.ts';
import { HeldFile, Upload } from './uploads.ts';

export const StoreRoute = AppRoute.subset(['Store']);
export type StoreRoute = typeof StoreRoute.Type;

/** A file picked, with what the bar says of it once its page of the list is gone. */
export const Picked = Schema.Struct({ key: Schema.String, size: Schema.Finite });
export type Picked = typeof Picked.Type;

/** Files chosen to upload, until they're sent or let go. */
export const Draft = Schema.Struct({
  open: Schema.Boolean,
  prefix: Schema.String,
  files: Schema.Array(HeldFile),
  /** What's there under their names already; null while it's asked. */
  there: Schema.NullOr(Schema.Array(StoredObjectInfo)),
  /** Why that couldn't be read. */
  problem: Schema.NullOr(Schema.String),
  /** The upload its one file is of, which found another in its place: agreed to, it goes on there. */
  again: Schema.NullOr(Schema.String),
});
export type Draft = typeof Draft.Type;

export const Deletion = Schema.Struct({
  open: Schema.Boolean,
  files: Schema.Array(Picked),
  typed: Schema.String,
  running: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  /** The file focus goes to once they're gone. */
  next: Schema.NullOr(Schema.String),
});
export type Deletion = typeof Deletion.Type;

/** What a folder showed last time: its next load draws as many. */
export const Listed = Schema.Struct({
  folders: Schema.Finite,
  files: Schema.Finite,
  public: Schema.Boolean,
});
export type Listed = typeof Listed.Type;
export const listedMemory = stageMemory('files', Listed);

export const StoreModel = Schema.Struct({
  selected: Schema.Array(Picked),
  /** Where a range starts: the file ticked last. */
  anchor: Schema.NullOr(Schema.String),
  /** The filter as it's typed, until the address has it. */
  typed: Schema.NullOr(Schema.String),
  /** Files are over the page. */
  dragged: Schema.Boolean,
  draft: Schema.NullOr(Draft),
  deletion: Schema.NullOr(Deletion),
  /** The store's uploads: those running, and those that ended and nobody has closed. */
  uploads: Schema.Array(Upload),
  /** The folder whose files the last answer had. */
  answered: Schema.NullOr(Schema.String),
  phone: Schema.Boolean,
});
export type StoreModel = typeof StoreModel.Type;

const Key = { key: Schema.String };

export const StoreMessage = UiSchema.TaggedEnum({
  ChangedText: { text: Schema.String },
  /** The typing paused, in the folder it's for. */
  SettledText: { text: Schema.String, prefix: Schema.String },
  PickedOrder: { order: Schema.String },
  PickedView: { view: Schema.Literals(['grid', 'list']) },
  ClickedMore: {},
  ChangedFolder: {},
  ChangedPhone: { phone: Schema.Boolean },
  OpenedFile: Key,
  ClosedFile: {},
  ToggledFile: { ...Key, range: Schema.Boolean },
  ToggledAll: {},
  ClearedSelection: {},
  ClickedDownload: { keys: Schema.Array(Schema.String) },
  ClickedCopyLinks: { keys: Schema.Array(Schema.String) },
  GotDownloads: { urls: Schema.Array(Schema.String) },
  GotLinks: { urls: Schema.Array(Schema.String) },
  CopiedLinks: { ok: Schema.Boolean, at: Schema.Finite, count: Schema.Finite, public: Schema.Boolean },
  FailedLinks: { reason: Schema.String },
  ClickedDelete: { files: Schema.Array(Picked) },
  TypedName: { value: Schema.String },
  ClosedDeletion: {},
  ConfirmedDeletion: {},
  FinishedDeletion: { problem: Schema.NullOr(Schema.String) },
  ClickedUpload: {},
  DraggedIn: {},
  DraggedOut: {},
  ChoseFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  HeldFiles: { files: Schema.Array(HeldFile) },
  FoundReplaced: { there: Schema.Array(StoredObjectInfo) },
  FailedReplaced: { reason: Schema.String },
  ClickedCheckAgain: {},
  LeftOut: { id: Schema.String },
  ClosedUpload: {},
  ConfirmedUpload: {},
  /** They're on their way: focus goes to what says how far they are, and not back to Upload. */
  StartedUpload: { upload: Schema.String },
  ChangedUploads: { uploads: Schema.Array(Upload) },
  /** Replace, on an uploaded file whose name was taken meanwhile. */
  AskedReplace: { upload: Schema.String, file: Schema.String },
});
export type StoreMessage = typeof StoreMessage.Type;

/** The folder an address is in: an older link's `items/itm_a` is the files of `items/` that start so. */
export const placeIn = ({ search }: StoreRoute): { readonly prefix: string; readonly find: string } => {
  const asked = search.prefix ?? '';
  const prefix = asked.slice(0, asked.lastIndexOf('/') + 1);
  return { prefix, find: search.q ?? asked.slice(prefix.length) };
};
