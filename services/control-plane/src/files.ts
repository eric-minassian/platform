/**
 * The files in an app stage's stores: listed by folder, counted, read, uploaded and deleted from the
 * console. A public store's files are cached at the edge, so replacing or deleting one also has the
 * edge drop its copies.
 */
import {
  CONSOLE_WRITER,
  contentTypeFor,
  isServableKey,
  names,
  newId,
  OBJECT_REV_META,
  OBJECT_WRITER_META,
  objectWriter,
  STORAGE_COUNT_MAX,
  STORAGE_PATH,
  type StorageUploadRequest,
  type StorageUploadResponse,
  type StorageUsageResponse,
  type StoredObject,
  type StoredObjectInfo,
  uploadLengthError,
} from '@ericminassian/platform-core';
import { BadRequest, Conflict, NotFound } from '@ericminassian/platform-core/platform-api';
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect';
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

export interface StorageListing {
  readonly objects: ReadonlyArray<StoredObjectInfo>;
  readonly folders?: ReadonlyArray<string>;
  readonly cursor?: string;
  readonly found?: { readonly files: number; readonly exact: boolean };
}

export interface ListOptions {
  readonly prefix?: string | undefined;
  readonly cursor?: string | undefined;
  readonly folders?: boolean | undefined;
  /** With `folders`: this order, or only the names with `find` in them. Either reads the folder whole. */
  readonly sort?: 'newest' | 'largest' | undefined;
  readonly find?: string | undefined;
  /** A link to each image small enough to draw. */
  readonly links?: boolean | undefined;
  /** Each file's type and what wrote it. */
  readonly details?: boolean | undefined;
}

const PAGE_FILES = 200;
/** An image past this isn't drawn in a list: its link would fetch it whole. */
export const IMAGE_LINK_MAX_BYTES = 2 * 1024 * 1024;
/** Files of a listing asked at once for their details. */
const HEADS_AT_ONCE = 25;
/** Files one listing request answers at most: S3's own limit. */
const COUNT_PAGE = 1_000;
/** Folders a store's usage lists. */
const FOLDERS_MAX = 20;
/** How long a presigned URL works: a preview or a download, and an upload that has to start by then. */
const DOWNLOAD_SECONDS = 300;
const UPLOAD_SECONDS = 900;
/**
 * A listed image's link is the same for this long, unless the image is replaced: a browser that has
 * it doesn't fetch it again, and one that has what it was does.
 */
const IMAGE_LINK_SECONDS = 300;
/** Files the edge is told to drop one by one; more are dropped by the folder they share. */
const INVALIDATE_FILES_MAX = 10;
const NOT_A_CURSOR = 'the cursor is not one this API gave out';

const storePrefix = (s: StoreRef) =>
  s.public
    ? names.publicStoragePrefix(s.app, s.stage, s.store)
    : names.storagePrefix(s.app, s.stage, s.store);

const encodePath = (key: string) => key.split('/').map(encodeURIComponent).join('/');

/** Why a file can't have this key, or undefined (pure): apps and the edge couldn't read it. */
export const fileKeyError = (key: string): string | undefined =>
  key.startsWith('/') || key.endsWith('/') || !isServableKey(encodePath(key))
    ? `"${key}" can't be a file's key: no slash at either end, and no "." or ".." folders`
    : undefined;

/** The folder all of `keys` are in, with its `/`; `''` when that's the store itself (pure). */
export function commonFolder(keys: ReadonlyArray<string>): string {
  const [first = '', ...rest] = keys;
  let folder = first.slice(0, first.lastIndexOf('/') + 1);
  while (folder && !rest.every((k) => k.startsWith(folder)))
    folder = folder.slice(0, folder.lastIndexOf('/', folder.length - 2) + 1);
  return folder;
}

/**
 * The paths that drop files from the edge's cache (pure). The router rewrites a file's path before
 * the cache looks it up, and AWS says to invalidate both the path asked for and the one it becomes.
 */
export function invalidationPaths(store: StoreRef, keys: ReadonlyArray<string>): string[] {
  const under = [`${STORAGE_PATH}${store.store}/`, `/${storePrefix(store)}`];
  const files =
    keys.length <= INVALIDATE_FILES_MAX ? keys.map(encodePath) : [`${encodePath(commonFolder(keys))}*`];
  return under.flatMap((prefix) => files.map((file) => prefix + file));
}

