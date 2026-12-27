import {
  ANALYTICS_APP_HEADER,
  ANALYTICS_ORIGIN_HEADER,
  ANALYTICS_REPLAY_HEADER,
  ANALYTICS_STAGE_HEADER,
  AUTH_COOKIES,
  BEACON_LIMITS,
  BEACON_PATH,
  type FlagsDocument,
  fingerprint,
  names,
  LISTED_SINCE_MARGIN_MS,
  REPLAY_PATH,
  parseSessionListView,
  routeHash,
  SESSION_IDLE_MS,
  SESSION_LIST_VIEWS,
  sessionListView,
  SESSION_MAX_MS,
  TelemetryEvent,
  type ViewResponse,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { transformSync } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';
import {
  clientNetwork,
  cloudWatchLogSink,
  createIngest,
  functionUrlHandler,
  type IngestRequest,
  type IngestStore,
  dynamoIngestStore,
  isBot,
  parseFlagsDocument,
  parseRetentionDays,
  parseStack,
  parseUserAgent,
  type SessionListKey,
  type SessionListUpdate,
  type SessionRow,
} from '../src/analytics/index.ts';
import { LIST_GAP_MS, LIST_WRITE_MS, REPLAY_SESSION_LIMITS } from '../src/analytics/ingest.ts';
import { MAP_READS_PER_BEACON, MAPPED_FRAMES } from '../src/analytics/stack.ts';

const SECRET = 'router-secret';
const APP = 'shop';
const STAGE = 'prod';
const REV = 'd01jabcdefghjkmnpqrstvwxyz0';
const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const T0 = Date.parse('2026-11-28T12:00:00Z');

/** A session list row in memory, as DynamoDB keeps it from `listSession`'s updates. */
type ListRow = Record<string, unknown> & { views?: Set<string> };

/** `listSession`'s update applied as its DynamoDB update (and `last`'s follow-up) applies it. */
function applyListUpdate(row: ListRow | undefined, u: SessionListUpdate): ListRow {
  const next: ListRow = { ...row, ...(row?.views ? { views: new Set(row.views) } : {}) };
  next.last = Math.max(Number(row?.last ?? Number.NEGATIVE_INFINITY), u.last);
  next.ttl = u.ttl;
  if (u.first) Object.assign(next, u.first);
  else if (u.fill) for (const [k, v] of Object.entries(u.fill)) next[k] ??= v;
  for (const k of ['pages', 'events', 'errors'] as const) if (u[k]) next[k] = Number(next[k] ?? 0) + u[k];
  if (u.views?.length) next.views = new Set([...(next.views ?? []), ...u.views]);
  if (u.more) next.more = true;
  if (u.user) next.user = u.user;
  if (u.replay) next.replay = true;
  return next;
}

/** The telemetry table's ingest rows in memory, with the same conditional writes. */
function memoryStore() {
  const salts = new Map<string, string>();
  const sessions = new Map<string, SessionRow>();
  const users = new Set<string>();
  const replays = new Map<string, number>();
  const recorded = new Map<string, { rb: number; rc: number }>();
  const flags = new Map<string, FlagsDocument>();
  const listed = new Map<string, ListRow>();
  const listCalls: Array<{ key: SessionListKey; update: SessionListUpdate }> = [];
  const marks: number[] = [];
  const gaps: Array<{ app: string; stage: string; day: string; ttl: number }> = [];
  /** Writes that fail (`list`, `mark`), and `listSession`s that never finish (`hang`). */
  const failures = { list: 0, mark: 0, hang: 0 };
  const aborted: boolean[] = [];
  const k = (key: { app: string; stage: string; visitor: string }) =>
    `${key.app}/${key.stage}/${key.visitor}`;
  const store: IngestStore = {
    async salt(day, generate) {
      if (!salts.has(day) && generate) salts.set(day, generate());
      return salts.get(day);
    },
    getSession: async (key) => {
      const row = sessions.get(k(key));
      return row ? { ...row } : undefined;
    },
    async putSession(key, row, expected) {
      const cur = sessions.get(k(key));
      if (expected ? cur?.sid !== expected.sid || cur.last !== expected.last : cur) return false;
      sessions.set(k(key), { ...row });
      return true;
    },
    async continueSession(key, expected, view) {
      const cur = sessions.get(k(key));
      if (!cur || cur.sid !== expected.sid || cur.last !== expected.last || !!cur.eng !== !!expected.eng)
        return false;
      sessions.set(k(key), { ...cur, n: cur.n + 1, last: view.last, rev: view.rev, eng: true });
      return true;
    },
    async engage(key, sid) {
      const cur = sessions.get(k(key));
      if (cur?.sid !== sid) return 'missing';
      if (cur.eng) return 'already';
      cur.eng = true;
      return { row: { ...cur } };
    },
    async firstUserOfDay(app, stage, day, user) {
      const id = `${app}/${stage}/${day}/${user}`;
      if (users.has(id)) return false;
      users.add(id);
      return true;
    },
    async countReplay(app, stage, day, cap) {
      const id = `${app}/${stage}/${day}`;
      const n = replays.get(id) ?? 0;
      if (n >= cap) return false;
      replays.set(id, n + 1);
      return true;
    },
    async addReplayChunk(key, sid, bytes, limits) {
      if (sessions.get(k(key))?.sid !== sid) return false;
      const cur = recorded.get(`${k(key)}/${sid}`) ?? { rb: 0, rc: 0 };
      if (cur.rb + bytes > limits.bytes || cur.rc >= limits.chunks) return false;
      recorded.set(`${k(key)}/${sid}`, { rb: cur.rb + bytes, rc: cur.rc + 1 });
      return true;
    },
    flags: async (app, stage) => flags.get(`${app}/${stage}`),
    async listSession(key, update, signal) {
      if (failures.hang > 0) {
        failures.hang--;
        // A throttled table's retries, until the ingest gives up on them.
        return new Promise<void>((_, reject) =>
          signal?.addEventListener('abort', () => {
            aborted.push(true);
            reject(new Error('aborted'));
          }),
        );
      }
      if (failures.list > 0) {
        failures.list--;
        throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
      }
      listCalls.push({ key, update });
      const id = `${key.app}/${key.stage}/${key.sid}`;
      listed.set(id, applyListUpdate(listed.get(id), update));
    },
    async markListed(since) {
      if (failures.mark > 0) {
        failures.mark--;
        throw new Error('unavailable');
      }
      marks.push(since);
    },
    async markListGap(app, stage, day, ttl) {
      gaps.push({ app, stage, day, ttl });
    },
  };
  return { store, salts, sessions, replays, flags, listed, listCalls, marks, gaps, failures, aborted };
}

function setup(
  opts: {
    maps?: Record<string, string>;
    /** A map read that never answers. */
    hangingMap?: string;
    replayPerDay?: number;
    budget?: number;
    networkBudget?: number;
    expiredToken?: boolean;
    /** Failures that aren't the client's, which the ingest reports (by default, the test fails on them). */
    onError?: (e: unknown) => void;
  } = {},
) {
  const mem = memoryStore();
  const clock = { t: T0 };
  const written: Array<{ group: string; lines: Array<Record<string, unknown>> }> = [];
  const chunks: Array<{ key: string; bytes: number; gzip: boolean }> = [];
  const mapReads: string[] = [];
  const ingest = createIngest({
    store: mem.store,
    logs: {
      write: async (group, lines) => {
        written.push({ group, lines: lines.map((l) => ({ ...l })) });
      },
    },
    maps: async (key) => {
      mapReads.push(key);
      if (key === opts.hangingMap) return new Promise<string>(() => {});
      return opts.maps?.[key];
    },
    replays: {
      put: async (key, body, { gzip }) => {
        if (chunks.some((c) => c.key === key)) return 'exists';
        chunks.push({ key, bytes: body.byteLength, gzip });
        return 'stored';
      },
    },
    tokens: {
      verify: async (token) =>
        token === 'good-token'
          ? { sub: 'user-1', email: 'Ada@Example.com', ...(opts.expiredToken ? { expired: true } : {}) }
          : undefined,
    },
    secret: async () => SECRET,
    replaySessionsPerDay: opts.replayPerDay ?? 1000,
    ...(opts.budget ? { budgetPerMinute: opts.budget } : {}),
    ...(opts.networkBudget ? { networkBudgetPerMinute: opts.networkBudget } : {}),
    now: () => clock.t,
    onError:
      opts.onError ??
      ((e) => {
        throw e;
      }),
  });
  const lines = () => written.flatMap((w) => w.lines);
  return { ingest, mem, clock, written, lines, chunks, mapReads };
}

const headers = (over: Record<string, string | undefined> = {}) => ({
  [ANALYTICS_ORIGIN_HEADER]: SECRET,
  [ANALYTICS_APP_HEADER]: APP,
  [ANALYTICS_STAGE_HEADER]: STAGE,
  'user-agent': CHROME,
  'cloudfront-viewer-address': '203.0.113.7:51234',
  'cloudfront-viewer-country': 'DE',
  origin: 'https://shop.example.com',
  ...over,
});

const post = (
  body: unknown,
  over: Record<string, string | undefined> = {},
  path = BEACON_PATH,
): IngestRequest => ({
  method: 'POST',
  path,
  query: '',
  headers: headers(over),
  body: new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body)),
});

