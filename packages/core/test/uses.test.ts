import { describe, expect, it } from 'vitest';

import {
  FLAG_EVALUATION,
  flagUseAttribute,
  flagUsesOfRows,
  nodeId,
  parseNodeId,
  useAttribute,
  usesBucket,
  usesOf,
  usesOfRows,
  useStatusAttribute,
} from '../src/index.ts';

describe('usesOf', () => {
  it('names every collection a transaction touched', () => {
    const uses = usesOf({ op: 'db.transact', name: 'items,feeds' });
    expect(uses.map((use) => use.to)).toEqual([nodeId('collection', 'items'), nodeId('collection', 'feeds')]);
  });
});

describe('nodeId', () => {
  it('round-trips a name with separators in it', () => {
    const id = nodeId('route', 'GET /items/:id');
    expect(parseNodeId(id)).toEqual({ kind: 'route', name: 'GET /items/:id' });
  });
});

describe('usesOfRows', () => {
  it('adds up what hours of rows say about one pair', () => {
    const use = {
      from: nodeId('route', 'GET /items'),
      to: nodeId('collection', 'items'),
      mode: 'read' as const,
    };
    const row = { [useAttribute('n', use)]: 3, [useAttribute('m', use)]: 40, [useAttribute('e', use)]: 1 };
    const [sum, ...rest] = usesOfRows([row, row]);
    expect(rest).toEqual([]);
    expect(sum).toEqual({ ...use, calls: 6, errors: 2, ms: 80 });
  });

  it('puts a host’s failed answers on the calls that got them', () => {
    const use = {
      from: nodeId('cron', 'poll'),
      to: nodeId('host', 'api.example.com'),
      mode: 'call' as const,
    };
    const [sum] = usesOfRows([{ [useAttribute('n', use)]: 5, [useStatusAttribute(use, '429')]: 2 }]);
    expect(sum?.status).toEqual({ 429: 2 });
  });
});

describe('flagUsesOfRows', () => {
  it('adds up a flag’s evaluations by who made them, apart from the calls', () => {
    const list = nodeId('route', 'GET /items/a|b%');
    const read = { from: list, to: nodeId('collection', 'items'), mode: 'read' as const };
    const poll = nodeId('cron', 'poll');
    const row = {
      [useAttribute('n', read)]: 3,
      [flagUseAttribute({ from: list, flag: 'layout' })]: 4,
      [flagUseAttribute({ from: poll, flag: 'layout' })]: 9,
    };
    expect(flagUsesOfRows([row, { [flagUseAttribute({ from: list, flag: 'layout' })]: 6 }])).toEqual([
      { flag: 'layout', from: list, n: 10 },
      { flag: 'layout', from: poll, n: 9 },
    ]);
    expect(usesOfRows([row])).toMatchObject([{ ...read, calls: 3 }]);
    expect(usesOf({ op: FLAG_EVALUATION, name: 'layout' })).toEqual([]);
  });
});

describe('usesBucket', () => {
  it('counts the calls that read a node apart from those that change it', () => {
    const to = nodeId('collection', 'items');
    const row = {
      [useAttribute('n', { from: nodeId('route', 'GET /items'), to, mode: 'read' })]: 3,
      [useAttribute('n', { from: nodeId('cron', 'poll'), to, mode: 'read' })]: 2,
      [useAttribute('n', { from: nodeId('cron', 'poll'), to, mode: 'write' })]: 4,
      [useAttribute('n', { from: nodeId('cron', 'poll'), to: nodeId('queue', 'feeds'), mode: 'send' })]: 9,
    };
    expect(usesBucket('2026-01-02T10:00:00.000Z', row, to)).toEqual({
      time: '2026-01-02T10:00:00.000Z',
      reads: 5,
      writes: 4,
    });
  });

  it('counts one caller’s calls, and how many failed', () => {
    const to = nodeId('host', 'api.example.com');
    const poll = { from: nodeId('cron', 'poll'), to, mode: 'call' } as const;
    const row = {
      [useAttribute('n', poll)]: 8,
      [useAttribute('e', poll)]: 3,
      [useAttribute('n', { ...poll, from: nodeId('queue', 'refresh') })]: 5,
    };
    const time = '2026-01-02T10:00:00.000Z';
    expect(usesBucket(time, row, to, poll.from)).toEqual({ time, reads: 0, writes: 8, failed: 3 });
    expect(usesBucket(time, row, to)).toEqual({ time, reads: 0, writes: 13, failed: 3 });
  });
});
