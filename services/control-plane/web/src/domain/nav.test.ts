import { describe, expect, it } from '@effect/vitest';
import { listedPages } from './nav.ts';

describe('navigation', () => {
  it("keeps a place for each section that depends on the stage's parts until they're known", () => {
    const sections = (shown: Parameters<typeof listedPages>[0]) =>
      listedPages(shown, 'Logs').map(
        (section) => `${section.id}${section.pending === true ? ' (pending)' : ''}`,
      );
    expect(sections(undefined)).toEqual([
      'overview',
      'deployments',
      'logs',
      'observability',
      'analytics (pending)',
      'flags (pending)',
      'resources (pending)',
      'cost',
      'settings',
    ]);
    // Once known, the sections of parts the stage lacks are gone; the others list their pages.
    expect(sections(['Database'])).toEqual([
      'overview',
      'deployments',
      'logs',
      'observability',
      'resources',
      'cost',
      'settings',
    ]);
    expect(
      listedPages(['Database'], 'Logs')
        .find((s) => s.id === 'resources')
        ?.items.map((i) => i.tag),
    ).toEqual(['Database']);
  });

  it("lists the pages of the page on screen's part with it before the parts are known", () => {
    const analytics = (shown: Parameters<typeof listedPages>[0]) =>
      listedPages(shown, 'Sessions')
        .find((s) => s.id === 'analytics')
        ?.items.map((i) => i.tag);
    expect(analytics(undefined)).toEqual(['Analytics', 'Vitals', 'Events', 'Sessions']);
    // A part of its own (jobs) brings no other page of its section.
    expect(
      listedPages(undefined, 'Jobs')
        .find((s) => s.id === 'resources')
        ?.items.map((i) => i.tag),
    ).toEqual(['Jobs']);
    expect(analytics([])).toEqual(['Sessions']);
  });

  it('lists the page on screen even when the stage lacks its part', () => {
    expect(
      listedPages([], 'Flags')
        .find((s) => s.id === 'flags')
        ?.items.map((i) => i.tag),
    ).toEqual(['Flags']);
  });
});
