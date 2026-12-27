/**
 * What's in a file store: read by folder, linked to, checked before an upload, and deleted.
 */
import { STORAGE_UPLOAD_MAX, StoredObject, StoredObjectInfo } from '@ericminassian/platform-core';
import { AppName, type Conflict, StageName } from '@ericminassian/platform-core/platform-api';
import { Array as Arr, Effect, Layer, Option, Schema } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { Command, Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { FilesTag } from './data.ts';
import { ActivityTag, ConsoleTag } from './window.ts';

const fileArgs = { app: AppName, stage: StageName, store: Schema.String };

const FolderPage = Schema.Struct({
  objects: Schema.Array(StoredObjectInfo),
  folders: Schema.Array(Schema.String),
  cursor: Schema.optional(Schema.String),
  /**
   * How many files the folder has, or the search found; not said in the keys' order, which reads no further
   * than the page.
   */
  found: Schema.optional(Schema.Struct({ files: Schema.Finite, exact: Schema.Boolean })),
});

export const FileOrder = Schema.Literals(['newest', 'largest', 'name']);
export type FileOrder = typeof FileOrder.Type;

/** What's right under a folder (`items/`, or `''`), a page at a time: its folders by name, then its files. */
export class ListFolder extends Query.InfiniteService<ListFolder>()('console/data/ListFolder', {
  args: {
    ...fileArgs,
    prefix: Schema.String,
    order: FileOrder,
    find: Schema.String,
    /** With each file's type and what wrote it, which take longer to answer. */
    details: Schema.Boolean,
  },
  page: FolderPage,
  items: (page) => page.objects,
  key: (object) => object.key,
  error: ApiFailure,
  cursor: Schema.String,
  next: (last) => Option.fromNullishOr(last.cursor),
  staleTime: '30 seconds',
  tags: [ConsoleTag, FilesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, store, prefix, order, find, details }, cursor) =>
          // With `store`, the endpoint answers a listing.
          Effect.map(
            call(
              api.manage.storage({
                params: { app },
                query: {
                  stage,
                  store,
                  folders: '1',
                  links: '1',
                  ...(details ? { details: '1' as const } : {}),
                  ...(prefix === '' ? {} : { prefix }),
                  ...(order === 'name' ? {} : { sort: order }),
                  ...(find === '' ? {} : { find }),
                  ...Option.match(cursor, { onNone: () => ({}), onSome: (c) => ({ cursor: c }) }),
                },
              }),
            ),
            (r) =>
              'objects' in r
                ? {
                    objects: r.objects,
                    folders: r.folders ?? [],
                    ...(r.cursor === undefined ? {} : { cursor: r.cursor }),
                    ...(r.found === undefined ? {} : { found: r.found }),
                  }
                : { objects: [], folders: [] },
          ),
    ),
  );
}

/** One file: its type, what wrote it, and a five-minute link to it. */
export class GetFile extends Query.Service<GetFile>()('console/data/GetFile', {
  args: { ...fileArgs, key: Schema.String },
  success: StoredObject,
  error: ApiFailure,
  // Its link works for five minutes; an open file's is replaced before it stops.
  staleTime: '4 minutes',
  refetchInterval: '4 minutes',
  tags: [ConsoleTag, FilesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, store, key }) =>
          call(api.manage.storageObject({ params: { app }, query: { stage, store, key } })),
    ),
  );
}

/** Bytes of a text file its preview reads. */
export const PREVIEW_BYTES = 2048;

/** How a text file starts. */
export class ReadFileStart extends Query.Service<ReadFileStart>()('console/data/ReadFileStart', {
  args: { ...fileArgs, key: Schema.String },
  success: Schema.String,
  error: ApiFailure,
  staleTime: '4 minutes',
  tags: [ConsoleTag, FilesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { api, call } = yield* ConsoleClient;
      const http = yield* HttpClient.HttpClient;
      return ({ app, stage, store, key }) =>
        Effect.gen(function* () {
          const { url } = yield* call(
            api.manage.storageUrl({ params: { app }, query: { stage, store, key } }),
          );
          const response = yield* call(
            http.get(url, { headers: { range: `bytes=0-${PREVIEW_BYTES - 1}` } }).pipe(
              Effect.flatMap(HttpClientResponse.filterStatusOk),
              Effect.flatMap((r) => r.arrayBuffer),
              // The bucket gets what its CORS rules know, not this page's trace.
              Effect.provideService(HttpClient.TracerPropagationEnabled, false),
            ),
          );
          // Its last character may be cut in two.
          return new TextDecoder().decode(response.slice(0, PREVIEW_BYTES)).replace(/\uFFFD$/, '');
        });
    }),
  );
}

const linkArgs = { ...fileArgs, keys: Schema.Array(Schema.String), download: Schema.Boolean };

/** Links to files, each good for five minutes, in the order asked: to open them, or for a `download`. */
export class GetFileLinks extends Command.Service<GetFileLinks>()('console/data/GetFileLinks', {
  args: linkArgs,
  success: Schema.Array(Schema.String),
  error: ApiFailure,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, store, keys, download }) =>
          Effect.forEach(
            keys,
            (key) =>
              Effect.map(
                call(
                  api.manage.storageUrl({
                    params: { app },
                    query: { stage, store, key, ...(download ? { download: '1' as const } : {}) },
                  }),
                ),
                ({ url }) => url,
              ),
            { concurrency: 6 },
          ),
    ),
  );
}

const NewFile = Schema.Struct({
  key: Schema.String,
  size: Schema.Int,
  type: Schema.optional(Schema.String),
});

const objectsIn = Schema.decodeUnknownOption(Schema.Array(StoredObjectInfo));

/** Which of these files are there already, as they are now: what an upload of them would replace. */
export class FindReplaced extends Command.Service<FindReplaced>()('console/data/FindReplaced', {
  args: { ...fileArgs, files: Schema.Array(NewFile) },
  success: Schema.Array(StoredObjectInfo),
  error: ApiFailure,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, store, files }) =>
          Effect.map(
            Effect.forEach(Arr.chunksOf(files, STORAGE_UPLOAD_MAX), (some) =>
              call(
                // Asked for as new files, it refuses with those that aren't.
                api.manage
                  .storageUpload({ params: { app }, query: { stage }, payload: { store, files: some } })
                  .pipe(
                    Effect.as([]),
                    Effect.catchTag(
                      'Conflict',
                      (e): Effect.Effect<ReadonlyArray<StoredObjectInfo>, Conflict> =>
                        Option.match(objectsIn(e.current), {
                          onNone: () => Effect.fail(e),
                          onSome: Effect.succeed,
                        }),
                    ),
                  ),
              ),
            ),
            (found) => found.flat(),
          ),
    ),
  );
}

/** Files one request deletes. */
const DELETE_MAX = 200;

export class DeleteFiles extends Command.Service<DeleteFiles>()('console/data/DeleteFiles', {
  args: { ...fileArgs, keys: Schema.Array(Schema.String) },
  error: ApiFailure,
  invalidates: () => [FilesTag, ActivityTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, store, keys }) =>
          Effect.forEach(
            Arr.chunksOf(keys, DELETE_MAX),
            (some) =>
              call(
                api.manage.storageDelete({
                  params: { app },
                  query: { stage },
                  payload: { store, keys: some },
                }),
              ),
            { discard: true },
          ),
    ),
  );
}

export const FilesLive = Layer.mergeAll(
  ListFolder.layer,
  GetFile.layer,
  ReadFileStart.layer,
  GetFileLinks.layer,
  FindReplaced.layer,
  DeleteFiles.layer,
);
