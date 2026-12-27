/**
 * A collection's documents, read as a query says and saved in one go.
 */
import { DataDocument, DataQueryResponse, DataWrite, DocumentKey } from '@ericminassian/platform-core';
import { AppName, type Conflict, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Layer, Option, Schema } from 'effect';
import { Command, Query } from 'effect/ui';
import { DataQuery } from '#domain/data-query';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ActivityTag, ConsoleTag, DataTag, IssuesTag } from './window.ts';

const collectionArgs = { app: AppName, stage: StageName, collection: Schema.String };

/** Documents a page of a read holds. */
export const PAGE = 50;

/** A collection's documents as `query` reads them, a page at a time, each page with what it cost. */
export class QueryData extends Query.InfiniteService<QueryData>()('console/data/QueryData', {
  args: { ...collectionArgs, query: DataQuery },
  page: DataQueryResponse,
  items: (page) => page.documents,
  key: ({ key }) => `${key.pk} ${key.sk}`,
  error: ApiFailure,
  cursor: Schema.String,
  next: (last) => Option.fromNullishOr(last.cursor),
  staleTime: '30 seconds',
  tags: [ConsoleTag, DataTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, collection, query }, cursor) =>
          call(
            api.manage.queryData({
              params: { app },
              query: { stage },
              payload: {
                ...query,
                collection,
                limit: PAGE,
                ...Option.match(cursor, { onNone: () => ({}), onSome: (c) => ({ cursor: c }) }),
              },
            }),
          ),
    ),
  );
}

/** One document by its key, for a link to one the read on screen doesn't have. Null when there's none. */
export class FindDocument extends Query.Service<FindDocument>()('console/data/FindDocument', {
  args: { ...collectionArgs, query: DataQuery },
  success: Schema.NullOr(DataDocument),
  error: ApiFailure,
  staleTime: '30 seconds',
  tags: [ConsoleTag, DataTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, collection, query }) =>
          Effect.map(
            call(
              api.manage.queryData({
                params: { app },
                query: { stage },
                payload: { ...query, collection, limit: 1 },
              }),
            ),
            ({ documents }) => documents[0] ?? null,
          ),
    ),
  );
}

/** Pages of a read an export takes at most, and documents in each. */
const EXPORT_PAGES = 50;
const EXPORT_PAGE = 200;

/** Every document a read finds, for a file: whether it stopped before the end says `whole`. */
export class ReadAll extends Command.Service<ReadAll>()('console/data/ReadAll', {
  args: { ...collectionArgs, query: DataQuery },
  success: Schema.Struct({ documents: Schema.Array(DataDocument), whole: Schema.Boolean }),
  error: ApiFailure,
}) {
  static readonly layer = this.toLayer(
    Effect.map(ConsoleClient, ({ api, call }) =>
      Effect.fnUntraced(function* ({ app, stage, collection, query }) {
        const documents: Array<DataDocument> = [];
        let cursor: string | undefined;
        for (let page = 0; page < EXPORT_PAGES; page++) {
          const read = yield* call(
            api.manage.queryData({
              params: { app },
              query: { stage },
              payload: {
                ...query,
                collection,
                limit: EXPORT_PAGE,
                ...(cursor === undefined ? {} : { cursor }),
              },
            }),
          );
          documents.push(...read.documents);
          cursor = read.cursor;
          if (cursor === undefined) break;
        }
        return { documents, whole: cursor === undefined };
      }),
    ),
  );
}

/** What became of a save: written, or stopped by documents that changed since (`current`, `gone`). */
export const Written = Schema.Union([
  Schema.TaggedStruct('Saved', { documents: Schema.Array(DataDocument), activity: Schema.String }),
  Schema.TaggedStruct('Conflicted', {
    /** `changed` since they were read, or `exists` for a new one's key. */
    code: Schema.Literals(['changed', 'exists']),
    message: Schema.String,
    current: Schema.Array(DataDocument),
    gone: Schema.Array(DocumentKey),
  }),
]);
export type Written = typeof Written.Type;

const documentsIn = Schema.decodeUnknownOption(Schema.Array(DataDocument));
const keysIn = Schema.decodeUnknownOption(Schema.Array(DocumentKey));

/**
 * Saves changes to one collection's documents, all or none. The documents aren't read again at once:
 * DynamoDB may answer a read this soon with what was there before (`RereadData`, in `shell/Work.ts`).
 */
export class WriteData extends Command.Service<WriteData>()('console/data/WriteData', {
  args: { ...collectionArgs, writes: Schema.Array(DataWrite) },
  success: Written,
  error: ApiFailure,
  invalidates: () => [ActivityTag, IssuesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, collection, writes }) =>
          call(
            api.manage.writeData({ params: { app }, query: { stage }, payload: { collection, writes } }).pipe(
              Effect.map((saved): Written => ({ _tag: 'Saved', ...saved })),
              Effect.catchTag('Conflict', (e): Effect.Effect<Written, Conflict> =>
                e.code === 'changed' || e.code === 'exists'
                  ? Effect.succeed({
                      _tag: 'Conflicted',
                      code: e.code,
                      message: e.message,
                      current: Option.getOrElse(documentsIn(e.current), () => []),
                      gone: Option.getOrElse(keysIn(e.gone), () => []),
                    })
                  : Effect.fail(e),
              ),
            ),
          ),
    ),
  );
}

export const DocumentsLive = Layer.mergeAll(
  QueryData.layer,
  FindDocument.layer,
  ReadAll.layer,
  WriteData.layer,
);
