/**
 * What the data editor has at this moment, from its state, its reads and the queue: the rows and
 * columns on screen, how they were read, and what may be done to them. Its update, its view and its
 * open documents each ask, so the costly parts (`rows.ts`) are kept from one answer to the next.
 */
import {
  CollectionDefinition,
  type DataDocument,
  type DataQueryResponse,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Option, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import type { Query } from 'effect/ui';
import { type Change, isNew } from '#domain/change';
import {
  codeOf,
  DataQuery,
  isGet,
  type KeyPath,
  pathOf,
  queryForId,
  SCAN_ASKS,
  unanswered,
} from '#domain/data-query';
import { documentId, readOnlyWhy, type Structure } from '#domain/documents';
import { type ApiFailure, failureOf } from '#domain/errors';
import { PAGE } from '../../queries/documents.ts';
import type { Sort } from '../../ui/table.ts';
import type { EditorModel } from './editorModel.ts';
import type { PlanState } from './plan.ts';
import {
  changesById,
  type Column,
  columnsOf,
  findRow,
  hiddenAtFirst,
  type Row,
  rowOf,
  rowsOf,
  structureFor,
} from './rows.ts';

const Size = Schema.Struct({ documents: Schema.Finite, bytes: Schema.Finite });

export const EditorProps = Schema.Struct({
  app: AppName,
  stage: StageName,
  collection: Schema.String,
  /** Whether the stage's collections have been read: until then there's no telling its keys. */
  known: Schema.Boolean,
  definition: Schema.optional(CollectionDefinition),
  /** The definition isn't the live deployment's, so nothing's written by it. */
  outdated: Schema.optional(Schema.Boolean),
  /** The documents it has, when they've been counted. */
  size: Schema.optional(Schema.Struct({ ...Size.fields, exact: Schema.Boolean })),
  /** The stage's whole table, which a scan reads. */
  table: Schema.optional(Size),
  query: DataQuery,
  /** The document that's open: its id, its own name in a link, or a new one's place in the queue. */
  item: Schema.optional(Schema.String),
});
export type EditorProps = typeof EditorProps.Type;

export type Documents = AsyncResult.AsyncResult<
  {
    readonly pages: ReadonlyArray<DataQueryResponse>;
    readonly items: ReadonlyArray<DataDocument>;
    readonly more: Query.More<ApiFailure>;
  },
  ApiFailure
>;

interface ReadFrom {
  readonly props: EditorProps;
  readonly model: Pick<EditorModel, 'written'>;
  readonly documents: Documents;
  readonly found: AsyncResult.AsyncResult<DataDocument | null, ApiFailure>;
}
export interface NowFrom extends ReadFrom {
  readonly model: EditorModel;
  readonly queued: Readonly<Record<string, ReadonlyArray<Change>>>;
}

const NO_DOCUMENTS: ReadonlyArray<DataDocument> = [];
const NO_CHANGES: ReadonlyArray<Change> = [];
const NO_FIELDS: ReadonlyArray<string> = [];
const END = { _tag: 'End' } as const;

export const keyOfQuery = (query: DataQuery): string => JSON.stringify(query);

/** The key a query reads by, if it does, whether its values are all there or not. */
const pathNow = ({ query, definition }: EditorProps): KeyPath | undefined => pathOf(query, definition);

/** Whether the scan would read a large table to look for a few documents: that's asked first. */
const asksFirst = (props: EditorProps, confirmed: string | null): boolean =>
  props.known &&
  pathNow(props) === undefined &&
  (props.query.filters?.length ?? 0) > 0 &&
  props.table !== undefined &&
  props.table.documents > SCAN_ASKS &&
  confirmed !== keyOfQuery(props.query);

/** What to read now; nothing while a key's value is missing, or a scan waits to be agreed to. */
export const readable = (props: EditorProps, confirmed: string | null): boolean => {
  const { query, known } = props;
  // Before the definition is here, a query that names every value it takes can go ahead; one with a
  // filter could turn out to be a scan that asks.
  if (!known) {
    const values = Object.values(query.partition ?? {});
    return query.partition === undefined && query.index === undefined
      ? (query.filters?.length ?? 0) === 0
      : values.length > 0 && values.every((v) => v !== '');
  }
  return unanswered(query, pathNow(props)) === undefined && !asksFirst(props, confirmed);
};

/** The key a link's document is read by, when the rows don't have it. */
export const findFor = (props: EditorProps): DataQuery | undefined =>
  props.item === undefined || isNew(props.item) || !props.known
    ? undefined
    : queryForId(props.item, props.definition);

/** The document a link names, when it was looked up by its key. */
const lookedUp = (
  { props, found }: Pick<ReadFrom, 'props' | 'found'>,
  structure: Structure,
): Row | undefined => {
  const document = found.waiting ? undefined : Option.getOrUndefined(AsyncResult.value(found));
  return document == null || props.item === undefined
    ? undefined
    : findRow([rowOf(props.collection, document)], props.item, structure);
};

/** A document outside these rows, as it was saved. */
const writtenRow = (
  collection: string,
  documents: ReadonlyArray<DataDocument>,
  id: string,
): Row | undefined => {
  const document = documents.find((d) => documentId(collection, d.key) === id);
  return document === undefined ? undefined : rowOf(collection, document);
};

/** The stored documents, without what's queued on them: a row for an id, or for a link's name. */
export function storedOf(from: ReadFrom): {
  readonly structure: Structure;
  readonly sourceOf: (id: string) => Row | undefined;
} {
  const { props, model, documents } = from;
  const items = Option.getOrUndefined(AsyncResult.value(documents))?.items ?? NO_DOCUMENTS;
  const structure = structureFor(props.definition, items);
  const rows = [...model.written.documents, ...items].map((d) => rowOf(props.collection, d));
  return {
    structure,
    sourceOf: (id) =>
      findRow(rows, id, structure) ?? (id === props.item ? lookedUp(from, structure) : undefined),
  };
}

export interface Now {
  readonly path: KeyPath | undefined;
  /** One document at most. */
  readonly get: boolean;
  /** The key field without a value. */
  readonly missing: string | undefined;
  readonly asks: boolean;
  /** Nothing to draw yet. */
  readonly loading: boolean;
  /** The rows are the last query's, while this one is read. */
  readonly stale: boolean;
  /** Why there's nothing to draw. */
  readonly failure: ApiFailure | undefined;
  readonly documents: ReadonlyArray<DataDocument>;
  readonly more: Query.More<ApiFailure>;
  readonly structure: Structure;
  readonly hidden: ReadonlyArray<string>;
  readonly columns: ReadonlyArray<Column>;
  readonly rows: ReadonlyArray<Row>;
  readonly changes: ReadonlyMap<string, Change>;
  readonly queued: ReadonlyArray<Change>;
  readonly readOnly: ReturnType<typeof readOnlyWhy>;
  readonly plan: PlanState;
  /** The order of the rows, for the header that shows it. */
  readonly sorted: Sort | null;
  /** How many documents the read has in all, when that's known. */
  readonly total: { readonly documents: number; readonly exact: boolean } | undefined;
  /** The open document's row. */
  readonly open: Row | undefined;
  /** The open document isn't here: it's being looked for, couldn't be, or there's none. */
  readonly absent: 'looking' | 'failed' | 'none' | undefined;
}

export function nowOf({ props, model, documents: result, found, queued: all }: NowFrom): Now {
  const { collection, definition, query, known, size, table, item } = props;
  const path = pathNow(props);
  const missing = known ? unanswered(query, path) : undefined;
  const asks = asksFirst(props, model.confirmed);
  const runs = readable(props, model.confirmed);
  const value = runs ? Option.getOrUndefined(AsyncResult.value(result)) : undefined;
  const failure = runs && value === undefined ? failureOf(result) : undefined;
  const stale = value !== undefined && result.waiting && model.query !== keyOfQuery(query);
  const documents = value?.items ?? NO_DOCUMENTS;
  const more = value?.more ?? END;
  const structure = structureFor(definition, documents);
  const hidden = model.hidden ?? hiddenOf(structure);
  const queued = all[collection] ?? NO_CHANGES;
  const changes = changesById(queued);
  const rows = rowsOf({ collection, documents, written: model.written, changes: queued, sort: model.sort });
  const get = isGet(query, path);
  const filtered = (query.filters?.length ?? 0) > 0;
  const scanning = path === undefined;
  const ended = value !== undefined && more._tag === 'End';
  const here =
    item === undefined
      ? undefined
      : (findRow(rows, item, structure) ??
        writtenRow(props.collection, model.written.documents, item) ??
        lookedUp({ props, found }, structure));
  const waits = known && missing === undefined && !asks && value === undefined && failure === undefined;
  return {
    path,
    get,
    missing,
    asks,
    // Documents drawn before the definition would move over once it says which fields are the key.
    loading: known ? waits : failure === undefined,
    stale,
    failure,
    documents,
    more,
    structure,
    hidden,
    columns: columnsOf(structure, hidden),
    rows,
    changes,
    queued,
    readOnly: known ? readOnlyWhy(definition, props.outdated) : undefined,
    plan: {
      collection,
      query,
      definition,
      structure,
      pages: stale ? undefined : value?.pages,
      loading: result.waiting,
      failed: failure !== undefined,
      found: documents.length,
      more: more._tag !== 'End',
      table,
      asks,
      searching: more._tag === 'Loading' && model.asked > 0 && !model.stopped,
      code: known ? codeOf(collection, query, definition, PAGE) : undefined,
    },
    sorted:
      model.sort ??
      (path === undefined || get || path.sort[0] === undefined
        ? null
        : { key: path.sort[0], desc: query.reverse === true }),
    total:
      ended || (value !== undefined && get)
        ? { documents: documents.length, exact: true }
        : scanning && !filtered && size !== undefined
          ? { documents: Math.max(size.documents, documents.length), exact: size.exact }
          : undefined,
    open: here,
    absent:
      item === undefined || here !== undefined
        ? undefined
        : !known || waits || found.waiting
          ? 'looking'
          : AsyncResult.isFailure(found)
            ? 'failed'
            : 'none',
  };
}

let lastHidden: { readonly structure: Structure; readonly hidden: ReadonlyArray<string> } | undefined;
const hiddenOf = (structure: Structure): ReadonlyArray<string> => {
  if (lastHidden?.structure === structure) return lastHidden.hidden;
  const hidden = hiddenAtFirst(structure);
  lastHidden = { structure, hidden: hidden.length === 0 ? NO_FIELDS : hidden };
  return lastHidden.hidden;
};
