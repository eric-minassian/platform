import { describe, expect, it } from '@effect/vitest';
import type { CollectionDefinition } from '@ericminassian/platform-core';
import { type Change, isNew, newId } from './change.ts';
import {
  blankDocument,
  carriedOver,
  cellOf,
  changed,
  csvOf,
  differences,
  documentId,
  duplicateOf,
  type Field,
  headingField,
  keyOf,
  nameOf,
  nextId,
  problemsOf,
  problemWords,
  readOnlyWhy,
  revised,
  straysIn,
  structureOf,
  updateTo,
  valueText,
  writesOf,
} from './documents.ts';

const object = (properties: Record<string, unknown>, required: ReadonlyArray<string>) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const sources: CollectionDefinition = {
  name: 'sources',
  partition: ['id'],
  sort: [],
  indexes: [{ name: 'byStatus', slot: 1, partition: ['status'], sort: [] }],
  schema: {
    $ref: '#/$defs/Source',
    $defs: {
      Source: object(
        {
          title: { type: 'string', minLength: 1 },
          id: { type: 'string', pattern: '^src_[a-z0-9_]+$' },
          feedUrl: { type: 'string', format: 'uri' },
          status: { enum: ['ok', 'failing'] },
          failures: { type: 'number' },
          note: { type: ['string', 'null'] },
        },
        ['id', 'title', 'feedUrl', 'status', 'failures'],
      ),
    },
  },
};
const items: CollectionDefinition = {
  name: 'items',
  partition: ['sourceId'],
  sort: ['publishedAt'],
  indexes: [],
  ttl: 'expiresAt',
  schema: object(
    {
      sourceId: { type: 'string' },
      publishedAt: { type: 'string', format: 'date-time' },
      id: { type: 'string' },
      expiresAt: { type: 'number' },
    },
    ['sourceId', 'publishedAt', 'id'],
  ),
};

const hn = {
  id: 'src_hn',
  title: 'Hacker News',
  feedUrl: 'https://example.com/rss',
  status: 'ok',
  failures: 0,
};
const key = { pk: 'sources#src_hn', sk: '#' };
const field = (definition: CollectionDefinition | undefined, name: string, documents = [hn] as object[]) =>
  structureOf(definition, documents as never).fields.find((f) => f.name === name) as Field;
const seed = { now: Date.UTC(2026, 11, 3, 15, 40), random: [0.1, 0.4, 0.7, 0.2, 0.9, 0.5] };

describe('a collection’s fields', () => {
  it('start with its key, then follow the schema, then what only documents have', () => {
    const { fields, schemaName } = structureOf(sources, [{ ...hn, legacy: 1 }]);
    expect(schemaName).toBe('Source');
    expect(fields.map((f) => f.name)).toEqual([
      'id',
      'title',
      'feedUrl',
      'status',
      'failures',
      'note',
      'legacy',
    ]);
    expect(fields[0]).toMatchObject({ role: 'partition', required: true, declared: true });
    expect(field(sources, 'status')).toMatchObject({ indexed: ['byStatus partition'] });
    expect(field(sources, 'legacy', [{ legacy: 1 }])).toMatchObject({ declared: false, required: false });
  });

  it('have a TTL that’s a time, and read what the schema calls text as the moments it holds', () => {
    expect(field(items, 'expiresAt').shape.kind).toBe('epoch');
    const loose: CollectionDefinition = {
      ...sources,
      schema: object({ id: { type: 'string' }, at: { type: 'string' } }, []),
    };
    expect(field(loose, 'at', [{ at: '2026-12-01T10:00:00.000Z' }]).shape.kind).toBe('datetime');
    expect(field(loose, 'at', [{ at: 'soon' }]).shape.kind).toBe('string');
  });

  it('are read from the documents when nothing declares them, and then only read', () => {
    expect(field(undefined, 'hits', [{ hits: 3 }, { hits: 9 }]).shape.kind).toBe('number');
    expect(field(undefined, 'hits', [{ hits: 3 }, { hits: 'many' }]).shape.kind).toBe('any');
    expect(readOnlyWhy(undefined)).toBe('undeclared');
    expect(readOnlyWhy({ ...sources, sealed: ['title'] })).toBe('sealed');
    expect(readOnlyWhy(sources)).toBeUndefined();
    // The live deployment's own may key it otherwise: a write by this one could end up elsewhere.
    expect(readOnlyWhy(sources, true)).toBe('outdated');
  });
});

