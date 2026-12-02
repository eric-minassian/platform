import { createHash } from 'node:crypto';
import {
  DeleteKeyCommand,
  DescribeKeyValueStoreCommand,
  GetKeyCommand,
  ListKeysCommand,
  PutKeyCommand,
  UpdateKeysCommand,
} from '@aws-sdk/client-cloudfront-keyvaluestore';
import {
  encodeRouteRecord,
  type HostRecord,
  headersKvsKey,
  isHostRecord,
  platformNames,
  type RouteRecord,
  RouteRecordSchema,
} from '@ericminassian/platform-core';
import { Clock, Duration, Effect, Schema } from 'effect';
import { send } from '../aws.ts';
import { type AwsError, DeployRejected, ignoreNotFound } from '../errors.ts';
import { getParameter, putParameter } from './ssm.ts';

/**
 * Host → route records in the CloudFront KeyValueStore read by the router
 * function. Every management call is billed ($1 per 1,000, reads and
 * DescribeKeyValueStore included), the platform's biggest line, so a write
 * is one PutKey or DeleteKey wherever it can be.
 *
 * Writes are optimistic: each names the store's ETag, which changes with
 * every write to any key, and fails if another write came first. The ETag
 * comes from the engine's own last write (`routeStoreETagParameter`), so a
 * write needs no DescribeKeyValueStore; when it's out of date (someone else
 * wrote since), the write reads the store's and tries again, so concurrent
 * deploys still each land.
 */
const isConflict = (e: AwsError) => e.reason._tag === 'Conflict' || e.code.includes('ValidationException');

/** Tries a write gets; the first may name a cached ETag, each later one a freshly read ETag. */
const WRITE_ATTEMPTS = 8;

/**
 * Writes a route record, and with `headers` the pieces of its stage's header
 * set (`encodeHeaderChunks`, counted by the record's `h`) in the same call:
 * one billed write, and every edge sees the record and the pieces it names
 * change together. Pieces past a smaller set stay until `deleteHeaderChunks`.
 */
export const putRoute = Effect.fn('putRoute')(
  function* (kvsArn: string, host: string, record: RouteRecord, headers: readonly string[] = []) {
    const value = encodeRouteRecord(record);
    if (headers.length === 0) yield* putKey(kvsArn, host, value);
    else
      yield* write(kvsArn, (IfMatch) =>
        send(
          'kvs',
          new UpdateKeysCommand({
            KvsARN: kvsArn,
            IfMatch,
            Puts: [
              { Key: host, Value: value },
              ...headers.map((Value, i) => ({ Key: headersKvsKey(host, i), Value })),
            ],
          }),
        ),
      );
    yield* Effect.logInfo(
      `route ${host} → ${record.d}${headers.length ? `, with its response headers` : ''}`,
    );
  },
  (effect, _kvsArn, host) => Effect.annotateLogs(effect, { resource: `route ${host}` }),
);

/** Deletes a stage's header pieces `from` up to `to` (a set that shrank, or went); missing ones are fine. */
export const deleteHeaderChunks = Effect.fn('deleteHeaderChunks')(function* (
  kvsArn: string,
  host: string,
  from: number,
  to: number,
) {
  for (let i = from; i < to; i++) yield* deleteKey(kvsArn, headersKvsKey(host, i));
});

const decodeRoute = Schema.decodeUnknownEffect(Schema.fromJsonString(RouteRecordSchema));

export const getRoute = Effect.fn('getRoute')(function* (kvsArn: string, host: string) {
  const value = yield* getKey(kvsArn, host);
  // The engine wrote it: a record that doesn't decode is a bug, not a state to handle.
  return value ? yield* Effect.orDie(decodeRoute(value)) : undefined;
});

/** Any key's raw value (route records, and the platform's own entries such as realtime's). */
export const getKey = Effect.fn('getKey')(function* (kvsArn: string, key: string) {
  const res = yield* ignoreNotFound(send('kvs', new GetKeyCommand({ KvsARN: kvsArn, Key: key })));
  return res?.Value || undefined;
});

export const putKey = Effect.fn('putKey')(function* (kvsArn: string, key: string, value: string) {
  yield* write(kvsArn, (IfMatch) =>
    send('kvs', new PutKeyCommand({ KvsARN: kvsArn, Key: key, Value: value, IfMatch })),
  );
});

/** Delete a key; one that isn't there is left as it is. */
export const deleteKey = Effect.fn('deleteKey')(function* (kvsArn: string, key: string) {
  yield* write(kvsArn, (IfMatch) =>
    ignoreNotFound(send('kvs', new DeleteKeyCommand({ KvsARN: kvsArn, Key: key, IfMatch }))).pipe(
      // Nothing was deleted: the store, and so its ETag, didn't change.
      Effect.map((res) => res ?? { ETag: IfMatch }),
    ),
  );
});

const write = Effect.fnUntraced(function* <R>(
  kvsArn: string,
  attempt: (etag: string) => Effect.Effect<{ ETag?: string | undefined }, AwsError, R>,
) {
  let etag = yield* rememberedETag(kvsArn);
  let delay = Duration.millis(300);
  for (let tries = 1; ; tries++) {
    const cached = etag !== undefined;
    etag ??= (yield* send('kvs', new DescribeKeyValueStoreCommand({ KvsARN: kvsArn }))).ETag!;
    const sent = etag;
    const res = yield* attempt(sent).pipe(
      Effect.catchIf(
        (e) => isConflict(e) && tries < WRITE_ATTEMPTS,
        () => Effect.succeed(undefined),
      ),
    );
    if (res) {
      if (res.ETag && res.ETag !== sent) yield* rememberETag(kvsArn, res.ETag);
      return;
    }
    etag = undefined;
    // A remembered ETag is simply old; a fresh one lost to a concurrent write, which backs off.
    if (!cached) {
      yield* Effect.sleep(delay);
      delay = Duration.min(Duration.times(delay, 1.5), Duration.seconds(3));
    }
  }
});

