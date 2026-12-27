import { describe, expect, it } from '@effect/vitest';
import { typeText } from './typeText.ts';

describe('a schema as a type', () => {
  it('has its name, its optional fields and what the app says of each', () => {
    expect(
      typeText({
        $ref: '#/$defs/RefreshJob',
        $defs: {
          RefreshJob: {
            type: 'object',
            required: ['source'],
            properties: {
              source: { type: 'string', description: 'Which source */ to read' },
              reason: { type: 'string', enum: ['scheduled', "it's due"] },
              'max-age': { type: 'number' },
            },
          },
        },
      }),
    ).toBe(
      [
        'type RefreshJob = {',
        '  /** Which source * / to read */',
        '  source: string;',
        "  reason?: 'scheduled' | 'it\\'s due';",
        "  'max-age'?: number;",
        '};',
      ].join('\n'),
    );
  });

  it('draws lists, records and unions', () => {
    expect(typeText({ type: 'array', items: { type: 'string', enum: ['a', 'b'] } })).toBe("Array<'a' | 'b'>");
    expect(typeText({ type: 'array', items: { type: 'number' } })).toBe('number[]');
    expect(typeText({ type: 'object', additionalProperties: { type: 'boolean' } })).toBe(
      'Record<string, boolean>',
    );
  });

  it('ends for a schema that holds itself', () => {
    const text = typeText({
      $ref: '#/$defs/Tree',
      $defs: {
        Tree: {
          type: 'object',
          required: ['children'],
          properties: { children: { type: 'array', items: { $ref: '#/$defs/Tree' } } },
        },
      },
    });
    expect(text).toMatch(/^type Tree = /);
    expect(text.length).toBeLessThan(2_000);
  });
});
