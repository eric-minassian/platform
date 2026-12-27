import { beforeEach, describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { NO_DRAFT, withListed } from '#domain/access';
import type { Change } from '#domain/change';
import {
  bothOf,
  changesIn,
  flagsIn,
  forgetQueued,
  KeepQueued,
  placeOf,
  type Places,
  queuedWords,
  readQueued,
  withAccess,
  withChanges,
  withFlag,
  withoutFlags,
} from './queued.ts';

const update = (id: string, set: Record<string, unknown>): Change => ({
  kind: 'update',
  id,
  key: { pk: `sources#${id}`, sk: '#' },
  base: { id },
  set,
  remove: [],
});
const prod = placeOf('atlas', 'prod');
const beta = placeOf('atlas', 'beta');
const access = withListed(NO_DRAFT, 'members', 'jo-marsh', true);

describe('what’s queued', () => {
  it('holds one change for each document, and forgets a collection without any', () => {
    const add = (places: Places, changes: ReadonlyArray<Change>) =>
      withChanges(places, prod, 'sources', { changes });
    const two = add({}, [update('a', { n: 1 }), update('b', { n: 1 })]);
    const again = add(two, [update('a', { n: 2 })]);
    expect(changesIn(again, prod, 'sources')).toEqual([update('a', { n: 2 }), update('b', { n: 1 })]);
    const drop = (ids: ReadonlyArray<string>) => withChanges(again, prod, 'sources', { ids });
    expect(changesIn(drop(['a']), prod, 'sources')).toEqual([update('b', { n: 1 })]);
    expect(drop(['a', 'b'])).toEqual({});
  });

  it('is each stage’s own', () => {
    const places = withChanges({}, prod, 'sources', { changes: [update('a', { n: 1 })] });
    expect(changesIn(places, beta, 'sources')).toEqual([]);
    expect(changesIn(places, placeOf('forma', 'prod'), 'sources')).toEqual([]);
  });

  it('has a flag’s later change in place of its first, and dropping one leaves the others', () => {
    const place = placeOf('atlas');
    const places = withFlag(
      withFlag(withFlag({}, place, 'a', { rollout: 10 }), place, 'b', { enabled: false }),
      place,
      'a',
      { rollout: 25 },
    );
    expect(flagsIn(places, place)).toEqual({ a: { rollout: 25 }, b: { enabled: false } });
    expect(flagsIn(withoutFlags(places, place, ['a']), place)).toEqual({ b: { enabled: false } });
    expect(withoutFlags(places, place, ['a', 'b'])).toEqual({});
  });

  it('puts what was queued while it was read over what the tab kept', () => {
    const kept = withAccess(
      withChanges({}, prod, 'sources', { changes: [update('a', { n: 1 }), update('b', { n: 1 })] }),
      placeOf('atlas'),
      access,
    );
    const since = withChanges({}, prod, 'sources', { changes: [update('b', { n: 2 })] });
    const both = bothOf(kept, since);
    expect(changesIn(both, prod, 'sources')).toEqual([update('a', { n: 1 }), update('b', { n: 2 })]);
    expect(both[placeOf('atlas')]?.access).toEqual(access);
  });
});

describe('what signing out says would be dropped', () => {
  it('is a line for each place, with what’s queued there', () => {
    const app = placeOf('atlas');
    const documents = withChanges(
      withChanges({}, placeOf('atlas', 'pr-41'), 'sources', {
        changes: [update('a', { n: 1 }), update('b', { n: 1 })],
      }),
      placeOf('atlas', 'pr-41'),
      'items',
      { changes: [update('c', { n: 1 })] },
    );
    const flags = withFlag(documents, prod, 'ranking', { rollout: 10 });
    expect(queuedWords(withAccess(flags, app, access))).toEqual([
      ['atlas · pr-41', '2 changes to sources and 1 change to items'],
      ['atlas · prod', '1 change to flags'],
      ['atlas', 'changes to access'],
    ]);
    expect(queuedWords({})).toEqual([]);
  });
});

describe('what this tab keeps of it', () => {
  beforeEach(forgetQueued);
  const places = withChanges({}, prod, 'sources', { changes: [update('a', { n: 1 })] });
  const keep = (login: string, of: Places) => KeepQueued.make({ login, places: of }).effect;

  it.effect('is one person’s: no one else signed in here reads it', () =>
    Effect.gen(function* () {
      yield* keep('demo', places);
      expect(readQueued('demo')).toEqual(places);
      expect(readQueued('jo-marsh')).toEqual({});
    }),
  );

  it.effect('goes once nothing’s queued, or it’s forgotten', () =>
    Effect.gen(function* () {
      yield* keep('demo', places);
      yield* keep('demo', {});
      expect(sessionStorage.length).toBe(0);
      yield* keep('demo', places);
      forgetQueued();
      expect(readQueued('demo')).toEqual({});
    }),
  );
});