/**
 * The ETag the engine's last write left, if it is for this store. A cache:
 * missing or unreadable, the write reads the store's instead.
 */
const rememberedETag = (kvsArn: string) =>
  getParameter(platformNames.routeStoreETagParameter, false).pipe(
    Effect.map((raw) => {
      const parsed = raw ? (safeParse(raw) as { arn?: unknown; etag?: unknown } | undefined) : undefined;
      return parsed?.arn === kvsArn && typeof parsed.etag === 'string' ? parsed.etag : undefined;
    }),
    Effect.orElseSucceed(() => undefined),
  );

const rememberETag = (kvsArn: string, etag: string) =>
  // Losing it only costs the next write a DescribeKeyValueStore, which isn't worth failing over.
  putParameter({
    name: platformNames.routeStoreETagParameter,
    value: JSON.stringify({ arn: kvsArn, etag }),
    description: "The route store's ETag as of the engine's last write",
  }).pipe(Effect.ignore);

const safeParse = (value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};

/** How long a platform entry's record of what was written vouches for the store. */
const ENTRY_RECHECK_MS = 7 * 86_400_000;

/**
 * Keeps one of the platform's own entries in the route store (realtime's,
 * analytics', the `hosts`) as `content` says, without a billed read of the
 * store each time: what was last written is kept as a hash
 * (`routeStoreEntryParameter`), and while `content` hashes the same, `sync`
 * (which reads the store and writes what differs) is skipped. A week on,
 * `sync` runs anyway, so an entry changed or removed outside the engine comes
 * back. Returns whether `sync` ran.
 */
export const syncPlatformEntry = Effect.fn('syncPlatformEntry')(function* <E, R>(
  p: { kvsArn: string; entry: string; content: string },
  sync: Effect.Effect<void, E, R>,
) {
  const name = platformNames.routeStoreEntryParameter(p.entry);
  const hash = createHash('sha256').update(p.kvsArn).update('\n').update(p.content).digest('base64url');
  const now = yield* Clock.currentTimeMillis;
  const raw = yield* getParameter(name, false).pipe(Effect.orElseSucceed(() => undefined));
  const last = raw ? (safeParse(raw) as { h?: unknown; at?: unknown } | undefined) : undefined;
  if (last?.h === hash && typeof last.at === 'number' && now - last.at < ENTRY_RECHECK_MS) return false;
  yield* sync;
  yield* putParameter({
    name,
    value: JSON.stringify({ h: hash, at: now }),
    description: `What the engine last wrote for the route store's ${p.entry} entry`,
  }).pipe(Effect.ignore);
  return true;
});

/** Every key and value in the store. */
export const listKeys = Effect.fn('listKeys')(function* (kvsArn: string) {
  const out: Array<{ key: string; value: string }> = [];
  let token: string | undefined;
  do {
    const page = yield* send('kvs', new ListKeysCommand({ KvsARN: kvsArn, NextToken: token }));
    for (const item of page.Items ?? []) if (item.Key) out.push({ key: item.Key, value: item.Value ?? '' });
    token = page.NextToken;
  } while (token);
  return out;
});

/**
 * Make the store's host entries (`hosts` in platform.config.ts) exactly
 * `records`: write the missing and changed ones, and delete host entries
 * that aren't there any more. Refuses to replace anything else (an app's
 * route, the realtime entry): a host that names a live app would shadow it.
 * Returns the hosts it changed.
 */
export const ensureHostRecords = Effect.fn('ensureHostRecords')(function* (
  kvsArn: string,
  records: Readonly<Record<string, HostRecord>>,
) {
  const existing = new Map((yield* listKeys(kvsArn)).map(({ key, value }) => [key, safeParse(value)]));
  const clash = Object.keys(records).filter((h) => existing.has(h) && !isHostRecord(existing.get(h)));
  if (clash.length)
    return yield* new DeployRejected({
      message: `hosts in platform.config.ts already route somewhere else: ${clash.join(', ')}`,
    });
  const changed: string[] = [];
  for (const [host, record] of Object.entries(records)) {
    const value = JSON.stringify(record);
    if (JSON.stringify(existing.get(host)) === value) continue;
    yield* putKey(kvsArn, host, value);
    yield* Effect.logInfo(`host ${host} → ${'a' in record ? record.a : `redirect to ${record.x}`}`).pipe(
      Effect.annotateLogs({ resource: `route ${host}` }),
    );
    changed.push(host);
  }
  for (const [host, value] of existing) {
    if (host in records || !isHostRecord(value)) continue;
    yield* deleteRoute(kvsArn, host);
    changed.push(host);
  }
  return changed;
});

export const deleteRoute = Effect.fn('deleteRoute')(function* (kvsArn: string, host: string) {
  yield* deleteKey(kvsArn, host);
  yield* Effect.logInfo('deleted route').pipe(Effect.annotateLogs({ resource: `route ${host}` }));
});
