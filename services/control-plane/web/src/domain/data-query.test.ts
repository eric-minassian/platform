import { describe, expect, it } from '@effect/vitest';
import type { CollectionDefinition, DocumentKey } from '@ericminassian/platform-core';
import {
  codeOf,
  isGet,
  pathOf,
  queryFor,
  queryForId,
  readFilterValue,
  readKeyValue,
  roughly,
  scanCost,
  shortWords,
  smallUsd,
  unanswered,
  unitWords,
  valueWords,
} from './data-query.ts';
import { documentId, structureOf } from './documents.ts';
import { shapeOf } from './shapes.ts';

const items: CollectionDefinition = {
  name: 'items',
  partition: ['sourceId'],
  sort: ['publishedAt'],
  indexes: [{ name: 'byTag', slot: 1, partition: ['tag'], sort: ['publishedAt'] }],
  schema: {
    type: 'object',
    properties: {
      sourceId: { type: 'string' },
      publishedAt: { type: 'string', format: 'date-time' },
      tag: { type: 'string' },
      score: { type: 'number' },
    },
    required: ['sourceId', 'publishedAt'],
  },
};
const sources: CollectionDefinition = { name: 'sources', partition: ['id'], sort: [], indexes: [] };
const field = (name: string) => structureOf(items, []).fields.find((f) => f.name === name);

describe('how documents are read', () => {
  it('is by the collection’s key, an index, or a scan', () => {
    expect(pathOf({}, items)).toBeUndefined();
    expect(pathOf({ partition: { sourceId: 'src_hn' } }, items)?.index).toBeUndefined();
    expect(pathOf({ index: 'byTag' }, items)?.partition).toEqual(['tag']);
    expect(pathOf({ index: 'gone' }, items)).toBeUndefined();
  });

  it('waits for the first partition value, and is one document once its key is whole', () => {
    const own = pathOf({ partition: {} }, items);
    expect(unanswered({ partition: {} }, own)).toBe('sourceId');
    const one = { partition: { sourceId: 'src_hn' } };
    expect(unanswered(one, own)).toBeUndefined();
    expect(isGet(one, own)).toBe(false);
    expect(isGet({ ...one, sort: { op: 'eq', values: ['2026-12-01T10:00:00.000Z'] } }, own)).toBe(true);
    const id = { partition: { id: 'src_hn' } };
    expect(isGet(id, pathOf(id, sources))).toBe(true);
  });

  it('finds a document again from its fields, or from its name in an address', () => {
    expect(queryFor({ sourceId: 'src_hn', tag: 'web' }, { partition: ['sourceId'], sort: [] })).toEqual({
      partition: { sourceId: 'src_hn' },
    });
    expect(queryFor({}, { partition: ['sourceId'], sort: [] })).toBeUndefined();
    expect(queryForId('src_hn/2026-12-01T10:00:00.000Z', items)).toEqual({
      partition: { sourceId: 'src_hn' },
      sort: { op: 'eq', values: ['2026-12-01T10:00:00.000Z'] },
    });
    // Half a key names no one document.
    expect(queryForId('src_hn', items)).toBeUndefined();
    // Without a sort key a slash is part of the id.
    expect(queryForId('a/b', sources)).toEqual({ partition: { id: 'a/b' } });
    // An id's own slashes, in both parts, and with several fields in one.
    const orders = { ...items, partition: ['org', 'user'], sort: ['at', 'path'] };
    const roundTrip = (definition: typeof items, key: DocumentKey) =>
      queryForId(documentId(definition.name, key), definition);
    expect(roundTrip(items, { pk: 'items#a/b', sk: 'https://a.example/b/c%2F' })).toEqual({
      partition: { sourceId: 'a/b' },
      sort: { op: 'eq', values: ['https://a.example/b/c%2F'] },
    });
    expect(roundTrip(orders, { pk: 'items#acme#u1', sk: '2026#a/b' })).toEqual({
      partition: { org: 'acme', user: 'u1' },
      sort: { op: 'eq', values: ['2026#a/b'] },
    });
    expect(roundTrip(sources, { pk: 'sources#a/b', sk: '#' })).toEqual({ partition: { id: 'a/b' } });
    // A name, as a change says what it was made to.
    expect(queryForId('s1/https://a.example/b', items)).toEqual({
      partition: { sourceId: 's1' },
      sort: { op: 'eq', values: ['https://a.example/b'] },
    });
    expect(queryForId('acme/u1/2026/home', orders)).toEqual({
      partition: { org: 'acme', user: 'u1' },
      sort: { op: 'eq', values: ['2026#home'] },
    });
    // A collection whose fields aren't known goes by its partition whole.
    expect(queryForId('gh/#', undefined)).toEqual({ partition: { pk: 'gh' } });
  });
});