let views = 0;
const view = (path = '/', extra: Record<string, unknown> = {}) => {
  views++;
  return {
    t: 'view',
    ts: T0,
    view: views.toString(16).padStart(16, '0'),
    trace: views.toString(16).padStart(32, 'a'),
    path,
    ...extra,
  };
};
const beacon = (e: unknown[], extra: Record<string, unknown> = {}) => ({ v: 1, rev: REV, e, ...extra });

const decodeLine = Schema.decodeUnknownSync(TelemetryEvent);

describe('ingest: requests', () => {
  it('answers only the router: its secret, its stage', async () => {
    const { ingest, lines } = setup();
    expect((await ingest(post(beacon([view()]), { [ANALYTICS_ORIGIN_HEADER]: undefined }))).status).toBe(403);
    expect((await ingest(post(beacon([view()]), { [ANALYTICS_ORIGIN_HEADER]: 'guess' }))).status).toBe(403);
    expect((await ingest({ ...post(beacon([view()])), method: 'GET' })).status).toBe(405);
    expect((await ingest(post(beacon([view()]), { [ANALYTICS_APP_HEADER]: 'Bad App' }))).status).toBe(400);
    expect((await ingest(post(beacon([view()]), { [ANALYTICS_STAGE_HEADER]: undefined }))).status).toBe(400);
    expect((await ingest(post(beacon([view()]), {}, '/__platform/other'))).status).toBe(404);
    expect(lines()).toEqual([]);
  });

  it('answers 4xx for whatever a client sends that is not a beacon', async () => {
    const { ingest, lines } = setup();
    expect((await ingest(post('{nope'))).status).toBe(400);
    expect((await ingest(post({ v: 2, rev: REV, e: [] }))).status).toBe(400);
    expect((await ingest(post({ v: 1, e: [] }))).status).toBe(400);
    expect((await ingest(post({ v: 1, rev: '../x', e: [] }))).status).toBe(400);
    expect((await ingest(post(beacon([], { sid: 'NOT-A-SID' })))).status).toBe(400);
    expect((await ingest(post('x'.repeat(BEACON_LIMITS.bytes + 1)))).status).toBe(413);
    expect((await ingest(post(beacon([view()]), { 'cloudfront-viewer-address': 'nowhere' }))).status).toBe(
      400,
    );
    // Events that don't validate are left out, one by one.
    const res = await ingest(
      post(
        beacon([{ t: 'view', ts: T0, view: 'x', trace: 'y', path: 'nope' }, { t: 'mystery', ts: T0 }, 42]),
      ),
    );
    expect(res.status).toBe(204);
    expect(lines()).toEqual([]);
  });

  it('drops bots and automated browsers', async () => {
    const { ingest, lines } = setup();
    expect(
      (
        await ingest(
          post(beacon([view()]), { 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' }),
        )
      ).status,
    ).toBe(204);
    expect((await ingest(post(beacon([view()]), { 'user-agent': undefined }))).status).toBe(204);
    expect((await ingest(post(beacon([view()], { wd: true })))).status).toBe(204);
    expect(lines()).toEqual([]);
  });

  it('keeps a network to a bigger budget, so changing the user agent doesn’t get past it', async () => {
    const { ingest } = setup({ budget: 100, networkBudget: 4 });
    const statuses = [];
    for (let i = 0; i < 6; i++)
      statuses.push((await ingest(post(beacon([]), { 'user-agent': `${CHROME} r${i}` }))).status);
    expect(statuses).toEqual([204, 204, 204, 204, 429, 429]);
    expect((await ingest(post(beacon([]), { 'cloudfront-viewer-address': '198.51.100.2:1' }))).status).toBe(
      204,
    );
  });

  it('keeps a flood from one visitor to a budget', async () => {
    const { ingest } = setup({ budget: 3 });
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await ingest(post(beacon([])))).status);
    expect(statuses).toEqual([204, 204, 204, 429, 429]);
    // Another network, or another browser behind the same address, has its own.
    expect((await ingest(post(beacon([]), { 'cloudfront-viewer-address': '198.51.100.2:1' }))).status).toBe(
      204,
    );
    expect((await ingest(post(beacon([]), { 'user-agent': `${CHROME} Edg/131.0.0.0` }))).status).toBe(204);
  });
});

