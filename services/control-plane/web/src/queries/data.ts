/**
 * What a stage's data is made of: its table's collections, its file stores, and how much each holds.
 * The documents and files themselves are in `documents.ts` and `files.ts`.
 */
import { DataCollections, StorageUsageResponse } from '@ericminassian/platform-core';
import { Effect, Layer, Schema } from 'effect';
import { Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ConsoleTag, DataTag, stageArgs } from './window.ts';

/** Reads of files: an upload and a delete read them again. */
export const FilesTag = Query.Tag('files');

export class ListCollections extends Query.Service<ListCollections>()('console/data/ListCollections', {
  args: stageArgs,
  success: DataCollections,
  error: ApiFailure,
  staleTime: '30 seconds',
  tags: [ConsoleTag, DataTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }) =>
          call(api.manage.collections({ params: { app }, query: { stage } })),
    ),
  );
}

export const Stores = Schema.Struct({
  stores: Schema.Array(Schema.String),
  public: Schema.Array(Schema.String),
});

/** The stage's declared file stores, and which of them the edge serves to anyone. */
export class ListStores extends Query.Service<ListStores>()('console/data/ListStores', {
  args: stageArgs,
  success: Stores,
  error: ApiFailure,
  staleTime: '1 minute',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage }) =>
          // Without `store`, the endpoint answers the declared stores.
          Effect.map(call(api.manage.storage({ params: { app }, query: { stage } })), (r) =>
            'stores' in r ? { stores: r.stores, public: r.public ?? [] } : { stores: [], public: [] },
          ),
    ),
  );
}

/**
 * Every store's files and bytes, or one store's, with its largest folders; `prefix` counts one folder
 * of it. A store past 50,000 files is counted in part.
 */
export class GetStorageUsage extends Query.Service<GetStorageUsage>()('console/data/GetStorageUsage', {
  args: {
    ...stageArgs,
    store: Schema.optional(Schema.String),
    prefix: Schema.optional(Schema.String),
  },
  success: StorageUsageResponse,
  error: ApiFailure,
  staleTime: '1 minute',
  tags: [ConsoleTag, FilesTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, store, prefix }) =>
          call(
            api.manage.storageUsage({
              params: { app },
              query: {
                stage,
                ...(store === undefined ? {} : { store }),
                ...(prefix === undefined ? {} : { prefix }),
              },
            }),
          ),
    ),
  );
}

export const DataLive = Layer.mergeAll(ListCollections.layer, ListStores.layer, GetStorageUsage.layer);