describe('what’s typed on the bar', () => {
  it('is a key value as the field stores it', () => {
    expect(readKeyValue(field('publishedAt'), '2026-12-01')).toEqual({ value: '2026-12-01T00:00:00.000Z' });
    expect(readKeyValue(field('publishedAt'), 'yesterday')).toEqual({
      problem: 'A date and time, such as 2026-12-03 15:40:00',
    });
    // The start of a moment isn't one.
    expect(readKeyValue(field('publishedAt'), '2026-12', 'begins_with')).toEqual({ value: '2026-12' });
    expect(readKeyValue(field('sourceId'), ' src_hn ')).toEqual({ value: 'src_hn' });
    expect(readKeyValue(field('sourceId'), ' ')).toEqual({ problem: 'Enter a value' });
  });

  it('is a filter value that compares with what documents hold', () => {
    const shape = (node: unknown) => shapeOf(node, {});
    expect(readFilterValue(shape({ type: 'number' }), 'gte', '10')).toEqual({ value: 10 });
    expect(readFilterValue(shape({ type: 'boolean' }), 'eq', 'true')).toEqual({ value: true });
    expect(readFilterValue(shape({ type: 'string', format: 'uri' }), 'contains', 'feed')).toEqual({
      value: 'feed',
    });
    expect(readFilterValue(shape({ type: 'array', items: { type: 'number' } }), 'contains', '3')).toEqual({
      value: 3,
    });
    expect(readFilterValue(shape({}), 'eq', '3')).toEqual({ value: 3 });
    expect(readFilterValue(shape({ type: 'number' }), 'gte', 'x')).toEqual({ problem: 'Must be a number' });
  });

  it('reads back in as few words as it takes', () => {
    const at = field('publishedAt')!.shape;
    expect(valueWords(at, '2026-12-01T00:00:00.000Z')).toBe('2026-12-01');
    expect(valueWords(at, '2026-12-01T09:30:00.000Z')).toBe('2026-12-01 09:30:00');
    expect(shortWords('2026-12-01')).toBe('Dec 1');
    expect(shortWords('src_hn')).toBe('src_hn');
  });
});

describe('what a read costs', () => {
  it('is worked out from the bytes it goes through', () => {
    const cost = scanCost(61_400_000);
    expect(cost.units).toBeCloseTo(7495, 0);
    expect(roughly(cost.units)).toBe('7,500');
    expect(smallUsd(cost.usd)).toBe('under $0.001');
    expect(smallUsd(0.0124)).toBe('$0.012');
    expect(unitWords(1)).toBe('1 read unit');
    expect(unitWords(0.5)).toBe('0.5 read units');
  });
});

describe('the same read as the app’s code', () => {
  it('gets one document, or queries a partition with its conditions', () => {
    expect(codeOf('sources', { partition: { id: 'src_hn' } }, sources, 50)).toBe(
      "await sources.get({ id: 'src_hn' })",
    );
    expect(
      codeOf(
        'items',
        { index: 'byTag', partition: { tag: "it's" }, sort: { op: 'gte', values: ['2026'] }, reverse: true },
        items,
        50,
      ),
    ).toBe("await items.query({ tag: 'it\\'s' }, { index: 'byTag', gte: '2026', reverse: true, limit: 50 })");
  });

  it('filters what came back, and has no code for a scan', () => {
    expect(
      codeOf(
        'items',
        { partition: { sourceId: 'src_hn' }, filters: [{ field: 'score', op: 'gte', value: 10 }] },
        items,
        50,
      ),
    ).toBe("(await items.query({ sourceId: 'src_hn' }, { limit: 50 })).items.filter((d) => d.score >= 10)");
    expect(codeOf('items', {}, items, 50)).toBeUndefined();
  });
});