describe('ingest: sessions', () => {
  it('starts a session with the first view and answers it', async () => {
    const { ingest, lines, written } = setup();
    const res = await ingest(
      post(
        beacon([
          view('/products/123?ref=x#top', {
            ref: 'www.google.com',
            utm: { source: 'newsletter', medium: 'email', campaign: 'fall' },
            sw: 390,
            ttfb: 120.4,
            fcp: 800,
          }),
        ]),
      ),
    );
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body!) as ViewResponse;
    expect(body).toEqual({ sid: body.sid, n: 1 });
    expect(body.sid).toMatch(/^[0-9a-f]{16}$/);
    expect(written[0]?.group).toBe('/platform/apps/shop/prod/browser');
    const [line] = lines();
    expect(decodeLine(line)).toBeTruthy();
    expect(line).toMatchObject({
      _p: 1,
      t: 'view',
      app: APP,
      stage: STAGE,
      rev: REV,
      sid: body.sid,
      path: '/products/123',
      route: '/products/:id',
      ref: 'www.google.com',
      ch: 'email',
      us: 'newsletter',
      um: 'email',
      uc: 'fall',
      n: 1,
      entry: '/products/:id',
      nv: true,
      country: 'DE',
      dev: 'desktop',
      br: 'Chrome',
      os: 'macOS',
      sw: 390,
      ttfb: 120,
      fcp: 800,
    });
    expect(line?.vis).toMatch(/^[0-9a-f]{16}$/);
    expect(line?.sb).toBe(Number.parseInt(body.sid.slice(0, 8), 16) % 100);
    // Never the address or the user agent.
    expect(JSON.stringify(line)).not.toContain('203.0.113.7');
    expect(JSON.stringify(line)).not.toContain('Macintosh');
  });

  it('continues a session within its idle window, and takes its bounce back once', async () => {
    const { ingest, lines, clock } = setup();
    const first = JSON.parse((await ingest(post(beacon([view('/')])))).body!) as ViewResponse;
    clock.t += 5 * 60_000;
    // A multi-page site: the next page has no sid of its own, the visitor hash finds the session.
    const second = JSON.parse((await ingest(post(beacon([view('/about')])))).body!) as ViewResponse;
    clock.t += 60_000;
    const third = JSON.parse(
      (await ingest(post(beacon([view('/pricing')], { sid: first.sid })))).body!,
    ) as ViewResponse;
    expect([second, third]).toEqual([
      { sid: first.sid, n: 2 },
      { sid: first.sid, n: 3 },
    ]);
    const vs = lines();
    expect(vs.map((l) => [l.n, l.entry, l.nv, l.unb])).toEqual([
      [1, '/', true, undefined],
      [2, '/', undefined, { entry: '/', ch: 'direct', at: T0 }],
      [3, '/', undefined, undefined],
    ]);
  });

  it('starts a new session after the idle window or the longest session, and the visitor is no longer new', async () => {
    const { ingest, lines, clock, mem } = setup();
    const a = JSON.parse((await ingest(post(beacon([view('/')])))).body!) as ViewResponse;
    clock.t += SESSION_IDLE_MS + 1;
    const b = JSON.parse((await ingest(post(beacon([view('/')])))).body!) as ViewResponse;
    expect(b.sid).not.toBe(a.sid);
    expect(b.n).toBe(1);
    // Busy all along, but started longer ago than any session lasts.
    const [key, row] = [...mem.sessions][0]!;
    mem.sessions.set(key, { ...row, start: clock.t - SESSION_MAX_MS - 1 });
    clock.t += 60_000;
    const c = JSON.parse((await ingest(post(beacon([view('/')])))).body!) as ViewResponse;
    expect(c).toMatchObject({ n: 1 });
    expect(c.sid).not.toBe(b.sid);
    expect(lines().map((l) => l.nv)).toEqual([true, undefined, undefined]);
  });

  it('keeps a session going past midnight on the previous day’s hash, for its idle window', async () => {
    const { ingest, lines, clock } = setup();
    clock.t = Date.parse('2026-11-28T23:50:00Z');
    const before = JSON.parse((await ingest(post(beacon([view('/')])))).body!) as ViewResponse;
    clock.t = Date.parse('2026-11-29T00:10:00Z');
    const after = JSON.parse((await ingest(post(beacon([view('/next')])))).body!) as ViewResponse;
    expect(after).toEqual({ sid: before.sid, n: 2 });
    const [l1, l2] = lines();
    expect(l2?.vis).toBe(l1?.vis);
    // Later that day the visitor is a new one, under the day's own hash.
    clock.t = Date.parse('2026-11-29T09:00:00Z');
    await ingest(post(beacon([view('/')])));
    const l3 = lines()[2]!;
    expect(l3.vis).not.toBe(l1?.vis);
    expect(l3.nv).toBe(true);
  });

  it('gives different apps and networks different visitors', async () => {
    const { ingest, lines } = setup();
    await ingest(post(beacon([view('/')])));
    await ingest(post(beacon([view('/')]), { [ANALYTICS_APP_HEADER]: 'other-app' }));
    await ingest(post(beacon([view('/')]), { 'cloudfront-viewer-address': '198.51.100.9:443' }));
    // One IPv6 client rotating through its /64 stays one visitor.
    await ingest(post(beacon([view('/')]), { 'cloudfront-viewer-address': '2001:db8:1:2::7:443' }));
    await ingest(post(beacon([view('/')]), { 'cloudfront-viewer-address': '2001:db8:1:2:aaaa::9:443' }));
    const vis = lines().map((l) => l.vis);
    expect(new Set(vis.slice(0, 3)).size).toBe(3);
    expect(vis[3]).toBe(vis[4]);
  });

  it('takes a bounce back on a first track or an engaged leave, never twice', async () => {
    const { ingest, lines } = setup();
    const { sid } = JSON.parse((await ingest(post(beacon([view('/')])))).body!) as ViewResponse;
    const v = lines()[0]!.view as string;
    await ingest(
      post(
        beacon(
          [
            { t: 'track', ts: T0, view: v, name: '$rage_click', props: { el: 'button.buy' } },
            { t: 'track', ts: T0 + 1, view: v, name: 'list.shared', props: { size: 3 } },
            { t: 'track', ts: T0 + 2, view: v, name: 'signup' },
          ],
          { sid },
        ),
      ),
    );
    await ingest(
      post(beacon([{ t: 'leave', ts: T0 + 3, view: v, path: '/', ms: 12_000, engaged: true }], { sid })),
    );
    const out = lines().slice(1);
    expect(out.map((l) => [l.t, l.name, l.unb])).toEqual([
      // Frustration isn't engagement.
      ['track', '$rage_click', undefined],
      ['track', 'list.shared', { entry: '/', ch: 'direct', at: T0 }],
      ['track', 'signup', undefined],
      ['leave', undefined, undefined],
    ]);
    for (const l of out) expect(decodeLine(l)).toBeTruthy();
  });

  it('takes a bounce back for an engaged leave when nothing else did', async () => {
    const { ingest, lines } = setup();
    const { sid } = JSON.parse((await ingest(post(beacon([view('/')])))).body!) as ViewResponse;
    const v = lines()[0]!.view as string;
    await ingest(post(beacon([{ t: 'leave', ts: T0, view: v, path: '/', ms: 3_000 }], { sid })));
    await ingest(
      post(beacon([{ t: 'leave', ts: T0, view: v, path: '/', ms: 9_000, engaged: true }], { sid })),
    );
    expect(
      lines()
        .slice(1)
        .map((l) => l.unb),
    ).toEqual([undefined, { entry: '/', ch: 'direct', at: T0 }]);
  });

  it('records a signed-in user by hash, new once a day, and leaves invalid tokens out', async () => {
    const { ingest, lines, clock } = setup();
    const cookie = `${AUTH_COOKIES.id}=good-token; other=1`;
    await ingest(post(beacon([view('/')]), { cookie }));
    clock.t += SESSION_IDLE_MS + 1;
    await ingest(post(beacon([view('/')]), { cookie }));
    await ingest(
      post(beacon([view('/')]), {
        cookie: `${AUTH_COOKIES.id}=forged`,
        'cloudfront-viewer-address': '198.51.100.1:1',
      }),
    );
    const [a, b, c] = lines();
    expect(a).toMatchObject({ user: fingerprint(['user-1']), nu: true });
    expect(b?.user).toBe(a?.user);
    expect(b?.nu).toBeUndefined();
    expect(c?.user).toBeUndefined();
  });
});

