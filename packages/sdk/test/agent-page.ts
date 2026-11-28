// A fake page for the analytics agent: just the slices of window and document
// `AgentEnv` names, with the beacons it sends, the page's own requests and
// listeners exposed to tests. Timers are vitest's fake ones.
import {
  type Beacon,
  BEACON_PATH,
  type BeaconEvent,
  type ViewResponse,
} from '@ericminassian/platform-core/analytics';
import { type AgentTag, startAgent } from '../src/agent/agent.ts';
import type { AgentEnv, AgentWindow, ElementLike, VitalReport, XhrLike } from '../src/agent/env.ts';
import type { AgentCall, PlatformGlobal } from '../src/agent/protocol.ts';

type Listener = (event: Event) => void;

class Listeners {
  readonly map = new Map<string, Listener[]>();
  addEventListener(type: string, fn: Listener): void {
    this.map.set(type, [...(this.map.get(type) ?? []), fn]);
  }
  fire(type: string, event: object = {}): void {
    for (const fn of this.map.get(type) ?? []) fn(event as Event);
  }
}

export interface PageOptions {
  url?: string;
  readyState?: string;
  visibility?: 'visible' | 'hidden';
  referrer?: string;
  /** The page's FCP: a number (painted), 'later' (call `paint()`), or false (the browser can't tell). */
  fcp?: number | 'later' | false;
  ttfb?: number;
  webdriver?: boolean;
  gpc?: boolean;
  /** Calls queued before the agent started (the client's). */
  queued?: AgentCall[];
  tag?: Partial<AgentTag>;
  scrollHeight?: number;
}

/** A sent view beacon, waiting for its answer. */
export interface ViewRequest {
  beacon: Beacon;
  keepalive: boolean;
  answer(response: Partial<ViewResponse> | number): void;
}

export class FakeXhr implements XhrLike {
  status = 0;
  headers: Record<string, string> = {};
  method = '';
  url = '';
  readonly listeners = new Listeners();
  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }
  send(): void {}
  setRequestHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }
  addEventListener(type: string, fn: () => void): void {
    this.listeners.addEventListener(type, fn);
  }
  finish(status: number, failure?: 'error' | 'abort' | 'timeout'): void {
    this.status = failure ? 0 : status;
    if (failure) this.listeners.fire(failure);
    this.listeners.fire('loadend');
  }
}

export function element(
  tag: string,
  attrs: Record<string, string> = {},
  parent: ElementLike | null = null,
): ElementLike {
  const el: ElementLike = {
    nodeType: 1,
    localName: tag,
    id: attrs.id ?? '',
    classList: attrs.class ? attrs.class.split(' ') : [],
    parentElement: parent,
    getAttribute: (name) => attrs[name] ?? null,
    closest: (selector) => {
      for (let e: ElementLike | null | undefined = el; e; e = e.parentElement)
        if (
          selector
            .split(',')
            .some((s) => (s === '[role=button]' ? e.getAttribute?.('role') === 'button' : e.localName === s))
        )
          return e;
      return null;
    },
  };
  return el;
}

