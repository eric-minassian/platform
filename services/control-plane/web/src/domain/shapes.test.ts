import { describe, expect, it } from '@effect/vitest';
import {
  alternativeLabel,
  alternativesOf,
  blankOf,
  checkOf,
  editText,
  momentOf,
  momentText,
  propertiesOf,
  readJson,
  readText,
  restOf,
  shapeOf,
  shapeOfValue,
  suits,
  unnamedIn,
  unnamedWords,
} from './shapes.ts';

const ROOT = {
  $defs: {
    Prefs: {
      type: 'object',
      properties: { digest: { enum: ['daily', 'off'] }, tags: { type: 'array', items: { type: 'string' } } },
      required: ['digest'],
      additionalProperties: false,
    },
    Rss: {
      type: 'object',
      properties: { kind: { const: 'rss' }, url: { type: 'string' } },
      required: ['kind'],
    },
    Api: {
      type: 'object',
      properties: { kind: { const: 'api' }, token: { type: 'string' } },
      required: ['kind'],
    },
  },
};
const shape = (node: unknown) => shapeOf(node, ROOT);

describe('what a place takes', () => {
  it('is said as the app’s code would, with null set aside', () => {
    const said = (node: unknown) => {
      const { kind, label, nullable } = shape(node);
      return [kind, label, nullable];
    };
    expect(said({ type: 'string' })).toEqual(['string', 'string', false]);
    expect(said({ type: 'string', format: 'uri' })).toEqual(['url', 'url', false]);
    expect(said({ type: 'string', format: 'date-time' })).toEqual(['datetime', 'datetime', false]);
    expect(said({ anyOf: [{ type: 'string' }, { type: 'null' }] })).toEqual(['string', 'string', true]);
    expect(said({ type: ['number', 'null'] })).toEqual(['number', 'number', true]);
    expect(said({ enum: ['a', 'b'] })).toEqual(['enum', 'enum', false]);
    expect(said({ anyOf: [{ const: 'a' }, { const: 'b' }] })).toEqual(['enum', 'enum', false]);
    expect(said({ $ref: '#/$defs/Prefs' })).toEqual(['object', 'Prefs', false]);
    expect(said({ type: 'array', items: { type: 'string' } })).toEqual(['list', 'string[]', false]);
    expect(said({ type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } })).toEqual([
      'list',
      '(string | number)[]',
      false,
    ]);
    expect(said({ anyOf: [{ $ref: '#/$defs/Rss' }, { $ref: '#/$defs/Api' }] })).toEqual([
      'union',
      'Rss | Api',
      false,
    ]);
    expect(said({})).toEqual(['any', 'any', true]);
  });

  it('keeps checks written beside the type, and the description of where it’s used', () => {
    const checked = shape({ type: 'integer', allOf: [{ minimum: 0 }], description: 'Failed fetches' });
    expect(checked).toMatchObject({ kind: 'number', integer: true, description: 'Failed fetches' });
    expect(checked.schema['minimum']).toBe(0);
  });

  it('lists an object’s own fields, and says what others it takes', () => {
    const prefs = shape({ $ref: '#/$defs/Prefs' });
    expect(propertiesOf(prefs, ROOT).map((p) => [p.name, p.shape.kind, p.required])).toEqual([
      ['digest', 'enum', true],
      ['tags', 'list', false],
    ]);
    expect(restOf(prefs, ROOT)).toBeUndefined();
    expect(restOf(shape({ type: 'object', additionalProperties: { type: 'number' } }), ROOT)?.kind).toBe(
      'number',
    );
    expect(restOf(shape({ type: 'object' }), ROOT)?.kind).toBe('any');
  });

  it('tells a union’s alternatives apart by name or fixed fields, and picks the one a value is', () => {
    const feed = shape({ anyOf: [ROOT.$defs.Rss, ROOT.$defs.Api, { type: 'string' }] });
    const each = alternativesOf(feed, ROOT);
    expect(each.map((a) => alternativeLabel(a, ROOT))).toEqual(['rss', 'api', 'string']);
    const pick = (value: unknown) => each.findIndex((a) => suits(a, ROOT, value));
    expect(pick({ kind: 'api' })).toBe(1);
    expect(pick('https://example.com')).toBe(2);
    expect(pick(3)).toBe(-1);
  });

  it('is read from the value itself where no schema says', () => {
    expect(shapeOfValue('2026-12-01T10:00:00.000Z').kind).toBe('datetime');
    expect(shapeOfValue('https://example.com/feed.xml').kind).toBe('url');
    expect(shapeOfValue(['rust', 'web']).label).toBe('string[]');
    expect(shapeOfValue({ digest: 'daily' }).kind).toBe('object');
    expect(shapeOfValue(null).kind).toBe('any');
  });
});