/** Where a page of a folder read whole ended: after a folder, or after a file with this value. */
const Place = Schema.fromJsonString(
  Schema.Union([
    Schema.Tuple([Schema.Literal('folder'), Schema.String]),
    Schema.Tuple([Schema.Literal('file'), Schema.Union([Schema.Finite, Schema.String]), Schema.String]),
  ]),
);
type Place = typeof Place.Type;
const encodePlace = (place: Place) => Buffer.from(Schema.encodeSync(Place)(place)).toString('base64url');
const decodePlace = (cursor: string) =>
  Schema.decodeOption(Place)(Buffer.from(cursor, 'base64url').toString('utf8'));

/** Whether a listing has to read its folder whole. */
export const readsWhole = ({ folders, sort, find }: ListOptions): boolean =>
  folders === true && (sort !== undefined || Boolean(find?.trim()));

/**
 * A page of a folder read whole (pure): its folders by name, then its files in the order asked, of
 * those with `find` in their name. A cursor says which was the last, not how many there were, so a
 * file written between two pages moves none from one to the other. Undefined for a cursor it didn't
 * give out.
 */
export function pageOfFolder(
  level: {
    readonly objects: ReadonlyArray<StoredObjectInfo>;
    readonly folders: ReadonlyArray<string>;
    readonly exact: boolean;
  },
  options: Pick<ListOptions, 'prefix' | 'sort' | 'find' | 'cursor'>,
  size = PAGE_FILES,
): StorageListing | undefined {
  const { prefix = '', sort, cursor } = options;
  const after = cursor === undefined ? undefined : Option.getOrUndefined(decodePlace(cursor));
  if (cursor !== undefined && after === undefined) return undefined;
  const text = options.find?.trim().toLowerCase() ?? '';
  const has = (key: string) => key.slice(prefix.length).toLowerCase().includes(text);
  // Largest first, by whatever they're in the order of; then by key.
  const valueOf = (o: StoredObjectInfo): number | string =>
    sort === 'largest' ? o.size : sort === 'newest' ? (o.lastModified ?? '') : '';
  const order = (a: readonly [number | string, string], b: readonly [number | string, string]) =>
    a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] > b[0] ? -1 : 1;

  const files = level.objects.filter((o) => has(o.key));
  const under = level.folders
    .filter(has)
    .filter((f) => after === undefined || (after[0] === 'folder' && f > after[1]))
    .toSorted();
  const folders = under.slice(0, size);
  const objects = files
    .map((o) => ({ o, at: [valueOf(o), o.key] as const }))
    .filter(({ at }) => after?.[0] !== 'file' || order(at, [after[1], after[2]]) > 0)
    .toSorted((a, b) => order(a.at, b.at));
  const page = objects.slice(0, size - folders.length).map(({ o }) => o);
  const last = page.at(-1);
  const lastFolder = folders.at(-1);
  // A page of folders alone can end just where the files start.
  const place: Place | undefined =
    last !== undefined
      ? ['file', valueOf(last), last.key]
      : lastFolder !== undefined
        ? ['folder', lastFolder]
        : undefined;
  const more = folders.length < under.length || page.length < objects.length;
  return {
    objects: page,
    folders,
    found: { files: files.length, exact: level.exact },
    ...(more && place !== undefined ? { cursor: encodePlace(place) } : {}),
  };
}

const drawn = (o: StoredObjectInfo) =>
  o.size <= IMAGE_LINK_MAX_BYTES && contentTypeFor(o.key).startsWith('image/');

/** A listing with a link to each image it can draw. */
export const withLinks = <E, R>(
  listing: StorageListing,
  linkTo: (file: StoredObjectInfo) => Effect.Effect<string, E, R>,
): Effect.Effect<StorageListing, E, R> =>
  Effect.map(
    Effect.forEach(
      listing.objects,
      (o) => (drawn(o) ? Effect.map(linkTo(o), (url) => ({ ...o, url })) : Effect.succeed(o)),
      { concurrency: 'unbounded' },
    ),
    (objects) => ({ ...listing, objects }),
  );

