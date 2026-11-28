import type { BeaconEvent } from '@ericminassian/platform-core/analytics';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FLAG_TIMEOUT_MS, MAX_QUEUED_CALLS, type PlatformGlobal } from '../src/agent/protocol.ts';
import { captureError, flag, overrideFlags, track } from '../src/client.ts';
import { fakePage } from './agent-page.ts';

const g = globalThis as Record<string, unknown>;

/** A page whose agent tag carries these defaults, as the deploy writes it. */
function withTag(flags?: Record<string, boolean | string>) {
  g.document = {
    querySelector: (selector: string) =>
      selector === 'script[src^="/__platform/page."]'
        ? { getAttribute: (name: string) => (name === 'data-flags' && flags ? JSON.stringify(flags) : null) }
        : null,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
  delete g.document;
  delete g.__platform;
  overrideFlags({});
});

describe('without the agent', () => {
  it('does nothing on the server or in tests: no queue, flags undefined', async () => {
    track('signup');
    captureError(new Error('x'));
    expect(g.__platform).toBeUndefined();
    await expect(flag('new-board')).resolves.toBeUndefined();
  });

  it('does nothing on a page without the agent tag (a stage without analytics)', async () => {
    g.document = { querySelector: () => null };
    track('signup');
    expect(g.__platform).toBeUndefined();
    await expect(flag('new-board')).resolves.toBeUndefined();
  });
});

describe('before the agent loads', () => {
  it('queues track and captureError with their time', () => {
    withTag();
    track('list.shared', { size: 3 });
    const error = new Error('boom');
    captureError(error);
    expect(g.__platform).toEqual([
      ['track', 'list.shared', { size: 3 }, Date.now()],
      ['error', error, Date.now()],
    ]);
  });

  it("answers a flag with the tag's default after 3 s", async () => {
    withTag({ pricing: 'control' });
    const value = flag('pricing');
    let settled = false;
    void value.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(FLAG_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(value).resolves.toBe('control');
  });

  it('stops queueing when the agent never loads (an extension blocks it)', async () => {
    withTag({ beta: true });
    for (let i = 0; i < MAX_QUEUED_CALLS + 10; i++) track('signup');
    expect(g.__platform).toHaveLength(MAX_QUEUED_CALLS);
    await expect(flag('beta')).resolves.toBe(true);
  });
});

describe('with the agent', () => {
  it('hands queued and later calls to the agent, which answers flags from the ingest', async () => {
    withTag({ 'new-board': false });
    const page = fakePage();
    // The client and the agent share the page's `__platform`.
    Object.defineProperty(globalThis, '__platform', {
      configurable: true,
      get: () => page.win.__platform,
      set: (v: PlatformGlobal) => {
        page.win.__platform = v;
      },
    });
    track('list.shared', { size: 2 });
    const early = flag('new-board');
    page.start();
    await vi.advanceTimersByTimeAsync(0);
    page.views[0]!.answer({ sid: 'a1b2c3d4e5f60718', n: 1, flags: { 'new-board': true } });
    await expect(early).resolves.toBe(true);
    await expect(flag('new-board')).resolves.toBe(true);
    captureError(new TypeError('late'));
    page.hide();
    const events: BeaconEvent[] = [...page.views[0]!.beacon.e, ...page.events()];
    expect(events.map((e) => e.t)).toEqual(['view', 'track', 'exposure', 'err', 'leave']);
    delete g.__platform;
  });
});

describe('overrideFlags', () => {
  it('answers at once, without the agent, until cleared', async () => {
    overrideFlags({ 'new-board': true, pricing: 'cheap' });
    await expect(flag('new-board')).resolves.toBe(true);
    await expect(flag('pricing')).resolves.toBe('cheap');
    overrideFlags({});
    await expect(flag('pricing')).resolves.toBeUndefined();
  });
});
