import { TAGS } from '@ericminassian/platform-core';
import { Duration, Effect, Schedule } from 'effect';
import { ResourceFailed } from './errors.ts';

/**
 * How `waitFor` polls: every 400 ms for the first 30 s, which is when nearly
 * every update, version or table settles and a late look costs the deploy
 * that long; then backing off ×1.5 to 5 s apart, so a long wait doesn't spend
 * the API's rate limit.
 */
export const POLL = Schedule.concat(
  Schedule.spaced('400 millis').pipe(Schedule.upTo({ duration: '30 seconds' })),
  Schedule.min([Schedule.exponential('600 millis', 1.5), Schedule.spaced('5 seconds')]),
);

/**
 * Up to `attempts` tries in all, `delay` apart at first and ×1.5 after each,
 * up to `maxDelay` (default 10 s): for a domain's eventual consistency. The
 * SDK's own retries (`maxAttempts`) handle throttling.
 */
export const backoff = (options: {
  attempts: number;
  delay: Duration.Input;
  maxDelay?: Duration.Input;
}): Schedule.Schedule<Duration.Duration> =>
  Schedule.min([
    Schedule.exponential(options.delay, 1.5),
    Schedule.spaced(options.maxDelay ?? '10 seconds'),
  ]).pipe(Schedule.upTo({ times: options.attempts - 1 }));

/** The default domain retry: 10 tries, 1 s apart at first, backing off to 10 s. */
export const RETRY = backoff({ attempts: 10, delay: '1 second' });

/**
 * Retrying a call that names a role created moments ago: IAM takes ~10 s
 * before Lambda can assume it. Tried about every 1.5 s, so the call goes
 * through soon after it can, for up to ~90 s.
 */
export const ROLE_PROPAGATION = backoff({ attempts: 60, delay: '1 second', maxDelay: '1.5 seconds' });

/**
 * Runs `probe` on `POLL` until it answers something truthy, which it
 * returns; after `timeout` (default 2 minutes) fails with "Timed out waiting
 * for `what`".
 */
export const waitFor = <A, E, R>(
  what: string,
  probe: Effect.Effect<A | undefined | null | false, E, R>,
  options: { timeout?: Duration.Input } = {},
): Effect.Effect<A, E | ResourceFailed, R> =>
  probe.pipe(
    Effect.repeat({ until: Boolean, schedule: POLL }),
    // POLL never ends, so the repeat answers only once `until` holds.
    Effect.map((v) => v as A),
    Effect.timeoutOrElse({
      duration: options.timeout ?? '2 minutes',
      orElse: () => Effect.fail(new ResourceFailed({ message: `Timed out waiting for ${what}` })),
    }),
  );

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
