import { describe, expect, it } from '@effect/vitest';
import type { CollectionDefinition, DataDocument } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { AsyncResult } from 'effect/reactivity';
import type { Change } from '#domain/change';
import { documentId, structureOf } from '#domain/documents';
import { formAfter, FormMessage, formOf } from '../form/form.ts';
import { findFor, storedOf } from './now.ts';
import { indexFor, throughIndex } from './plan.ts';
import { afterReread, columnsOf, findRow, KEY_COLUMN, NOTHING_WRITTEN, rowsOf, shown } from './rows.ts';
import { declarationOf } from './Structure.ts';

const items: CollectionDefinition = {
  name: 'items',
  partition: ['sourceId'],
  sort: ['publishedAt'],
  indexes: [{ name: 'byTag', slot: 1, partition: ['tag'], sort: ['publishedAt'] }],
  ttl: 'expiresAt',
};
const document = (id: string, more: object = {}): DataDocument => ({
  key: { pk: `sources#${id}`, sk: '#' },
  document: { id, ...more },
});
const update = (id: string, set: Record<string, unknown>): Change => ({
  kind: 'update',
  id,
  key: { pk: `sources#${id}`, sk: '#' },
  base: { id },
  set,
  remove: [],
});

describe('the rows', () => {
  const read = [document('a', { n: 3 }), document('b', { n: 1 }), document('c', { n: 2 })];
  const rows = (more: Partial<Parameters<typeof rowsOf>[0]> = {}) =>
    rowsOf({
      collection: 'sources',
      documents: read,
      written: NOTHING_WRITTEN,
      changes: [],
      sort: null,
      ...more,
    });
  const ids = (more?: Partial<Parameters<typeof rowsOf>[0]>) => rows(more).map((r) => r.id);

  it('are what was read, with new documents on top, the last added first', () => {
    const insert = (id: string): Change => ({ kind: 'insert', id, document: {} });
    expect(ids()).toEqual(['a', 'b', 'c']);
    expect(ids({ changes: [insert('+1'), insert('+2'), update('b', { n: 9 })] })).toEqual([
      '+2',
      '+1',
      'a',
      'b',
      'c',
    ]);
    expect(ids({ sort: { key: 'n', desc: false } })).toEqual(['b', 'c', 'a']);
  });

  it('show what was saved without reading it all again', () => {
    const written = { documents: [document('b', { n: 7 }), document('z')], added: ['z'], gone: ['c'] };
    expect(ids({ written })).toEqual(['z', 'a', 'b']);
    expect(rows({ written })[2]!.document['n']).toBe(7);
    // Read again, only a new document this query doesn't find is still worth showing.
    expect(afterReread(written, 'sources', read)).toEqual({
      documents: [document('z')],
      added: ['z'],
      gone: [],
    });
    expect(afterReread(written, 'sources', [...read, document('z')])).toBe(NOTHING_WRITTEN);
  });

  it('look as their change would leave them, and are found by id or name', () => {
    const [a] = rows();
    expect(shown(a!, update('a', { n: 8 }))).toEqual({ id: 'a', n: 8 });
    const structure = structureOf({ ...items, name: 'sources', partition: ['id'], sort: [] }, []);
    expect(findRow(rows(), 'b', structure)?.id).toBe('b');
    expect(findRow(rows(), 'nope', structure)).toBeUndefined();
  });

  it('have a link’s document from its key, by its id or its name, slashes and all', () => {
    const pages: CollectionDefinition = { name: 'pages', partition: ['site'], sort: ['url'], indexes: [] };
    const page = {
      key: { pk: 'pages#s1', sk: 'https://a.example/b/c' },
      document: { site: 's1', url: 'https://a.example/b/c' },
    };
    for (const item of [documentId('pages', page.key), 's1/https://a.example/b/c']) {
      const props = {
        app: AppName.make('atlas'),
        stage: StageName.make('prod'),
        collection: 'pages',
        known: true,
        definition: pages,
        query: {},
        item,
      };
      expect(findFor(props)).toEqual({
        partition: { site: 's1' },
        sort: { op: 'eq', values: ['https://a.example/b/c'] },
      });
      const stored = storedOf({
        props,
        model: { written: NOTHING_WRITTEN },
        documents: AsyncResult.initial(),
        found: AsyncResult.success(page),
      });
      expect(stored.sourceOf(item)?.source).toEqual(page);
    }
  });

  it('have the key’s columns first, or the key whole where its fields aren’t known', () => {
    const names = (definition: CollectionDefinition | undefined) =>
      columnsOf(structureOf(definition, [{ title: 'x' }]), []).map((c) => [c.name, c.pin, c.lastPin]);
    expect(names(items).slice(0, 3)).toEqual([
      ['sourceId', 0, false],
      ['publishedAt', 1, true],
      ['tag', undefined, false],
    ]);
    expect(names(undefined)).toEqual([
      [KEY_COLUMN, 0, true],
      ['title', undefined, false],
    ]);
    // Hiding never takes the key away.
    expect(columnsOf(structureOf(items, []), ['sourceId', 'tag']).map((c) => c.name)).toEqual([
      'sourceId',
      'publishedAt',
      'expiresAt',
    ]);
  });
});

