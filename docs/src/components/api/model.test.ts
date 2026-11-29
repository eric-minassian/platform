import { slug } from 'github-slugger';
import { describe, expect, test } from 'vitest';
import { curl, firstSentence, groups, inlineType, type Operation, operations, typeTree } from './model.ts';
import { childSummary } from './tree.ts';

describe('typeTree', () => {
  test('a nullable field is its type or null, and a missing one is not required', () => {
    const t = typeTree({
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1 },
        note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
      required: ['name'],
    });
    expect(t.fields).toEqual([
      { name: 'name', required: true, type: { label: 'string', notes: ['non-empty'] } },
      { name: 'note', required: false, type: { label: 'string | null', notes: [] } },
    ]);
  });

  test('enums are their literals, and arrays of them are parenthesized', () => {
    const t = typeTree({ type: 'array', items: { type: 'string', enum: ['a', 'b'] }, minItems: 1 });
    expect(t).toEqual({ label: '("a" | "b")[]', notes: ['non-empty'] });
  });

  test('an array of objects shows the fields of each item', () => {
    const t = typeTree({ type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } });
    expect(t.label).toBe('object[]');
    expect(t.of).toBe('item');
    expect(t.fields?.map((f) => f.name)).toEqual(['id']);
    expect(childSummary(t)).toBe('1 field per item');
  });

  test('a record names its value type and shows a value’s fields', () => {
    expect(typeTree({ type: 'object', additionalProperties: { type: 'number' } }).label).toBe(
      'Record<string, number>',
    );
    const t = typeTree({
      type: 'object',
      additionalProperties: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    });
    expect(t.label).toBe('Record<string, object>');
    expect(t.of).toBe('value');
    expect(t.fields?.[0]?.name).toBe('url');
  });

  test('an object that takes other fields says so', () => {
    const t = typeTree({
      type: 'object',
      properties: { msg: { type: 'string' } },
      allOf: [{ type: 'object', additionalProperties: {} }],
    });
    expect(t.rest).toBe('any');
  });

  test('a tagged union lists the shared fields once, then each variant by its tag', () => {
    const t = typeTree({
      anyOf: [
        {
          type: 'object',
          properties: {
            ts: { type: 'string' },
            source: { type: 'string', enum: ['check'] },
            ms: { type: 'number' },
          },
          required: ['ts', 'source', 'ms'],
        },
        {
          type: 'object',
          properties: {
            ts: { type: 'string' },
            source: { type: 'string', enum: ['traffic'] },
            req: { type: 'number' },
          },
          required: ['ts', 'source', 'req'],
        },
        { type: 'null' },
      ],
    });
    expect(t.label).toBe('object | null');
    expect(t.by).toBe('source');
    expect(t.fields?.map((f) => [f.name, f.type.label])).toEqual([
      ['ts', 'string'],
      ['source', '"check" | "traffic"'],
    ]);
    expect(t.variants?.map((v) => [v.label, v.fields.map((f) => f.name)])).toEqual([
      ['source: "check"', ['ms']],
      ['source: "traffic"', ['req']],
    ]);
  });

  test('a JSON-encoded parameter shows the fields of its content', () => {
    const t = typeTree(
      {
        type: 'string',
        contentMediaType: 'application/json',
        contentSchema: { type: 'object', properties: { metric: { type: 'string' } }, required: ['metric'] },
      },
      true,
    );
    expect(t.label).toBe('object');
    expect(t.notes).toEqual(['JSON-encoded']);
  });

  test('a number in a string reads as a number in a parameter', () => {
    const schema = { type: 'string', pattern: String.raw`^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[Ee][+-]?\d+)?$` };
    expect(typeTree(schema, true)).toEqual({ label: 'number', notes: [] });
    expect(typeTree(schema)).toEqual({ label: 'number', notes: ['as a string'] });
  });

  test('a small object reads inline', () => {
    expect(
      inlineType({
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: { code: { type: 'string' }, message: { type: 'string' } },
            required: ['code', 'message'],
          },
        },
        required: ['error'],
      }),
    ).toBe('{ error: { code: string, message: string } }');
  });
});

const operation = (over: Partial<Operation>): Operation => ({
  id: 'things.create',
  slug: 'thingscreate',
  href: '/reference/api/operations/thingscreate/',
  method: 'POST',
  path: '/v1/apps/{app}/things',
  summary: 'Create a thing',
  description: '',
  tag: 'things',
  security: [['platformToken']],
  parameters: [],
  body: undefined,
  responses: [],
  errors: [],
  ...over,
});

describe('curl', () => {
  test('a body holds the required fields, with the token header', () => {
    const op = operation({
      body: {
        mediaType: 'application/json',
        required: true,
        schema: {
          type: 'object',
          properties: { kind: { type: 'string', enum: ['a', 'b'] }, note: { type: 'string' } },
          required: ['kind'],
        },
      },
    });
    expect(curl(op).replace(/https:\/\/[^/]+/, 'BASE')).toBe(
      [
        'curl -X POST "BASE/v1/apps/{app}/things" \\',
        '  -H "Authorization: Bearer $PLATFORM_TOKEN" \\',
        '  -H "Content-Type: application/json" \\',
        `  -d '{`,
        '    "kind": "a"',
        `  }'`,
      ].join('\n'),
    );
  });

  test('required query parameters are URL-encoded by curl, and no sign-in sends no token', () => {
    const op = operation({
      method: 'GET',
      security: [],
      parameters: [
        {
          name: 'by',
          in: 'query',
          required: true,
          description: '',
          schema: { type: 'string', enum: ['page'] },
          type: { label: '"page"', notes: [] },
        },
      ],
    });
    expect(curl(op).replace(/https:\/\/[^/]+/, 'BASE')).toBe(
      ['curl -G "BASE/v1/apps/{app}/things" \\', '  --data-urlencode by=page'].join('\n'),
    );
  });
});

describe('the document', () => {
  test('each operation is at the slug the generated pages link to', () => {
    for (const op of operations) expect(op.href).toBe(`/reference/api/operations/${slug(op.id)}/`);
  });

  test('every operation is in a group', () => {
    expect(groups.flatMap((g) => g.operations)).toHaveLength(operations.length);
  });
});

test('firstSentence stops at the first full stop outside code', () => {
  expect(firstSentence('Reads `a.b`. Then more.')).toBe('Reads `a.b`.');
});
