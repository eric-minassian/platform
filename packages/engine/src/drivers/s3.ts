import { createHash } from 'node:crypto';
import {
  type CORSRule,
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  type LifecycleRule,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutBucketCorsCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketPolicyCommand,
  PutBucketTaggingCommand,
  PutBucketVersioningCommand,
  PutObjectCommand,
  PutPublicAccessBlockCommand,
} from '@aws-sdk/client-s3';
import { Effect } from 'effect';
import { strFromU8, unzipSync } from 'fflate';
import { Aws, send } from '../aws.ts';
import { AwsError, ResourceFailed } from '../errors.ts';
import type { S3Location } from '../index.ts';
import { cacheControlFor, contentTypeFor } from '../static.ts';
import { type PolicyDocument, tagList } from '../util.ts';

export interface BucketSpec {
  name: string;
  versioned?: boolean;
  cors?: CORSRule[];
  lifecycle?: LifecycleRule[];
  policy?: PolicyDocument;
  tags?: Record<string, string>;
}

export const ensureBucket = Effect.fn('ensureBucket')(
  function* (spec: BucketSpec) {
    const { region } = yield* Aws;
    const exists = yield* send('s3', new HeadBucketCommand({ Bucket: spec.name })).pipe(
      Effect.as(true),
      Effect.catchReason('AwsError', 'NotFound', () => Effect.succeed(false)),
    );
    if (!exists) {
      yield* send(
        's3',
        new CreateBucketCommand({
          Bucket: spec.name,
          ...(region === 'us-east-1'
            ? {}
            : { CreateBucketConfiguration: { LocationConstraint: region as never } }),
        }),
      );
      yield* Effect.logInfo('created bucket');
    }
    yield* send(
      's3',
      new PutPublicAccessBlockCommand({
        Bucket: spec.name,
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          IgnorePublicAcls: true,
          BlockPublicPolicy: true,
          RestrictPublicBuckets: true,
        },
      }),
    );
    if (spec.versioned) {
      yield* send(
        's3',
        new PutBucketVersioningCommand({ Bucket: spec.name, VersioningConfiguration: { Status: 'Enabled' } }),
      );
    }
    if (spec.cors)
      yield* send(
        's3',
        new PutBucketCorsCommand({ Bucket: spec.name, CORSConfiguration: { CORSRules: spec.cors } }),
      );
    if (spec.lifecycle) {
      yield* send(
        's3',
        new PutBucketLifecycleConfigurationCommand({
          Bucket: spec.name,
          LifecycleConfiguration: { Rules: spec.lifecycle },
        }),
      );
    }
    if (spec.policy)
      yield* send(
        's3',
        new PutBucketPolicyCommand({ Bucket: spec.name, Policy: JSON.stringify(spec.policy) }),
      );
    if (spec.tags)
      yield* send(
        's3',
        new PutBucketTaggingCommand({ Bucket: spec.name, Tagging: { TagSet: tagList(spec.tags) } }),
      );
    return `arn:aws:s3:::${spec.name}`;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `bucket ${spec.name}` }),
);

export const putObject = Effect.fn('putObject')(function* (spec: {
  bucket: string;
  key: string;
  body: Uint8Array | string;
  contentType?: string;
  cacheControl?: string;
}) {
  const res = yield* send(
    's3',
    new PutObjectCommand({
      Bucket: spec.bucket,
      Key: spec.key,
      Body: spec.body,
      ContentType: spec.contentType,
      CacheControl: spec.cacheControl,
    }),
  );
  return {
    bucket: spec.bucket,
    key: spec.key,
    ...(res.VersionId ? { versionId: res.VersionId } : {}),
  } satisfies S3Location;
});

export const getObjectBytes = Effect.fn('getObjectBytes')(function* (loc: S3Location) {
  const command = new GetObjectCommand({ Bucket: loc.bucket, Key: loc.key, VersionId: loc.versionId });
  const res = yield* send('s3', command);
  // The body streams in after the response: reading it is part of the call.
  return yield* Effect.tryPromise({
    try: () => res.Body!.transformToByteArray(),
    catch: (cause) => AwsError.classify(command, cause),
  });
});

/**
 * An object's SHA-256, base64: how Lambda reports a function's code
 * (`CodeSha256`), so a deploy can tell an artifact a function already runs.
 */
export const objectSha256 = Effect.fn('objectSha256')(function* (loc: S3Location) {
  return createHash('sha256')
    .update(yield* getObjectBytes(loc))
    .digest('base64');
});

/** Whether `key` exists in `bucket`. */
export const objectExists = Effect.fn('objectExists')(function* (bucket: string, key: string) {
  return yield* send('s3', new HeadObjectCommand({ Bucket: bucket, Key: key })).pipe(
    Effect.as(true),
    Effect.catchReason('AwsError', 'NotFound', () => Effect.succeed(false)),
  );
});

export interface PublishStaticOptions {
  source: S3Location;
  bucket: string;
  prefix: string;
  /** Rewrites every `.html` file on the way (the analytics agent's tag). */
  html?: (html: string) => string;
  /** Where `*.map` files go instead of the sites bucket (`names.sourceMapKey`): they're never served. */
  maps?: { bucket: string; key: (path: string) => string };
}