describe('a scan’s way out', () => {
  it('is an index one partition of which has what the filters look for', () => {
    const query = {
      filters: [
        { field: 'tag', op: 'eq', value: 'web' },
        { field: 'score', op: 'gte', value: 10 },
      ],
    } as const;
    const path = indexFor(query, items)!;
    expect(path.index).toBe('byTag');
    expect(throughIndex(query, path)).toEqual({
      index: 'byTag',
      partition: { tag: 'web' },
      filters: [{ field: 'score', op: 'gte', value: 10 }],
    });
    expect(indexFor({ filters: [{ field: 'score', op: 'eq', value: 10 }] }, items)).toBeUndefined();
  });
});

describe('the form', () => {
  const start = formOf({ title: 'A', tags: ['x', 'y', 'z'], prefs: { digest: 'daily' } });

  it('keeps what’s typed until it’s a value, and why it isn’t', () => {
    const bad = formAfter(
      start,
      FormMessage.TypedField({ path: ['score'], text: '12x', problem: 'Must be a number' }),
    );
    expect(bad.value).toEqual(start.value);
    expect(Object.values(bad.bad)).toEqual(['Must be a number']);
    const good = formAfter(bad, FormMessage.TypedField({ path: ['score'], text: '1,2', value: 12 }));
    expect(good.value['score']).toBe(12);
    expect(good.bad).toEqual({});
    // Left, the field reads as the console writes the value.
    expect(formAfter(good, FormMessage.LeftField({ path: ['score'] })).texts).toEqual({});
    const left = formAfter(bad, FormMessage.LeftField({ path: ['score'] }));
    expect([left.texts, left.bad]).toEqual([bad.texts, bad.bad]);
  });

  it('changes a value deep inside without touching the one it came from', () => {
    const next = formAfter(start, FormMessage.SetField({ path: ['prefs', 'digest'], value: 'off' }));
    expect(next.value['prefs']).toEqual({ digest: 'off' });
    expect(start.value['prefs']).toEqual({ digest: 'daily' });
    expect(formAfter(start, FormMessage.RemovedField({ path: ['prefs'] })).value).not.toHaveProperty('prefs');
  });

  it('forgets what was typed in a list once its items move', () => {
    const typed = formAfter(start, FormMessage.TypedField({ path: ['tags', 2], text: 'zz', value: 'zz' }));
    const less = formAfter(typed, FormMessage.RemovedField({ path: ['tags', 0] }));
    expect(less.value['tags']).toEqual(['y', 'zz']);
    expect(less.texts).toEqual({});
  });

  it('adds the item typed at a list’s end, and starts a list where there was none', () => {
    const typed = formAfter(start, FormMessage.TypedItem({ path: ['tags'], text: 'w' }));
    const added = formAfter(typed, FormMessage.AddedItem({ path: ['tags'], value: 'w' }));
    expect(added.value['tags']).toEqual(['x', 'y', 'z', 'w']);
    expect(added.texts).toEqual({});
    expect(formAfter(start, FormMessage.AddedItem({ path: ['links'], value: 1 })).value['links']).toEqual([
      1,
    ]);
  });
});

describe('the declaration', () => {
  it('is the app’s own, with its schema by name', () => {
    expect(declarationOf(items, 'Item')).toBe(
      [
        "db.collection('items', {",
        '  schema: Item,',
        "  partition: 'sourceId',",
        "  sort: 'publishedAt',",
        '  indexes: {',
        '    byTag: {',
        '      slot: 1,',
        "      partition: 'tag',",
        "      sort: 'publishedAt',",
        '    },',
        '  },',
        "  ttl: 'expiresAt',",
        '});',
      ].join('\n'),
    );
    expect(declarationOf({ ...items, partition: ['org', 'repo'], indexes: [] }, undefined)).toContain(
      "  schema: …,\n  partition: ['org', 'repo'],",
    );
  });
});
