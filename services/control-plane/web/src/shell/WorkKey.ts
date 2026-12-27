/**
 * What someone has under way, whatever page they're on: what's queued and not saved (`queued.ts`), and
 * what can still be undone (`undo.ts`). `Work` owns it, above every page; pages name this key, so they
 * don't import the owner. A page is also drawn with nothing above it, to read ahead for a link
 * someone points at (`Router.prefetch`), so reads are optional.
 *
 *   reads: { work: { owner: WorkKey, optional: true } }
 *   const changes = changesIn(h.reads.work?.places, placeOf(app, stage), collection);
 *
 *   $.send(WorkKey, WorkMessage.EditedDocuments({ place, collection, changes: [change], dropped: [] }))
 *   $.send(WorkKey, WorkMessage.Offered({ id, title: 'Muted FetchError', done: 'Unmuted FetchError', undo }))
 *
 * What's sent says what to do, not how the queue should be after it, so two quick edits never undo
 * each other.
 */
import { UpdateFlagRequest } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { Component, UiSchema } from 'effect/ui';
import { AccessDraft } from '#domain/access';
import { Change } from '#domain/change';
import { Places, Typing } from './queued.ts';
import { Undo } from './undo.ts';

const collection = { place: Schema.String, collection: Schema.String };

export const WorkMessage = UiSchema.TaggedEnum({
  /** One edit to a collection's documents: changes to queue, and documents whose change it takes back. */
  EditedDocuments: { ...collection, changes: Schema.Array(Change), dropped: Schema.Array(Schema.String) },
  /**
   * These documents' changes are over: saved, discarded, or given up for what's stored, with `changes`
   * in their place. Ctrl+Z has nothing of them to step back to. `stored`: the table has changed.
   */
  SettledChanges: {
    ...collection,
    ids: Schema.Array(Schema.String),
    changes: Schema.Array(Change),
    stored: Schema.Boolean,
  },
  /** What's typed on a document and not queued, as it now is; `null` once it's queued, or given up. */
  TypedDocument: { ...collection, id: Schema.String, typing: Schema.NullOr(Typing) },
  QueuedFlag: { place: Schema.String, flag: Schema.String, change: UpdateFlagRequest },
  DroppedFlags: { place: Schema.String, flags: Schema.Array(Schema.String) },
  /** Who may open the app, as it's being changed; `null` leaves it as it's saved. */
  DraftedAccess: { place: Schema.String, draft: Schema.NullOr(AccessDraft) },
  /**
   * Something was done that can be undone: a toast says `title` and offers Undo, wherever you go while
   * it shows, and `done` says that it was.
   */
  Offered: { id: Schema.String, title: Schema.String, done: Schema.String, undo: Undo },
  /** An offer no longer holds: its toast goes. */
  Withdrew: { id: Schema.String },
  ReadSession: {},
  /** Undo on an offer's toast. */
  PressedUndo: { id: Schema.String },
  /** An offer's toast went by itself, or was closed. */
  DismissedToast: { id: Schema.String },
  PressedUndoKey: {},
  PressedRedoKey: {},
  Undone: { id: Schema.String, undo: Undo, done: Schema.String },
  FailedUndo: { id: Schema.String, reason: Schema.String },
  Reread: {},
});

/** An edit Ctrl+Z took back, or Ctrl+Shift+Z made again: where it was, for the grid to go to. */
const Stepped = Schema.Struct({
  ...collection,
  id: Schema.String,
  field: Schema.NullOr(Schema.String),
  /** Which one it was, so the same edit taken back twice is told apart. */
  n: Schema.Finite,
});

export const Work = Schema.Struct({
  places: Places,
  /** What's typed on documents, by `typingKey`: it's still there when you come back to one. */
  typing: Schema.Record(Schema.String, Typing),
  /** Changes put back by Undo, by their ids in Activity, newest last. */
  undone: Schema.Array(Schema.String),
  /** How many times stored documents have been read again after a change to them. */
  rereads: Schema.Finite,
  /** The last thing done to a queue, when it was Ctrl+Z or Ctrl+Shift+Z. */
  stepped: Schema.NullOr(Stepped),
});
export type Work = typeof Work.Type;

export const RECEIVES = [
  'EditedDocuments',
  'SettledChanges',
  'TypedDocument',
  'QueuedFlag',
  'DroppedFlags',
  'DraftedAccess',
  'Offered',
  'Withdrew',
] as const;

export const WorkKey = Component.sharedKey({
  name: 'Work',
  schema: Work,
  message: WorkMessage,
  receives: RECEIVES,
});
