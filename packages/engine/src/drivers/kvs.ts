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
} from '@ericminassian/platform-core';
import { type EngineContext, errorName, ignoreNotFound, sleep } from '../util.ts';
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
const isConflict = (e: unknown) => /Conflict|PreconditionFailed|ValidationException/.test(errorName(e));

/** Tries a write gets; the first may name a cached ETag, each later one a freshly read ETag. */
const WRITE_ATTEMPTS = 8;

/**
 * Writes a route record, and with `headers` the pieces of its stage's header
 * set (`encodeHeaderChunks`, counted by the record's `h`) in the same call:
 * one billed write, and every edge sees the record and the pieces it names
 * change together. Pieces past a smaller set stay until `deleteHeaderChunks`.
 */
export async function putRoute(
  ctx: EngineContext,
  kvsArn: string,
  host: string,
  record: RouteRecord,
  headers: readonly string[] = [],
): Promise<void> {
  const value = encodeRouteRecord(record);
  if (headers.length === 0) await putKey(ctx, kvsArn, host, value);
  else
    await write(ctx, kvsArn, (IfMatch) =>
      ctx.clients.kvs.send(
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
  ctx.log(
    'info',
    `route ${host} → ${record.d}${headers.length ? `, with its response headers` : ''}`,
    `route ${host}`,
  );
}

/** Deletes a stage's header pieces `from` up to `to` (a set that shrank, or went); missing ones are fine. */
export async function deleteHeaderChunks(
  ctx: EngineContext,
  kvsArn: string,
  host: string,
  from: number,
  to: number,
): Promise<void> {
  for (let i = from; i < to; i++) await deleteKey(ctx, kvsArn, headersKvsKey(host, i));
}

export async function getRoute(
  ctx: EngineContext,
  kvsArn: string,
  host: string,
): Promise<RouteRecord | undefined> {
  const value = await getKey(ctx, kvsArn, host);
  return value ? (JSON.parse(value) as RouteRecord) : undefined;
}

/** Any key's raw value (route records, and the platform's own entries such as realtime's). */
export async function getKey(ctx: EngineContext, kvsArn: string, key: string): Promise<string | undefined> {
  const res = await ignoreNotFound(ctx.clients.kvs.send(new GetKeyCommand({ KvsARN: kvsArn, Key: key })));
  return res?.Value || undefined;
}

export async function putKey(ctx: EngineContext, kvsArn: string, key: string, value: string): Promise<void> {
  await write(ctx, kvsArn, (IfMatch) =>
    ctx.clients.kvs.send(new PutKeyCommand({ KvsARN: kvsArn, Key: key, Value: value, IfMatch })),
  );
}

/** Delete a key; one that isn't there is left as it is. */
export async function deleteKey(ctx: EngineContext, kvsArn: string, key: string): Promise<void> {
  await write(
    ctx,
    kvsArn,
    async (IfMatch) =>
      // Nothing was deleted: the store, and so its ETag, didn't change.
      (await ignoreNotFound(
        ctx.clients.kvs.send(new DeleteKeyCommand({ KvsARN: kvsArn, Key: key, IfMatch })),
      )) ?? { ETag: IfMatch },
  );
}

async function write(
  ctx: EngineContext,
  kvsArn: string,
  send: (etag: string) => Promise<{ ETag?: string | undefined }>,
): Promise<void> {
  let etag = await rememberedETag(ctx, kvsArn);
  let delay = 300;
  for (let attempt = 1; ; attempt++) {
    const cached = etag !== undefined;
    etag ??= (await ctx.clients.kvs.send(new DescribeKeyValueStoreCommand({ KvsARN: kvsArn }))).ETag!;
    try {
      const res = await send(etag);
      if (res.ETag && res.ETag !== etag) await rememberETag(ctx, kvsArn, res.ETag);
      return;
    } catch (e) {
      if (!isConflict(e) || attempt >= WRITE_ATTEMPTS) throw e;
      etag = undefined;
      // A remembered ETag is simply old; a fresh one lost to a concurrent write, which backs off.
      if (!cached) {
        await sleep(delay);
        delay = Math.min(delay * 1.5, 3_000);
      }
    }
  }
}

/**
 * The ETag the engine's last write left, if it is for this store. A cache:
 * missing or unreadable, the write reads the store's instead.
 */
async function rememberedETag(ctx: EngineContext, kvsArn: string): Promise<string | undefined> {
  const raw = await getParameter(ctx, platformNames.routeStoreETagParameter, false).catch(() => undefined);
  const parsed = raw ? (safeParse(raw) as { arn?: unknown; etag?: unknown } | undefined) : undefined;
  return parsed?.arn === kvsArn && typeof parsed.etag === 'string' ? parsed.etag : undefined;
}

async function rememberETag(ctx: EngineContext, kvsArn: string, etag: string): Promise<void> {
  // Losing it only costs the next write a DescribeKeyValueStore, which isn't worth failing over.
  await putParameter(ctx, {
    name: platformNames.routeStoreETagParameter,
    value: JSON.stringify({ arn: kvsArn, etag }),
    description: "The route store's ETag as of the engine's last write",
  }).catch(() => undefined);
}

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
export async function syncPlatformEntry(
  ctx: EngineContext,
  p: { kvsArn: string; entry: string; content: string; now?: number },
  sync: () => Promise<void>,
): Promise<boolean> {
  const name = platformNames.routeStoreEntryParameter(p.entry);
  const hash = createHash('sha256').update(p.kvsArn).update('\n').update(p.content).digest('base64url');
  const now = p.now ?? Date.now();
  const raw = await getParameter(ctx, name, false).catch(() => undefined);
  const last = raw ? (safeParse(raw) as { h?: unknown; at?: unknown } | undefined) : undefined;
  if (last?.h === hash && typeof last.at === 'number' && now - last.at < ENTRY_RECHECK_MS) return false;
  await sync();
  await putParameter(ctx, {
    name,
    value: JSON.stringify({ h: hash, at: now }),
    description: `What the engine last wrote for the route store's ${p.entry} entry`,
  }).catch(() => undefined);
  return true;
}

/** Every key and value in the store. */
export async function listKeys(
  ctx: EngineContext,
  kvsArn: string,
): Promise<Array<{ key: string; value: string }>> {
  const out: Array<{ key: string; value: string }> = [];
  let token: string | undefined;
  do {
    const page = await ctx.clients.kvs.send(new ListKeysCommand({ KvsARN: kvsArn, NextToken: token }));
    for (const item of page.Items ?? []) if (item.Key) out.push({ key: item.Key, value: item.Value ?? '' });
    token = page.NextToken;
  } while (token);
  return out;
}

/**
 * Make the store's host entries (`hosts` in platform.config.ts) exactly
 * `records`: write the missing and changed ones, and delete host entries
 * that aren't there any more. Refuses to replace anything else (an app's
 * route, the realtime entry): a host that names a live app would shadow it.
 * Returns the hosts it changed.
 */
export async function ensureHostRecords(
  ctx: EngineContext,
  kvsArn: string,
  records: Readonly<Record<string, HostRecord>>,
): Promise<string[]> {
  const existing = new Map((await listKeys(ctx, kvsArn)).map(({ key, value }) => [key, safeParse(value)]));
  const clash = Object.keys(records).filter((h) => existing.has(h) && !isHostRecord(existing.get(h)));
  if (clash.length)
    throw new Error(`hosts in platform.config.ts already route somewhere else: ${clash.join(', ')}`);
  const changed: string[] = [];
  for (const [host, record] of Object.entries(records)) {
    const value = JSON.stringify(record);
    if (JSON.stringify(existing.get(host)) === value) continue;
    await putKey(ctx, kvsArn, host, value);
    ctx.log(
      'info',
      `host ${host} → ${'a' in record ? record.a : `redirect to ${record.x}`}`,
      `route ${host}`,
    );
    changed.push(host);
  }
  for (const [host, value] of existing) {
    if (host in records || !isHostRecord(value)) continue;
    await deleteRoute(ctx, kvsArn, host);
    changed.push(host);
  }
  return changed;
}

export async function deleteRoute(ctx: EngineContext, kvsArn: string, host: string): Promise<void> {
  await deleteKey(ctx, kvsArn, host);
  ctx.log('info', 'deleted route', `route ${host}`);
}
