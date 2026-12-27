import { describe, expect, it } from '@effect/vitest';
import type { Use } from '@ericminassian/platform-core';
import { besideNamed, eventTypes, fmtRate, publishingTo, senderOf, typeOfEvent } from './channels.ts';

const published = (from: string, to: string, calls: number): Use => ({
  from,
  to,
  mode: 'send',
  calls,
  errors: 1,
  ms: calls * 2,
});
const read = {
  from: '2026-01-01T00:00:00.000Z',
  to: '2026-01-01T01:00:00.000Z',
  sdk: { min: '0.15.0', counts: true },
  uses: [
    published('route:PUT /api/notes/:id', 'channel:notes/*', 30),
    published('queue:sync', 'channel:notes/*', 90),
    published('cron:digest', 'channel:announcements', 5),
    published('cron:digest', 'queue:notes', 500),
  ],
};

describe('what publishes to a channel', () => {
  it('is the calls naming it, the busiest first, over the range', () => {
    const notes = publishingTo('notes/*', read);
    expect(notes.from.map((each) => each.from)).toEqual(['queue:sync', 'route:PUT /api/notes/:id']);
    expect(notes).toMatchObject({ calls: 120, errors: 2, ms: 240, perMinute: 2 });
  });

  it('is a rate over the time they were counted, where that began inside the range', () => {
    const since = { ...read.sdk, since: '2026-01-01T00:30:00.000Z' };
    expect(publishingTo('notes/*', { ...read, sdk: since }).perMinute).toBe(4);
  });

  it('of one channel is what publishes to its pattern', () => {
    expect(publishingTo('notes/n-1', read).calls).toBe(120);
    expect(publishingTo('nope', read)).toMatchObject({ from: [], calls: 0, perMinute: 0 });
  });

  it('is a rate that never reads as nothing when it isn’t', () => {
    expect([0, 0.02, 0.1, 3.74, 42.4].map(fmtRate)).toEqual(['0', '<0.1', '0.1', '3.7', '42']);
  });
});

describe('an event’s kind', () => {
  const kind = (value: string) => ({
    type: 'object',
    properties: { type: { type: 'string', enum: [value] }, x: { type: 'number' } },
    required: ['type', 'x'],
  });

  it('is one of those its schema declares', () => {
    expect(eventTypes({ anyOf: [kind('cursor'), kind('edit'), kind('cursor')] })).toEqual(['cursor', 'edit']);
    expect(eventTypes({ type: 'object', properties: { text: { type: 'string' } } })).toEqual([]);
    expect(eventTypes(undefined)).toEqual([]);
  });

  it('is read from the fields apps say it in, whatever was published', () => {
    expect(typeOfEvent({ kind: 'edit', type: 'cursor' })).toBe('cursor');
    expect(typeOfEvent({ type: 3, _tag: 'Moved' })).toBe('Moved');
    for (const odd of [null, 'text', 7, ['type'], {}]) expect(typeOfEvent(odd)).toBeUndefined();
    expect(senderOf({ user: '', from: 'jo-marsh' })).toBe('jo-marsh');
    expect(besideNamed({ type: 'edit', user: '', from: 'jo-marsh', rev: 4 })).toEqual({ user: '', rev: 4 });
    expect(besideNamed(['type'])).toEqual(['type']);
  });
});
