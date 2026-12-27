import { describe, expect, it } from '@effect/vitest';
import type { SessionResponse } from '@ericminassian/platform-core';
import { journeyOf, momentsOf, troubleOf } from './moments.ts';

type Item = SessionResponse['items'][number];
const T = 1_000_000;
const base = { v: 1, sid: 's', app: 'atlas', stage: 'prod' } as const;
/** A line as the logs hold it: only what the timeline reads of it. */
const line = (at: number, event: object): Item =>
  ({ ts: new Date(T + at).toISOString(), event: { ...base, ts: T + at, ...event } }) as unknown as Item;

const visit = [
  line(0, { t: 'view', path: '/sources', route: '/sources', n: 1, ch: 'direct', span: 'a', fcp: 900 }),
  line(200, { t: 'req', method: 'GET', route: '/api/sources', status: 200, ms: 90 }),
  line(400, { t: 'err', name: 'TypeError', message: 'no health' }),
  line(3_000, { t: 'track', name: '$rage_click', props: { el: 'td.health' } }),
  line(18_000, { t: 'leave', path: '/sources', view: 'a', ms: 18_000, lcp: 5_920, inp: 688, scroll: 40 }),
  line(18_000, { t: 'view', path: '/search', route: '/search', n: 2, ch: 'direct', span: 'b' }),
  line(19_000, { t: 'call', method: 'GET', route: '/api/search', ms: 4_000 }),
  line(20_000, { t: 'track', name: 'search.run', props: { results: 24 } }),
  line(30_000, { t: 'leave', path: '/search', view: 'b', ms: 12_000, lcp: 1_200 }),
];

describe('a session, moment by moment', () => {
  it('gives each page how it went from the line that ended it, which is no moment of its own', () => {
    const moments = momentsOf(visit);
    expect(moments.map(({ kind }) => kind)).toEqual([
      'page',
      'network',
      'error',
      'click',
      'page',
      'network',
      'event',
    ]);
    expect(moments[0]).toMatchObject({
      path: '/sources',
      entry: { channel: 'direct' },
      vitals: { lcp: 5_920, inp: 688, fcp: 900 },
      scroll: 40,
    });
    expect(moments[4]).toMatchObject({ path: '/search', entry: undefined, vitals: { lcp: 1_200 } });
  });

  it('adds the clicks of its recording, but for those the browser already called frustrated', () => {
    const moments = momentsOf(visit, [
      { ts: T + 2_700, target: 'td.health' },
      { ts: T + 17_900, target: 'nav › Search' },
    ]);
    expect(moments.filter(({ kind }) => kind === 'click')).toEqual([
      { kind: 'click', ts: T + 3_000, target: 'td.health', how: 'rage' },
      { kind: 'click', ts: T + 17_900, target: 'nav › Search', how: undefined },
    ]);
    // In order with the rest, not after it.
    expect(moments.map(({ ts }) => ts)).toEqual(moments.map(({ ts }) => ts).toSorted((a, b) => a - b));
  });

  it('its journey has each page with what went wrong while it was open', () => {
    const [first, second] = journeyOf(momentsOf(visit), T + 30_000, [{ from: T + 10_000, to: T + 22_000 }]);
    expect(first).toMatchObject({ end: T + 18_000, idle: 8_000, failed: 0, rage: 1, poor: ['lcp', 'inp'] });
    expect(first?.errors.map(({ name }) => name)).toEqual(['TypeError']);
    expect(second).toMatchObject({ end: T + 30_000, idle: 4_000, errors: [], failed: 1, rage: 0, poor: [] });
  });

  it('says what went wrong in one line, or nothing', () => {
    expect(troubleOf(0, 0)).toBeUndefined();
    expect(troubleOf(1, 0)).toBe('1 error');
    expect(troubleOf(2, 1)).toBe('2 errors · rage click');
    expect(troubleOf(0, 3)).toBe('3 rage clicks');
  });
});