describe('a value as text', () => {
  const read = (node: unknown, typed: string, required = true) => readText(shape(node), typed, { required });

  it('is a number with its thousands apart or not, and says so when it isn’t one', () => {
    expect(read({ type: 'number' }, '1,204')).toEqual({ value: 1204 });
    expect(read({ type: 'number' }, '-2.5e3')).toEqual({ value: -2500 });
    expect(read({ type: 'number' }, 'many')).toEqual({ problem: 'Must be a number' });
    expect(read({ type: 'integer' }, '1.5')).toEqual({ problem: 'Must be a whole number' });
  });

  it('is a moment in UTC, stored as the document stores it', () => {
    const at = { type: 'string', format: 'date-time' };
    expect(read(at, '2026-12-03 15:40')).toEqual({ value: '2026-12-03T15:40:00.000Z' });
    expect(read(at, '2026-12-03 15:40:00 +02:00')).toEqual({ value: '2026-12-03T13:40:00.000Z' });
    expect(read(at, '2026-02-31')).toEqual({ problem: 'A date and time, such as 2026-12-03 15:40:00' });
    expect(editText(shape(at), '2026-12-03T15:40:00.000Z')).toBe('2026-12-03 15:40:00');
    expect(editText(shape(at), '2026-12-03T15:40:00.120Z')).toBe('2026-12-03 15:40:00.120');
  });

  it('keeps a TTL in epoch seconds, typed either way', () => {
    const ttl = { ...shape({ type: 'number' }), kind: 'epoch' as const };
    expect(editText(ttl, 1_764_776_400)).toBe('2025-12-03 15:40:00');
    expect(readText(ttl, '2025-12-03 15:40', { required: true })).toEqual({ value: 1_764_776_400 });
    expect(readText(ttl, '1764776400', { required: true })).toEqual({ value: 1_764_776_400 });
  });

  it('empty is no value, null or a problem, by what fits', () => {
    expect(read({ type: 'number' }, '', false)).toEqual({ value: undefined });
    expect(read({ type: ['number', 'null'] }, '')).toEqual({ value: null });
    expect(read({ type: 'string' }, '')).toEqual({ value: '' });
    expect(read({ type: 'number' }, '')).toEqual({ problem: 'Required' });
  });

  it('takes only an enum’s choices and whole URLs', () => {
    expect(read({ enum: ['ok', 'paused'] }, 'ok')).toEqual({ value: 'ok' });
    expect(read({ enum: ['ok', 'paused'] }, 'fine')).toEqual({ problem: 'One of ok, paused' });
    expect(read({ enum: [1, 2] }, '2')).toEqual({ value: 2 });
    expect(read({ type: 'string', format: 'uri' }, 'example')).toEqual({
      problem: 'A URL, such as https://example.com',
    });
  });

  it('says the line where JSON stops being JSON', () => {
    expect(readJson('{"a": [1]}')).toEqual({ value: { a: [1] } });
    expect(readJson('{\n  "a": 1,\n  oops\n}')).toEqual({ problem: 'Not JSON: line 3' });
  });

  it('reads back what it wrote', () => {
    const ms = Date.UTC(2026, 11, 3, 15, 40, 7, 250);
    expect(momentOf(momentText(ms))).toBe(ms);
    expect(momentOf('last week')).toBeUndefined();
  });
});

