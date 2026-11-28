/**
 * Same-origin `fetch` and `XMLHttpRequest`: each call gets a W3C
 * `traceparent` and the session header, so the server's `req` line joins the
 * page's trace and session; a call that fails in the browser (no response,
 * aborted, timed out, or a 5xx) is reported. Cross-origin calls and the
 * agent's own beacons pass through untouched. Every wrapper falls back to the
 * page's own function if anything of the agent's goes wrong.
 */
import { BEACON_LIMITS, BEACON_PATH, type BeaconCall } from '@ericminassian/platform-core/analytics';
import type { AgentWindow, HeadersLike, XhrLike } from './env.ts';

export type CallFailure = Omit<BeaconCall, 't' | 'ts'>;

export interface CallHooks {
  /** A call is starting: the headers it gets, the trace it joins and the view it belongs to. */
  begin(): { headers: Record<string, string>; trace: string; view: string };
  /** Any request at all started (dead-click detection). */
  activity(): void;
  failed(call: CallFailure): void;
  now(): number;
}

/** The URL of a same-origin call that isn't the agent's own (beacons, replay chunks); else undefined. */
export function sameOrigin(win: Pick<AgentWindow, 'location'>, url: string): URL | undefined {
  try {
    const u = new URL(url, win.location.href);
    if (u.origin !== win.location.origin) return undefined;
    if (u.pathname === BEACON_PATH || u.pathname.startsWith(`${BEACON_PATH}/`)) return undefined;
    return u;
  } catch {
    return undefined;
  }
}

function setMissing(target: HeadersLike, headers: Record<string, string>): void {
  for (const [k, v] of Object.entries(headers)) if (!target.has(k)) target.set(k, v);
}

function reasonOf(error: unknown, aborted: boolean): CallFailure['reason'] {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'TimeoutError') return 'timeout';
  return aborted || name === 'AbortError' ? 'abort' : 'network';
}

export function instrumentCalls(win: AgentWindow, hooks: CallHooks): void {
  const original = win.fetch;
  if (original) {
    win.fetch = function (input: unknown, init?: Record<string, unknown>) {
      let call: Omit<CallFailure, 'status' | 'ms' | 'reason'>;
      let t0: number;
      let signal: unknown;
      try {
        hooks.activity();
        const req = input as { url?: unknown; method?: unknown; signal?: unknown } | null;
        const requestUrl = req?.url;
        const isRequest = typeof requestUrl === 'string';
        const u = sameOrigin(win, typeof requestUrl === 'string' ? requestUrl : String(input));
        if (!u) return original.call(win, input, init);
        const { headers, trace, view } = hooks.begin();
        const given = init?.method ?? (isRequest ? req?.method : undefined);
        const method = (typeof given === 'string' ? given : 'GET').toUpperCase();
        signal = init?.signal ?? (isRequest ? req?.signal : undefined);
        if (isRequest && win.Request) {
          const copy = new win.Request(input, init);
          setMissing(copy.headers, headers);
          input = copy;
          init = undefined;
        } else if (win.Headers) {
          const merged = new win.Headers(init?.headers);
          setMissing(merged, headers);
          init = { ...init, headers: merged };
        }
        call = { method, path: u.pathname.slice(0, BEACON_LIMITS.string), trace, view };
        t0 = hooks.now();
      } catch {
        return original.call(win, input, init);
      }
      const report = (status: number, reason: CallFailure['reason']) => {
        try {
          hooks.failed({ ...call, status, ms: Math.round(hooks.now() - t0), reason });
        } catch {}
      };
      return original.call(win, input, init).then(
        (res) => {
          if (res.status >= 500) report(res.status, 'http');
          return res;
        },
        (error: unknown) => {
          report(0, reasonOf(error, Boolean((signal as { aborted?: boolean } | undefined)?.aborted)));
          throw error;
        },
      );
    };
  }

  const proto = win.XMLHttpRequest?.prototype;
  if (!proto) return;
  const opened = new WeakMap<object, { method: string; url: URL | undefined }>();
  const open = proto.open;
  const send = proto.send;
  proto.open = function (this: XhrLike, method: string, url: string, ...rest: unknown[]) {
    try {
      opened.set(this, { method: method.toUpperCase(), url: sameOrigin(win, url) });
    } catch {}
    return open.call(this, method, url, ...rest);
  };
  proto.send = function (this: XhrLike, body?: unknown) {
    try {
      hooks.activity();
      const o = opened.get(this);
      if (o?.url) {
        const { headers, trace, view } = hooks.begin();
        for (const [k, v] of Object.entries(headers)) this.setRequestHeader(k, v);
        const t0 = hooks.now();
        const path = o.url.pathname.slice(0, BEACON_LIMITS.string);
        let reason: CallFailure['reason'] | undefined;
        this.addEventListener('abort', () => (reason = 'abort'));
        this.addEventListener('timeout', () => (reason = 'timeout'));
        this.addEventListener('error', () => (reason = 'network'));
        this.addEventListener('loadend', () => {
          try {
            const status = reason ? 0 : this.status;
            if (reason || status >= 500)
              hooks.failed({
                method: o.method,
                path,
                status,
                ms: Math.round(hooks.now() - t0),
                reason: reason ?? 'http',
                trace,
                view,
              });
          } catch {}
        });
      }
    } catch {}
    return send.call(this, body);
  };
}
