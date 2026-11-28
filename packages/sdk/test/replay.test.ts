import { randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { BEACON_LIMITS, REPLAY_PATH } from '@ericminassian/platform-core/analytics';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHUNK_MS,
  KEEPALIVE_BYTES,
  type RecordedEvent,
  type RecorderEnv,
  startRecorder,
} from '../src/agent/replay.ts';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

function fakeRecorder(options: { gzip?: (text: string) => Promise<Uint8Array>; refuse?: boolean } = {}) {
  let emit: ((e: RecordedEvent) => void) | undefined;
  const hidden: Array<() => void> = [];
  const posts: Array<{ url: URL; events: RecordedEvent[]; keepalive: boolean; bytes: number }> = [];
  const stopped = vi.fn<() => void>();
  const env: RecorderEnv = {
    record: (fn) => {
      if (options.refuse) return undefined;
      emit = fn;
      return stopped;
    },
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    gzip: options.gzip ?? (async (text) => new Uint8Array(gzipSync(text))),
    post: async (url, body, keepalive) => {
      posts.push({
        url: new URL(url, 'https://todo.example.com'),
        events: JSON.parse(gunzipSync(body).toString('utf8')) as RecordedEvent[],
        keepalive,
        bytes: body.byteLength,
      });
    },
    onHidden: (fn) => hidden.push(fn),
  };
  return {
    env,
    posts,
    stopped,
    event: (extra: Record<string, unknown> = {}) => emit?.({ timestamp: Date.now(), ...extra }),
    hide: () => {
      for (const fn of hidden) fn();
    },
  };
}

describe('startRecorder', () => {
  it('posts the buffered events every 10 s, gzipped, numbered from its seq', async () => {
    const r = fakeRecorder();
    startRecorder(r.env, 'a1b2c3d4e5f60718', 3000);
    const first = Date.now();
    r.event({ type: 2 });
    r.event({ type: 3 });
    await vi.advanceTimersByTimeAsync(CHUNK_MS);
    // Nothing new: no chunk.
    await vi.advanceTimersByTimeAsync(CHUNK_MS);
    r.event({ type: 3 });
    await vi.advanceTimersByTimeAsync(CHUNK_MS);
    expect(
      r.posts.map((p) => [p.url.pathname, p.url.searchParams.get('sid'), p.url.searchParams.get('seq')]),
    ).toEqual([
      [REPLAY_PATH, 'a1b2c3d4e5f60718', '3000'],
      [REPLAY_PATH, 'a1b2c3d4e5f60718', '3001'],
    ]);
    expect(r.posts[0]!.url.searchParams.get('start')).toBe(String(first));
    expect(r.posts[0]!.events).toHaveLength(2);
    expect(r.posts.every((p) => !p.keepalive)).toBe(true);
  });

  it('sends what it has when the page is hidden, with keepalive when it fits', async () => {
    const r = fakeRecorder();
    startRecorder(r.env, 's', 0);
    r.event();
    r.hide();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.posts).toHaveLength(1);
    expect(r.posts[0]!.keepalive).toBe(true);

    // Incompressible: a big first snapshot's worth.
    for (let i = 0; i < 1_000; i++) r.event({ data: randomBytes(100).toString('base64') });
    r.hide();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.posts[1]!.bytes).toBeGreaterThan(KEEPALIVE_BYTES);
    expect(r.posts[1]!.keepalive).toBe(false);
  });

  it('stops after BEACON_LIMITS.replayMs, and when stopped', async () => {
    const r = fakeRecorder();
    startRecorder(r.env, 's', 0);
    r.event();
    await vi.advanceTimersByTimeAsync(BEACON_LIMITS.replayMs);
    expect(r.stopped).toHaveBeenCalledOnce();
    const before = r.posts.length;
    r.event();
    await vi.advanceTimersByTimeAsync(CHUNK_MS * 3);
    expect(r.posts).toHaveLength(before);

    const s = fakeRecorder();
    const stop = startRecorder(s.env, 's', 0);
    s.event();
    stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.stopped).toHaveBeenCalledOnce();
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0]!.keepalive).toBe(true);
  });

  it('splits a chunk over the size limit', async () => {
    let calls = 0;
    const r = fakeRecorder({
      // The first (whole) chunk is "too big"; its halves fit.
      gzip: async (text) => {
        calls++;
        return calls === 1
          ? new Uint8Array(BEACON_LIMITS.replayChunkBytes + 1)
          : new Uint8Array(gzipSync(text));
      },
    });
    startRecorder(r.env, 's', 5000);
    for (let i = 0; i < 4; i++) r.event({ i });
    await vi.advanceTimersByTimeAsync(CHUNK_MS);
    expect(r.posts.map((p) => [p.url.searchParams.get('seq'), p.events.length])).toEqual([
      ['5000', 2],
      ['5001', 2],
    ]);
  });

  it('does nothing when rrweb cannot record', async () => {
    const r = fakeRecorder({ refuse: true });
    const stop = startRecorder(r.env, 's', 0);
    r.event();
    stop();
    await vi.advanceTimersByTimeAsync(CHUNK_MS);
    expect(r.posts).toEqual([]);
  });
});