describe('a new value', () => {
  it('has what’s required at its plainest, and leaves out what only a person knows', () => {
    expect(blankOf(shape({ $ref: '#/$defs/Prefs' }), ROOT)).toEqual({ digest: 'daily' });
    expect(blankOf(shape({ type: 'string' }), ROOT)).toBeUndefined();
    expect(blankOf(shape({ type: ['string', 'null'] }), ROOT)).toBeNull();
    expect(blankOf(shape({ anyOf: [ROOT.$defs.Rss, ROOT.$defs.Api] }), ROOT)).toEqual({ kind: 'rss' });
  });

  it('of a schema that holds itself ends', () => {
    const root = {
      $defs: {
        Tree: { type: 'object', properties: { child: { $ref: '#/$defs/Tree' } }, required: ['child'] },
      },
    };
    expect(JSON.stringify(blankOf(shapeOf({ $ref: '#/$defs/Tree' }, root), root)).length).toBeLessThan(120);
  });
});

describe('whether a value fits', () => {
  const check = checkOf({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: {
      title: { type: 'string', minLength: 1 },
      name: { type: 'string', minLength: 3 },
      score: { type: 'number', minimum: 0, maximum: 10 },
      tags: { type: 'array', items: { type: 'string' }, maxItems: 2 },
    },
    required: ['title'],
    additionalProperties: false,
  })!;
  const problems = (value: unknown) => check(value).map((p) => `${p.path.join('.')}: ${p.message}`);

  it('finds everything wrong at once, each where it is, in a form’s own words', () => {
    expect(check({ title: 'A', score: 3 })).toEqual([]);
    expect(problems({ title: '', name: 'ab', score: 11, tags: ['a', 'b', 'c'] })).toEqual([
      'title: Can’t be empty',
      'name: At least 3 characters',
      'score: At most 10',
      'tags: At most 2 items',
    ]);
    expect(problems({ title: 'A', score: -1 })).toEqual(['score: At least 0']);
  });

  it('takes what the schema doesn’t name, as the app’s own reader does', () => {
    expect(check({ title: 'A', colour: 'red' })).toEqual([]);
    expect(check({ colour: 'red' })).toEqual([{ path: ['title'], message: 'Required', missing: true }]);
  });

  it('has what the schema doesn’t name found, however deep', () => {
    const root = {
      type: 'object',
      properties: {
        title: { type: 'string' },
        prefs: { $ref: '#/$defs/Prefs' },
        source: { anyOf: [{ $ref: '#/$defs/Rss' }, { $ref: '#/$defs/Api' }] },
        labels: { type: 'object', additionalProperties: { type: 'string' } },
        items: { type: 'array', items: { $ref: '#/$defs/Prefs' } },
      },
      // As an app's schema is written: what it doesn't name, it takes.
      additionalProperties: true,
      $defs: ROOT.$defs,
    };
    const value = {
      title: 'A',
      colour: 'red',
      prefs: { digest: 'off', theme: 'dark' },
      source: { kind: 'api', url: 'https://example.com' },
      labels: { any: 'name' },
      items: [{ digest: 'off' }, { digest: 'off', n: 1 }],
    };
    const unnamed = unnamedIn(shapeOf(root, root), root, value);
    expect(unnamed.map((path) => path.join('.'))).toEqual([
      'colour',
      'prefs.theme',
      'source.url',
      'items.1.n',
    ]);
    expect(unnamedWords('title', unnamed, 'Item')).toBeUndefined();
    expect(unnamedWords('colour', unnamed, 'Item')).toBe('Not in Item');
    expect(unnamedWords('prefs', unnamed, undefined)).toBe('Not in the schema: prefs.theme');
  });

  it('isn’t checked by a schema it can’t read', () => {
    expect(checkOf(undefined)).toBeUndefined();
    expect(checkOf('nonsense')).toBeUndefined();
  });
});
