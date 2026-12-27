/**
 * The access tokens minted lately, read from the app's Activity. Nothing keeps a token: it's signed
 * with its stage's key, so it works until it expires or that key changes, which a rotation or a
 * change to who can open the app does for every stage at once.
 */
import type { ActivityEvent } from '@ericminassian/platform-core';

/** How long back the log reads: the longest a token can last. */
export const TOKENS_DAYS = 30;

export interface MintedToken {
  readonly id: string;
  readonly at: string;
  readonly by: string;
  readonly stage: string;
  /** How long it was minted for, in ms. */
  readonly life: number;
  readonly expiresAt: string;
  readonly state: 'valid' | 'expired' | 'rotated' | 'changed';
  /** When it stopped working, or will. */
  readonly ends: string;
}

const isPast = (event: ActivityEvent, now: number) => Date.parse(event.ts) < now - TOKENS_DAYS * 86_400_000;

/** Whether these events (newest first) go back past the days the list is of: it has all its tokens. */
export const readsPastTokens = (events: ReadonlyArray<ActivityEvent>, now: number): boolean => {
  const last = events.at(-1);
  return last !== undefined && isPast(last, now);
};

/** The tokens among an app's access events (newest first), newest first, and how each stands at `now`. */
export const tokensOf = (events: ReadonlyArray<ActivityEvent>, now: number): ReadonlyArray<MintedToken> => {
  const tokens: Array<MintedToken> = [];
  /** The change that ended the keys of whatever comes next (what happened before it). */
  let ended: ActivityEvent | undefined;
  for (const event of events) {
    if (isPast(event, now)) break;
    if (event.kind === 'access.rotate' || event.kind === 'access.update') {
      ended = event;
      continue;
    }
    if (event.kind !== 'access.token' || event.expiresAt === undefined || event.stage === undefined) continue;
    const expires = Date.parse(event.expiresAt);
    const cut = ended !== undefined && Date.parse(ended.ts) < expires ? ended : undefined;
    tokens.push({
      id: event.id,
      at: event.ts,
      by: event.actor,
      stage: event.stage,
      life: expires - Date.parse(event.ts),
      expiresAt: event.expiresAt,
      ...(cut !== undefined
        ? { state: cut.kind === 'access.rotate' ? ('rotated' as const) : ('changed' as const), ends: cut.ts }
        : { state: expires <= now ? ('expired' as const) : ('valid' as const), ends: event.expiresAt }),
    });
  }
  return tokens;
};

const HOUR = 3600;

/** How long a token can be asked to last, in words and as `plat access token --for` takes it. */
export const TOKEN_LIVES = [
  { seconds: HOUR, label: '1 hour', cli: '1h' },
  { seconds: 24 * HOUR, label: '1 day', cli: '1d' },
  { seconds: 7 * 24 * HOUR, label: '7 days', cli: '7d' },
  { seconds: 30 * 24 * HOUR, label: '30 days', cli: '30d' },
] as const;

/**
 * A lifetime in words: "1 hour", "7 days", "90 minutes". Its mint is recorded a moment after its clock
 * starts.
 */
export const lifeWords = (ms: number): string => {
  const minutes = Math.round(ms / 60_000);
  const [size, unit] =
    minutes >= 1440 && minutes % 1440 === 0
      ? [minutes / 1440, 'day']
      : minutes % 60 === 0 && minutes > 0
        ? [minutes / 60, 'hour']
        : [minutes, 'minute'];
  return `${size} ${size === 1 ? unit : `${unit}s`}`;
};