describe('ingest: flags and replay', () => {
  const doc: FlagsDocument = {
    v: 1,
    updatedAt: T0,
    flags: {
      'new-board': { enabled: true, rollout: 100, salt: 's1' },
      pricing: {
        variants: ['control', 'cheap'],
        enabled: true,
        rollout: 100,
        salt: 's2',
        users: { 'ada@example.com': 'cheap' },
      },
      off: { enabled: false, rollout: 0, salt: 's3' },
    },
  };

  it('answers a view with every flag for its user, else its session', async () => {
    const { ingest, mem, lines } = setup();
    mem.flags.set(`${APP}/${STAGE}`, doc);
    const res = JSON.parse(
      (await ingest(post(beacon([view('/')]), { cookie: `${AUTH_COOKIES.id}=good-token` }))).body!,
    ) as ViewResponse;
    // The override is by email, case-insensitively.
    expect(res.flags).toEqual({ 'new-board': true, pricing: 'cheap', off: false });
    const anon = JSON.parse(
      (await ingest(post(beacon([view('/')]), { 'cloudfront-viewer-address': '198.51.100.1:1' }))).body!,
    ) as ViewResponse;
    expect(anon.flags?.['new-board']).toBe(true);
    expect(anon.flags?.off).toBe(false);
    // Exposures say what they were bucketed by.
    const v = lines()[1]!.view as string;
    await ingest(
      post(
        beacon([{ t: 'exposure', ts: T0, view: v, flag: 'pricing', variant: 'control' }], { sid: anon.sid }),
        {
          'cloudfront-viewer-address': '198.51.100.1:1',
        },
      ),
    );
    const exposure = lines()[2]!;
    expect(decodeLine(exposure)).toBeTruthy();
    expect(exposure).toMatchObject({
      t: 'exposure',
      flag: 'pricing',
      variant: 'control',
      unit: 'session',
      src: 'browser',
    });
  });

  it('evaluates flags for an expired token’s session, not its user, which it still attributes', async () => {
    const { ingest, mem, lines } = setup({ expiredToken: true });
    mem.flags.set(`${APP}/${STAGE}`, {
      v: 1,
      updatedAt: T0,
      flags: {
        pricing: {
          variants: ['control', 'cheap'],
          enabled: true,
          rollout: 0,
          salt: 's2',
          users: { 'ada@example.com': 'cheap', [fingerprint(['user-1'])]: 'cheap' },
        },
      },
    });
    const res = JSON.parse(
      (await ingest(post(beacon([view('/')]), { cookie: `${AUTH_COOKIES.id}=good-token` }))).body!,
    ) as ViewResponse;
    // Nobody is in the rollout, so only an override could give `cheap`.
    expect(res.flags).toEqual({ pricing: 'control' });
    expect(lines()[0]?.user).toBe(fingerprint(['user-1']));
    const v = lines()[0]!.view as string;
    await ingest(
      post(
        beacon([{ t: 'exposure', ts: T0, view: v, flag: 'pricing', variant: 'control' }], { sid: res.sid }),
        {
          cookie: `${AUTH_COOKIES.id}=good-token`,
        },
      ),
    );
    expect(lines()[1]).toMatchObject({ t: 'exposure', unit: 'session', user: fingerprint(['user-1']) });
  });

  it('answers no flags for a stage without a document, so the agent uses the tag’s defaults', async () => {
    const { ingest } = setup();
    const res = JSON.parse((await ingest(post(beacon([view('/')])))).body!) as ViewResponse;
    expect(res).not.toHaveProperty('flags');
  });

  it('records sampled sessions up to the day’s cap, and every page of a recorded session says so', async () => {
    const { ingest, clock } = setup({ replayPerDay: 2 });
    const recorded: boolean[] = [];
    for (let i = 0; i < 4; i++) {
      const res = JSON.parse(
        (
          await ingest(
            post(beacon([view('/')]), {
              [ANALYTICS_REPLAY_HEADER]: '1',
              'cloudfront-viewer-address': `198.51.100.${i}:1`,
            }),
          )
        ).body!,
      ) as ViewResponse;
      recorded.push(res.replay === true);
    }
    expect(recorded).toEqual([true, true, false, false]);
    clock.t += 60_000;
    const next = JSON.parse(
      (
        await ingest(
          post(beacon([view('/b')]), {
            [ANALYTICS_REPLAY_HEADER]: '1',
            'cloudfront-viewer-address': '198.51.100.0:1',
          }),
        )
      ).body!,
    ) as ViewResponse;
    expect(next).toMatchObject({ n: 2, replay: true });
  });

  it('records nobody without a share, and honors Global Privacy Control', async () => {
    const { ingest } = setup();
    const none = JSON.parse((await ingest(post(beacon([view('/')])))).body!) as ViewResponse;
    const gpc = JSON.parse(
      (
        await ingest(
          post(beacon([view('/')]), {
            [ANALYTICS_REPLAY_HEADER]: '1',
            'sec-gpc': '1',
            'cloudfront-viewer-address': '198.51.100.3:1',
          }),
        )
      ).body!,
    ) as ViewResponse;
    expect(none.replay).toBeUndefined();
    expect(gpc.replay).toBeUndefined();
  });

  it('stores each chunk once, and a session’s recording up to its total and rate', async () => {
    const { ingest, chunks, lines, clock } = setup();
    const res = JSON.parse(
      (await ingest(post(beacon([view('/')]), { [ANALYTICS_REPLAY_HEADER]: '1' }))).body!,
    ) as ViewResponse;
    const send = (seq: number, bytes: number) =>
      ingest({
        ...post('', {}, REPLAY_PATH),
        query: `sid=${res.sid}&seq=${seq}&start=${clock.t}`,
        body: new Uint8Array(bytes).fill(1),
      });
    // A retried chunk changes nothing, and says so as a success.
    expect((await send(1000, 10)).status).toBe(204);
    expect((await send(1000, 20)).status).toBe(204);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.bytes).toBe(10);
    expect(lines().filter((l) => l.t === 'replay')).toHaveLength(1);
    // Past REPLAY_SESSION_LIMITS.bytes the session's chunks are refused.
    const big = BEACON_LIMITS.replayChunkBytes;
    const statuses: number[] = [];
    for (let i = 0; i < REPLAY_SESSION_LIMITS.bytes / big + 1; i++) {
      clock.t += 10_000;
      statuses.push((await send(1001 + i, big)).status);
    }
    // The 30 bytes before (the retry's too: counted before it was found stored) leave room for 19.
    expect(statuses).toEqual([...Array.from({ length: 19 }, () => 204), 409, 409]);
  });

  it('keeps a recorded session to its chunk rate', async () => {
    const { ingest, clock } = setup();
    const res = JSON.parse(
      (await ingest(post(beacon([view('/')]), { [ANALYTICS_REPLAY_HEADER]: '1' }))).body!,
    ) as ViewResponse;
    const statuses: number[] = [];
    for (let i = 0; i <= REPLAY_SESSION_LIMITS.perMinute; i++)
      statuses.push(
        (
          await ingest({
            ...post('', {}, REPLAY_PATH),
            query: `sid=${res.sid}&seq=${1000 + i}&start=${clock.t}`,
            body: new Uint8Array([1]),
          })
        ).status,
      );
    expect(statuses.filter((st) => st === 429)).toHaveLength(1);
    expect(statuses.at(-1)).toBe(429);
  });

  it('stores chunks of recorded sessions only, with a line for each', async () => {
    const { ingest, chunks, lines, clock } = setup();
    const res = JSON.parse(
      (await ingest(post(beacon([view('/')]), { [ANALYTICS_REPLAY_HEADER]: '1' }))).body!,
    ) as ViewResponse;
    const gz = new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3]);
    const send = (sid: string, seq: number, body = gz, over: Record<string, string> = {}) =>
      ingest({
        ...post('', over, REPLAY_PATH),
        query: `sid=${sid}&seq=${seq}&start=${clock.t - 5_000}`,
        body,
      });
    expect((await send(res.sid, 1000)).status).toBe(204);
    expect(chunks).toEqual([
      { key: names.replayKey(APP, STAGE, '2026-11-28', res.sid, 1000), bytes: 7, gzip: true },
    ]);
    const line = lines().at(-1)!;
    expect(decodeLine(line)).toBeTruthy();
    expect(line).toMatchObject({
      t: 'replay',
      sid: res.sid,
      seq: 1000,
      bytes: 7,
      rev: REV,
      ts: clock.t - 5_000,
    });
    // Another session, a malformed chunk, an empty one, a huge one.
    expect((await send('0123456789abcdef', 1000)).status).toBe(409);
    expect((await send(res.sid, -1)).status).toBe(400);
    expect((await send(res.sid, 1001, new Uint8Array())).status).toBe(400);
    expect((await send(res.sid, 1001, new Uint8Array(BEACON_LIMITS.replayChunkBytes + 1))).status).toBe(413);
    // An unrecorded session's chunks are refused.
    const plain = JSON.parse(
      (await ingest(post(beacon([view('/')]), { 'cloudfront-viewer-address': '198.51.100.4:1' }))).body!,
    ) as ViewResponse;
    expect((await send(plain.sid, 1000, gz, { 'cloudfront-viewer-address': '198.51.100.4:1' })).status).toBe(
      409,
    );
    // Recording stops an hour in.
    clock.t += BEACON_LIMITS.replayMs + 10 * 60_000;
    expect((await send(res.sid, 1002)).status).toBe(409);
    expect(chunks).toHaveLength(1);
  });
});

