/**
 * Read-only data browser over an app stage's table and storage prefix.
 *
 * Assumes the SDK's single-table layout: every item has `_c` (collection
 * name) and `pk = <collection>#<partition values>`; internal key attributes
 * are `pk`, `sk`, `gsi{1,2,3}pk`, `gsi{1,2,3}sk`.
 */
import {
  type DataCollections,
  type DataPage,
  names,
  RATE_LIMIT_PK_PREFIX,
  type StoredObjectInfo,
} from '@ericminassian/platform-core';
import { BadRequest, NotFound } from '@ericminassian/platform-core/platform-api';
import { Context, Effect, Layer, Option, Schema, Stream } from 'effect';
import { Aws } from './aws/clients.ts';
import { AwsError, tryAws } from './aws/error.ts';
import { Settings } from './config.ts';

/** A store of a stage; a public one's files are under the public prefix. */
export interface StoreRef {
  readonly app: string;
  readonly stage: string;
  readonly store: string;
  readonly public: boolean;
}

const storePrefix = (s: StoreRef) =>
  s.public
    ? names.publicStoragePrefix(s.app, s.stage, s.store)
    : names.storagePrefix(s.app, s.stage, s.store);

const INTERNAL = new Set(['pk', 'sk', 'gsi1pk', 'gsi1sk', 'gsi2pk', 'gsi2sk', 'gsi3pk', 'gsi3sk', '_c']);

/** An item as the browser shows it: internal attributes dropped, its key kept under `_key`. */
export function cleanItem(item: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) if (!INTERNAL.has(k)) out[k] = v;
  out._key = { pk: item.pk, sk: item.sk };
  return out;
}

const encodeCursor = (k: Record<string, unknown> | undefined) =>
  k ? Buffer.from(JSON.stringify(k)).toString('base64url') : undefined;

/**
 * A page's cursor: the key DynamoDB stopped at (an app table's `pk` and `sk`),
 * as base64url JSON. It goes back to DynamoDB as `ExclusiveStartKey`, so
 * anything else is refused rather than passed on.
 */
const Cursor = Schema.StringFromBase64Url.pipe(
  Schema.decodeTo(Schema.fromJsonString(Schema.Struct({ pk: Schema.String, sk: Schema.String }))),
);
const decodeCursor = Schema.decodeUnknownEffect(Cursor);

/**
 * A stage has no table when its app has `db` off or it was never deployed:
 * DynamoDB answers ResourceNotFoundException, which callers turn into an answer.
 */
const noTable = AwsError.is('ResourceNotFoundException');

export interface StorageListing {
  readonly objects: ReadonlyArray<StoredObjectInfo>;
  readonly cursor?: string;
}

export class DataBrowser extends Context.Service<
  DataBrowser,
  {
    /** Distinct collection names with approximate counts (from a bounded scan sample). */
    collections(app: string, stage: string): Effect.Effect<DataCollections>;
    /** A page of one collection, or of one partition of it. */
    items(options: {
      readonly app: string;
      readonly stage: string;
      readonly collection: string;
      readonly partition?: string | undefined;
      readonly cursor?: string | undefined;
      readonly limit?: number | undefined;
    }): Effect.Effect<DataPage, BadRequest | NotFound>;
    storage(
      options: StoreRef & { readonly prefix?: string | undefined; readonly cursor?: string | undefined },
    ): Effect.Effect<StorageListing>;
    /** A presigned GET valid for five minutes. */
    downloadUrl(options: StoreRef & { readonly key: string }): Effect.Effect<string>;
  }
