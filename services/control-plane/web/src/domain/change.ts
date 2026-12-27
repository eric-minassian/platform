/** A change queued on a document: what the data editor asks for, and this tab keeps until it's saved. */
import { DocumentKey } from '@ericminassian/platform-core';
import { Equal, Schema } from 'effect';

const DocumentRecord = Schema.Record(Schema.String, Schema.Unknown);

/**
 * `base` is the document as the person saw it, which a save holds the table to: the server refuses it
 * when what's changed isn't that any more.
 */
export const Change = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('update'),
    id: Schema.String,
    key: DocumentKey,
    base: DocumentRecord,
    set: DocumentRecord,
    remove: Schema.Array(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal('insert'), id: Schema.String, document: DocumentRecord }),
  Schema.Struct({
    kind: Schema.Literal('delete'),
    id: Schema.String,
    key: DocumentKey,
    base: DocumentRecord,
  }),
]);
export type Change = typeof Change.Type;
export type Update = Extract<Change, { kind: 'update' }>;

/** An id no stored document has: a new one's, until it's saved. */
export const newId = (n: number): string => `+${n}`;
export const isNew = (id: string): boolean => /^\+\d+$/.test(id);
/** The first number no new document in the queue has. */
export const nextNew = (queued: ReadonlyArray<Change>): number =>
  1 + Math.max(0, ...queued.filter((c) => isNew(c.id)).map((c) => Number(c.id.slice(1))));

/** What a change asks of each field, whichever kind it is. */
const asks = (change: Change | null): Readonly<Record<string, unknown>> =>
  change === null || change.kind === 'delete'
    ? {}
    : change.kind === 'insert'
      ? change.document
      : { ...change.set, ...Object.fromEntries(change.remove.map((field) => [field, null])) };

/** The first field two changes to one document ask something else of: where an edit was made. */
export const editedField = (before: Change | null, after: Change | null): string | undefined => {
  const [was, now] = [asks(before), asks(after)];
  return [...Object.keys(now), ...Object.keys(was)].find((field) => !Equal.equals(was[field], now[field]));
};