describe('ingest: the session list', () => {
  const DAY_S = 86_400;
  const rowOf = (mem: ReturnType<typeof memoryStore>, sid: string, app = APP) =>
    mem.listed.get(`${app}/${STAGE}/${sid}`);

  it('keeps a row per session: its first view’s fields, and what each beacon adds, in one write each', async () => {
    const { ingest, mem, clock, lines } = setup();
    const first = JSON.parse(
      (
        await ingest(
          post(beacon([view('/products/123', { ts: T0 - 2_000, ref: 'www.google.com', fcp: 900 })])),
        )
      ).body!,
    ) as ViewResponse;
    const v = lines()[0]!.view as string;
    clock.t += 30_000;
    await ingest(
      post(
        beacon(
          [
            { t: 'track', ts: clock.t - 3_000, view: v, name: 'signup' },
            { t: 'track', ts: clock.t - 2_000, view: v, name: '$rage_click', props: { el: 'a' } },
            {
              t: 'err',
              ts: clock.t - 1_000,
              view: v,
              path: '/products/123',
              name: 'TypeError',
              message: 'x',
            },
            { t: 'leave', ts: clock.t, view: v, path: '/products/123', ms: 25_000 },
          ],
          { sid: first.sid },
        ),
      ),
    );
    clock.t += 60_000;
    // The next page of a multi-page site, signed in by now.
    await ingest(post(beacon([view('/cart', { ts: clock.t })]), { cookie: `${AUTH_COOKIES.id}=good-token` }));
    expect(mem.listCalls).toHaveLength(3);
    expect(mem.listCalls[0]!.key).toEqual({ app: APP, stage: STAGE, start: T0, sid: first.sid });
    expect(rowOf(mem, first.sid)).toEqual({
      start: T0 - 2_000,
      last: clock.t,
      entry: '/products/:id',
      ch: 'search',
      ref: 'www.google.com',
      country: 'DE',
      dev: 'desktop',
      br: 'Chrome',
      os: 'macOS',
      pages: 2,
      events: 2,
      errors: 1,
      views: new Set([sessionListView(T0 - 2_000, '/products/:id'), sessionListView(clock.t, '/cart')]),
      user: fingerprint(['user-1']),
      // As long as prod's browser lines, from its start.
      ttl: Math.floor(T0 / 1000) + 90 * DAY_S,
    });
  });

  it('keeps rows of other stages as long as their browser lines, as platform.config.ts says', async () => {
    const { ingest, mem } = setup();
    const res = JSON.parse(
      (await ingest(post(beacon([view('/')]), { [ANALYTICS_STAGE_HEADER]: 'pr-3' }))).body!,
    ) as ViewResponse;
    expect(mem.listed.get(`${APP}/pr-3/${res.sid}`)?.ttl).toBe(Math.floor(T0 / 1000) + 7 * DAY_S);
    expect(parseRetentionDays('{"prod":30,"other":3}')).toEqual({ prod: 30, other: 3 });
    expect(parseRetentionDays(undefined)).toEqual({ prod: 90, other: 7 });
    expect(parseRetentionDays('{"prod":0,"other":3}')).toEqual({ prod: 90, other: 7 });
  });

  it('keeps the time and route of a session’s first views, and says when it had more', async () => {
    const { ingest, mem, clock } = setup();
    let sid = '';
    const times: number[] = [];
    for (let i = 1; i <= SESSION_LIST_VIEWS + 1; i++) {
      clock.t += 1_000;
      times.push(clock.t);
      const res = JSON.parse(
        (await ingest(post(beacon([view(`/p${i % 3}`, { ts: clock.t })])))).body!,
      ) as ViewResponse;
      sid = res.sid;
    }
    const row = rowOf(mem, sid);
    expect(row?.views).toEqual(
      new Set(times.slice(0, SESSION_LIST_VIEWS).map((t, i) => sessionListView(t, `/p${(i + 1) % 3}`))),
    );
    expect([row?.pages, row?.more]).toEqual([SESSION_LIST_VIEWS + 1, true]);
    expect(parseSessionListView(sessionListView(T0, '/p1'))).toEqual({ ts: T0, route: routeHash('/p1') });
    expect(parseSessionListView('not a view')).toBeUndefined();
  });

  it('gives up on a slow list write so the page gets its answer, and records the day as a gap', async () => {
    const reported: unknown[] = [];
    const { ingest, mem } = setup({ onError: (e) => reported.push(e) });
    mem.failures.hang = 1;
    const started = performance.now();
    const res = await ingest(post(beacon([view('/')])));
    const waited = performance.now() - started;
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body!)).toMatchObject({ n: 1 });
    expect(waited).toBeGreaterThanOrEqual(LIST_WRITE_MS - 5);
    expect(waited).toBeLessThan(LIST_WRITE_MS + LIST_GAP_MS + 100);
    // The write was stopped, not left to retry.
    expect(mem.aborted).toEqual([true]);
    expect(mem.gaps).toEqual([
      { app: APP, stage: STAGE, day: '2026-11-28', ttl: Math.floor(T0 / 1000) + 91 * DAY_S },
    ]);
    expect(String(reported[0])).toMatch(/took over 300 ms/);
  });

  it('records a gap when a list write fails, and when the list’s start can’t be recorded', async () => {
    const reported: unknown[] = [];
    const { ingest, mem, clock } = setup({ onError: (e) => reported.push(e) });
    mem.failures.mark = 1;
    await ingest(post(beacon([view('/')])));
    expect([mem.marks.length, mem.listCalls.length]).toEqual([0, 0]);
    mem.failures.list = 1;
    clock.t += DAY_S * 1000;
    await ingest(post(beacon([view('/')]), { 'cloudfront-viewer-address': '198.51.100.8:1' }));
    expect(mem.marks).toHaveLength(1);
    expect(mem.gaps.map((g) => g.day)).toEqual(['2026-11-28', '2026-11-29']);
    expect(reported).toHaveLength(2);
    // A gap that can't be recorded either is reported, and the beacon still answers.
    mem.failures.list = 1;
    mem.store.markListGap = async () => {
      throw new Error('unavailable');
    };
    const res = await ingest(post(beacon([view('/')]), { 'cloudfront-viewer-address': '198.51.100.9:1' }));
    expect(res.status).toBe(200);
    expect(reported).toHaveLength(4);
  });

  it('fills the first view’s fields from a later one when its write failed, and the page still gets its answer', async () => {
    const reported: unknown[] = [];
    const { ingest, mem, clock } = setup({ onError: (e) => reported.push(e) });
    mem.failures.list = 1;
    const res = await ingest(post(beacon([view('/a', { ts: T0, ref: 'news.example.org' })])));
    expect(res.status).toBe(200);
    const { sid } = JSON.parse(res.body!) as ViewResponse;
    expect(reported).toHaveLength(1);
    clock.t += 10_000;
    await ingest(post(beacon([view('/b', { ts: clock.t })])));
    expect(rowOf(mem, sid)).toMatchObject({ start: clock.t, entry: '/a', ch: 'referral', pages: 1 });
    expect(rowOf(mem, sid)?.ref).toBeUndefined();
    // The first view's own fields win over a later view's, whichever lands first.
    expect(
      applyListUpdate(rowOf(mem, sid), {
        first: { start: T0, entry: '/a', ch: 'referral', ref: 'news.example.org' },
        last: T0,
        pages: 1,
        ttl: 1,
      }),
    ).toMatchObject({ start: T0, ref: 'news.example.org', pages: 2, last: clock.t });
  });

  it('finds a beacon’s session by the visitor, once, and adds nothing for one the list doesn’t have', async () => {
    const { ingest, mem, clock, lines } = setup();
    const { sid } = JSON.parse((await ingest(post(beacon([view('/')])))).body!) as ViewResponse;
    const v = lines()[0]!.view as string;
    const reads: string[] = [];
    const getSession = mem.store.getSession.bind(mem.store);
    mem.store.getSession = async (key) => {
      reads.push(key.visitor);
      return getSession(key);
    };
    const leave = (s: string) =>
      post(beacon([{ t: 'leave', ts: clock.t, view: v, path: '/', ms: 1_000 }], { sid: s }));
    await ingest(leave(sid));
    await ingest(leave(sid));
    // The view's beacon told the ingest where the row is.
    expect(reads).toEqual([]);
    expect(rowOf(mem, sid)?.last).toBe(clock.t);
    // Another visitor's id, and an id the visitor never had.
    await ingest(leave('0123456789abcdef'));
    await ingest(leave('0123456789abcdef'));
    await ingest(leave(sid));
    expect(reads.length).toBeGreaterThan(0);
    const before = reads.length;
    await ingest(leave('0123456789abcdef'));
    expect(reads).toHaveLength(before);
    expect(mem.listed.has(`${APP}/${STAGE}/0123456789abcdef`)).toBe(false);
    // A session that started before the ingest kept a list has no row to add to.
    const old = JSON.parse(
      (await ingest(post(beacon([view('/')]), { 'cloudfront-viewer-address': '198.51.100.8:1' }))).body!,
    ) as ViewResponse;
    for (const [key, { ls: _, ...row }] of mem.sessions) if (row.sid === old.sid) mem.sessions.set(key, row);
    const calls = mem.listCalls.length;
    clock.t += 60_000;
    await ingest(post(beacon([view('/next')]), { 'cloudfront-viewer-address': '198.51.100.8:1' }));
    expect(mem.listCalls).toHaveLength(calls);
  });

  it('says once when the list started, a margin after its first row, and tries again after a failure', async () => {
    const reported: unknown[] = [];
    const { ingest, mem, clock } = setup({ onError: (e) => reported.push(e) });
    mem.failures.mark = 1;
    await ingest(post(beacon([view('/')])));
    expect([mem.marks, mem.listCalls.length, reported.length]).toEqual([[], 0, 1]);
    clock.t += 1_000;
    await ingest(post(beacon([view('/')])));
    await ingest(post(beacon([view('/')]), { 'cloudfront-viewer-address': '198.51.100.8:1' }));
    expect(mem.marks).toEqual([T0 + 1_000 + LISTED_SINCE_MARGIN_MS]);
    expect(mem.listCalls).toHaveLength(2);
  });

  it('marks a recorded session as having a replay from its chunks, a write a minute at most', async () => {
    const { ingest, mem, clock } = setup();
    const res = JSON.parse(
      (await ingest(post(beacon([view('/')]), { [ANALYTICS_REPLAY_HEADER]: '1' }))).body!,
    ) as ViewResponse;
    const send = (seq: number) =>
      ingest({
        ...post('', {}, REPLAY_PATH),
        query: `sid=${res.sid}&seq=${seq}&start=${clock.t - 1_000}`,
        body: new Uint8Array([1, 2, 3]),
      });
    const calls = mem.listCalls.length;
    clock.t += 10_000;
    await send(1000);
    clock.t += 10_000;
    await send(1001);
    expect(mem.listCalls.slice(calls).map((c) => c.update)).toEqual([
      { last: T0 + 9_000, replay: true, ttl: Math.floor(T0 / 1000) + 90 * DAY_S },
    ]);
    clock.t += 60_000;
    await send(1002);
    expect(mem.listCalls.length - calls).toBe(2);
    expect(rowOf(mem, res.sid)).toMatchObject({ replay: true, last: clock.t - 1_000 });
  });
});

