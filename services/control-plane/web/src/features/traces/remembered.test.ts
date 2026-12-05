import { afterEach, describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { spansKept } from '#domain/trace';
import { guessSpans, readSeen, rememberSeen, SPANS_GUESS, seenKey, VIEW_SPANS_GUESS } from './remembered.ts';

const stub = () => {
  const items: Record<string, string> = {};
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (key: string) => items[key] ?? null,
      setItem: (key: string, value: string) => {
        items[key] = value;
      },
    },
    configurable: true,
    writable: true,
  });
};

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'localStorage');
});

const remember = (trace: string, seen: { title: string; kept: boolean; spans?: number }) =>
  rememberSeen([{ key: seenKey('atlas', 'prod', trace), trace: seen }]);

describe('what a browser remembers of traces', () => {
  it.effect("a trace not counted yet is guessed as long as its route's latest counted one", () =>
    Effect.gen(function* () {
      stub();
      expect(guessSpans('atlas', 'prod', 'GET /api/items/:id')).toBe(SPANS_GUESS);
      yield* remember('a', { title: 'GET /api/items/:id', kept: true, spans: 3 });
      yield* remember('b', { title: 'GET /api/items/:id', kept: true, spans: 4 });
      yield* remember('c', { title: 'POST /api/items', kept: true, spans: 12 });
      expect(guessSpans('atlas', 'prod', 'GET /api/items/:id')).toBe(4);
      // Another route's, another stage's, or an unknown title's: the usual guess.
      expect(guessSpans('atlas', 'prod', 'GET /api/search')).toBe(SPANS_GUESS);
      expect(guessSpans('atlas', 'pr-41', 'GET /api/items/:id')).toBe(SPANS_GUESS);
      expect(guessSpans('atlas', 'prod', undefined)).toBe(SPANS_GUESS);
    }),
  );

  it.effect(
    "a page view known only by its link's kind is guessed as long as the stage's latest page view",
    () =>
      Effect.gen(function* () {
        stub();
        expect(guessSpans('atlas', 'prod', undefined, true)).toBe(VIEW_SPANS_GUESS);
        yield* remember('v1', { title: 'view /search', kept: true, spans: 3 });
        yield* remember('v2', { title: 'view /', kept: true, spans: 4 });
        yield* remember('r', { title: 'GET /api/search', kept: true, spans: 9 });
        expect(guessSpans('atlas', 'prod', undefined, true)).toBe(4);
        expect(guessSpans('atlas', 'prod', undefined)).toBe(SPANS_GUESS);
      }),
  );

  it.effect('the list naming a trace again keeps what its page counted', () =>
    Effect.gen(function* () {
      stub();
      yield* remember('a', { title: 'GET /api/items/:id', kept: true, spans: 3 });
      yield* remember('a', { title: 'GET /api/items/:id', kept: true });
      expect(readSeen(seenKey('atlas', 'prod', 'a'))).toEqual({
        title: 'GET /api/items/:id',
        kept: true,
        spans: 3,
      });
    }),
  );
});

describe("whether a line's trace kept its spans", () => {
  const base = { _p: 1, ts: 0, app: 'atlas', stage: 'prod', rev: 'r1', trace: 't1' } as const;
  it('a span, a page view or an error says so; a request or job by its span; a log line cannot', () => {
    const req = { ...base, t: 'req', method: 'GET', route: '/', status: 200, dur: 5 } as const;
    expect(spansKept({ ...req, span: 's1' })).toBe(true);
    expect(spansKept({ ...req, calls: 3 })).toBe(false);
    expect(spansKept({ ...base, t: 'err', name: 'E', message: 'm', source: 'http', fingerprint: 'f1' })).toBe(
      true,
    );
    expect(spansKept({ ...base, t: 'log', level: 'info', msg: 'hi' })).toBeUndefined();
    expect(spansKept(undefined)).toBeUndefined();
  });
});