/**
 * How a browser is told to save a file under its own name: ASCII, then the whole name for those that read it.
 */
export const attachment = (key: string): string => {
  const name = key.slice(key.lastIndexOf('/') + 1);
  const quoted = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${quoted}"; filename*=UTF-8''${encoded}`;
};

const metadata = (value: string | undefined): string | undefined => {
  if (!value) return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    // Set by something other than the platform.
    return value;
  }
};

export class AppFiles extends Context.Service<
  AppFiles,
  {
    /** A page of a store's files under `prefix`; with `folders`, of that level only, its folders apart. */
    list(store: StoreRef, options: ListOptions): Effect.Effect<StorageListing, BadRequest>;
    /** Counts a store's files (`STORAGE_COUNT_MAX`), or those under `prefix`, and by folder under it. */
    usage(
      store: StoreRef,
      prefix?: string,
    ): Effect.Effect<Pick<StorageUsageResponse['stores'][number], 'total' | 'folders' | 'lastWrite'>>;
    /** One file, with a presigned URL to read it from. */
    object(store: StoreRef, key: string): Effect.Effect<StoredObject, NotFound>;
    /** A presigned GET; one that `saves` has the browser keep the file rather than show it. */
    downloadUrl(store: StoreRef, key: string, saves?: boolean): Effect.Effect<string>;
    /**
     * A presigned PUT per file, each for exactly that file: its key, size, type and that the console wrote it
     * are signed.
     */
    upload(
      store: StoreRef,
      request: Pick<StorageUploadRequest, 'files' | 'replace'>,
    ): Effect.Effect<StorageUploadResponse, BadRequest | Conflict>;
    /** Those of `keys` that are there, as they are now. */
    present(store: StoreRef, keys: ReadonlyArray<string>): Effect.Effect<ReadonlyArray<StoredObjectInfo>>;
    /** Deletes files. One that isn't there is as deleted. */
    remove(store: StoreRef, keys: ReadonlyArray<string>): Effect.Effect<void>;
    /**
     * Has the edge drop its copies of a public store's files. The first 1,000 paths a month are free
     * across the account, then $0.005 each. It never fails: what it couldn't drop ages out by the
     * files' own `Cache-Control`.
     */
    invalidate(store: StoreRef, keys: ReadonlyArray<string>): Effect.Effect<void>;
  }
