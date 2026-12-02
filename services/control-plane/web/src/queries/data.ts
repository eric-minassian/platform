/**
 * Read-only looks at a stage's data: its table's collections and their items
 * a page at a time, its file stores and their files under a prefix, and a
 * short-lived link to download one file.
 */
import { DataCollections, StoredObjectInfo, UrlResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Option, Schema } from 'effect';
import { Command, Query } from 'effect/ui';
import { ApiFailure } from '#domain/errors';
import { ConsoleClient } from '../api/ConsoleClient.ts';
import { ConsoleTag } from './window.ts';

const stageArgs = { app: AppName, stage: StageName };

export class ListCollections extends Query.Service<ListCollections>()('console/data/ListCollections', {
  args: stageArgs,
  success: DataCollections,
  error: ApiFailure,
  staleTime: '30 seconds',
  tags: [ConsoleTag],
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

export const Item = Schema.Record(Schema.String, Schema.Unknown);
export type Item = typeof Item.Type;

/** An item's table key (`_key`, `{ pk, sk }`), which the API adds to every record. */
export const itemKey = (item: Item): string | undefined =>
  item['_key'] === undefined ? undefined : JSON.stringify(item['_key']);

const ItemsPage = Schema.Struct({ items: Schema.Array(Item), cursor: Schema.optional(Schema.String) });

/** A collection's items, optionally within one partition, a page at a time. */
export class ListItems extends Query.InfiniteService<ListItems>()('console/data/ListItems', {
  args: { ...stageArgs, collection: Schema.String, partition: Schema.optional(Schema.String) },
  page: ItemsPage,
  items: (page) => page.items,
  key: (item) => itemKey(item) ?? JSON.stringify(item),
  error: ApiFailure,
  cursor: Schema.String,
  next: (last) => Option.fromNullishOr(last.cursor),
  staleTime: '30 seconds',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, collection, partition }, cursor) =>
          call(
            api.manage.items({
              params: { app },
              query: {
                stage,
                collection,
                ...(partition === undefined ? {} : { partition }),
                ...Option.match(cursor, { onNone: () => ({}), onSome: (c) => ({ cursor: c }) }),
              },
            }),
          ),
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

const ObjectsPage = Schema.Struct({
  objects: Schema.Array(StoredObjectInfo),
  cursor: Schema.optional(Schema.String),
});

/** A store's files whose keys start with `prefix`, a page at a time. */
export class ListObjects extends Query.InfiniteService<ListObjects>()('console/data/ListObjects', {
  args: { ...stageArgs, store: Schema.String, prefix: Schema.optional(Schema.String) },
  page: ObjectsPage,
  items: (page) => page.objects,
  key: (object) => object.key,
  error: ApiFailure,
  cursor: Schema.String,
  next: (last) => Option.fromNullishOr(last.cursor),
  staleTime: '30 seconds',
  tags: [ConsoleTag],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, store, prefix }, cursor) =>
          // With `store`, the endpoint answers a listing.
          Effect.map(
            call(
              api.manage.storage({
                params: { app },
                query: {
                  stage,
                  store,
                  ...(prefix === undefined ? {} : { prefix }),
                  ...Option.match(cursor, { onNone: () => ({}), onSome: (c) => ({ cursor: c }) }),
                },
              }),
            ),
            (r) =>
              'objects' in r
                ? { objects: r.objects, ...(r.cursor === undefined ? {} : { cursor: r.cursor }) }
                : { objects: [] },
          ),
    ),
  );
}

/** A short-lived link to one file. */
export class GetObjectUrl extends Command.Service<GetObjectUrl>()('console/data/GetObjectUrl', {
  args: { ...stageArgs, store: Schema.String, key: Schema.String },
  success: UrlResponse,
  error: ApiFailure,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ConsoleClient,
      ({ api, call }) =>
        ({ app, stage, store, key }) =>
          call(api.manage.storageUrl({ params: { app }, query: { stage, store, key } })),
    ),
  );
}

/** Opens `url` in a new tab: a download link. */
export const OpenUrl = Command.make('OpenUrl', { args: { url: Schema.String } }, ({ url }) =>
  Effect.sync(() => {
    globalThis.open?.(url, '_blank', 'noopener');
  }),
);