describe('a document', () => {
  it('goes by its key without the collection’s name, and is called by its id', () => {
    expect(documentId('sources', key)).toBe('src_hn');
    expect(documentId('items', { pk: 'items#src_hn', sk: '2026-12-01T10:00:00.000Z' })).toBe(
      'src_hn/2026-12-01T10:00:00.000Z',
    );
    // A `/` of its own is told from the one between the two parts of a key.
    expect(documentId('pages', { pk: 'pages#s1', sk: 'https://a.example/b%2Fc' })).toBe(
      's1/https:%2F%2Fa.example%2Fb%252Fc',
    );
    expect(documentId('pages', { pk: 'pages#a/b', sk: '#' })).toBe('a%2Fb');
    expect(nameOf({}, undefined, 's1/https:%2F%2Fa.example%2Fb%252Fc')).toBe('s1/https://a.example/b%2Fc');
    expect(nameOf(hn, sources, 'src_hn')).toBe('src_hn');
    expect(nameOf({ sourceId: 'src_hn', publishedAt: 'x' }, items, 'k')).toBe('src_hn/x');
    expect(headingField(structureOf(sources, []).fields)?.name).toBe('title');
  });

  it('shows each value the way it’s read', () => {
    const cell = (name: string, value: unknown) => cellOf(field(sources, name), value);
    expect(cell('id', 'src_hn')).toEqual({ text: 'src_hn', look: 'key' });
    expect(cell('title', 'Hacker News')).toEqual({ text: 'Hacker News', look: 'heading' });
    expect(cell('feedUrl', 'https://example.com/rss')).toEqual({ text: 'example.com/rss', look: 'quiet' });
    expect(cell('feedUrl', undefined)).toEqual({ text: 'missing', look: 'missing' });
    expect(cell('note', undefined)).toEqual({ text: '—', look: 'none' });
    expect(cell('failures', 12_040.5)).toEqual({ text: '12,040.5', look: 'number' });
    expect(cellOf(field(items, 'expiresAt'), 1_764_776_400)).toEqual({
      text: '2025-12-03 15:40:00',
      look: 'moment',
    });
    expect(cellOf(field(undefined, 'prefs', [{ prefs: {} }]), { digest: 'daily', tags: ['a'] })).toEqual({
      text: 'digest: "daily", tags: ["a"]',
      look: 'raw',
    });
  });

  it('never draws all of a value the size of a page', () => {
    const long = 'x'.repeat(100_000);
    expect(cellOf(field(sources, 'title'), long).text.length).toBeLessThan(400);
    expect(cellOf(field(undefined, 'raw', [{ raw: {} }]), { a: long, b: long }).text.length).toBeLessThan(
      400,
    );
  });

  it('exports for a spreadsheet, which never runs what’s in it', () => {
    expect(
      csvOf(
        ['id', 'n', 'tags'],
        [
          { id: '=HYPERLINK("x")', n: -4, tags: ['a', 'b'] },
          { id: 'two, lines\nhere', n: null },
        ],
      ),
    ).toBe('id,n,tags\r\n"\'=HYPERLINK(""x"")",-4,"[""a"",""b""]"\r\n"two, lines\nhere",,\r\n');
  });
});