>()('@ericminassian/platform-control-plane/AppFiles') {
  static readonly layer: Layer.Layer<AppFiles, never, Aws | Settings> = Layer.effect(
    AppFiles,
    Effect.gen(function* () {
      const aws = yield* Aws;
      const settings = yield* Settings;
      const bucket = Effect.map(settings.runtime, (r) => r.storageBucket);

      const infoOfListed = (
        base: string,
        o: {
          readonly Key?: string | undefined;
          readonly Size?: number | undefined;
          readonly LastModified?: Date | undefined;
        },
      ): StoredObjectInfo => ({
        key: (o.Key ?? '').slice(base.length),
        size: o.Size ?? 0,
        ...(o.LastModified ? { lastModified: o.LastModified.toISOString() } : {}),
      });

      /** Everything right under a prefix, up to what a count reads. */
      const level = Effect.fnUntraced(function* (store: StoreRef, prefix: string) {
        const Bucket = yield* bucket;
        const base = storePrefix(store);
        const objects: StoredObjectInfo[] = [];
        const folders: string[] = [];
        let token: string | undefined;
        do {
          const res = yield* aws.s3.send(
            (m) =>
              new m.ListObjectsV2Command({
                Bucket,
                Prefix: base + prefix,
                Delimiter: '/',
                MaxKeys: COUNT_PAGE,
                ...(token ? { ContinuationToken: token } : {}),
              }),
          );
          objects.push(...(res.Contents ?? []).map((o) => infoOfListed(base, o)));
          folders.push(...(res.CommonPrefixes ?? []).map((p) => (p.Prefix ?? '').slice(base.length)));
          token = res.NextContinuationToken || undefined;
        } while (token !== undefined && objects.length + folders.length < STORAGE_COUNT_MAX);
        return { objects, folders, exact: token === undefined };
      }, Effect.orDie);

      const listPage = Effect.fnUntraced(function* (store: StoreRef, options: ListOptions) {
        const Bucket = yield* bucket;
        const base = storePrefix(store);
        if (readsWhole(options)) {
          const page = pageOfFolder(yield* level(store, options.prefix ?? ''), options);
          return page ?? (yield* BadRequest.of(NOT_A_CURSOR));
        }
        const res = yield* aws.s3
          .send(
            (m) =>
              new m.ListObjectsV2Command({
                Bucket,
                Prefix: base + (options.prefix ?? ''),
                MaxKeys: PAGE_FILES,
                ...(options.folders ? { Delimiter: '/' } : {}),
                ...(options.cursor ? { ContinuationToken: options.cursor } : {}),
              }),
          )
          .pipe(
            Effect.catchIf(
              (e) => options.cursor !== undefined && AwsError.is('InvalidArgument')(e),
              () => Effect.fail(BadRequest.of(NOT_A_CURSOR)),
            ),
            Effect.catchTag('AwsError', Effect.die),
          );
        return {
          objects: (res.Contents ?? []).map((o) => infoOfListed(base, o)),
          ...(options.folders
            ? { folders: (res.CommonPrefixes ?? []).map((p) => (p.Prefix ?? '').slice(base.length)) }
            : {}),
          ...(res.NextContinuationToken ? { cursor: res.NextContinuationToken } : {}),
        } satisfies StorageListing;
      });

      const usage = Effect.fn('AppFiles.usage')(function* (store: StoreRef, under?: string) {
        const Bucket = yield* bucket;
        const prefix = under ?? '';
        const base = storePrefix(store) + prefix;
        const folders = new Map<string, { files: number; bytes: number }>();
        let files = 0;
        let bytes = 0;
        let newest: { readonly key: string; readonly at: Date } | undefined;
        let token: string | undefined;
        do {
          const res = yield* aws.s3.send(
            (m) =>
              new m.ListObjectsV2Command({
                Bucket,
                Prefix: base,
                MaxKeys: COUNT_PAGE,
                ...(token ? { ContinuationToken: token } : {}),
              }),
          );
          for (const o of res.Contents ?? []) {
            const rest = (o.Key ?? '').slice(base.length);
            const folder = rest.slice(0, rest.indexOf('/') + 1);
            const at = folders.get(folder) ?? { files: 0, bytes: 0 };
            folders.set(folder, { files: at.files + 1, bytes: at.bytes + (o.Size ?? 0) });
            files++;
            bytes += o.Size ?? 0;
            if (o.LastModified && (newest === undefined || o.LastModified > newest.at))
              newest = { key: prefix + rest, at: o.LastModified };
          }
          token = res.NextContinuationToken || undefined;
        } while (token !== undefined && files < STORAGE_COUNT_MAX);
        const exact = token === undefined;
        // Of a store counted in part, the newest file read may not be its newest.
        const written = exact && newest !== undefined ? yield* head(store, newest.key) : Option.none();
        const by = Option.isSome(written)
          ? metadata(written.value.Metadata?.[OBJECT_WRITER_META])
          : undefined;
        return {
          total: { prefix, files, bytes, exact },
          ...(exact && newest !== undefined
            ? { lastWrite: { key: newest.key, at: newest.at.toISOString(), ...(by ? { by } : {}) } }
            : {}),
          // Files are listed by name, so when it stopped, only the folder it was in is part counted;
          // which ones follow isn't known, so none is said to be exact.
          folders: [...folders]
            .map(([folder, n]) => ({ prefix: folder === '' ? '' : prefix + folder, ...n, exact }))
            .toSorted((a, b) => b.bytes - a.bytes)
            .slice(0, FOLDERS_MAX),
        };
      }, Effect.orDie);

      const head = Effect.fnUntraced(function* (store: StoreRef, key: string) {
        const Bucket = yield* bucket;
        return yield* aws.s3
          .send((m) => new m.HeadObjectCommand({ Bucket, Key: storePrefix(store) + key }))
          .pipe(
            Effect.asSome,
            Effect.catchIf(AwsError.is('NotFound', 'NoSuchKey'), () => Effect.succeedNone),
            Effect.orDie,
          );
      });

      const presigner = Effect.all([
        aws.s3.client,
        aws.s3.package,
        Effect.promise(() => import('@aws-sdk/s3-request-presigner')),
      ]);

      const downloadUrl = Effect.fn('AppFiles.downloadUrl')(function* (
        store: StoreRef,
        key: string,
        saves?: boolean,
      ) {
        const Bucket = yield* bucket;
        const [client, s3, { getSignedUrl }] = yield* presigner;
        return yield* tryAws(() =>
          getSignedUrl(
            client,
            new s3.GetObjectCommand({
              Bucket,
              Key: storePrefix(store) + key,
              ...(saves ? { ResponseContentDisposition: attachment(key) } : {}),
            }),
            { expiresIn: DOWNLOAD_SECONDS },
          ),
        );
      }, Effect.orDie);

      const imageLinks = Effect.fnUntraced(function* (store: StoreRef, page: StorageListing) {
        const Bucket = yield* bucket;
        const [client, s3, { getSignedUrl }] = yield* presigner;
        const span = IMAGE_LINK_SECONDS * 1000;
        const since = Math.floor((yield* Clock.currentTimeMillis) / span) * span;
        return yield* withLinks(page, ({ key, lastModified }) =>
          tryAws(() =>
            getSignedUrl(client, new s3.GetObjectCommand({ Bucket, Key: storePrefix(store) + key }), {
              signingDate: new Date(
                Math.max(since, lastModified === undefined ? 0 : Date.parse(lastModified)),
              ),
              expiresIn: 2 * IMAGE_LINK_SECONDS,
            }),
          ),
        );
      }, Effect.orDie);

      const list = Effect.fn('AppFiles.list')(function* (store: StoreRef, options: ListOptions) {
        const page: StorageListing = yield* listPage(store, options);
        const [linked, heads] = yield* Effect.all(
          [
            options.links ? imageLinks(store, page) : Effect.succeed(page),
            options.details
              ? Effect.forEach(page.objects, (o) => head(store, o.key), { concurrency: HEADS_AT_ONCE })
              : Effect.succeed([]),
          ],
          { concurrency: 2 },
        );
        return {
          ...linked,
          objects: linked.objects.map((o, i) => {
            const found = Option.getOrUndefined(heads[i] ?? Option.none());
            const writtenBy = metadata(found?.Metadata?.[OBJECT_WRITER_META]);
            return {
              ...o,
              ...(found?.ContentType ? { type: found.ContentType } : {}),
              ...(writtenBy ? { writtenBy } : {}),
            };
          }),
        };
      });

      const infoOf = (
        key: string,
        o: { readonly ContentLength?: number | undefined; readonly LastModified?: Date | undefined },
      ): StoredObjectInfo => ({
        key,
        size: o.ContentLength ?? 0,
        ...(o.LastModified ? { lastModified: o.LastModified.toISOString() } : {}),
      });

      const object = Effect.fn('AppFiles.object')(function* (store: StoreRef, key: string) {
        const found = yield* head(store, key);
        if (Option.isNone(found)) return yield* NotFound.of(`${store.store}/${key}`);
        const o = found.value;
        const writtenBy = metadata(o.Metadata?.[OBJECT_WRITER_META]);
        const rev = metadata(o.Metadata?.[OBJECT_REV_META]);
        return {
          ...infoOf(key, o),
          ...(o.ContentType ? { type: o.ContentType } : {}),
          ...(o.CacheControl ? { cacheControl: o.CacheControl } : {}),
          ...(writtenBy ? { writtenBy } : {}),
          ...(rev ? { rev } : {}),
          url: yield* downloadUrl(store, key),
        };
      });

      const present = Effect.fn('AppFiles.present')(function* (store: StoreRef, keys: ReadonlyArray<string>) {
        const found = yield* Effect.forEach(
          keys,
          (key) => Effect.map(head(store, key), (o) => Option.map(o, (there) => infoOf(key, there))),
          { concurrency: 10 },
        );
        return found.flatMap(Option.toArray);
      });

      const upload = Effect.fn('AppFiles.upload')(function* (
        store: StoreRef,
        request: Pick<StorageUploadRequest, 'files' | 'replace'>,
      ) {
        const { files, replace = false } = request;
        for (const [i, file] of files.entries()) {
          const problem = fileKeyError(file.key) ?? uploadLengthError(file.size);
          if (problem) return yield* BadRequest.of(problem);
          if (files.findIndex((f) => f.key === file.key) !== i)
            return yield* BadRequest.of(`"${file.key}" is there twice`);
        }
        if (!replace) {
          const there = yield* present(
            store,
            files.map((f) => f.key),
          );
          if (there.length)
            return yield* new Conflict({
              code: 'exists',
              message: `${store.store} already has ${there.map((o) => o.key).join(', ')}: replace ${there.length === 1 ? 'it' : 'them'}, or pick other names`,
              current: there,
            });
        }
        const Bucket = yield* bucket;
        const [client, s3, { getSignedUrl }] = yield* presigner;
        const uploads = yield* Effect.forEach(files, (file) => {
          const type = file.type || contentTypeFor(file.key);
          const by = objectWriter(CONSOLE_WRITER);
          const headers = {
            'content-type': type,
            ...(file.cacheControl ? { 'cache-control': file.cacheControl } : {}),
            [`x-amz-meta-${OBJECT_WRITER_META}`]: by,
            // S3 itself refuses the PUT (412) when a file took the key since the check above.
            ...(replace ? {} : { 'if-none-match': '*' }),
          };
          return tryAws(() =>
            getSignedUrl(
              client,
              new s3.PutObjectCommand({
                Bucket,
                Key: storePrefix(store) + file.key,
                ContentLength: file.size,
                ContentType: type,
                ...(file.cacheControl ? { CacheControl: file.cacheControl } : {}),
                Metadata: { [OBJECT_WRITER_META]: by },
                ...(replace ? {} : { IfNoneMatch: '*' }),
              }),
              {
                expiresIn: UPLOAD_SECONDS,
                signableHeaders: new Set([...Object.keys(headers), 'host', 'content-length']),
                // Headers the PUT sends, not parameters of its URL.
                unhoistableHeaders: new Set([`x-amz-meta-${OBJECT_WRITER_META}`]),
              },
            ),
          ).pipe(
            Effect.orDie,
            Effect.map((url) => ({ key: file.key, url, headers })),
          );
        });
        return { uploads };
      });

      const remove = Effect.fn('AppFiles.remove')(function* (store: StoreRef, keys: ReadonlyArray<string>) {
        const Bucket = yield* bucket;
        const base = storePrefix(store);
        const res = yield* aws.s3.send(
          (m) =>
            new m.DeleteObjectsCommand({
              Bucket,
              Delete: { Objects: keys.map((key) => ({ Key: base + key })), Quiet: true },
            }),
        );
        const [failed] = res.Errors ?? [];
        return yield* failed
          ? Effect.die(
              new Error(`S3 deleted all but ${res.Errors?.length} files: ${failed.Code} ${failed.Message}`),
            )
          : Effect.void;
      }, Effect.orDie);

      const invalidate = Effect.fn('AppFiles.invalidate')(function* (
        store: StoreRef,
        keys: ReadonlyArray<string>,
      ) {
        const { distributionArn } = yield* settings.runtime;
        const DistributionId = distributionArn?.split('/').at(-1);
        if (!store.public || keys.length === 0 || !DistributionId) return;
        const Items = invalidationPaths(store, keys);
        yield* aws.cloudfront
          .send(
            (m) =>
              new m.CreateInvalidationCommand({
                DistributionId,
                InvalidationBatch: { CallerReference: newId(), Paths: { Quantity: Items.length, Items } },
              }),
          )
          .pipe(
            Effect.catch((e) =>
              Effect.logWarning('the edge still has copies of changed files').pipe(
                Effect.annotateLogs({
                  app: store.app,
                  stage: store.stage,
                  store: store.store,
                  error: e.message,
                }),
              ),
            ),
          );
      });

      return AppFiles.of({ list, usage, object, downloadUrl, upload, present, remove, invalidate });
    }),
  );
}