export function fakePage(options: PageOptions = {}) {
  let url = new URL(options.url ?? 'https://todo.example.com/');
  const winEvents = new Listeners();
  const docEvents = new Listeners();
  const views: ViewRequest[] = [];
  const beacons: Beacon[] = [];
  const posts: Array<{ body: string; keepalive: boolean }> = [];
  const appRequests: Array<{ url: string; headers: Headers; method: string }> = [];
  let appRespond: (url: string) => Promise<Response> = async () => new Response('ok');
  let sendBeacon: (url: string, body: string) => boolean = (_, body) => {
    beacons.push(JSON.parse(body) as Beacon);
    return true;
  };
  const mutationWatchers = new Set<() => void>();
  let report: ((v: VitalReport) => void) | undefined;
  let onFcp: ((ms: number) => void) | undefined;
  const scripts: string[] = [];
  const state = {
    visibility: options.visibility ?? 'visible',
    readyState: options.readyState ?? 'interactive',
    scrollY: 0,
    scrollHeight: options.scrollHeight ?? 2000,
  };

  class Xhr extends FakeXhr {}

  const fetch = async (input: unknown, init?: Record<string, unknown>): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(new URL(String(input), url), init);
    const target = new URL(request.url);
    if (target.pathname === BEACON_PATH) {
      const body = typeof init?.body === 'string' ? init.body : await request.text();
      const beacon = JSON.parse(body) as Beacon;
      if (!beacon.e.some((e) => e.t === 'view')) {
        posts.push({ body, keepalive: init?.keepalive === true });
        return new Response(null, { status: 204 });
      }
      return new Promise((resolve, reject) => {
        views.push({
          beacon,
          keepalive: init?.keepalive === true,
          answer: (r) => {
            if (typeof r === 'number') {
              if (r === 0) reject(new TypeError('Failed to fetch'));
              else resolve(new Response(null, { status: r }));
            } else resolve(Response.json(r));
          },
        });
      });
    }
    appRequests.push({ url: request.url, headers: request.headers, method: request.method });
    return appRespond(request.url);
  };

  const win = {
    addEventListener: (type: string, fn: Listener) => winEvents.addEventListener(type, fn),
    location: {
      get href() {
        return url.href;
      },
      get origin() {
        return url.origin;
      },
      get pathname() {
        return url.pathname;
      },
      get search() {
        return url.search;
      },
    },
    history: {
      pushState: (_state: unknown, _title: unknown, to?: string) => {
        if (to !== undefined) url = new URL(to, url);
      },
      replaceState: (_state: unknown, _title: unknown, to?: string) => {
        if (to !== undefined) url = new URL(to, url);
      },
    },
    fetch,
    Request,
    Headers,
    XMLHttpRequest: Xhr,
    navigator: {
      sendBeacon: (u: string, body: string) => sendBeacon(u, body),
      webdriver: options.webdriver ?? false,
      globalPrivacyControl: options.gpc ?? false,
    },
    screen: { width: 1280 },
    get scrollY() {
      return state.scrollY;
    },
    innerHeight: 800,
  } as unknown as AgentWindow;
  if (options.queued) win.__platform = [...options.queued];

  const doc = {
    addEventListener: (type: string, fn: Listener) => docEvents.addEventListener(type, fn),
    get visibilityState() {
      return state.visibility;
    },
    get readyState() {
      return state.readyState;
    },
    referrer: options.referrer ?? '',
    documentElement: {
      get scrollHeight() {
        return state.scrollHeight;
      },
    },
  };

  let counter = 0;
  const env: AgentEnv = {
    win,
    doc,
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    hex: (n) => (++counter).toString(16).padStart(n * 2, '0'),
    watchMutations: (onChange) => {
      mutationWatchers.add(onChange);
      return () => mutationWatchers.delete(onChange);
    },
    ttfb: () => options.ttfb,
    fcp: (cb) => {
      if (options.fcp === false) return false;
      if (options.fcp === 'later') onFcp = cb;
      else cb(options.fcp ?? 900);
      return true;
    },
    vitals: (r) => (report = r),
    loadScript: (src) => scripts.push(src),
  };

  const page = {
    env,
    win,
    views,
    beacons,
    posts,
    appRequests,
    scripts,
    state,
    start: (tag: Partial<AgentTag> = {}) =>
      startAgent(env, { rev: 'd1', flags: {}, recorder: '/__platform/page.rec.js', ...options.tag, ...tag }),
    /** The agent's handle (or the queue before it starts). */
    get global(): PlatformGlobal | undefined {
      return win.__platform;
    },
    push: (call: AgentCall) => (win.__platform as { push(c: AgentCall): void }).push(call),
    /** Every event sent by sendBeacon or a non-view POST, in order. */
    events: (): BeaconEvent[] => [
      ...beacons.flatMap((b) => b.e),
      ...posts.flatMap((p) => (JSON.parse(p.body) as Beacon).e),
    ],
    navigate: (to: string) => win.history.pushState({}, '', to),
    replace: (to: string) => win.history.replaceState({}, '', to),
    back: (to: string) => {
      url = new URL(to, url);
      winEvents.fire('popstate');
    },
    hide: () => {
      state.visibility = 'hidden';
      docEvents.fire('visibilitychange');
    },
    show: () => {
      state.visibility = 'visible';
      docEvents.fire('visibilitychange');
    },
    pagehide: (persisted = false) => winEvents.fire('pagehide', { persisted }),
    pageshow: (persisted = true) => winEvents.fire('pageshow', { persisted }),
    load: () => {
      state.readyState = 'complete';
      winEvents.fire('load');
    },
    scroll: (y: number) => {
      state.scrollY = y;
      winEvents.fire('scroll');
    },
    click: (target: ElementLike, x = 10, y = 10, extra: Record<string, unknown> = {}) =>
      winEvents.fire('click', { target, clientX: x, clientY: y, button: 0, ...extra }),
    fire: (type: string, event: object = {}) => winEvents.fire(type, event),
    fireDoc: (type: string, event: object = {}) => docEvents.fire(type, event),
    mutate: () => {
      for (const fn of mutationWatchers) fn();
    },
    vital: (v: Partial<VitalReport> & Pick<VitalReport, 'name' | 'value'>) =>
      report?.({ soft: false, nav: 1, ...v }),
    paint: (ms: number) => onFcp?.(ms),
    respondWith: (fn: (url: string) => Promise<Response>) => {
      appRespond = fn;
    },
    failBeacons: (fn: (url: string, body: string) => boolean) => {
      sendBeacon = fn;
    },
    xhr: () => new Xhr(),
  };
  return page;
}

export type FakePage = ReturnType<typeof fakePage>;
