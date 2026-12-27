import type { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import {
  APP_CONFIG_FILE,
  contentTypeFor,
  DEV_STORAGE_PATH,
  OBJECT_REV_META,
  OBJECT_WRITER_META,
  objectWriter,
  storagePath,
  uploadLengthError,
} from '@ericminassian/platform-core';
import { Duration, Effect, Option } from 'effect';
import type { StoreName } from '../register.ts';
import { Bindings, PlatformEnv } from './bindings.ts';
import { AwsClients, aws, orDieAws } from './clients.ts';
import { nodeOf, RequestContext } from './context.ts';
import { sdkSpan } from './tracer.ts';

export interface StoredObject {
  readonly key: string;
  readonly size: number;
  readonly lastModified?: Date;
}

/** A file store declared under `storage` in `plat.config.ts`. */
export interface Store {
  /**
   * Writes the file. `contentType` defaults to one from the key's extension;
   * `cacheControl` goes with the file wherever it's served, and the edge
   * caches a public store's files by it (`public, max-age=31536000, immutable`
   * for a key that never changes). Without it, browsers revalidate.
   */
  put(
    key: string,
    body: Uint8Array | string,
    options?: { readonly contentType?: string; readonly cacheControl?: string },
  ): Effect.Effect<void>;
  get(key: string): Effect.Effect<Option.Option<Uint8Array>>;
  getText(key: string): Effect.Effect<Option.Option<string>>;
  delete(key: string): Effect.Effect<void>;
  list(
    prefix?: string,
    options?: { readonly cursor?: string; readonly limit?: number },
  ): Effect.Effect<{ readonly objects: ReadonlyArray<StoredObject>; readonly cursor?: string | undefined }>;
  /**
   * URL the browser can `PUT` the file to directly. It must send the same
   * `Content-Type` and `Cache-Control` headers as given here.
   *
   * `contentType` is signed into the URL: S3 refuses (403) a PUT with any
   * other `Content-Type`, or none, so set the header to exactly this value
   * (a `File`'s own type, or a string body's `text/plain;charset=UTF-8`, can
   * differ). Without it, the browser's type is stored as it sends it.
   *
   * `contentLength` (bytes) binds the URL to a file of exactly that size: the
   * browser states the size when it asks for a URL, the app checks it against
   * its maximum, and S3 refuses a body of any other size (403). A size that
   * isn't a whole number from 0 to 5 GiB is a defect, so decode it with a
   * schema that bounds it.
   */
  uploadUrl(
    key: string,
    options?: {
      readonly contentType?: string;
      readonly cacheControl?: string;
      readonly contentLength?: number;
      readonly expiresIn?: Duration.Input;
    },
  ): Effect.Effect<string>;
  downloadUrl(
    key: string,
    options?: { readonly expiresIn?: Duration.Input; readonly filename?: string },
  ): Effect.Effect<string>;
}

/** A store declared with `public: true`: the edge serves its files on the app's host. */
export interface PublicStore extends Store {
  /**
   * `https://<host>/__platform/storage/<store>/<key>`: anyone with it can read
   * the file. Browsers can build the same path with `storageUrl` from
   * `@ericminassian/platform/client`.
   */
  publicUrl(key: string): Effect.Effect<string>;
}

/** The object key for `key` under `prefix`; a key that would leave it is a defect. */
export function objectKey(prefix: string, key: string): string {
  const k = key.replace(/^\/+/, '');
  if (!k || k.split('/').some((p) => p === '..')) throw new Error(`Invalid storage key "${key}"`);
  return prefix + k;
}

const DEFAULT_URL_SECONDS = 900;

/** Stores in the stage's bucket, under its prefix (a public store's under the edge's). */
export const makeStorage = Effect.gen(function* () {
  const b = yield* Bindings;
  const env = yield* PlatformEnv;
  const clients = yield* AwsClients;

  const location = (name: string) =>
    Effect.suspend(() => {
      const s = b.storage;
      if (!s?.stores.includes(name)) {
        const declared = s?.stores ?? [];
        return Effect.die(
          new Error(
            `Unknown store "${name}". Declared storage: ${declared.length ? declared.join(', ') : '(none)'} — add it under \`storage\` in ${APP_CONFIG_FILE}.`,
          ),
        );
      }
      const isPublic = Boolean(s.publicPrefix && s.public?.includes(name));
      return Effect.succeed({
        bucket: s.bucket,
        prefix: `${isPublic ? s.publicPrefix : s.prefix}${name}/`,
        public: isPublic,
      });
    });

  /** The S3 client and its command module, loaded on first use. */
  const s3 = Effect.all([clients.s3, Effect.promise(() => import('@aws-sdk/client-s3'))]);

  /** `signed`: headers the presigner doesn't sign by itself, which the request must then carry as they are. */
  const sign = Effect.fnUntraced(function* (
    command: GetObjectCommand | PutObjectCommand,
    expiresIn: number,
    signed?: ReadonlySet<string>,
  ) {
    const [c] = yield* s3;
    const { getSignedUrl } = yield* Effect.promise(() => import('@aws-sdk/s3-request-presigner'));
    return yield* Effect.promise(() =>
      getSignedUrl(c, command, { expiresIn, ...(signed?.size ? { signableHeaders: new Set(signed) } : {}) }),
    );
  });

  /** Under `plat dev`, the router's relay for a presigned URL a browser uses (see `DEV_STORAGE_PATH`); elsewhere the URL itself. */
  const forBrowser = (signed: string) =>
    env.storageRelay ? `${b.url}${DEV_STORAGE_PATH}?to=${encodeURIComponent(signed)}` : signed;

  /** The metadata of a file put now (core's `OBJECT_WRITER_META`). */
  const written = Effect.map(RequestContext, (ctx) => {
    const by = nodeOf(ctx);
    return {
      ...(by === undefined ? {} : { [OBJECT_WRITER_META]: objectWriter(by) }),
      [OBJECT_REV_META]: b.revision,
    };
  });

  // A key that would leave the store is a defect, as `objectKey` says.
  const keyIn = (prefix: string, key: string) => Effect.sync(() => objectKey(prefix, key));
  const seconds = (expiresIn: Duration.Input | undefined) =>
    expiresIn === undefined ? DEFAULT_URL_SECONDS : Duration.toSeconds(expiresIn);

  const store = (name: StoreName): PublicStore => {
    const get = (key: string): Effect.Effect<Option.Option<Uint8Array>> =>
      Effect.gen(function* () {
        const { bucket, prefix } = yield* location(name);
        const [c, m] = yield* s3;
        const Key = yield* keyIn(prefix, key);
        return yield* aws((signal) =>
          c.send(new m.GetObjectCommand({ Bucket: bucket, Key }), { abortSignal: signal }),
        ).pipe(
          Effect.flatMap((out) =>
            Effect.promise(async () => (out.Body ? await out.Body.transformToByteArray() : new Uint8Array())),
          ),
          Effect.asSome,
          Effect.catchTag('AwsError', (e) =>
            e.code === 'NoSuchKey' || e.code === 'NotFound' || httpStatus(e.cause) === 404
              ? Effect.succeedNone
              : Effect.fail(e),
          ),
          orDieAws,
        );
      }).pipe(sdkSpan('storage.get', name));

    return {
      put: (key, body, options) =>
        Effect.gen(function* () {
          const { bucket, prefix } = yield* location(name);
          const [c, m] = yield* s3;
          const Key = yield* keyIn(prefix, key);
          const Metadata = yield* written;
          yield* aws((signal) =>
            c.send(
              new m.PutObjectCommand({
                Bucket: bucket,
                Key,
                Body: typeof body === 'string' ? Buffer.from(body) : body,
                ContentType: options?.contentType ?? contentTypeFor(key),
                ...(options?.cacheControl ? { CacheControl: options.cacheControl } : {}),
                Metadata,
              }),
              { abortSignal: signal },
            ),
          ).pipe(orDieAws);
        }).pipe(sdkSpan('storage.put', name)),
      get,
      getText: (key) =>
        Effect.map(
          get(key),
          Option.map((bytes) => new TextDecoder().decode(bytes)),
        ),
      delete: (key) =>
        Effect.gen(function* () {
          const { bucket, prefix } = yield* location(name);
          const [c, m] = yield* s3;
          const Key = yield* keyIn(prefix, key);
          yield* aws((signal) =>
            c.send(new m.DeleteObjectCommand({ Bucket: bucket, Key }), { abortSignal: signal }),
          ).pipe(orDieAws);
        }).pipe(sdkSpan('storage.delete', name)),
      list: (sub, options) =>
        Effect.gen(function* () {
          const { bucket, prefix } = yield* location(name);
          const [c, m] = yield* s3;
          const out = yield* aws((signal) =>
            c.send(
              new m.ListObjectsV2Command({
                Bucket: bucket,
                Prefix: prefix + (sub ?? '').replace(/^\/+/, ''),
                ...(options?.cursor ? { ContinuationToken: options.cursor } : {}),
                ...(options?.limit ? { MaxKeys: options.limit } : {}),
              }),
              { abortSignal: signal },
            ),
          ).pipe(orDieAws);
          const objects: StoredObject[] = (out.Contents ?? []).map((o) => ({
            key: (o.Key ?? '').slice(prefix.length),
            size: o.Size ?? 0,
            ...(o.LastModified ? { lastModified: o.LastModified } : {}),
          }));
          return out.NextContinuationToken ? { objects, cursor: out.NextContinuationToken } : { objects };
        }).pipe(sdkSpan('storage.list', name)),
      uploadUrl: (key, options) =>
        Effect.gen(function* () {
          const { bucket, prefix } = yield* location(name);
          const lengthError =
            options?.contentLength === undefined ? undefined : uploadLengthError(options.contentLength);
          if (lengthError) return yield* Effect.die(new Error(lengthError));
          const [, m] = yield* s3;
          // The presigner signs `content-length` when it's given, and a browser always sends the
          // body's real length (scripts can't set it), so a body of another size doesn't match the
          // signature: S3 answers 403 SignatureDoesNotMatch. `content-type` it signs only when told
          // to: signed, a file can't arrive as another type (a public store's `text/javascript`, which
          // `nosniff` would let run as a script on the app's origin). Its metadata (`written`) stays off:
          // signed as headers, every client would have to send it, and in the URL's query nothing says
          // S3 keeps it.
          const command = new m.PutObjectCommand({
            Bucket: bucket,
            Key: yield* keyIn(prefix, key),
            ...(options?.contentType ? { ContentType: options.contentType } : {}),
            ...(options?.cacheControl ? { CacheControl: options.cacheControl } : {}),
            ...(options?.contentLength !== undefined ? { ContentLength: options.contentLength } : {}),
          });
          const signed = yield* sign(
            command,
            seconds(options?.expiresIn),
            new Set(options?.contentType ? ['content-type'] : []),
          );
          return forBrowser(signed);
        }).pipe(sdkSpan('storage.sign', name)),
      downloadUrl: (key, options) =>
        Effect.gen(function* () {
          const { bucket, prefix } = yield* location(name);
          const [, m] = yield* s3;
          const command = new m.GetObjectCommand({
            Bucket: bucket,
            Key: yield* keyIn(prefix, key),
            ...(options?.filename
              ? { ResponseContentDisposition: `attachment; filename="${options.filename.replace(/"/g, '')}"` }
              : {}),
          });
          return forBrowser(yield* sign(command, seconds(options?.expiresIn)));
        }).pipe(sdkSpan('storage.sign', name)),
      // A private store has no `publicUrl` in its type; called anyway, it's a defect.
      publicUrl: (key) =>
        Effect.flatMap(location(name), (where) =>
          where.public
            ? Effect.succeed(`${b.url}${storagePath(name, key)}`)
            : Effect.die(
                new Error(
                  `Store "${name}" isn't public, so the edge doesn't serve it: set \`storage: { ${name}: { public: true } }\` in ${APP_CONFIG_FILE}, or use downloadUrl.`,
                ),
              ),
        ),
    };
  };

  return { store };
});

/** The HTTP status an AWS SDK error came with. */
function httpStatus(e: unknown): number | undefined {
  return (e as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata?.httpStatusCode;
}
