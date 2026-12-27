import { describe, expect, it } from '@effect/vitest';
import type { RealtimeMessage } from '@ericminassian/platform-core';
import { type Feed, FEED_KEEPS, feedAfter, type Happened, heardOf } from '../../queries/realtime.ts';
import { channelRefused } from './Publish.ts';
import { subscribeCode } from './rail.ts';
import { channelTyped, footOf, typesOf } from './Tap.ts';

const START: Feed = { messages: [], gaps: [], received: 0, since: 0, state: 'connecting' };
const message = (event: unknown, bytes = 10): RealtimeMessage =>
  ({ ts: '2026-01-01T00:00:00.000Z', event, bytes }) as RealtimeMessage;
const heard = (at: number, event: unknown = { type: 'edit' }): Happened => ({
  _tag: 'Heard',
  at,
  event: { event: 'message', data: message(event) },
});
const listening = (at: number): Happened => ({
  _tag: 'Heard',
  at,
  event: { event: 'listening', data: 'notes/*' },
});
const after = (...happened: ReadonlyArray<Happened>) => happened.reduce(feedAfter, START);

describe('a feed', () => {
  it('is live once it’s listening, before anything is said', () => {
    expect(after(listening(1))).toMatchObject({ state: 'live', received: 0, messages: [] });
  });

  it('keeps the last of what it heard, and counts all of it', () => {
    const feed = after(...Array.from({ length: FEED_KEEPS + 20 }, (_, i) => heard(i)));
    expect(feed.received).toBe(FEED_KEEPS + 20);
    expect(feed.messages).toHaveLength(FEED_KEEPS);
    expect(feed.messages.at(-1)!.key).toBe(String(FEED_KEEPS + 19));
  });

  it('says when it wasn’t listening, but not for one connection following another', () => {
    const quick = after(heard(1_000), { _tag: 'Ended', at: 2_000 }, listening(2_100));
    expect(quick).toMatchObject({ state: 'live', gaps: [] });
    expect(quick.ended).toBeUndefined();
    const lost = after(
      heard(1_000),
      { _tag: 'Ended', at: 2_000 },
      { _tag: 'Lost', at: 5_000, problem: 'It broke' },
      { _tag: 'Rested' },
      listening(12_000),
    );
    // From when it first went, whatever went wrong after.
    expect(lost).toMatchObject({ state: 'live', gaps: [{ before: 1, from: 2_000, to: 12_000 }] });
    expect(lost.problem).toBeUndefined();
    // Nothing on one side of it: there's nothing it's missing from.
    expect(after({ _tag: 'Ended', at: 0 }, listening(60_000)).gaps).toEqual([]);
  });

  it('keeps why the server hung up over the hanging up', () => {
    const feed = after(
      heard(1),
      { _tag: 'Heard', at: 2, event: { event: 'error', data: 'Too many channels' } },
      { _tag: 'Lost', at: 3, problem: undefined },
    );
    expect(feed).toMatchObject({ state: 'retrying', problem: 'Too many channels' });
    expect(footOf(feed, false, undefined)).toBe('Too many channels. Trying again.');
  });

  it('holds a message as text, cut where one is huge', () => {
    expect(heardOf(message({ type: 'edit', user: 'jo-marsh', rev: 4 }), 7)).toMatchObject({
      key: '7',
      type: 'edit',
      from: 'jo-marsh',
      line: '{"rev":4}',
      text: '{"type":"edit","user":"jo-marsh","rev":4}',
      cut: false,
    });
    const huge = heardOf(message('x'.repeat(200_000), 200_002), 0);
    expect(huge).toMatchObject({ cut: true, bytes: 200_002 });
    expect(huge.text.length).toBeLessThan(40_000);
  });

  it('says under the messages how many came, or why none do', () => {
    expect(footOf(undefined, false, undefined)).toBe('Connecting');
    expect(footOf(after(listening(1)), false, undefined)).toBe('Streaming');
    expect(footOf(after(heard(1), heard(2)), false, undefined)).toBe('2 since you opened this');
    expect(footOf(after(heard(1), heard(2)), false, 1)).toBe('Paused · 1 new');
    expect(footOf(after({ _tag: 'Rested' }), false, undefined)).toBe('Stopped while nobody was here');
    expect(footOf(START, true, undefined)).toBe('Not listening');
  });

  it('is told apart by the kinds declared, then any others heard', () => {
    const feed = after(heard(1, { type: 'other' }), heard(2, { type: 'edit' }), heard(3, 'text'));
    expect(typesOf(['cursor', 'edit'], feed.messages)).toEqual(['cursor', 'edit', 'other']);
  });
});

describe('one channel of a pattern', () => {
  it('is named after its prefix; nothing named is all of them', () => {
    expect(channelTyped('notes/*', ' n-1 ')).toBe('notes/n-1');
    expect(channelTyped('notes/*', '')).toBe('notes/*');
    expect(channelTyped('notes/*', '*')).toBe('notes/*');
    for (const wrong of ['Not A Channel', '/', 'a//b', 'n*'])
      expect(channelTyped('notes/*', wrong)).toBeUndefined();
  });

  it('is needed to publish, which goes to one', () => {
    expect(channelRefused('notes/*', 'notes/')).toBe('Name the channel under notes/');
    expect(channelRefused('notes/*', 'notes/N 1')).toMatch(/^A channel is letters/);
    expect(channelRefused('notes/*', 'notes/n-1')).toBeUndefined();
    expect(channelRefused('announcements', 'announcements')).toBeUndefined();
  });

  it('is subscribed to with the schema it’s declared with, when that has a name', () => {
    expect(subscribeCode('notes/*', 'NoteEvent')).toContain(".subscribe('notes/*', NoteEvent)");
    expect(subscribeCode('notes/*', undefined)).toContain(".subscribe('notes/*', Event)");
  });
});