/**
 * Unzip a static bundle into `bucket/prefix/` with content types and cache
 * headers. Returns how many files it published there (maps moved elsewhere
 * not counted).
 */
export const publishStaticZip = Effect.fn('publishStaticZip')(
  function* (spec: PublishStaticOptions) {
    const zip = yield* getObjectBytes(spec.source);
    const files = Object.entries(unzipSync(zip)).filter(([path]) => !path.endsWith('/'));
    const { maps, html } = spec;
    let moved = 0;
    // Each PUT is a round trip of its own; S3 takes thousands a second per prefix.
    yield* Effect.forEach(
      files,
      ([path, body]) => {
        const rel = path.replace(/^\/+/, '');
        if (maps && rel.endsWith('.map')) {
          moved++;
          return putObject({
            bucket: maps.bucket,
            key: maps.key(rel),
            body,
            contentType: 'application/json',
          });
        }
        return putObject({
          bucket: spec.bucket,
          key: `${spec.prefix}/${rel}`,
          body: html && /\.html?$/i.test(rel) ? html(strFromU8(body)) : body,
          contentType: contentTypeFor(rel),
          cacheControl: cacheControlFor(rel),
        });
      },
      { concurrency: 64, discard: true },
    );
    const published = files.length - moved;
    yield* Effect.logInfo(
      `published ${published} static files${moved ? ` (${moved} source maps kept private)` : ''}`,
    );
    return published;
  },
  (effect, spec) => Effect.annotateLogs(effect, { resource: `static ${spec.prefix}` }),
);

/** Whether any object exists under `prefix`. */
export const hasObjects = Effect.fn('hasObjects')(function* (bucket: string, prefix: string) {
  const res = yield* send('s3', new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, MaxKeys: 1 }));
  return (res.KeyCount ?? res.Contents?.length ?? 0) > 0;
});

/** Immediate child "directories" under `prefix` (ends with `/`). */
export const listChildPrefixes = Effect.fn('listChildPrefixes')(function* (bucket: string, prefix: string) {
  const out: string[] = [];
  let ContinuationToken: string | undefined;
  do {
    const res = yield* send(
      's3',
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, Delimiter: '/', ContinuationToken }),
    );
    for (const p of res.CommonPrefixes ?? []) if (p.Prefix) out.push(p.Prefix);
    ContinuationToken = res.NextContinuationToken;
  } while (ContinuationToken);
  return out;
});

/** Delete every object (and, in versioned buckets, every version) under `prefix`. */
export const deletePrefix = Effect.fn('deletePrefix')(function* (bucket: string, prefix: string) {
  let deleted = 0;
  return yield* Effect.gen(function* () {
    let KeyMarker: string | undefined;
    let VersionIdMarker: string | undefined;
    do {
      const res = yield* send(
        's3',
        new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix, KeyMarker, VersionIdMarker }),
      );
      const objects = [...(res.Versions ?? []), ...(res.DeleteMarkers ?? [])].map((v) => ({
        Key: v.Key!,
        VersionId: v.VersionId ?? undefined,
      }));
      for (let i = 0; i < objects.length; i += 1000) {
        const batch = objects.slice(i, i + 1000);
        if (batch.length) {
          yield* send(
            's3',
            new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: batch, Quiet: true } }),
          );
          deleted += batch.length;
        }
      }
      KeyMarker = res.IsTruncated ? res.NextKeyMarker : undefined;
      VersionIdMarker = res.IsTruncated ? res.NextVersionIdMarker : undefined;
    } while (KeyMarker);
    return deleted;
  }).pipe(Effect.catchReason('AwsError', 'NotFound', () => Effect.succeed(deleted)));
});

/**
 * Delete the objects under `prefix` last written before `cutoff` (an
 * unversioned bucket). Returns how many were deleted.
 */
export const deleteObjectsOlderThan = Effect.fn('deleteObjectsOlderThan')(function* (
  bucket: string,
  prefix: string,
  cutoff: Date,
) {
  let deleted = 0;
  let ContinuationToken: string | undefined;
  do {
    const res = yield* send(
      's3',
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken }),
    );
    const stale = (res.Contents ?? [])
      .filter((o) => o.Key && o.LastModified && o.LastModified < cutoff)
      .map((o) => ({ Key: o.Key! }));
    // A page is at most 1,000 keys, which is what one DeleteObjects takes.
    if (stale.length) {
      const out = yield* send(
        's3',
        new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: stale, Quiet: true } }),
      );
      if (out.Errors?.length) {
        const first = out.Errors[0]!;
        return yield* new ResourceFailed({
          message: `could not delete ${out.Errors.length} of ${stale.length} files under ${prefix}: ${first.Code} ${first.Message} (${first.Key})`,
        });
      }
      deleted += stale.length;
    }
    ContinuationToken = res.NextContinuationToken;
  } while (ContinuationToken);
  return deleted;
});
