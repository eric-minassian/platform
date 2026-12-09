/**
 * The browser analytics agent (`analytics` in `plat.config.ts`): what the
 * deploy's `<script async src="/__platform/page.<hash>.js">` runs. Plain
 * TypeScript over an injected `AgentEnv`, small enough to load on every page,
 * and it never throws into the page: every hook is wrapped.
 *
 *   load        view (TTFB, FCP)       → fetch keepalive, answered { sid, n, flags, replay }
 *   route       leave + the next view  → fetch keepalive (a path change; never only query or hash)
 *   every 5 s   queued track, err, call, exposure, engaged leave → sendBeacon
 *   hidden      leave, and everything queued → sendBeacon
 *
 * Events wait for the first view's answer (so they carry its `sid`), up to
 * three flushes. Nothing is stored on the device: `sid` and flags live in
 * memory, for this document only.
 */
import {
  ANALYTICS_EVENT_PATTERN,
  BEACON_LIMITS,
  BEACON_PATH,
  BOUNCE_ENGAGED_MS,
  type BeaconError,
  type BeaconEvent,
  type BeaconLeave,
  type BeaconView,
  REPLAY_SEQ_PER_PAGE,
  SESSION_HEADER,
  type Utm,
  type ViewResponse,
} from '@ericminassian/platform-core/analytics';
import { instrumentCalls } from './calls.ts';
import { type ClickLike, watchClicks } from './clicks.ts';
import type { AgentEnv, VitalReport } from './env.ts';
import { bytes, cleanProps, cut, describeError } from './events.ts';
import type {
  AgentCall,
  AgentHandle,
  FlagAnswer,
  PlatformGlobal,
  RecorderOptions,
  RecorderStart,
} from './protocol.ts';

/** What the agent reads from its own tag. */
export interface AgentTag {
  /** `data-rev`: the deployment the page came from. */
  rev: string;
  /** `data-flags`: declared flags' defaults, for when the ingest can't be reached. */
  flags: Readonly<Record<string, boolean | string>>;
  /** The replay recorder's path, baked in by the generator. */
  recorder?: string | undefined;
  /** `data-mask="text"`: replays record no text (an `e2ee` stage). */
  maskText?: boolean | undefined;
}

export const FLUSH_MS = 5_000;
/** Calls this long after a view's load (a page's `load` event, or an SPA route change) still join its trace. */
export const LOAD_SETTLE_MS = 1_000;
/** The first view waits this long at most for the page's first contentful paint. */
export const FCP_WAIT_MS = 10_000;
/** Queued events are held for the first view's answer at most this many flushes. */
const HOLD_FLUSHES = 3;
const MAX_QUEUE = BEACON_LIMITS.events * 4;
const SCROLL_EVERY_MS = 100;
const RECENT_VIEWS = 10;
const VITALS = ['lcp', 'inp', 'cls'] as const;
type VitalName = (typeof VITALS)[number];

interface View {
  readonly id: string;
  readonly trace: string;
  readonly path: string;
  /** A page load (or a return from the back-forward cache): the page-load vitals are its own. */
  readonly hard: boolean;
  /** Calls before then join the view's trace (Infinity until the page's `load`). */
  loadsUntil: number;
  /** Ms visible before `since`, and since when it's been visible (undefined while hidden). */
  visible: number;
  since: number | undefined;
  /** Visible ms already sent in leaves. */
  sent: number;
  scroll: number;
  rage: number;
  dead: number;
  errors: number;
  leaves: number;
  engaged: boolean;
  ended: boolean;
  exposed: Set<string>;
  vitals: Partial<Record<VitalName, readonly [number, string | undefined]>>;
  sentVitals: Set<VitalName>;
  /** web-vitals' navigation id of the soft navigation this view is, once a vital names it. */
  nav: number | undefined;
  engagedTimer: unknown;
}

const pathOf = (url: string | undefined): string | undefined =>
  url === undefined
    ? undefined
    : url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').replace(/[?#].*$/, '') || '/';

/** The `utm_*` tags of a query string. */
export function utmOf(search: string): Utm | undefined {
  const utm: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(search))
    if (/^utm_(source|medium|campaign|term|content)$/.test(k) && v) utm[k.slice(4)] = cut(v, 200);
  return Object.keys(utm).length ? utm : undefined;
}

/**
 * `events` as beacon bodies: each under `BEACON_LIMITS` (bytes and events),
 * in order. An event too big for a beacon of its own is dropped.
 */
