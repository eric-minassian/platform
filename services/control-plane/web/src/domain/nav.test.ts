import { describe, expect, it } from '@effect/vitest';
import { APP_NAV, NAV_ITEMS, listedPages, navItemOf, navTagOf } from './nav.ts';

type Shown = Parameters<typeof listedPages>[0];
type Current = Parameters<typeof listedPages>[1];

const pagesIn = (id: string, shown: Shown, current: Current) =>
  listedPages(shown, current)
    .find((section) => section.id === id)
    ?.items.map((item) => item.tag);

describe('navigation', () => {
  it("keeps a place for each section that depends on the stage's parts until they're known", () => {
    const sections = (shown: Shown) =>
      listedPages(shown, 'Logs').map(
        (section) => `${section.id}${section.pending === true ? ' (pending)' : ''}`,
      );
    expect(sections(undefined)).toEqual([
      'overview',
      'issues',
      'deployments',
      'activity',
      'logs',
      'resources (pending)',
      'observe',
      'product (pending)',
      'settings',
    ]);
    // Once known, the sections of parts the stage lacks are gone; the others list their pages.
    expect(sections(['Database'])).toEqual([
      'overview',
      'issues',
      'deployments',
      'activity',
      'logs',
      'resources',
      'observe',
      'settings',
    ]);
    expect(pagesIn('resources', ['Database'], 'Logs')).toEqual(['Database']);
  });

  it("lists the pages of the page on screen's part with it before the parts are known", () => {
    expect(pagesIn('product', undefined, 'Sessions')).toEqual(['Traffic', 'Events', 'Sessions']);
    // A part of its own (jobs) brings no other page of its section.
    expect(pagesIn('resources', undefined, 'Jobs')).toEqual(['Jobs']);
    expect(pagesIn('product', [], 'Sessions')).toEqual(['Sessions']);
  });

  it('lists the page on screen even when the stage lacks its part', () => {
    expect(pagesIn('product', [], 'Flags')).toEqual(['Flags']);
  });

  it("lists an item's page as its list's, and tells Settings' pages apart by their tab", () => {
    expect(navTagOf('Issue')).toBe('Issues');
    expect(navTagOf('Compare')).toBe('Deployments');
    expect(navTagOf('Trace')).toBe('Logs');
    expect(navItemOf('Settings')?.label).toBe('General');
    expect(navItemOf('Settings', 'secrets')?.label).toBe('Secrets');
    expect(navTagOf('Orgs')).toBeUndefined();
  });

  it('gives every key after G one page, and keeps only Settings at the foot', () => {
    const keys = NAV_ITEMS.flatMap((item) => (item.key === undefined ? [] : [item.key]));
    expect(new Set(keys).size).toBe(keys.length);
    expect(APP_NAV.filter((section) => section.foot === true).map((section) => section.id)).toEqual([
      'settings',
    ]);
  });
});
