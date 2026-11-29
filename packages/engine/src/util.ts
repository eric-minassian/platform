import { TAGS } from '@ericminassian/platform-core';
import type { AwsClients } from './clients.ts';

export type EngineLog = (level: 'info' | 'warn' | 'error', msg: string, resource?: string) => void;

/** What every driver receives. */
export interface EngineContext {
  clients: AwsClients;
  region: string;
  target: 'aws' | 'emulator';
  log: EngineLog;
  accountId(): Promise<string>;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function errorName(e: unknown): string {
  const err = e as { name?: string; Code?: string; code?: string; __type?: string } | undefined;
  return err?.name ?? err?.Code ?? err?.code ?? err?.__type ?? '';
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const NOT_FOUND = new Set([
  'ResourceNotFoundException',
  'ResourceNotFound',
  'NoSuchEntity',
  'NoSuchEntityException',
  'NotFoundException',
  'NotFound',
  'NoSuchBucket',
  'NoSuchKey',
  'ParameterNotFound',
  'QueueDoesNotExist',
  'AWS.SimpleQueueService.NonExistentQueue',
  'NoSuchHostedZone',
  'NoSuchFunctionExists',
  'NoSuchOriginAccessControl',
  'NoSuchCachePolicy',
  'NoSuchDistribution',
  'EntityNotFound',
]);

export function isNotFound(e: unknown): boolean {
  const name = errorName(e);
  if (NOT_FOUND.has(name)) return true;
  const status = (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
  return status === 404 && !name.includes('Conflict');
}

export function isNotImplemented(e: unknown): boolean {
  return errorName(e) === 'NotImplemented' || /not implemented/i.test(errorMessage(e));
}

/** Swallow not-found errors (for deletes and probes). */
export async function ignoreNotFound<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
}

/** How long `waitFor` polls at its flat interval before it backs off. */
const FLAT_POLL_MS = 30_000;

/**
 * Poll until `fn` returns a truthy value: every `intervalMs` (default 400 ms)
 * for the first 30 s, which is when nearly every update, version or table
 * settles and a late look costs the deploy that long; then backing off to
 * 5 s, so a long wait doesn't spend the API's rate limit.
 */
export async function waitFor<T>(
  what: string,
  fn: () => Promise<T | undefined | null | false>,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<T> {
  const start = Date.now();
  const deadline = start + (opts.timeoutMs ?? 120_000);
  let interval = opts.intervalMs ?? 400;
  for (;;) {
    const v = await fn();
    if (v) return v;
    const now = Date.now();
    if (now > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(interval);
    if (now - start >= FLAT_POLL_MS) interval = Math.min(interval * 1.5, 5_000);
  }
}

/** Retry while `when(error)` is true (e.g. IAM eventual consistency). */
export async function retry<T>(
  fn: () => Promise<T>,
  opts: { when: (e: unknown) => boolean; attempts?: number; delayMs?: number; maxDelayMs?: number },
): Promise<T> {
  const attempts = opts.attempts ?? 10;
  let delay = opts.delayMs ?? 1_000;
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= attempts || !opts.when(e)) throw e;
      await sleep(delay);
      delay = Math.min(delay * 1.5, opts.maxDelayMs ?? 10_000);
    }
  }
}

/**
 * Retrying a call that names a role created moments ago: IAM takes ~10 s
 * before Lambda can assume it. Polled about every 1.5 s, so the call goes
 * through soon after it can, for up to ~90 s.
 */
export const ROLE_PROPAGATION = { attempts: 60, delayMs: 1_000, maxDelayMs: 1_500 } as const;

/** Waits for every promise, then fails with the first failure, so nothing runs on after a deploy fails. */
export async function settleAll<T extends readonly unknown[] | []>(
  promises: T,
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const results: ReadonlyArray<PromiseSettledResult<unknown>> = await Promise.allSettled(
    promises as readonly unknown[],
  );
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
  return results.map((r) => (r as PromiseFulfilledResult<unknown>).value) as {
    -readonly [K in keyof T]: Awaited<T[K]>;
  };
}

/** Run async work over items with bounded concurrency. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = Array.from<R>({ length: items.length });
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

// ------------------------------------------------------------------ tags

export function stageTags(app: string, stage: string): Record<string, string> {
  return { [TAGS.managed]: 'true', [TAGS.app]: app, [TAGS.stage]: stage };
}

export function platformTags(component: string): Record<string, string> {
  return { [TAGS.managed]: 'true', 'platform:component': component };
}

export function tagList(tags: Record<string, string>): { Key: string; Value: string }[] {
  return Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
}

export function tagListLower(tags: Record<string, string>): { key: string; value: string }[] {
  return Object.entries(tags).map(([key, value]) => ({ key, value }));
}

// ------------------------------------------------------------------ arns

export interface PolicyStatement {
  Sid?: string;
  Effect: 'Allow' | 'Deny';
  Action: string | string[];
  Resource?: string | string[];
  NotResource?: string | string[];
  Principal?: Record<string, string | string[]>;
  Condition?: Record<string, Record<string, string | string[] | boolean>>;
}

export interface PolicyDocument {
  Version: '2012-10-17';
  Statement: PolicyStatement[];
}

export function policy(...statements: PolicyStatement[]): PolicyDocument {
  return { Version: '2012-10-17', Statement: statements };
}

/** Deep-equal for policy documents that may come back URL-encoded from IAM. */
export function samePolicy(a: string | PolicyDocument | undefined, b: PolicyDocument): boolean {
  if (!a) return false;
  const parsed = typeof a === 'string' ? (JSON.parse(decodeURIComponent(a)) as unknown) : a;
  return canonical(parsed) === canonical(b);
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .toSorted()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}
