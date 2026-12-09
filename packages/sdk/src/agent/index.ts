/**
 * The agent's browser entry: bundled by `gen:agent` into `page.<hash>.js`
 * (packages/engine/src/agent-bundle.ts), with the recorder's path defined as
 * `__RECORDER_PATH__`. Reads its own tag (`data-rev`, `data-flags`, `data-mask`, `nonce`),
 * builds the page's `AgentEnv` and starts the agent. Nothing here may throw
 * into the page.
 */
import { onCLS, onINP, onLCP } from 'web-vitals/attribution';
import { startAgent } from './agent.ts';
import type { AgentDocument, AgentEnv, AgentWindow, VitalReport } from './env.ts';

declare const __RECORDER_PATH__: string | undefined;

interface PerfEntry {
  readonly name: string;
  readonly startTime: number;
  readonly responseStart?: number;
  readonly activationStart?: number;
}

/** The page's globals the entry reads beyond `AgentWindow`. */
interface BrowserGlobals extends AgentWindow {
  readonly document: AgentDocument & {
    readonly currentScript: { getAttribute(name: string): string | null; readonly nonce?: string } | null;
    readonly head: { appendChild(node: unknown): unknown } | null;
    readonly documentElement: { readonly scrollHeight: number; appendChild(node: unknown): unknown };
    createElement(tag: 'script'): { src: string; async: boolean; nonce?: string };
  };
  readonly crypto: { getRandomValues(array: Uint8Array): Uint8Array };
  readonly performance?: { getEntriesByType(type: string): readonly PerfEntry[] };
  readonly PerformanceObserver?: {
    new (callback: (list: { getEntries(): readonly PerfEntry[] }) => void): {
      observe(options: { type: string; buffered: boolean }): void;
      disconnect(): void;
    };
    readonly supportedEntryTypes?: readonly string[];
  };
  readonly MutationObserver?: new (callback: () => void) => {
    observe(target: unknown, options: Record<string, boolean>): void;
    disconnect(): void;
  };
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

function browserEnv(g: BrowserGlobals, nonce: string | undefined): AgentEnv {
  const d = g.document;
  const navigation = () => g.performance?.getEntriesByType('navigation')[0];
  const activation = () => navigation()?.activationStart ?? 0;
  return {
    win: g,
    doc: d,
    now: () => Date.now(),
    setTimeout: (fn, ms) => g.setTimeout(fn, ms),
    clearTimeout: (handle) => g.clearTimeout(handle),
    hex: (n) =>
      Array.from(g.crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, '0')).join(
        '',
      ),
    watchMutations: (onChange) => {
      if (!g.MutationObserver) return () => {};
      const observer = new g.MutationObserver(onChange);
      observer.observe(d, { subtree: true, childList: true, attributes: true, characterData: true });
      return () => observer.disconnect();
    },
    ttfb: () => {
      const n = navigation();
      return n?.responseStart && n.responseStart > 0
        ? Math.max(0, n.responseStart - activation())
        : undefined;
    },
    fcp: (onFcp) => {
      const PO = g.PerformanceObserver;
      if (!PO?.supportedEntryTypes?.includes('paint')) return false;
      const observer = new PO((list) => {
        for (const e of list.getEntries())
          if (e.name === 'first-contentful-paint') {
            observer.disconnect();
            onFcp(Math.max(0, e.startTime - activation()));
          }
      });
      observer.observe({ type: 'paint', buffered: true });
      return true;
    },
    vitals: (report) => {
      // Every change (the agent keeps the latest until a view's leave), and per soft
      // navigation where the browser reports them (Chromium 151+); elsewhere SPA views
      // have none of their own and the page load keeps them.
      const opts = { reportAllChanges: true, reportSoftNavs: true };
      const of = (m: { navigationType: string; navigationId: number; navigationURL?: string }) => ({
        soft: m.navigationType === 'soft-navigation',
        nav: m.navigationId,
        url: m.navigationURL,
      });
      const send = (v: VitalReport) => {
        try {
          report(v);
        } catch {}
      };
      onLCP((m) => send({ name: 'lcp', value: m.value, el: m.attribution.target, ...of(m) }), opts);
      onINP(
        (m) => send({ name: 'inp', value: m.value, el: m.attribution.interactionTarget, ...of(m) }),
        opts,
      );
      onCLS(
        (m) => send({ name: 'cls', value: m.value, el: m.attribution.largestShiftTarget, ...of(m) }),
        opts,
      );
    },
    loadScript: (src) => {
      const s = d.createElement('script');
      s.async = true;
      if (nonce) s.nonce = nonce;
      s.src = src;
      (d.head ?? d.documentElement).appendChild(s);
    },
  };
}

function parseFlags(json: string | null | undefined): Record<string, boolean | string> {
  try {
    const flags: unknown = JSON.parse(json ?? '{}');
    return flags && typeof flags === 'object' ? (flags as Record<string, boolean | string>) : {};
  } catch {
    return {};
  }
}

try {
  const g = globalThis as unknown as BrowserGlobals;
  const script = g.document.currentScript;
  startAgent(browserEnv(g, script?.nonce || undefined), {
    rev: script?.getAttribute('data-rev') || 'unknown',
    flags: parseFlags(script?.getAttribute('data-flags')),
    recorder: typeof __RECORDER_PATH__ === 'string' ? __RECORDER_PATH__ : undefined,
    maskText: script?.getAttribute('data-mask') === 'text',
  });
} catch {}
