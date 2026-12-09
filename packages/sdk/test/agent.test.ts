import {
  BEACON_LIMITS,
  type BeaconCall,
  type BeaconEvent,
  type BeaconLeave,
  type BeaconTrack,
  type BeaconView,
  BOUNCE_ENGAGED_MS,
  SESSION_HEADER,
} from '@ericminassian/platform-core/analytics';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FCP_WAIT_MS, FLUSH_MS, LOAD_SETTLE_MS, packBeacons, utmOf } from '../src/agent/agent.ts';
import { selectorOf } from '../src/agent/clicks.ts';
import { cleanProps, describeError } from '../src/agent/events.ts';
import type { AgentCall, RecorderStart } from '../src/agent/protocol.ts';
import { element, type FakePage, fakePage, type PageOptions } from './agent-page.ts';

const SID = 'a1b2c3d4e5f60718';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-11-28T12:00:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

const ofType = <T extends BeaconEvent['t']>(events: BeaconEvent[], t: T) =>
  events.filter((e): e is Extract<BeaconEvent, { t: T }> => e.t === t);

/** A started page whose first view was answered. */
async function answered(options: PageOptions = {}, response: Record<string, unknown> = {}) {
  const page = fakePage(options);
  page.start();
  await vi.advanceTimersByTimeAsync(0);
  page.views[0]!.answer({ sid: SID, n: 1, ...response });
  await vi.advanceTimersByTimeAsync(0);
  return page;
}

const flushed = async (page: FakePage) => {
  await vi.advanceTimersByTimeAsync(FLUSH_MS);
  return page.events();
};

