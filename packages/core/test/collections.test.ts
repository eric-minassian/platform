import { describe, expect, it } from 'vitest';

import { documentShape, resolveRef } from '../src/index.ts';

const source = {
  type: 'object',
  properties: { id: { type: 'string' }, note: { type: 'string' } },
  required: ['id'],
};

describe('documentShape', () => {
  it('follows a schema’s reference, and says what the app calls it', () => {
    expect(documentShape({ schema: { $ref: '#/$defs/Source', $defs: { Source: source } } })).toEqual({
      name: 'Source',
      properties: source.properties,
      required: ['id'],
    });
  });

  it('reads one written in place', () => {
    expect(documentShape({ schema: source })).toEqual({ properties: source.properties, required: ['id'] });
  });

  it('is undefined without fields to list', () => {
    expect(documentShape({})).toBeUndefined();
    expect(documentShape({ schema: { type: 'object' } })).toBeUndefined();
    expect(documentShape({ schema: { $ref: '#/$defs/Gone' } })).toBeUndefined();
  });
});

describe('resolveRef', () => {
  it('stops at a definition that is itself', () => {
    const root = { $defs: { Loop: { $ref: '#/$defs/Loop' } } };
    expect(resolveRef({ $ref: '#/$defs/Loop' }, root).name).toBe('Loop');
  });

  it('reads a name with a slash in it', () => {
    const root = { $defs: { 'app/Source': source } };
    expect(resolveRef({ $ref: '#/$defs/app~1Source' }, root)).toEqual({ name: 'app/Source', schema: source });
  });
});
