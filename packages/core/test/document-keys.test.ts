import { describe, expect, it } from 'vitest';

import {
  type CollectionDefinition,
  conditionExpression,
  createKeyMapper,
  documentMapper,
  setExpression,
  stripInternal,
} from '../src/index.ts';

interface Todo extends Record<string, unknown> {
  userId: string;
  id: string;
  title: string;
  status?: string;
  createdAt?: string;
  expiresAt?: number;
}

const opts = {
  partition: 'userId',
  sort: 'id',
  indexes: { byStatus: { slot: 2, partition: ['userId', 'status'], sort: 'createdAt' } },
  ttl: 'expiresAt',
} as const;

describe('key mapping', () => {
  const m = createKeyMapper<Todo>('todos', opts);

  it('builds primary, index and ttl attributes', () => {
    const item = m.toItem({
      userId: 'u1',
      id: 't1',
      title: 'x',
      status: 'open',
      createdAt: '2026-01-01',
      expiresAt: 123.9,
    });
    expect(item).toMatchObject({
      pk: 'todos#u1',
      sk: 't1',
      _c: 'todos',
      gsi2pk: 'todos#byStatus#u1#open',
      gsi2sk: '2026-01-01',
      _ttl: 123,
    });
  });

  it('leaves sparse indexes and ttl off when fields are missing', () => {
    const item = m.toItem({ userId: 'u1', id: 't1', title: 'x' });
    expect(item).not.toHaveProperty('gsi2pk');
    expect(item).not.toHaveProperty('_ttl');
  });

  it('uses # as the sort key without a sort field', () => {
    const m2 = createKeyMapper<{ email: string } & Record<string, unknown>>('users', { partition: 'email' });
    expect(m2.primaryKey({ email: 'a@b.c' })).toEqual({ pk: 'users#a@b.c', sk: '#' });
  });

  it('rejects missing key attributes and slot collisions', () => {
    expect(() => m.primaryKey({ userId: 'u1' })).toThrow(/missing key attribute "id"/);
    expect(() =>
      createKeyMapper<Todo>('x', {
        partition: 'userId',
        indexes: { a: { slot: 1, partition: 'id' }, b: { slot: 1, partition: 'title' } },
      }),
    ).toThrow(/slot 1/);
  });

  it('builds queries with sort conditions, index and order', () => {
    const q = m.queryInput({ userId: 'u1' }, { beginsWith: 't', limit: 5, reverse: true }, 'tbl');
    expect(q).toEqual({
      TableName: 'tbl',
      KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :b)',
      ExpressionAttributeNames: { '#pk': 'pk', '#sk': 'sk' },
      ExpressionAttributeValues: { ':pk': 'todos#u1', ':b': 't' },
      ScanIndexForward: false,
      Limit: 5,
    });
    const ix = m.queryInput(
      { userId: 'u1', status: 'open' },
      { index: 'byStatus', between: ['2026-01', '2026-02'] },
      'tbl',
    );
    expect(ix.IndexName).toBe('gsi2');
    expect(ix.ExpressionAttributeNames).toEqual({ '#pk': 'gsi2pk', '#sk': 'gsi2sk' });
    expect(ix.ExpressionAttributeValues).toEqual({
      ':pk': 'todos#byStatus#u1#open',
      ':lo': '2026-01',
      ':hi': '2026-02',
    });
    expect(() => m.queryInput({ userId: 'u1' }, { gt: 1, lt: 2 }, 't')).toThrow(/between/);
    expect(() => m.queryInput({ userId: 'u1' }, { index: 'nope' }, 't')).toThrow(/no index/);
  });

  it('strips internal attributes', () => {
    expect(stripInternal({ pk: 'a', sk: 'b', gsi1pk: 'c', _c: 'x', _ttl: 1, title: 't' })).toEqual({
      title: 't',
    });
  });

  it('rebuilds index and ttl attributes from an update patch alone', () => {
    // byStatus is userId (from the key) + status, sorted by createdAt.
    const key = { userId: 'u1', id: 't1' };
    expect(m.derivedForPatch(key, { title: 'x' })).toEqual({});
    expect(m.derivedForPatch(key, { status: 'done', createdAt: '2026-02-01', expiresAt: 9.5 })).toEqual({
      gsi2pk: 'todos#byStatus#u1#done',
      gsi2sk: '2026-02-01',
      _ttl: 9,
    });
    expect(m.derivedForPatch(key, { status: null, createdAt: '2026', expiresAt: null })).toEqual({
      gsi2pk: null,
      gsi2sk: null,
      _ttl: null,
    });
    expect(() => m.derivedForPatch(key, { status: 'done' })).toThrow(
      /changes "status" must also set "createdAt", so index "byStatus"/,
    );
    // Only key fields come from the key: a stale document passed as one doesn't fill in the rest.
    expect(() => m.derivedForPatch({ ...key, createdAt: 'stale' }, { status: 'done' })).toThrow(
      /must also set "createdAt"/,
    );
  });

  it('builds SET/REMOVE update expressions', () => {
    expect(setExpression({ title: 'x', status: undefined, id: 'k' }, new Set(['id']))).toEqual({
      expr: 'SET #f0 = :v0 REMOVE #f1',
      names: { '#f0': 'title', '#f1': 'status' },
      values: { ':v0': 'x' },
    });
    // What an app's `update` removes, the console stores: a schema's `NullOr` field must be there.
    expect(setExpression({ title: null, status: undefined }, new Set()).expr).toBe('REMOVE #f0, #f1');
    expect(setExpression({ title: null, status: undefined }, new Set(), 'keep')).toEqual({
      expr: 'SET #f0 = :v0 REMOVE #f1',
      names: { '#f0': 'title', '#f1': 'status' },
      values: { ':v0': null },
    });
  });

  it('builds conditions: equal values, and absent or null fields for undefined', () => {
    expect(conditionExpression({ status: 'open', assignee: undefined, version: 0 })).toEqual({
      expr: 'attribute_exists(#pk) AND #i0 = :i0 AND (attribute_not_exists(#i1) OR attribute_type(#i1, :i1)) AND #i2 = :i2',
      names: { '#pk': 'pk', '#i0': 'status', '#i1': 'assignee', '#i2': 'version' },
      values: { ':i0': 'open', ':i1': 'NULL', ':i2': 0 },
    });
  });

  it('maps a document from its reported definition as the app does', () => {
    const definition: CollectionDefinition = {
      name: 'todos',
      partition: ['userId'],
      sort: ['id'],
      indexes: [{ name: 'byStatus', slot: 2, partition: ['userId', 'status'], sort: ['createdAt'] }],
      ttl: 'expiresAt',
    };
    const todo = {
      userId: 'u1',
      id: 't1',
      title: 'x',
      status: 'open',
      createdAt: '2026-01-01',
      expiresAt: 9,
    };
    const reported = documentMapper(definition);
    expect(reported.toItem(todo)).toEqual(m.toItem(todo));
    expect(reported.primaryKey({ userId: 'u1', id: 't1' })).toEqual({ pk: 'todos#u1', sk: 't1' });
    const keyless = documentMapper({ name: 'users', partition: ['email'], sort: [], indexes: [] });
    expect(keyless.primaryKey({ email: 'a@example.com' })).toEqual({ pk: 'users#a@example.com', sk: '#' });
  });
});