describe('views', () => {
  it('sends the first view with its timing, referrer, UTM tags and screen, by keepalive fetch', async () => {
    const page = fakePage({
      url: 'https://todo.example.com/board?utm_source=news&utm_medium=email&q=secret#top',
      referrer: 'https://www.google.com/search?q=todo',
      ttfb: 120.4,
      fcp: 640.6,
      webdriver: true,
    });
    page.start({ rev: 'd01abc' });
    await vi.advanceTimersByTimeAsync(0);
    expect(page.views).toHaveLength(1);
    const { beacon, keepalive } = page.views[0]!;
    expect(keepalive).toBe(true);
    expect(beacon).toMatchObject({ v: 1, rev: 'd01abc', wd: true });
    expect(beacon.sid).toBeUndefined();
    const view = beacon.e[0] as BeaconView;
    expect(view).toMatchObject({
      t: 'view',
      path: '/board',
      ref: 'www.google.com',
      utm: { source: 'news', medium: 'email' },
      sw: 1280,
      ttfb: 120,
      fcp: 641,
    });
    expect(view.view).toMatch(/^[0-9a-f]{16}$/);
    expect(view.trace).toMatch(/^[0-9a-f]{32}$/);
  });

  it("leaves out the site's own referrer", async () => {
    const page = fakePage({ referrer: 'https://todo.example.com/login' });
    page.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.views[0]!.beacon.e[0]).not.toHaveProperty('ref');
  });

  it('waits for the first paint, at most FCP_WAIT_MS, or not at all when something needs the answer', async () => {
    const painted = fakePage({ fcp: 'later' });
    painted.start();
    await vi.advanceTimersByTimeAsync(500);
    expect(painted.views).toHaveLength(0);
    painted.paint(480);
    await vi.advanceTimersByTimeAsync(0);
    expect(painted.views[0]!.beacon.e[0]).toMatchObject({ fcp: 480 });

    const never = fakePage({ fcp: 'later' });
    never.start();
    await vi.advanceTimersByTimeAsync(FCP_WAIT_MS);
    expect(never.views).toHaveLength(1);
    expect(never.views[0]!.beacon.e[0]).not.toHaveProperty('fcp');

    const waiting = fakePage({ fcp: 'later', queued: [['flag', 'new-board', () => {}]] });
    waiting.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(waiting.views).toHaveLength(1);

    const background = fakePage({ fcp: 'later', visibility: 'hidden' });
    background.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(background.views).toHaveLength(1);
  });

  it('starts a view on each path change, never on the query or hash alone', async () => {
    const page = await answered();
    page.navigate('/?tab=done');
    page.replace('/#top');
    expect(page.views).toHaveLength(1);

    page.navigate('/lists/42?sort=new');
    await vi.advanceTimersByTimeAsync(0);
    expect(page.views).toHaveLength(2);
    const second = page.views[1]!.beacon;
    expect(second.sid).toBe(SID);
    const [view, leave] = second.e as [BeaconView, BeaconLeave];
    expect(view).toMatchObject({ t: 'view', path: '/lists/42' });
    expect(view).not.toHaveProperty('ttfb');
    expect(leave).toMatchObject({
      t: 'leave',
      path: '/',
      view: (page.views[0]!.beacon.e[0] as BeaconView).view,
    });

    page.replace('/lists/43');
    page.back('/');
    await vi.advanceTimersByTimeAsync(0);
    expect(page.views.map((v) => (v.beacon.e[0] as BeaconView).path)).toEqual([
      '/',
      '/lists/42',
      '/lists/43',
      '/',
    ]);
  });

  it('keeps the latest answer: a new session id, new flags', async () => {
    const page = await answered({}, { flags: { beta: false } });
    page.navigate('/next');
    await vi.advanceTimersByTimeAsync(0);
    page.views[1]!.answer({ sid: 'ffffffffffffffff', n: 1, flags: { beta: true } });
    await vi.advanceTimersByTimeAsync(0);
    const answers: unknown[] = [];
    page.push(['flag', 'beta', (v) => answers.push(v)]);
    page.push(['track', 'signup', undefined, Date.now()]);
    page.hide();
    expect(answers).toEqual([true]);
    expect(page.beacons.at(-1)!.sid).toBe('ffffffffffffffff');
  });

  it('treats a return from the back-forward cache as a new view', async () => {
    const page = await answered();
    page.hide();
    page.pagehide(true);
    page.show();
    page.pageshow(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(page.views).toHaveLength(2);
    expect(page.views[1]!.beacon.e[0]).toMatchObject({ t: 'view', path: '/' });
  });

  it('stops for good when the stage answers 404 (analytics turned off)', async () => {
    const page = fakePage();
    page.start();
    await vi.advanceTimersByTimeAsync(0);
    page.views[0]!.answer(404);
    await vi.advanceTimersByTimeAsync(0);
    page.push(['track', 'signup', undefined, Date.now()]);
    page.navigate('/elsewhere');
    page.hide();
    await vi.advanceTimersByTimeAsync(FLUSH_MS * 4);
    expect(page.views).toHaveLength(1);
    expect(page.events()).toEqual([]);
  });

  it('runs one agent per page', async () => {
    const page = await answered();
    const handle = page.global;
    page.start();
    expect(page.global).toBe(handle);
    expect(page.views).toHaveLength(1);
  });

  it('waits for a prerendered page to be shown', async () => {
    const page = fakePage();
    Object.assign(page.env.doc, { prerendering: true });
    page.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.views).toHaveLength(0);
    Object.assign(page.env.doc, { prerendering: false });
    page.fireDoc('prerenderingchange');
    await vi.advanceTimersByTimeAsync(0);
    expect(page.views).toHaveLength(1);
  });
});

