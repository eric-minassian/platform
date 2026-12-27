import type { ActivityEvent } from '@ericminassian/platform-core';
import { describe, expect, it } from 'vitest';
import { lifeWords, tokensOf } from './tokens.ts';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
const event = (
  kind: ActivityEvent['kind'],
  hours: number,
  rest: Partial<ActivityEvent> = {},
): ActivityEvent => ({
  id: `${kind}:${hours}`,
  ts: ago(hours),
  app: 'atlas',
  actor: 'demo',
  kind,
  ...rest,
});
const mint = (hours: number, life: number) =>
  event('access.token', hours, { stage: 'pr-41', expiresAt: ago(hours - life) });

describe('tokensOf', () => {
  it('ends a token by its time, by the rotation after it, or by the access change after it', () => {
    const tokens = tokensOf(
      [
        mint(1, 24),
        event('access.rotate', 2),
        mint(3, 24),
        // It had run out before the keys changed: expired, not ended.
        mint(5, 1),
        event('access.update', 6),
        mint(7, 24),
      ],
      NOW,
    );
    expect(tokens.map((t) => [t.state, t.ends])).toEqual([
      ['valid', ago(-23)],
      ['rotated', ago(2)],
      ['expired', ago(4)],
      ['changed', ago(6)],
    ]);
  });

  it('leaves out what was minted over 30 days ago', () => {
    expect(tokensOf([mint(24 * 31, 24)], NOW)).toEqual([]);
  });

  it('says a lifetime in its largest whole unit', () => {
    expect([1, 24, 24 * 7, 1.5].map((hours) => lifeWords(hours * HOUR + 12))).toEqual([
      '1 hour',
      '1 day',
      '7 days',
      '90 minutes',
    ]);
  });
});
