import type { SecretsResponse } from '@ericminassian/platform-core';
import { describe, expect, it } from 'vitest';
import { isMissing, secretRows, valueOf } from './secrets.ts';

const answer = (response: Partial<SecretsResponse>): SecretsResponse => ({
  secrets: [],
  declared: [],
  missing: [],
  ...response,
});

const shared = { name: 'SENTRY_DSN', scope: 'shared' as const, updatedAt: '2026-10-24T00:00:00.000Z' };

const rows = secretRows(
  new Map([
    [
      'prod',
      answer({
        secrets: [{ name: 'RANKING_KEY', scope: 'stage', stage: 'prod', updatedBy: 'demo' }, shared],
        declared: ['RANKING_KEY', 'FEED_TOKEN'],
        descriptions: { RANKING_KEY: 'Key for the ranking model' },
      }),
    ],
    [
      'pr-41',
      answer({
        secrets: [{ name: 'SENTRY_DSN', scope: 'stage', stage: 'pr-41' }, shared],
        declared: ['RANKING_KEY'],
      }),
    ],
  ]),
);
const cell = (name: string, stage: string) => rows.find((row) => row.name === name)!.cells.get(stage)!;

describe('secretRows', () => {
  it('lists what a stage declares before what only has a value', () => {
    expect(rows.map((row) => [row.name, row.declared])).toEqual([
      ['FEED_TOKEN', true],
      ['RANKING_KEY', true],
      ['SENTRY_DSN', false],
    ]);
    expect(rows[1]!.description).toBe('Key for the ranking model');
  });

  it('says a declared secret is missing only where nothing answers', () => {
    expect(isMissing(cell('RANKING_KEY', 'prod'))).toBe(false);
    expect(isMissing(cell('RANKING_KEY', 'pr-41'))).toBe(true);
    expect(isMissing(cell('FEED_TOKEN', 'prod'))).toBe(true);
    // pr-41 doesn't declare it: nothing there asks for it.
    expect(isMissing(cell('FEED_TOKEN', 'pr-41'))).toBe(false);
  });

  it('reads the stage’s own value before the shared one', () => {
    expect(valueOf(cell('SENTRY_DSN', 'prod'))?.scope).toBe('shared');
    expect(valueOf(cell('SENTRY_DSN', 'pr-41'))?.scope).toBe('stage');
  });
});