describe('the queue', () => {
  it('holds events for the first answer, then flushes them every 5 s with the session', async () => {
    const page = fakePage();
    page.start();
    await vi.advanceTimersByTimeAsync(0);
    page.push(['track', 'signup', { plan: 'pro' }, Date.now()]);
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    expect(page.beacons).toHaveLength(0);
    page.views[0]!.answer({ sid: SID, n: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(page.beacons).toHaveLength(1);
    expect(page.beacons[0]).toMatchObject({ v: 1, rev: 'd1', sid: SID });
    expect(page.beacons[0]!.e[0]).toMatchObject({ t: 'track', name: 'signup', props: { plan: 'pro' } });

    page.push(['track', 'signup', undefined, Date.now()]);
    await vi.advanceTimersByTimeAsync(FLUSH_MS - 1);
    expect(page.beacons).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.beacons).toHaveLength(2);
  });

  it('sends without a session when the first view never answers', async () => {
    const page = fakePage();
    page.start();
    await vi.advanceTimersByTimeAsync(0);
    page.push(['track', 'signup', undefined, Date.now()]);
    await vi.advanceTimersByTimeAsync(FLUSH_MS * 3);
    expect(page.beacons).toHaveLength(1);
    expect(page.beacons[0]!.sid).toBeUndefined();
  });

  it('flushes everything when the page is hidden', async () => {
    const page = await answered();
    page.push(['track', 'signup', undefined, Date.now()]);
    page.hide();
    expect(page.beacons).toHaveLength(1);
    expect(page.beacons[0]!.e.map((e) => e.t)).toEqual(['track', 'leave']);
  });

  it('splits by BEACON_LIMITS and drops the overflow', async () => {
    const page = await answered();
    for (let i = 0; i < 300; i++) page.push(['track', 'signup', { i }, Date.now()]);
    const events = await flushed(page);
    expect(page.beacons.map((b) => b.e.length)).toEqual([50, 50, 50, 50]);
    expect(events).toHaveLength(BEACON_LIMITS.events * 4);
  });

  it('falls back to a keepalive fetch when sendBeacon refuses', async () => {
    const page = await answered();
    page.failBeacons(() => false);
    page.push(['track', 'signup', undefined, Date.now()]);
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    expect(page.posts).toHaveLength(1);
    expect(page.posts[0]!.keepalive).toBe(true);
  });

  it('never throws into the page when sending fails', async () => {
    const page = await answered();
    page.failBeacons(() => {
      throw new Error('blocked');
    });
    page.push(['track', 'signup', undefined, Date.now()]);
    expect(() => page.hide()).not.toThrow();
  });
});

describe('packBeacons', () => {
  const head = { v: 1 as const, rev: 'd1', sid: SID };
  it('keeps each beacon under the byte limit, in order', () => {
    const big = 'x'.repeat(900);
    const events: BeaconEvent[] = Array.from({ length: 200 }, (_, i) => ({
      t: 'track',
      ts: i,
      name: 'signup',
      props: { big, i },
    }));
    const bodies = packBeacons(head, events);
    for (const body of bodies) {
      expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(BEACON_LIMITS.bytes);
      expect(JSON.parse(body)).toMatchObject(head);
    }
    expect(bodies.flatMap((b) => (JSON.parse(b) as { e: BeaconTrack[] }).e.map((e) => e.ts))).toEqual(
      events.map((e) => e.ts),
    );
  });

  it('drops an event too big for a beacon of its own', () => {
    const huge: BeaconEvent = {
      t: 'err',
      ts: 1,
      path: '/',
      name: 'E',
      message: 'x'.repeat(70_000),
      via: 'capture',
    };
    const bodies = packBeacons(head, [huge, { t: 'track', ts: 2, name: 'signup' }]);
    expect(bodies).toHaveLength(1);
    expect((JSON.parse(bodies[0]!) as { e: BeaconEvent[] }).e).toEqual([
      { t: 'track', ts: 2, name: 'signup' },
    ]);
  });
});

describe('the handshake', () => {
  it('runs calls queued before it loaded, at their own time, then takes calls directly', async () => {
    const early = Date.now() - 1_000;
    const answers: unknown[] = [];
    const queued: AgentCall[] = [
      ['track', 'list.shared', { size: 3 }, early],
      ['error', new TypeError('boom'), early],
      ['flag', 'new-board', (v) => answers.push(v)],
    ];
    const page = fakePage({ queued });
    page.start();
    expect(Array.isArray(page.global)).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    page.views[0]!.answer({ sid: SID, n: 1, flags: { 'new-board': true } });
    await vi.advanceTimersByTimeAsync(0);
    expect(answers).toEqual([true]);
    page.push(['track', 'signup', undefined, Date.now()]);
    // The queued ones went with the first view, which the flag read sent at once.
    const events = [...page.views[0]!.beacon.e, ...(await flushed(page))];
    expect(ofType(events, 'track').map((e) => [e.name, e.ts])).toEqual([
      ['list.shared', early],
      ['signup', Date.now() - FLUSH_MS],
    ]);
    expect(ofType(events, 'err')[0]).toMatchObject({
      name: 'TypeError',
      message: 'boom',
      via: 'capture',
      ts: early,
    });
  });

  it('ignores malformed calls and undeclared-looking names', async () => {
    const page = await answered();
    page.push(['track', '$rage_click', undefined, Date.now()]);
    page.push(['track', 'has spaces', undefined, Date.now()]);
    page.push(['flag', 42, () => {}] as unknown as AgentCall);
    page.push(['bogus'] as unknown as AgentCall);
    expect(await flushed(page)).toEqual([]);
  });
});

describe('flags', () => {
  it('answers with the ingest value and exposes the first read in each view', async () => {
    const page = await answered(
      { tag: { flags: { pricing: 'control', beta: false } } },
      {
        flags: { pricing: 'cheap' },
      },
    );
    const answers: unknown[] = [];
    page.push(['flag', 'pricing', (v) => answers.push(v)]);
    page.push(['flag', 'pricing', (v) => answers.push(v)]);
    // Not in the answer: the tag's default, and no exposure.
    page.push(['flag', 'beta', (v) => answers.push(v)]);
    page.push(['flag', 'unknown', (v) => answers.push(v)]);
    page.navigate('/two');
    page.push(['flag', 'pricing', (v) => answers.push(v)]);
    expect(answers).toEqual(['cheap', 'cheap', false, undefined, 'cheap']);
    page.hide();
    const exposures = ofType(page.events(), 'exposure').concat(
      ofType(
        page.views.flatMap((v) => v.beacon.e),
        'exposure',
      ),
    );
    expect(exposures.map((e) => [e.flag, e.variant])).toEqual([
      ['pricing', 'cheap'],
      ['pricing', 'cheap'],
    ]);
    expect(new Set(exposures.map((e) => e.view)).size).toBe(2);
  });

  it("answers with the tag's defaults when the view fails", async () => {
    const page = fakePage({ tag: { flags: { pricing: 'control' } } });
    page.start();
    await vi.advanceTimersByTimeAsync(0);
    const answers: unknown[] = [];
    page.push(['flag', 'pricing', (v) => answers.push(v)]);
    expect(answers).toEqual([]);
    page.views[0]!.answer(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(answers).toEqual(['control']);
    page.hide();
    expect(ofType(page.events(), 'exposure')).toEqual([]);
  });

  it('survives an answer callback that throws', async () => {
    const page = await answered({}, { flags: { beta: true } });
    expect(() =>
      page.push([
        'flag',
        'beta',
        () => {
          throw new Error('app bug');
        },
      ]),
    ).not.toThrow();
  });
});

describe('leave', () => {
  it('reports visible time without the hidden part, scroll depth and vitals with their elements', async () => {
    const page = await answered({ scrollHeight: 4000 });
    await vi.advanceTimersByTimeAsync(3_000);
    page.scroll(1200);
    page.vital({ name: 'lcp', value: 2_612.3, el: 'main>img.hero' });
    page.vital({ name: 'cls', value: 0.123456, el: 'div#banner' });
    page.vital({ name: 'inp', value: 312, el: 'button.add' });
    page.hide();
    await vi.advanceTimersByTimeAsync(60_000);
    page.show();
    await vi.advanceTimersByTimeAsync(2_000);
    page.navigate('/next');
    await vi.advanceTimersByTimeAsync(0);
    const leaves = ofType([...page.events(), ...page.views.flatMap((v) => v.beacon.e)], 'leave');
    expect(leaves).toHaveLength(2);
    expect(leaves[0]).toMatchObject({
      ms: 3_000,
      scroll: 50,
      lcp: 2612,
      lcpEl: 'main>img.hero',
      cls: 0.1235,
      clsEl: 'div#banner',
      inp: 312,
      inpEl: 'button.add',
    });
    // The second adds the time since; the vitals went in the first.
    expect(leaves[1]).toMatchObject({ ms: 2_000, scroll: 50 });
    expect(leaves[1]).not.toHaveProperty('lcp');
  });

  it('says once, after 10 s visible, that the view was engaged', async () => {
    const page = await answered();
    await vi.advanceTimersByTimeAsync(4_000);
    page.hide();
    page.show();
    await vi.advanceTimersByTimeAsync(BOUNCE_ENGAGED_MS - 4_000);
    await vi.advanceTimersByTimeAsync(FLUSH_MS);
    const leaves = ofType(page.events(), 'leave');
    expect(leaves.map((l) => [l.ms, l.engaged])).toEqual([
      [4_000, undefined],
      [6_000, true],
    ]);
    page.hide();
    expect(ofType(page.events(), 'leave').filter((l) => l.engaged)).toHaveLength(1);
  });

  it('sends nothing new at pagehide right after hidden', async () => {
    const page = await answered();
    await vi.advanceTimersByTimeAsync(1_000);
    page.hide();
    page.pagehide();
    expect(ofType(page.events(), 'leave')).toHaveLength(1);
  });

  it('gives soft navigations their own vitals, and leaves SPA views without them elsewhere', async () => {
    const page = await answered();
    page.vital({ name: 'lcp', value: 1_000, nav: 1 });
    page.navigate('/board');
    await vi.advanceTimersByTimeAsync(0);
    // The page load's, reported after it ended: dropped.
    page.vital({ name: 'cls', value: 0.3, nav: 1 });
    page.vital({ name: 'lcp', value: 1_800, soft: true, nav: 2, url: 'https://todo.example.com/board?x=1' });
    page.vital({ name: 'inp', value: 90, soft: true, nav: 2 });
    page.navigate('/other');
    await vi.advanceTimersByTimeAsync(0);
    const leaves = ofType(
      page.views.flatMap((v) => v.beacon.e),
      'leave',
    );
    expect(leaves.map((l) => [l.path, l.lcp, l.inp, l.cls])).toEqual([
      ['/', 1_000, undefined, undefined],
      ['/board', 1_800, 90, undefined],
    ]);
  });
});

describe('errors', () => {
  it('reports window errors, unhandled rejections and captured ones, up to errorsPerView', async () => {
    const page = await answered();
    const err = new RangeError('bad index');
    page.fire('error', { error: err, message: 'Uncaught RangeError: bad index' });
    page.fire('unhandledrejection', { reason: 'nope' });
    page.push(['error', { code: 7 }, Date.now()]);
    // A resource that failed to load, and a cross-origin script's opaque error.
    page.fire('error', {});
    page.fire('error', { message: 'Script error.', error: null });
    const events = ofType(await flushed(page), 'err');
    expect(events.map((e) => [e.via, e.name, e.message])).toEqual([
      ['error', 'RangeError', 'bad index'],
      ['rejection', 'Error', 'nope'],
      ['capture', 'Error', '{"code":7}'],
    ]);
    expect(events[0]!.stack).toContain('RangeError: bad index');

    for (let i = 0; i < 30; i++) page.push(['error', new Error(`e${i}`), Date.now()]);
    expect(ofType(await flushed(page), 'err')).toHaveLength(BEACON_LIMITS.errorsPerView);
    page.navigate('/fresh');
    page.push(['error', new Error('again'), Date.now()]);
    page.hide();
    expect(ofType(page.events(), 'err').at(-1)).toMatchObject({ message: 'again', path: '/fresh' });
  });

  it('cuts messages and stacks to their limits', () => {
    const e = describeError({ name: 'E', message: 'm'.repeat(5_000), stack: 's'.repeat(20_000) });
    expect(e.message).toHaveLength(BEACON_LIMITS.string);
    expect(e.stack).toHaveLength(BEACON_LIMITS.stack);
    expect(describeError(undefined)).toEqual({ name: 'Error', message: 'undefined' });
  });
});

describe('calls', () => {
  it("gives same-origin calls the view's trace while it loads, then fresh ones, with the session", async () => {
    const page = fakePage();
    page.start();
    await page.win.fetch!('/api/todos');
    const first = page.appRequests[0]!;
    const view = page.views[0]!.beacon.e[0] as BeaconView;
    expect(first.headers.get('traceparent')).toBe(`00-${view.trace}-${view.view}-01`);
    expect(first.headers.get(SESSION_HEADER)).toBeNull();

    page.views[0]!.answer({ sid: SID, n: 1 });
    await vi.advanceTimersByTimeAsync(0);
    page.load();
    await vi.advanceTimersByTimeAsync(LOAD_SETTLE_MS + 1);
    await page.win.fetch!(new Request('https://todo.example.com/api/todos', { method: 'POST', body: '{}' }));
    const later = page.appRequests[1]!;
    expect(later.method).toBe('POST');
    expect(later.headers.get(SESSION_HEADER)).toBe(SID);
    const [, trace, parent] = later.headers.get('traceparent')!.split('-');
    expect(trace).not.toBe(view.trace);
    expect(parent).toBe(view.view);

    // An SPA view's calls join its trace for LOAD_SETTLE_MS.
    page.navigate('/board');
    await page.win.fetch!('/api/board');
    const spa = page.views[1]!.beacon.e[0] as BeaconView;
    expect(page.appRequests[2]!.headers.get('traceparent')).toBe(`00-${spa.trace}-${spa.view}-01`);
  });

  it("leaves cross-origin calls, the app's own traceparent and the agent's beacons alone", async () => {
    const page = await answered();
    await page.win.fetch!('https://api.other.com/x');
    await page.win.fetch!('/api/x', { headers: { traceparent: 'mine' } });
    expect(page.appRequests[0]!.headers.get('traceparent')).toBeNull();
    expect(page.appRequests[1]!.headers.get('traceparent')).toBe('mine');
    expect(page.appRequests[1]!.headers.get(SESSION_HEADER)).toBe(SID);
  });

  it('reports calls that fail in the browser or with a 5xx', async () => {
    const page = await answered();
    page.respondWith(async (url) => {
      if (url.endsWith('/down')) return new Response('', { status: 503 });
      if (url.includes('/offline')) throw new TypeError('Failed to fetch');
      if (url.endsWith('/slow')) throw new DOMException('timed out', 'TimeoutError');
      if (url.endsWith('/cancel')) throw new DOMException('aborted', 'AbortError');
      return new Response('ok', { status: 404 });
    });
    await page.win.fetch!('/api/down');
    await expect(page.win.fetch!('/api/offline?token=1')).rejects.toThrow('Failed to fetch');
    await expect(page.win.fetch!('/api/slow')).rejects.toThrow('timed out');
    await expect(page.win.fetch!('/api/cancel', { method: 'delete' })).rejects.toThrow('aborted');
    await page.win.fetch!('/api/missing');
    const calls = ofType(await flushed(page), 'call');
    expect(calls.map((c) => [c.method, c.path, c.status, c.reason])).toEqual([
      ['GET', '/api/down', 503, 'http'],
      ['GET', '/api/offline', 0, 'network'],
      ['GET', '/api/slow', 0, 'timeout'],
      ['DELETE', '/api/cancel', 0, 'abort'],
    ]);
    expect(calls[0]!.trace).toMatch(/^[0-9a-f]{32}$/);
  });

  it('instruments XMLHttpRequest the same way', async () => {
    const page = await answered();
    const ok = page.xhr();
    ok.open('GET', '/api/todos');
    ok.send();
    expect(ok.headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(ok.headers[SESSION_HEADER]).toBe(SID);
    ok.finish(200);
    const failed = page.xhr();
    failed.open('post', '/api/todos');
    failed.send();
    failed.finish(0, 'error');
    const down = page.xhr();
    down.open('GET', '/api/x');
    down.send();
    down.finish(502);
    const away = page.xhr();
    away.open('GET', 'https://cdn.other.com/x.json');
    away.send();
    expect(away.headers).toEqual({});
    const calls: BeaconCall[] = ofType(await flushed(page), 'call');
    expect(calls.map((c) => [c.method, c.status, c.reason])).toEqual([
      ['POST', 0, 'network'],
      ['GET', 502, 'http'],
    ]);
  });
});

describe('clicks', () => {
  const list = element('ul', { class: 'todos' }, element('main'));
  const button = element('button', { class: 'add primary' }, list);

  it('counts 3 quick clicks in one spot as one rage click', async () => {
    const page = await answered();
    page.click(button, 100, 100);
    await vi.advanceTimersByTimeAsync(200);
    page.click(button, 110, 105);
    page.mutate();
    await vi.advanceTimersByTimeAsync(200);
    page.click(button, 104, 98);
    page.mutate();
    page.click(button, 104, 98);
    page.mutate();
    // Far away: a new burst.
    page.click(button, 400, 400);
    page.mutate();
    page.hide();
    const events = page.events();
    expect(ofType(events, 'track').map((e) => [e.name, e.props])).toEqual([
      ['$rage_click', { el: 'main>ul.todos>button.add.primary' }],
    ]);
    expect(ofType(events, 'leave')[0]).toMatchObject({ rage: 1 });
  });

  it('counts a click on a button that does nothing for 1 s as dead', async () => {
    const page = await answered();
    page.click(button);
    await vi.advanceTimersByTimeAsync(999);
    page.click(button, 500, 500);
    await vi.advanceTimersByTimeAsync(1);
    page.hide();
    expect(ofType(page.events(), 'track').map((e) => e.name)).toEqual(['$dead_click']);
    expect(ofType(page.events(), 'leave')[0]).toMatchObject({ dead: 1 });
  });

  it("doesn't count clicks that change the page, navigate, fetch or open elsewhere", async () => {
    const page = await answered();
    const link = element('a', { href: '/x' });
    page.click(button);
    page.mutate();
    page.click(link, 300, 300);
    page.navigate('/x');
    page.click(button, 600, 600);
    void page.win.fetch!('/api/todos');
    page.click(element('a', { href: '/doc.pdf', download: '' }), 900, 900);
    page.click(element('a', { href: '/y', target: '_blank' }), 1200, 1200);
    page.click(button, 1500, 1500, { metaKey: true });
    page.click(element('span'), 1800, 1800);
    await vi.advanceTimersByTimeAsync(5_000);
    page.hide();
    expect(ofType(page.events(), 'track')).toEqual([]);
  });

  it('builds selectors like web-vitals does', () => {
    expect(selectorOf(element('li', { id: 't1' }, list))).toBe('li#t1');
    expect(selectorOf(element('span', {}, element('li', { id: 't1' }, list)))).toBe('li#t1>span');
    expect(selectorOf(null)).toBe('');
  });
});

describe('replay', () => {
  it('loads the recorder for a recorded session and hands it the session and sequence', async () => {
    const page = await answered({}, { n: 3, replay: true });
    expect(page.scripts).toEqual(['/__platform/page.rec.js']);
    const started: Array<[string, number]> = [];
    const stop = vi.fn<() => void>();
    const start: RecorderStart = (sid, seq) => {
      started.push([sid, seq]);
      return stop;
    };
    page.push(['recorder', start]);
    expect(started).toEqual([[SID, 3000]]);

    // Recording continues across SPA views of the same session…
    page.navigate('/board');
    await vi.advanceTimersByTimeAsync(0);
    page.views[1]!.answer({ sid: SID, n: 4 });
    await vi.advanceTimersByTimeAsync(0);
    expect(stop).not.toHaveBeenCalled();
    // …and stops when a view starts a new one that isn't recorded.
    page.navigate('/later');
    await vi.advanceTimersByTimeAsync(0);
    page.views[2]!.answer({ sid: 'bbbbbbbbbbbbbbbb', n: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(stop).toHaveBeenCalledOnce();
    expect(page.scripts).toHaveLength(1);
  });

  it('starts a recorder that loaded first, and never records with Global Privacy Control', async () => {
    const started: string[] = [];
    const early: RecorderStart = (sid) => {
      started.push(sid);
      return () => {};
    };
    const page = fakePage({ queued: [['recorder', early]] });
    page.start();
    await vi.advanceTimersByTimeAsync(0);
    page.views[0]!.answer({ sid: SID, n: 1, replay: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual([SID]);
    expect(page.scripts).toEqual([]);

    const private_ = await answered({ gpc: true }, { replay: true });
    expect(private_.scripts).toEqual([]);
  });
});

describe('replay on an `e2ee` stage', () => {
  it('tells the recorder to mask all text, whether it loaded first or later', async () => {
    const options: unknown[] = [];
    const start: RecorderStart = (_sid, _seq, opts) => {
      options.push(opts);
      return () => {};
    };
    const page = await answered({ tag: { maskText: true } }, { n: 2, replay: true });
    page.push(['recorder', start]);
    const early = fakePage({ queued: [['recorder', start]], tag: { maskText: true } });
    early.start();
    await vi.advanceTimersByTimeAsync(0);
    early.views[0]!.answer({ sid: SID, n: 1, replay: true });
    await vi.advanceTimersByTimeAsync(0);
    const plain = await answered({}, { n: 2, replay: true });
    plain.push(['recorder', start]);
    expect(options).toEqual([{ maskText: true }, { maskText: true }, {}]);
  });
});

describe('helpers', () => {
  it('keeps only flat props, at most 20 and 1 KB', () => {
    expect(cleanProps({ a: 1, b: 'x', c: true, d: { nested: 1 }, e: Number.NaN, f: null })).toEqual({
      a: 1,
      b: 'x',
      c: true,
    });
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i]));
    expect(Object.keys(cleanProps(many)!)).toHaveLength(BEACON_LIMITS.props);
    const big = cleanProps({ a: 'x'.repeat(600), b: 'y'.repeat(600) })!;
    expect(Object.keys(big)).toEqual(['a']);
    expect(cleanProps({})).toBeUndefined();
    expect(cleanProps('nope')).toBeUndefined();
  });

  it('reads UTM tags', () => {
    expect(utmOf('?utm_source=x&utm_campaign=y&utm_other=z&q=1')).toEqual({ source: 'x', campaign: 'y' });
    expect(utmOf('')).toBeUndefined();
  });
});