export function packBeacons(
  head: { v: 1; rev: string; sid?: string; wd?: true },
  events: readonly BeaconEvent[],
): string[] {
  const open = JSON.stringify(head).slice(0, -1);
  const base = bytes(open) + 8;
  const out: string[] = [];
  let chunk: string[] = [];
  let size = base;
  const close = () => {
    if (chunk.length) out.push(`${open},"e":[${chunk.join(',')}]}`);
    chunk = [];
    size = base;
  };
  for (const event of events) {
    const json = JSON.stringify(event);
    const n = bytes(json) + 1;
    if (base + n > BEACON_LIMITS.bytes) continue;
    if (size + n > BEACON_LIMITS.bytes || chunk.length === BEACON_LIMITS.events) close();
    chunk.push(json);
    size += n;
  }
  close();
  return out;
}

const noop = () => {};

const isQueue = (g: PlatformGlobal | undefined): g is AgentCall[] => Array.isArray(g);

const attempt = (fn: () => void): void => {
  try {
    fn();
  } catch {}
};

/** Wraps a hook so nothing of the agent's ever throws into the page. */
const safe =
  <A extends unknown[]>(fn: (...args: A) => void) =>
  (...args: A): void => {
    try {
      fn(...args);
    } catch {}
  };

export function startAgent(env: AgentEnv, tag: AgentTag): void {
  const { win, doc } = env;
  const queued = win.__platform;
  // One agent per page (a page built with the tag twice, or a second copy loaded by hand).
  if (queued && !isQueue(queued)) return;
  if (doc.prerendering) {
    // A prerendered page may never be seen: start when it's shown.
    doc.addEventListener(
      'prerenderingchange',
      safe(() => startAgent(env, tag)),
      { once: true },
    );
    return;
  }
  const send = win.fetch ? win.fetch.bind(win) : undefined;
  const nav = win.navigator;
  const wd = nav.webdriver === true;

  let sid: string | undefined;
  /** The ingest's flags for this session or user, from the latest view's answer. */
  let flags: Record<string, boolean | string> | undefined;
  /** The first view was answered, or couldn't be. */
  let answered = false;
  /** The stage no longer takes beacons (analytics turned off since the page loaded). */
  let off = false;
  let unloading = false;
  const queue: BeaconEvent[] = [];
  let flushTimer: unknown;
  let held = 0;
  const waitingFlags: Array<readonly [string, FlagAnswer, View]> = [];
  let recorder: RecorderStart | undefined;
  let recordFrom: number | undefined;
  let stopRecording: (() => void) | undefined;
  let recorderLoaded = false;
  const recorderOptions: RecorderOptions = tag.maskText ? { maskText: true } : {};
  const views: View[] = [];
  let lastScroll = 0;

  const visibleMs = (v: View) => v.visible + (v.since === undefined ? 0 : env.now() - v.since);

  function newView(path: string, hard: boolean): View {
    const v: View = {
      id: env.hex(8),
      trace: env.hex(16),
      path: cut(path),
      hard,
      loadsUntil:
        hard && doc.readyState !== 'complete' ? Number.POSITIVE_INFINITY : env.now() + LOAD_SETTLE_MS,
      visible: 0,
      since: undefined,
      sent: 0,
      scroll: 0,
      rage: 0,
      dead: 0,
      errors: 0,
      leaves: 0,
      engaged: false,
      ended: false,
      exposed: new Set(),
      vitals: {},
      sentVitals: new Set(),
      nav: undefined,
      engagedTimer: undefined,
    };
    views.push(v);
    if (views.length > RECENT_VIEWS) views.shift();
    cur = v;
    if (hard) hardView = v;
    resume(v);
    measureScroll(true);
    return v;
  }

  function resume(v: View): void {
    if (v.ended || v.since !== undefined || doc.visibilityState !== 'visible') return;
    v.since = env.now();
    if (!v.engaged) {
      env.clearTimeout(v.engagedTimer);
      v.engagedTimer = env.setTimeout(
        safe(() => {
          if (v === cur && !v.ended && !v.engaged) leave(v, false);
        }),
        Math.max(0, BOUNCE_ENGAGED_MS - visibleMs(v)),
      );
    }
  }

  function pause(v: View): void {
    if (v.since !== undefined) v.visible += env.now() - v.since;
    v.since = undefined;
    env.clearTimeout(v.engagedTimer);
  }

  function measureScroll(force = false): void {
    const t = env.now();
    if (!force && t - lastScroll < SCROLL_EVERY_MS) return;
    lastScroll = t;
    const height = doc.documentElement.scrollHeight;
    const pct = height > 0 ? Math.min(100, Math.round(((win.scrollY + win.innerHeight) / height) * 100)) : 0;
    if (pct > cur.scroll) cur.scroll = pct;
  }

  /**
   * A leave for `v` (see `BeaconLeave`): `ending` when the view ends or the
   * page is hidden (then with vitals not yet sent), else the `engaged` one.
   */
  function leave(v: View, ending: boolean): void {
    const ms = Math.max(0, Math.round(visibleMs(v) - v.sent));
    const e: BeaconLeave = { t: 'leave', ts: env.now(), view: v.id, path: v.path, ms };
    if (v.scroll) e.scroll = v.scroll;
    if (v.rage) e.rage = v.rage;
    if (v.dead) e.dead = v.dead;
    let vitals = false;
    if (ending)
      for (const name of VITALS) {
        const got = v.vitals[name];
        if (!got || v.sentVitals.has(name)) continue;
        v.sentVitals.add(name);
        e[name] = got[0];
        if (got[1]) e[`${name}El` as const] = cut(got[1]);
        vitals = true;
      }
    if (!v.engaged && (!ending || v.sent + ms >= BOUNCE_ENGAGED_MS)) {
      v.engaged = true;
      e.engaged = true;
    }
    // Nothing new since the last one (pagehide right after hidden).
    if (v.leaves && !ms && !v.rage && !v.dead && !vitals && !e.engaged) return;
    v.sent += ms;
    v.rage = 0;
    v.dead = 0;
    v.leaves++;
    enqueue(e);
  }

  function endView(v: View): void {
    if (v.ended) return;
    measureScroll(true);
    pause(v);
    leave(v, true);
    v.ended = true;
  }

  function viewEvent(v: View, extra: Partial<BeaconView>): BeaconView {
    const utm = utmOf(win.location.search);
    let ref: string | undefined;
    if (v.hard && doc.referrer) {
      try {
        const host = new URL(doc.referrer).host;
        if (host && host !== new URL(win.location.href).host) ref = cut(host, 255);
      } catch {}
    }
    return {
      t: 'view',
      ts: env.now(),
      view: v.id,
      trace: v.trace,
      path: v.path,
      ...(ref ? { ref } : {}),
      ...(utm ? { utm } : {}),
      ...(win.screen?.width ? { sw: Math.round(win.screen.width) } : {}),
      ...extra,
    };
  }

  const head = () => ({
    v: 1 as const,
    rev: tag.rev,
    ...(sid ? { sid } : {}),
    ...(wd ? { wd: true as const } : {}),
  });

  /** A view's beacon: fetch with keepalive, so the answer can be read (and survives a navigation). */
  function sendView(v: View, extra: Partial<BeaconView>): void {
    if (off) return;
    stopFlushTimer();
    const [first, ...rest] = packBeacons(head(), [viewEvent(v, extra), ...queue.splice(0)]);
    for (const body of rest) beacon(body);
    if (!first || !send) return failed();
    send(BEACON_PATH, { method: 'POST', keepalive: true, body: first })
      .then((res) => {
        if (res.status === 404 || res.status === 403) return stop();
        if (res.status !== 200) return failed();
        return res.json().then(safe(answer), failed);
      })
      .catch(failed);
  }

  function answer(body: unknown): void {
    const r = body as Partial<ViewResponse> | null;
    if (typeof r?.sid !== 'string') return failed();
    const changed = sid !== undefined && sid !== r.sid;
    sid = r.sid;
    answered = true;
    if (r.flags && typeof r.flags === 'object') flags = r.flags;
    answerFlags();
    if (changed && stopRecording) {
      stopRecording();
      stopRecording = undefined;
    }
    if (r.replay === true) record(typeof r.n === 'number' ? r.n : 0);
    if (queue.length) flushSoon();
  }

  function failed(): void {
    answered = true;
    answerFlags();
    if (queue.length) flushSoon();
  }

  function stop(): void {
    off = true;
    queue.length = 0;
    stopFlushTimer();
    answered = true;
    answerFlags();
  }

  // ----------------------------------------------------------------- queue

  function enqueue(e: BeaconEvent): void {
    if (off || queue.length >= MAX_QUEUE) return;
    queue.push(e);
    if (flushTimer === undefined) flushTimer = env.setTimeout(safe(tick), FLUSH_MS);
  }

  function tick(): void {
    flushTimer = undefined;
    if (!answered && ++held < HOLD_FLUSHES) {
      flushTimer = env.setTimeout(safe(tick), FLUSH_MS);
      return;
    }
    flush();
  }

  /** Events held for the first answer go as soon as it comes. */
  function flushSoon(): void {
    stopFlushTimer();
    flushTimer = env.setTimeout(safe(tick), 0);
  }

  function stopFlushTimer(): void {
    if (flushTimer !== undefined) env.clearTimeout(flushTimer);
    flushTimer = undefined;
  }

  function flush(): void {
    stopFlushTimer();
    if (!queue.length || off) return;
    for (const body of packBeacons(head(), queue.splice(0))) beacon(body);
  }

  function beacon(body: string): void {
    let sent = false;
    try {
      sent = nav.sendBeacon?.(BEACON_PATH, body) === true;
    } catch {}
    // A full beacon quota (or no sendBeacon): try a keepalive fetch; past that the events are dropped.
    if (!sent && send) send(BEACON_PATH, { method: 'POST', keepalive: true, body }).catch(noop);
  }

  // ----------------------------------------------------------------- what the page reports

  function track(name: unknown, props: unknown, ts: number, system = false): void {
    if (typeof name !== 'string' || !(system || ANALYTICS_EVENT_PATTERN.test(name))) return;
    const clean = cleanProps(props);
    enqueue({ t: 'track', ts, view: cur.id, name, ...(clean ? { props: clean } : {}) });
  }

  function error(err: unknown, via: BeaconError['via'], ts = env.now()): void {
    const v = cur;
    if (v.errors >= BEACON_LIMITS.errorsPerView) return;
    v.errors++;
    enqueue({ t: 'err', ts, view: v.id, path: v.path, ...describeError(err), via });
  }

  function flagValue(name: string): boolean | string | undefined {
    return flags && Object.hasOwn(flags, name) ? flags[name] : tag.flags[name];
  }

  /** A flag read in view `v`: answered once the first view is, and exposed the first time per view. */
  function readFlag(name: string, reply: FlagAnswer, v: View = cur): void {
    if (!answered) {
      waitingFlags.push([name, reply, v]);
      // The page is waiting on it: send the first view now rather than after its paint.
      sendFirst();
      return;
    }
    const value = flagValue(name);
    if (flags && Object.hasOwn(flags, name) && !v.exposed.has(name)) {
      v.exposed.add(name);
      enqueue({
        t: 'exposure',
        ts: env.now(),
        view: v.id,
        flag: cut(name, 64),
        variant: cut(String(value), 64),
      });
    }
    try {
      reply(value);
    } catch {}
  }

  function answerFlags(): void {
    for (const [name, reply, v] of waitingFlags.splice(0)) readFlag(name, reply, v);
  }

  function record(n: number): void {
    if (stopRecording || nav.globalPrivacyControl === true || !tag.recorder || !sid) return;
    recordFrom = n * REPLAY_SEQ_PER_PAGE;
    if (recorder) stopRecording = recorder(sid, recordFrom, recorderOptions);
    else if (!recorderLoaded) {
      recorderLoaded = true;
      env.loadScript(tag.recorder);
    }
  }

  function call(c: AgentCall): void {
    switch (c[0]) {
      case 'track':
        return track(c[1], c[2], typeof c[3] === 'number' ? c[3] : env.now());
      case 'error':
        return error(c[1], 'capture', typeof c[2] === 'number' ? c[2] : env.now());
      case 'flag':
        if (typeof c[1] === 'string' && typeof c[2] === 'function') readFlag(c[1], c[2]);
        return;
      case 'recorder':
        if (typeof c[1] !== 'function' || recorder) return;
        recorder = c[1];
        if (recordFrom !== undefined && sid && !stopRecording)
          stopRecording = recorder(sid, recordFrom, recorderOptions);
        return;
    }
  }

  // ----------------------------------------------------------------- start

  let cur: View;
  let hardView: View;
  const first = newView(win.location.pathname, true);
  let firstSent = false;
  function sendFirst(fcp?: number): void {
    if (firstSent) return;
    firstSent = true;
    const ttfb = env.ttfb();
    sendView(first, {
      ...(ttfb !== undefined ? { ttfb: Math.round(ttfb) } : {}),
      ...(fcp !== undefined ? { fcp: Math.round(fcp) } : {}),
    });
  }

  const routeChanged = safe(() => {
    const path = win.location.pathname;
    if (path === cur.path) return;
    clicks.activity();
    endView(cur);
    sendFirst();
    sendView(newView(path, false), {});
  });

  const clicks = watchClicks(
    env,
    (el) => {
      cur.rage++;
      track('$rage_click', el ? { el } : undefined, env.now(), true);
    },
    (el) => {
      cur.dead++;
      track('$dead_click', el ? { el } : undefined, env.now(), true);
    },
  );

  const hidden = () => {
    sendFirst();
    endOrPause();
    flush();
  };
  const endOrPause = () => {
    if (cur.ended) return;
    measureScroll(true);
    pause(cur);
    leave(cur, true);
  };

  const h = win.history;
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = h[method];
    h[method] = function (this: unknown, ...args: unknown[]) {
      const result = original.apply(this, args);
      routeChanged();
      return result;
    };
  }
  win.addEventListener('popstate', routeChanged);
  doc.addEventListener(
    'visibilitychange',
    safe(() => (doc.visibilityState === 'hidden' ? hidden() : resume(cur))),
  );
  win.addEventListener(
    'pagehide',
    safe((e) => {
      unloading = true;
      hidden();
      // Leaving for the back-forward cache: a return is a new view.
      if ((e as { persisted?: boolean }).persisted) cur.ended = true;
    }),
  );
  win.addEventListener(
    'pageshow',
    safe((e) => {
      if (!(e as { persisted?: boolean }).persisted) return;
      unloading = false;
      sendView(newView(win.location.pathname, true), {});
    }),
  );
  win.addEventListener(
    'load',
    safe(() => {
      if (first.loadsUntil === Number.POSITIVE_INFINITY) first.loadsUntil = env.now() + LOAD_SETTLE_MS;
    }),
  );
  win.addEventListener(
    'scroll',
    safe(() => {
      measureScroll();
      clicks.activity();
    }),
    { capture: true, passive: true },
  );
  win.addEventListener(
    'click',
    safe((e) => clicks.click(e as unknown as ClickLike)),
    true,
  );
  for (const type of ['submit', 'hashchange', 'beforeunload'])
    win.addEventListener(
      type,
      safe(() => clicks.activity()),
      true,
    );

  win.addEventListener(
    'error',
    safe((e) => {
      const ev = e as unknown as { error?: unknown; message?: unknown };
      // Resource load failures (an <img> 404) reach window listeners too, without a message.
      if (ev.error === undefined && typeof ev.message !== 'string') return;
      // A cross-origin script's error says nothing more than this.
      if ((ev.error ?? null) === null && ev.message === 'Script error.') return;
      error(ev.error ?? { name: 'Error', message: ev.message }, 'error');
    }),
  );
  win.addEventListener(
    'unhandledrejection',
    safe((e) => error((e as unknown as { reason?: unknown }).reason, 'rejection')),
  );

  // Each part on its own: one the page breaks (a frozen fetch, no performance timeline)
  // leaves the others running.
  attempt(() =>
    instrumentCalls(win, {
      now: () => env.now(),
      activity: () => clicks.activity(),
      begin: () => {
        const v = cur;
        const trace = env.now() <= v.loadsUntil ? v.trace : env.hex(16);
        return {
          trace,
          view: v.id,
          headers: { traceparent: `00-${trace}-${v.id}-01`, ...(sid ? { [SESSION_HEADER]: sid } : {}) },
        };
      },
      failed: safe((c) => {
        if (!unloading) enqueue({ t: 'call', ts: env.now(), ...c });
      }),
    }),
  );

  attempt(() =>
    env.vitals(
      safe((m: VitalReport) => {
        let v: View | undefined;
        if (!m.soft) v = hardView;
        else {
          v = views.find((x) => x.nav === m.nav);
          if (!v) {
            const path = pathOf(m.url);
            for (let i = views.length - 1; i >= 0 && !v; i--) {
              const x = views[i]!;
              if (!x.hard && x.nav === undefined && x.path === path) v = x;
            }
            if (v) v.nav = m.nav;
          }
        }
        if (!v || v.ended || v.sentVitals.has(m.name)) return;
        v.vitals[m.name] = [
          m.name === 'cls' ? Math.round(m.value * 10_000) / 10_000 : Math.round(m.value),
          m.el,
        ];
      }),
    ),
  );

  const handle: AgentHandle = { push: safe(call) };
  win.__platform = handle;
  if (isQueue(queued)) for (const c of queued) handle.push(c);

  // The first view carries the page's FCP: wait for its paint, unless the browser can't tell,
  // the page is in the background, or something needs the view's answer first.
  let painting = false;
  attempt(() => {
    painting = doc.visibilityState === 'visible' && env.fcp(safe((ms: number) => sendFirst(ms)));
  });
  if (painting)
    env.setTimeout(
      safe(() => sendFirst()),
      FCP_WAIT_MS,
    );
  else sendFirst();
}