>()('@ericminassian/platform-control-plane/DataBrowser') {
  static readonly layer: Layer.Layer<DataBrowser, never, Aws | Settings> = Layer.effect(
    DataBrowser,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const settings = yield* Settings;

      const tableOf = (app: string, stage: string) => aws.ddb.table(Effect.succeed(names.table(app, stage)));

      const collections = Effect.fn('DataBrowser.collections')(
        function* (app: string, stage: string) {
          const counts = new Map<string, number>();
          // A sample: pages until 5,000 items were read (before the filter).
          let scanned = 0;
          yield* tableOf(app, stage)
            .scanPages({
              ProjectionExpression: '#c',
              // Rate-limit counters aren't documents: one per client, they'd crowd the sample.
              FilterExpression: 'NOT begins_with(#pk, :rl)',
              ExpressionAttributeNames: { '#c': '_c', '#pk': 'pk' },
              ExpressionAttributeValues: { ':rl': RATE_LIMIT_PK_PREFIX },
              Limit: 1000,
            })
            .pipe(
              Stream.takeUntil((page) => (scanned += page.scanned) >= 5000),
              Stream.runForEach((page) =>
                Effect.sync(() => {
                  for (const i of page.items) {
                    const c = typeof i._c === 'string' ? i._c : '(untyped)';
                    counts.set(c, (counts.get(c) ?? 0) + 1);
                  }
                }),
              ),
            );
          const found = [...counts]
            .map(([name, sampled]) => ({ name, sampled }))
            .toSorted((a, b) => a.name.localeCompare(b.name));
          return { database: true, collections: found } satisfies DataCollections;
        },
        Effect.catchIf(noTable, () => Effect.succeed<DataCollections>({ database: false, collections: [] })),
        Effect.orDie,
      );

      const items = Effect.fn('DataBrowser.items')(
        function* (options: {
          readonly app: string;
          readonly stage: string;
          readonly collection: string;
          readonly partition?: string | undefined;
          readonly cursor?: string | undefined;
          readonly limit?: number | undefined;
        }) {
          const Limit = Math.min(options.limit ?? 50, 200);
          const start =
            options.cursor === undefined
              ? undefined
              : yield* decodeCursor(options.cursor).pipe(
                  Effect.mapError(() => BadRequest.of('invalid cursor')),
                );
          const res = yield* tableOf(options.app, options.stage)
            .queryPage(
              {
                KeyConditionExpression: 'pk = :pk',
                ExpressionAttributeValues: { ':pk': `${options.collection}#${options.partition}` },
                Limit,
              },
              start,
            )
            .pipe(
              Effect.catchIf(noTable, () =>
                Effect.fail(
                  new NotFound({
                    code: 'not_found',
                    message: `${options.app}/${options.stage} has no database; set db: true in plat.config.ts and deploy`,
                  }),
                ),
              ),
            );
          const cursor = encodeCursor(Option.getOrUndefined(res.next));
          return {
            items: res.items.map(cleanItem),
            ...(cursor ? { cursor } : {}),
          } satisfies DataPage;
        },
        Effect.catchTag('AwsError', Effect.die),
      );

      const storage = Effect.fn('DataBrowser.storage')(function* (
        options: StoreRef & {
          readonly prefix?: string | undefined;
          readonly cursor?: string | undefined;
        },
      ) {
        const { storageBucket } = yield* settings.runtime;
        const base = storePrefix(options);
        const res = yield* aws.s3.send(
          (m) =>
            new m.ListObjectsV2Command({
              Bucket: storageBucket,
              Prefix: base + (options.prefix ?? ''),
              MaxKeys: 200,
              ...(options.cursor ? { ContinuationToken: options.cursor } : {}),
            }),
        );
        return {
          objects: (res.Contents ?? []).map((o) => ({
            key: (o.Key ?? '').slice(base.length),
            size: o.Size ?? 0,
            ...(o.LastModified ? { lastModified: o.LastModified.toISOString() } : {}),
          })),
          ...(res.NextContinuationToken ? { cursor: res.NextContinuationToken } : {}),
        } satisfies StorageListing;
      }, Effect.orDie);

      const downloadUrl = Effect.fn('DataBrowser.downloadUrl')(function* (
        options: StoreRef & { readonly key: string },
      ) {
        const { storageBucket } = yield* settings.runtime;
        if (options.key.includes('..')) return yield* Effect.die(new Error('invalid key'));
        const [client, s3, { getSignedUrl }] = yield* Effect.all([
          aws.s3.client,
          aws.s3.package,
          Effect.promise(() => import('@aws-sdk/s3-request-presigner')),
        ]);
        return yield* tryAws(() =>
          getSignedUrl(
            client,
            new s3.GetObjectCommand({ Bucket: storageBucket, Key: storePrefix(options) + options.key }),
            { expiresIn: 300 },
          ),
        );
      }, Effect.orDie);

      return DataBrowser.of({ collections, items, storage, downloadUrl });
    }),
  );
}
