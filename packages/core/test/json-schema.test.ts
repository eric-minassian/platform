import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';

import { documentJsonSchema, payloadJsonSchema } from '../src/index.ts';

const object = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: true,
});

describe('documentJsonSchema', () => {
  it('describes a document as it is stored: encoded values, and no null for an absent field', () => {
    const Item = Schema.Struct({
      id: Schema.String.pipe(Schema.brand('ItemId')),
      seenAt: Schema.DateTimeUtcFromString,
      note: Schema.optional(Schema.String),
      prefs: Schema.optional(Schema.Struct({ digest: Schema.optional(Schema.Literals(['daily', 'off'])) })),
      cover: Schema.NullOr(Schema.String),
      tags: Schema.Array(Schema.String.check(Schema.isMaxLength(20))),
      size: Schema.optional(Schema.Number),
    });
    expect(documentJsonSchema(Item)).toEqual(
      object(
        {
          id: { type: 'string' },
          seenAt: { type: 'string' },
          note: { type: 'string' },
          prefs: {
            type: 'object',
            properties: { digest: { type: 'string', enum: ['daily', 'off'] } },
            additionalProperties: true,
          },
          cover: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          tags: { type: 'array', items: { type: 'string', maxLength: 20 } },
          size: { type: 'number' },
        },
        ['id', 'seenAt', 'cover', 'tags'],
      ),
    );
  });

  it('keeps a recursive schema’s definitions beside it', () => {
    interface Folder {
      readonly name: string;
      readonly folders: ReadonlyArray<Folder>;
    }
    const Folder = Schema.Struct({
      name: Schema.String,
      folders: Schema.Array(Schema.suspend((): Schema.Codec<Folder> => Folder)),
    }).annotate({ identifier: 'Folder' });
    expect(documentJsonSchema(Schema.Struct({ id: Schema.String, root: Folder }))).toEqual({
      ...object({ id: { type: 'string' }, root: { $ref: '#/$defs/Folder' } }, ['id', 'root']),
      $defs: {
        Folder: object(
          { name: { type: 'string' }, folders: { type: 'array', items: { $ref: '#/$defs/Folder' } } },
          ['name', 'folders'],
        ),
      },
    });
  });

  it('is undefined, not an error, for a schema with no JSON form', () => {
    const symbolKey = Schema.Struct({ [Symbol.for('kind')]: Schema.String });
    expect(documentJsonSchema(symbolKey)).toBeUndefined();
    expect(payloadJsonSchema(symbolKey)).toBeUndefined();
  });
});

describe('payloadJsonSchema', () => {
  it('describes a payload as it travels, where null stands for an absent field', () => {
    const Refresh = Schema.Struct({
      feed: Schema.String,
      force: Schema.optional(Schema.Boolean),
      page: Schema.Number,
      limit: Schema.optional(Schema.Number),
    });
    expect(payloadJsonSchema(Refresh)).toEqual(
      object(
        {
          feed: { type: 'string' },
          force: { anyOf: [{ type: 'boolean' }, { type: 'null' }] },
          page: { type: 'number' },
          limit: { anyOf: [{ type: 'number' }, { type: 'null' }] },
        },
        ['feed', 'page'],
      ),
    );
  });
});