describe('ingest: lines', () => {
  it('writes every kind as core’s schemas have it, without query strings, in time order', async () => {
    const { ingest, lines } = setup();
    const { sid } = JSON.parse((await ingest(post(beacon([view('/')])))).body!) as ViewResponse;
    const v = lines()[0]!.view as string;
    await ingest(
      post(
        beacon(
          [
            {
              t: 'call',
              ts: T0 - 1,
              view: v,
              method: 'post',
              path: '/api/todos/42?x=1',
              status: 0,
              ms: 30_000,
              reason: 'timeout',
              trace: 'f'.repeat(32),
            },
            {
              t: 'leave',
              ts: T0 - 2,
              view: v,
              path: '/?q=1',
              ms: 4_200.6,
              scroll: 80,
              lcp: 2_600,
              inp: 240,
              cls: 0.123456,
              lcpEl: 'img.hero',
              rage: 2,
            },
            {
              t: 'err',
              ts: T0 - 3,
              view: v,
              path: '/settings/7#x',
              name: 'TypeError',
              message: "Cannot read properties of undefined (reading 'x')",
              via: 'error',
            },
            {
              t: 'call',
              ts: T0 - 4,
              view: v,
              method: 'GET',
              path: '/api',
              status: 503,
              ms: 12,
              reason: 'bogus',
            },
          ],
          { sid },
        ),
      ),
    );
    const out = lines().slice(1);
    expect(out.map((l) => l.t)).toEqual(['err', 'leave', 'call']);
    for (const l of out) expect(decodeLine(l)).toBeTruthy();
    expect(out[0]).toMatchObject({
      source: 'browser',
      path: '/settings/7',
      route: '/settings/:id',
      sid,
      view: v,
    });
    expect(out[1]).toMatchObject({ path: '/', route: '/', ms: 4201, lcp: 2600, cls: 0.1235, rage: 2 });
    expect(out[2]).toMatchObject({ method: 'POST', route: '/api/todos/:id', status: 0, reason: 'timeout' });
  });

  it('moves a beacon from a wrong clock to now, keeping its events’ spacing', async () => {
    const { ingest, lines } = setup();
    const skew = 3 * 3_600_000;
    await ingest(post(beacon([view('/', { ts: T0 + skew })])));
    const { sid } = JSON.parse(
      (await ingest(post(beacon([view('/b', { ts: T0 - skew })])))).body!,
    ) as ViewResponse;
    await ingest(
      post(
        beacon(
          [
            { t: 'track', ts: T0 - skew - 1_000, name: 'a' },
            { t: 'track', ts: T0 - skew, name: 'b' },
          ],
          { sid },
        ),
      ),
    );
    expect(lines().map((l) => l.ts)).toEqual([T0, T0, T0 - 1_000, T0]);
  });

  it('caps errors per view and drops undeclared-looking events and oversized props', async () => {
    const { ingest, lines } = setup();
    const v = '1234567890abcdef';
    const errs = Array.from({ length: 25 }, (_, i) => ({
      t: 'err',
      ts: T0,
      view: v,
      path: '/',
      name: 'Error',
      message: `e${i}`,
    }));
    await ingest(post(beacon(errs)));
    expect(lines().filter((l) => l.t === 'err')).toHaveLength(BEACON_LIMITS.errorsPerView);
    await ingest(
      post(
        beacon([
          { t: 'track', ts: T0, name: '9bad' },
          // Only the platform's own `$` events.
          { t: 'track', ts: T0, name: '$pageview' },
          { t: 'track', ts: T0, name: 'ok', props: { nested: { a: 1 } } },
          {
            t: 'track',
            ts: T0,
            name: 'ok',
            props: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${i}`, i])),
          },
          { t: 'track', ts: T0, name: 'ok', props: { big: 'x'.repeat(2_000) } },
          { t: 'track', ts: T0, name: 'ok', props: { fine: 'yes', n: 1, b: false } },
        ]),
      ),
    );
    expect(
      lines()
        .filter((l) => l.t === 'track')
        .map((l) => l.props),
    ).toEqual([{ fine: 'yes', n: 1, b: false }]);
  });
});

describe('ingest: what one beacon may cost', () => {
  const frames = (n: number, file: (i: number) => string) =>
    [
      'Error: x',
      ...Array.from({ length: n }, (_, i) => `    at f (https://shop.example.com/${file(i)}:1:1)`),
    ].join('\n');
  const err = (stack: string) => ({
    t: 'err',
    ts: T0,
    path: '/',
    name: 'Error',
    message: 'x',
    stack,
    via: 'error',
  });

  it('caps errors per beacon, with or without a view', async () => {
    const { ingest, lines } = setup();
    await ingest(post(beacon(Array.from({ length: 30 }, () => err('Error: x')))));
    expect(lines().filter((l) => l.t === 'err')).toHaveLength(BEACON_LIMITS.errorsPerView);
  });

  it('reads a few maps per beacon, for the first frames of each error', async () => {
    const { ingest, lines, mapReads } = setup();
    // 12 errors × 50 frames, every frame its own script: a beacon under its size limit.
    const many = Array.from({ length: 12 }, (_, e) => err(frames(50, (i) => `assets/e${e}-f${i}.js`)));
    expect((await ingest(post(beacon(many)))).status).toBe(204);
    expect(mapReads).toHaveLength(MAP_READS_PER_BEACON);
    expect(new Set(mapReads.map((k) => k.replace(/.*\/e(\d+)-f(\d+).*/, '$2'))).size).toBeLessThanOrEqual(
      MAPPED_FRAMES,
    );
    // Unmapped frames are kept as they were.
    expect(String(lines()[0]?.stack).split('\n')).toHaveLength(51);
    // A map read since is still the next beacon's to make.
    await ingest(post(beacon([err(frames(1, () => 'assets/e0-f40.js'))])));
    expect(mapReads).toHaveLength(MAP_READS_PER_BEACON + 1);
  });

  it('leaves a frame unmapped when its map takes too long, and tries again next time', async () => {
    const key = names.sourceMapKey(APP, STAGE, REV, 'assets/slow-Ab12Cd34.js.map');
    const { ingest, lines, mapReads } = setup({ hangingMap: key });
    const slow = () => ingest(post(beacon([err(frames(1, () => 'assets/slow-Ab12Cd34.js'))])));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      for (const reads of [1, 2]) {
        const answered = slow();
        await vi.waitFor(() => expect(mapReads).toHaveLength(reads));
        await vi.advanceTimersByTimeAsync(2_000);
        expect((await answered).status).toBe(204);
      }
    } finally {
      vi.useRealTimers();
    }
    expect(String(lines()[0]?.stack)).toContain('/assets/slow-Ab12Cd34.js:1:1');
    expect(mapReads).toEqual([key, key]);
  });
});

describe('ingest: browser errors', () => {
  const source = [
    'export function boot(items: unknown[] | undefined) {',
    '  return render(items);',
    '}',
    'function render(items: unknown[] | undefined) {',
    '  if (!items) throw new TypeError("no items");',
    '  return items.length;',
    '}',
  ].join('\n');
  const built = transformSync(source, {
    loader: 'ts',
    minify: true,
    sourcemap: 'external',
    sourcefile: '../../src/board.ts',
    format: 'esm',
  });
  const at = (needle: string, offset = 0) => {
    const i = built.code.indexOf(needle) + offset;
    const before = built.code.slice(0, i);
    return { line: before.split('\n').length, col: i - before.lastIndexOf('\n') };
  };

  it('maps stacks with the deployment’s maps, and groups them across builds', async () => {
    const file = 'assets/index-Ab12Cd34.js';
    const key = names.sourceMapKey(APP, STAGE, REV, `${file}.map`);
    const { ingest, lines, mapReads } = setup({ maps: { [key]: built.map } });
    const thrown = at('throw');
    // V8 points a call's frame at what it calls.
    const call = at('return ', 'return '.length);
    const stack = [
      'TypeError: no items',
      `    at a (https://shop.example.com/${file}:${thrown.line}:${thrown.col})`,
      `    at b (https://shop.example.com/${file}:${call.line}:${call.col})`,
      '    at https://cdn.example.net/vendor.js:1:99',
    ].join('\n');
    const err = (s: string) => ({
      t: 'err',
      ts: T0,
      path: '/',
      name: 'TypeError',
      message: 'no items',
      stack: s,
      via: 'error',
    });
    await ingest(post(beacon([err(stack)])));
    await ingest(post(beacon([err(stack)])));
    const [line, again] = lines();
    expect(decodeLine(line)).toBeTruthy();
    expect(String(line?.stack).split('\n')).toEqual([
      'TypeError: no items',
      expect.stringMatching(/^ {4}at render \(src\/board\.ts:5:\d+\)$/),
      expect.stringMatching(/^ {4}at <anonymous> \(src\/board\.ts:2:\d+\)$/),
      '    at <anonymous> (https://cdn.example.net/vendor.js:1:99)',
    ]);
    expect(again?.fingerprint).toBe(line?.fingerprint);
    // One read per warm ingest; another host's script is never looked up.
    expect(mapReads).toEqual([key]);
  });

  it('groups unmapped errors by their frames without content hashes or positions', async () => {
    const { ingest, lines, mapReads } = setup();
    const stackOf = (hash: string, line: number) =>
      `fail@https://shop.example.com/assets/index-${hash}.js:${line}:17\n@https://shop.example.com/assets/index-${hash}.js:1:5`;
    const err = (stack: string) => ({
      t: 'err',
      ts: T0,
      path: '/',
      name: 'Error',
      message: 'id 42 failed',
      stack,
      via: 'rejection',
    });
    await ingest(post(beacon([err(stackOf('Ab12Cd34', 3))])));
    await ingest(
      post(beacon([err(stackOf('Zz98Yy76', 9)), { ...err(stackOf('Zz98Yy76', 9)), message: 'id 7 failed' }])),
    );
    const fps = lines().map((l) => l.fingerprint);
    expect(new Set(fps).size).toBe(1);
    // Firefox's frames are written like V8's, positions kept.
    expect(String(lines()[0]?.stack)).toContain('    at fail (/assets/index-Ab12Cd34.js:3:17)');
    // A missing map is remembered.
    expect(new Set(mapReads).size).toBe(mapReads.length);
  });
});

describe('ingest: parsing', () => {
  it('tells devices, browsers and systems apart', () => {
    expect(parseUserAgent(CHROME)).toEqual({ dev: 'desktop', br: 'Chrome', os: 'macOS' });
    expect(
      parseUserAgent(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      ),
    ).toEqual({ dev: 'mobile', br: 'Safari', os: 'iOS' });
    expect(
      parseUserAgent(
        'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1',
      ),
    ).toEqual({ dev: 'tablet', br: 'Chrome', os: 'iOS' });
    expect(
      parseUserAgent(
        'Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      ),
    ).toEqual({ dev: 'tablet', br: 'Chrome', os: 'Android' });
    expect(
      parseUserAgent(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
      ),
    ).toEqual({ dev: 'mobile', br: 'Samsung Internet', os: 'Android' });
    expect(
      parseUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      ),
    ).toEqual({ dev: 'desktop', br: 'Edge', os: 'Windows' });
    expect(parseUserAgent('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0')).toEqual({
      dev: 'desktop',
      br: 'Firefox',
      os: 'Linux',
    });
  });

  it('knows bots, and not phones named like one', () => {
    for (const ua of [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36',
      'curl/8.5.0',
      'python-requests/2.32',
      '',
    ])
      expect(isBot(ua), ua).toBe(true);
    expect(isBot(CHROME)).toBe(false);
    expect(
      isBot(
        'Mozilla/5.0 (Linux; Android 10; Cubot P40) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
      ),
    ).toBe(false);
  });

  it('reads the client’s network from the edge’s address', () => {
    expect(clientNetwork('203.0.113.7:443')).toBe('203.0.113.7');
    expect(clientNetwork('::ffff:203.0.113.7:443')).toBe('203.0.113.7');
    expect(clientNetwork('2001:db8:1:2:3:4:5:6:443')).toBe(clientNetwork('2001:db8:1:2::9:80'));
    expect(clientNetwork('2001:db8:1:3::9:80')).not.toBe(clientNetwork('2001:db8:1:2::9:80'));
    for (const bad of [undefined, '', 'nope', '203.0.113.7', '999.1.1.1:1', '2001:db8:::1:1', 'g::1:1'])
      expect(clientNetwork(bad), bad).toBeUndefined();
  });

  it('reads Chrome, Firefox and Safari stacks', () => {
    const frames = parseStack(
      [
        'TypeError: x',
        '    at async load (https://a.example/assets/app.js:10:5)',
        '    at https://a.example/assets/app.js:2:3',
        '    at Array.map (<anonymous>)',
        'render@https://a.example/assets/app.js:4:8',
        '@https://b.example/lib.js:1:1',
        'global code@https://a.example/:3:1',
      ].join('\n'),
      'a.example',
    );
    expect(frames).toEqual([
      { fn: 'load', file: '/assets/app.js', line: 10, col: 5, own: true },
      { file: '/assets/app.js', line: 2, col: 3, own: true },
      { fn: 'render', file: '/assets/app.js', line: 4, col: 8, own: true },
      { file: 'https://b.example/lib.js', line: 1, col: 1, own: false },
      { fn: 'global code', file: '/', line: 3, col: 1, own: true },
    ]);
  });
});

describe('ingest: adapters', () => {
  it('turns function URL events into requests, cookies and base64 bodies included', async () => {
    const seen: IngestRequest[] = [];
    const handler = functionUrlHandler(async (req) => {
      seen.push(req);
      return { status: 200, headers: { 'content-type': 'application/json' }, body: '{}' };
    });
    const res = await handler({
      rawPath: REPLAY_PATH,
      rawQueryString: 'sid=0123456789abcdef&seq=1',
      headers: { 'User-Agent': 'x', 'x-platform-app': 'shop' },
      cookies: ['__plat_id=jwt', 'a=b'],
      body: Buffer.from([0x1f, 0x8b, 1]).toString('base64'),
      isBase64Encoded: true,
      requestContext: { http: { method: 'POST' } },
    });
    expect(res).toEqual({ statusCode: 200, headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(seen[0]).toMatchObject({
      method: 'POST',
      path: REPLAY_PATH,
      query: 'sid=0123456789abcdef&seq=1',
      headers: { 'user-agent': 'x', 'x-platform-app': 'shop', cookie: '__plat_id=jwt; a=b' },
    });
    expect(seen[0]?.body).toEqual(new Uint8Array([0x1f, 0x8b, 1]));
    await handler({ rawPath: BEACON_PATH, body: '{"v":1}', requestContext: { http: { method: 'POST' } } });
    expect(new TextDecoder().decode(seen[1]?.body)).toBe('{"v":1}');
  });

  it('reads the flags document the control plane writes, and nothing else', () => {
    const doc = {
      v: 1,
      updatedAt: 5,
      flags: { a: { enabled: true, rollout: 50, salt: 's' }, broken: { enabled: 'yes' } },
    };
    expect(parseFlagsDocument(JSON.stringify(doc))).toEqual({
      v: 1,
      updatedAt: 5,
      flags: { a: { enabled: true, rollout: 50, salt: 's' } },
    });
    for (const raw of [undefined, '', '{', '{"v":2,"flags":{}}', 'null'])
      expect(parseFlagsDocument(raw)).toBeUndefined();
  });

  it('adds a beacon to its session’s list row in one update, and puts a newer `last` back', async () => {
    const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
    let stored: number | undefined;
    const client = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        sent.push({ name: cmd.constructor.name, input: cmd.input });
        if (cmd.input.ConditionExpression || stored === undefined) return {};
        return { Attributes: { last: { N: String(stored) } } };
      },
    };
    const store = dynamoIngestStore(client, 'platform-telemetry');
    const sid = '0123456789abcdef';
    const key = { app: APP, stage: STAGE, start: T0, sid };
    const Key = { pk: { S: 'ss#shop#prod#2026-11-28' }, sk: { S: `${T0}#${sid}` } };
    await store.listSession(key, {
      first: { start: T0 - 5, entry: '/', ch: 'direct', country: 'DE' },
      last: T0,
      pages: 1,
      views: ['mib1x8w0.0a1b2c3d'],
      user: 'abcd1234',
      ttl: 99,
    });
    expect(sent).toEqual([
      {
        name: 'UpdateItemCommand',
        input: {
          TableName: 'platform-telemetry',
          Key,
          UpdateExpression:
            'SET #last = :last, #ttl = :ttl, #start = :start, #entry = :entry, #ch = :ch, #country = :country, #user = :user ADD #pages :pages, #views :views',
          ExpressionAttributeNames: {
            '#last': 'last',
            '#ttl': 'ttl',
            '#start': 'start',
            '#entry': 'entry',
            '#ch': 'ch',
            '#country': 'country',
            '#pages': 'pages',
            '#views': 'views',
            '#user': 'user',
          },
          ExpressionAttributeValues: {
            ':last': { N: String(T0) },
            ':ttl': { N: '99' },
            ':start': { N: String(T0 - 5) },
            ':entry': { S: '/' },
            ':ch': { S: 'direct' },
            ':country': { S: 'DE' },
            ':pages': { N: '1' },
            ':views': { SS: ['mib1x8w0.0a1b2c3d'] },
            ':user': { S: 'abcd1234' },
          },
          ReturnValues: 'UPDATED_OLD',
        },
      },
    ]);
    // A later view's fields fill in only what's missing; a newer beacon landed first.
    stored = T0 + 50;
    sent.length = 0;
    await store.listSession(key, {
      fill: { start: T0 + 1, entry: '/', ch: 'direct' },
      last: T0 + 10,
      events: 2,
      errors: 1,
      more: true,
      replay: true,
      ttl: 99,
    });
    expect(sent[0]?.input.UpdateExpression).toBe(
      'SET #last = :last, #ttl = :ttl, #start = if_not_exists(#start, :start), #entry = if_not_exists(#entry, :entry), #ch = if_not_exists(#ch, :ch), #more = :more, #replay = :replay ADD #events :events, #errors :errors',
    );
    expect(sent[1]).toEqual({
      name: 'UpdateItemCommand',
      input: {
        TableName: 'platform-telemetry',
        Key,
        UpdateExpression: 'SET #last = :last',
        ConditionExpression: '#last < :last',
        ExpressionAttributeNames: { '#last': 'last' },
        ExpressionAttributeValues: { ':last': { N: String(T0 + 50) } },
      },
    });
    // An older `last` was there: nothing to put back.
    stored = T0;
    sent.length = 0;
    await store.listSession(key, { last: T0 + 20, ttl: 99 });
    expect(sent).toHaveLength(1);
  });

  it('records when the session list started: a read, and a write only when none is there', async () => {
    const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
    let item: Record<string, unknown> | undefined;
    const client = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        sent.push({ name: cmd.constructor.name, input: cmd.input });
        if (cmd.constructor.name === 'PutItemCommand')
          throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
        return { Item: item };
      },
    };
    const store = dynamoIngestStore(client, 'platform-telemetry');
    const Key = { pk: { S: 'ix#sessions' }, sk: { S: 'since' } };
    // Another ingest wins the race: its time stands.
    await store.markListed(T0);
    expect(sent).toEqual([
      { name: 'GetItemCommand', input: { TableName: 'platform-telemetry', Key } },
      {
        name: 'PutItemCommand',
        input: {
          TableName: 'platform-telemetry',
          Item: { ...Key, since: { N: String(T0) } },
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      },
    ]);
    item = { ...Key, since: { N: '1' } };
    sent.length = 0;
    await store.markListed(T0);
    expect(sent.map((c) => c.name)).toEqual(['GetItemCommand']);
  });

  it('writes one stream per instance and day, made on first use, and skips a group that doesn’t exist', async () => {
    const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
    const groups = new Set(['/platform/apps/shop/prod/browser']);
    const client = {
      send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        sent.push({ name: cmd.constructor.name, input: cmd.input });
        if (!groups.has(String(cmd.input.logGroupName)))
          throw Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' });
        return {};
      },
    };
    let t = T0;
    const sink = cloudWatchLogSink(client, { instance: 'i1', now: () => t });
    const line = {
      _p: 1,
      t: 'track',
      ts: T0,
      app: APP,
      stage: STAGE,
      rev: REV,
      name: 'a',
      src: 'browser',
    } as const;
    await sink.write('/platform/apps/shop/prod/browser', [line]);
    await sink.write('/platform/apps/shop/prod/browser', [line]);
    t += 86_400_000;
    await sink.write('/platform/apps/shop/prod/browser', [line]);
    expect(sent.map((c) => [c.name, c.input.logStreamName])).toEqual([
      ['CreateLogStreamCommand', '2026-11-28/i1'],
      ['PutLogEventsCommand', '2026-11-28/i1'],
      ['PutLogEventsCommand', '2026-11-28/i1'],
      ['CreateLogStreamCommand', '2026-11-29/i1'],
      ['PutLogEventsCommand', '2026-11-29/i1'],
    ]);
    expect(sent[1]?.input.logEvents).toEqual([{ timestamp: T0, message: JSON.stringify(line) }]);
    sent.length = 0;
    await sink.write('/platform/apps/shop/gone/browser', [line]);
    await sink.write('/platform/apps/shop/gone/browser', [line]);
    // Remembered for a minute.
    expect(sent).toHaveLength(1);
  });
});
