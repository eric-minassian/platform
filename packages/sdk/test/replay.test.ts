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
  textMasker,
} from '../src/agent/replay.ts';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

function fakeRecorder(options: { gzip?: (text: string) => Promise<Uint8Array>; refuse?: boolean } = {}) {
  let emit: ((e: RecordedEvent) => void) | undefined;
  const started: Array<{ maskText: boolean }> = [];
  const hidden: Array<() => void> = [];
  const posts: Array<{ url: URL; events: RecordedEvent[]; keepalive: boolean; bytes: number }> = [];
  const stopped = vi.fn<() => void>();
  const env: RecorderEnv = {
    record: (fn, opts) => {
      started.push(opts);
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
    started,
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

// rrweb's events as `@rrweb/record` 2.2 emits them (event, incremental source and node types).
const text = (id: number, textContent: string) => ({ type: 3, id, textContent });
const el = (
  id: number,
  tagName: string,
  attributes: Record<string, unknown> = {},
  childNodes: unknown[] = [],
) => ({
  type: 2,
  id,
  tagName,
  attributes,
  childNodes,
});
const snapshot = (node: unknown) => ({
  type: 2,
  timestamp: 1,
  data: { node, initialOffset: { top: 0, left: 0 } },
});
const mutation = (data: Record<string, unknown>) => ({
  type: 3,
  timestamp: 2,
  data: { source: 0, texts: [], attributes: [], removes: [], adds: [], ...data },
});

describe('textMasker', () => {
  const page = snapshot({
    type: 0,
    id: 1,
    childNodes: [
      el(2, 'html', {}, [
        el(3, 'head', {}, [
          el(4, 'title', {}, [text(5, 'Ada’s notes')]),
          el(6, 'style', { _cssText: '.a { color: red; }' }, [text(7, '.a{color:red}')]),
        ]),
        el(8, 'body', { class: 'app' }, [
          el(9, 'p', { title: 'Lunch with Bo', 'aria-label': 'Note 1', 'data-id': 'n1', href: '/n/1' }, [
            text(10, 'Lunch with Bo'),
          ]),
          // Text right inside a shadow root: rrweb's selectors don't look there.
          el(11, 'note-card', {}, [{ ...text(12, 'Pay rent'), isShadow: true }]),
          { type: 5, id: 13, textContent: 'draft' },
          el(14, 'script', {}, [text(15, 'SCRIPT_PLACEHOLDER')]),
        ]),
      ]),
    ],
  });

  it('masks every word of a snapshot, and keeps its structure, classes, links and CSS', () => {
    const out = JSON.stringify(textMasker()(page));
    for (const word of ['Ada', 'Lunch', 'Bo', 'Note 1', 'Pay rent', 'draft']) expect(out).not.toContain(word);
    expect(out).toContain('"textContent":"*****"'); // the comment: as rrweb masks, length for length
    expect(out).toContain('"textContent":"***** *****"'); // the page's <title>
    for (const kept of [
      '.a { color: red; }',
      '.a{color:red}',
      'SCRIPT_PLACEHOLDER',
      '"class":"app"',
      '"data-id":"n1"',
      '"href":"/n/1"',
      '"tagName":"note-card"',
    ])
      expect(out).toContain(kept);
    expect(out).toContain('"title":"***** **** **"');
  });

  it('masks what changes later: added nodes, text changes, attributes and inputs, but not CSS', () => {
    const mask = textMasker();
    mask(page);
    const later = mask(
      mutation({
        adds: [
          { parentId: 8, nextId: null, node: el(20, 'style') },
          { parentId: 20, nextId: null, node: text(21, '.b{color:blue}') },
          { parentId: 11, nextId: null, node: { ...text(22, 'Call Cy'), isShadow: true } },
          { parentId: 8, nextId: null, node: el(23, 'img', { alt: 'Cy’s photo', src: 'blob:x' }) },
        ],
        texts: [
          { id: 12, value: 'Pay rent today' },
          { id: 21, value: '.b{color:green}' },
          { id: 7, value: '.a{color:blue}' },
          { id: 10, value: null },
        ],
        attributes: [{ id: 9, attributes: { title: 'Dinner', style: { color: 'red' }, placeholder: null } }],
      }),
    );
    const out = JSON.stringify(later);
    for (const words of ['Call Cy', 'Pay rent', 'Dinner', 'photo']) expect(out).not.toContain(words);
    for (const kept of [
      '.b{color:blue}',
      '.b{color:green}',
      '.a{color:blue}',
      'blob:x',
      '"color":"red"',
      '"placeholder":null',
    ])
      expect(out).toContain(kept);
    const input = mask({
      type: 3,
      timestamp: 3,
      data: { source: 5, id: 30, text: 'hunter 2', isChecked: false },
    } as RecordedEvent);
    expect(input).toMatchObject({ data: { text: '****** *' } });
    // Mouse moves and the like have no words.
    const move = { type: 3, timestamp: 4, data: { source: 1, positions: [] } } as RecordedEvent;
    expect(mask(move)).toBe(move);
  });

  it('leaves rrweb’s own objects as they were: it keeps the nodes it emits', () => {
    const before = JSON.stringify(page);
    textMasker()(page);
    expect(JSON.stringify(page)).toBe(before);
  });

  it('masks what startRecorder posts when the agent says so, and asks rrweb to mask too', async () => {
    const r = fakeRecorder();
    startRecorder(r.env, 's', 0, { maskText: true });
    r.event({ type: 3, data: { source: 5, id: 1, text: 'secret' } });
    await vi.advanceTimersByTimeAsync(CHUNK_MS);
    expect(r.started).toEqual([{ maskText: true }]);
    expect(r.posts[0]!.events).toMatchObject([{ data: { text: '******' } }]);

    const plain = fakeRecorder();
    startRecorder(plain.env, 's', 0);
    plain.event({ type: 3, data: { source: 5, id: 1, text: 'shown' } });
    await vi.advanceTimersByTimeAsync(CHUNK_MS);
    expect(plain.started).toEqual([{ maskText: false }]);
    expect(plain.posts[0]!.events).toMatchObject([{ data: { text: 'shown' } }]);
  });
});