describe('a change', () => {
  const update = updateTo({ id: 'src_hn', key, base: hn }, { ...hn, failures: 2, note: 'x' })!;

  it('is only what differs, and nothing once it’s back as it was', () => {
    expect(differences(hn, { ...hn, failures: 2 })).toEqual({ set: { failures: 2 }, remove: [] });
    const { title: _, ...untitled } = hn;
    expect(differences(hn, untitled)).toEqual({ set: {}, remove: ['title'] });
    expect(updateTo({ id: 'src_hn', key, base: hn }, { ...hn })).toBeUndefined();
    expect(changed(update, hn)).toEqual({ ...hn, failures: 2, note: 'x' });
  });

  it('is held to what it replaced: each changed field as it was, null where there was none', () => {
    expect(writesOf([update])).toEqual([
      { op: 'update', key, set: { failures: 2, note: 'x' }, expect: { failures: 0, note: null } },
    ]);
    expect(writesOf([{ kind: 'delete', id: 'src_hn', key, base: hn }])).toEqual([
      { op: 'delete', key, expect: hn },
    ]);
  });

  it('made on top of another keeps what the first one was held to', () => {
    // Someone set failures to 5 since; the person changes the title on top of their own change.
    const now = { ...hn, failures: 5 };
    const again = revised({ id: 'src_hn', key, document: now }, update, {
      ...now,
      failures: 2,
      note: 'x',
      title: 'HN',
    });
    expect(again?.set).toEqual({ failures: 2, note: 'x', title: 'HN' });
    expect(again?.base).toMatchObject({ failures: 0, title: 'Hacker News' });
    expect(again?.base).not.toHaveProperty('note');
  });

  it('that met someone else’s goes ahead on what’s there now, once a person says so', () => {
    const current = { id: 'src_hn', key, document: { ...hn, failures: 5, title: 'HN' } };
    expect(carriedOver(update, current)).toMatchObject({
      kind: 'update',
      set: { failures: 2, note: 'x' },
      base: { failures: 5, title: 'HN' },
    });
    // They did the same: nothing is left to save.
    expect(carriedOver(update, { ...current, document: { ...hn, failures: 2, note: 'x' } })).toBeUndefined();
    // They deleted it: it's saved whole again, and there's nothing to delete twice.
    expect(carriedOver(update, undefined)).toMatchObject({
      kind: 'insert',
      document: { ...hn, failures: 2, note: 'x' },
    });
    expect(carriedOver({ kind: 'delete', id: 'src_hn', key, base: hn }, undefined)).toBeUndefined();
  });

  it('that wouldn’t be saved says why, in the fewest words', () => {
    const structure = structureOf(sources, [hn]);
    const insert = (document: object): Change => ({ kind: 'insert', id: '+1', document: document as never });
    expect(problemsOf(insert(hn), structure)).toEqual([]);
    const { feedUrl: _, ...partial } = hn;
    expect(problemWords('src_43', problemsOf(insert(partial), structure))).toBe('src_43 needs feedUrl');
    expect(problemWords('src_43', problemsOf(insert({ ...hn, title: '' }), structure))).toBe(
      'src_43: title can’t be empty',
    );
  });

  it('can add what the schema doesn’t name: it’s marked, not refused', () => {
    const structure = structureOf(sources, [hn]);
    const after = { ...hn, legacy: 1 };
    expect(problemsOf(updateTo({ id: 'src_hn', key, base: hn }, after)!, structure)).toEqual([]);
    expect(straysIn(after, structure)).toEqual([['legacy']]);
    expect(straysIn(hn, structure)).toEqual([]);
    // Without a schema, nothing's out of place.
    const { schema: _, ...plain } = sources;
    expect(straysIn(after, structureOf(plain, [hn]))).toEqual([]);
  });

  it('reviews a value whole', () => {
    expect(valueText(undefined)).toBe('missing');
    expect(valueText({ a: 1 })).toBe('{"a":1}');
  });
});

describe('a new document', () => {
  it('has an id like the others’, or none when they follow no pattern', () => {
    expect(nextId(['src_9', 'src_42', 'src_hn'], seed)).toBe('src_43');
    expect(nextId(['src_9', 'src_42'], seed, 1)).toBe('src_44');
    expect(nextId(['usr_01jd8q4c', 'usr_01je3mz7'], seed)).toMatch(/^usr_[a-z0-9]{8}$/);
    expect(nextId(['0b7e5d0c-6a43-4b8e-9d57-1f2a3b4c5d6e'], seed)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(nextId(['demo', 'jo-marsh'], seed)).toBeUndefined();
    expect(isNew(newId(3))).toBe(true);
    expect(isNew('src_3')).toBe(false);
  });

  it('starts with what’s required and can be known, in the partition shown', () => {
    const structure = structureOf(items, []);
    const read = [{ sourceId: 'src_hn', publishedAt: '2026-12-01T10:00:00.000Z', id: 'itm_41' }];
    expect(blankDocument(structure, read, seed, { sourceId: 'src_hn' })).toEqual({
      sourceId: 'src_hn',
      publishedAt: '2026-12-03T15:40:00.000Z',
      id: 'itm_42',
    });
  });

  it('copied from another gets a key of its own, or leaves it to be written', () => {
    const structure = structureOf(sources, [hn]);
    const copy = duplicateOf({ ...hn, id: 'src_8' }, structure, [{ ...hn, id: 'src_8' }], seed);
    expect(copy).toEqual({ ...hn, id: 'src_9' });
    expect(duplicateOf(hn, structure, [hn], seed)).not.toHaveProperty('id');
  });

  it('is stored under the key its fields make, once they’re all there', () => {
    expect(keyOf(hn, sources)).toEqual({ pk: 'sources#src_hn', sk: '#' });
    expect(keyOf({ title: 'x' }, sources)).toBeUndefined();
  });
});
