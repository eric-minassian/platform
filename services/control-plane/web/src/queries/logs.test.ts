import { describe, expect, it } from '@effect/vitest';
import type { LogsResponse } from '@ericminassian/platform-core';
import { Effect } from 'effect';
import { pageWithLines } from './logs.ts';

const line = { ts: '2026-12-03T10:00:00Z', stream: 'web', message: 'found' };

/** A search that answers `pages` in turn, each naming the next, and what it was asked for. */
const searchOf = (pages: ReadonlyArray<LogsResponse['lines']>) => {
  const asked: Array<string | undefined> = [];
  const read = (cursor: string | undefined) =>
    Effect.sync((): LogsResponse => {
      asked.push(cursor);
      const at = Number(cursor ?? 0);
      return { lines: pages[at] ?? [], ...(at + 1 < pages.length ? { nextToken: String(at + 1) } : {}) };
    });
  return { asked, read };
};

describe('a page of lines', () => {
  it.effect('reads past answers that found nothing yet, to the first with lines', () =>
    Effect.gen(function* () {
      const { asked, read } = searchOf([[], [], [line], [line]]);
      expect(yield* pageWithLines(read, undefined)).toEqual({ lines: [line], nextToken: '3' });
      expect(asked).toEqual([undefined, '1', '2']);
    }),
  );

  it.effect('is empty only when the search is over', () =>
    Effect.gen(function* () {
      const { asked, read } = searchOf([[line], [], []]);
      expect(yield* pageWithLines(read, '1')).toEqual({ lines: [] });
      expect(asked).toEqual(['1', '2']);
    }),
  );
});
