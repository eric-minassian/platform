/**
 * What the analytics agent touches in the page. The browser entry
 * (`index.ts`) passes the page's own; tests pass fakes, so the agent's logic
 * runs under vitest without a browser. Typed structurally, without the DOM
 * lib, like `RealtimeEnv`.
 */
import type { PlatformGlobal } from './protocol.ts';

export interface ListenOptions {
  readonly capture?: boolean;
  readonly passive?: boolean;
  readonly once?: boolean;
}

export interface Listenable {
  addEventListener(type: string, listener: (event: Event) => void, options?: boolean | ListenOptions): void;
}

export interface HeadersLike {
  has(name: string): boolean;
  set(name: string, value: string): void;
}

export interface ResponseLike {
  readonly status: number;
  json(): Promise<unknown>;
}

export type FetchLike = (input: unknown, init?: Record<string, unknown>) => Promise<ResponseLike>;

/** `XMLHttpRequest.prototype`'s methods, which the agent wraps and calls on each request. */
export interface XhrLike {
  open: (this: XhrLike, method: string, url: string, ...rest: unknown[]) => void;
  send: (this: XhrLike, body?: unknown) => void;
  setRequestHeader(name: string, value: string): void;
  addEventListener(type: string, listener: () => void): void;
  readonly status: number;
}

export interface AgentWindow extends Listenable {
  readonly location: {
    readonly href: string;
    readonly origin: string;
    readonly pathname: string;
    readonly search: string;
  };
  readonly history: {
    pushState: (this: unknown, ...args: unknown[]) => unknown;
    replaceState: (this: unknown, ...args: unknown[]) => unknown;
  };
  fetch?: FetchLike;
  readonly Request?: new (input: unknown, init?: unknown) => { readonly headers: HeadersLike };
  readonly Headers?: new (init?: unknown) => HeadersLike;
  readonly XMLHttpRequest?: { readonly prototype: XhrLike };
  readonly navigator: {
    sendBeacon?(url: string, body: string): boolean;
    readonly webdriver?: boolean;
    readonly globalPrivacyControl?: boolean;
  };
  readonly screen?: { readonly width: number };
  readonly scrollY: number;
  readonly innerHeight: number;
  __platform?: PlatformGlobal;
}

export interface AgentDocument extends Listenable {
  readonly visibilityState: string;
  readonly readyState: string;
  readonly referrer: string;
  readonly prerendering?: boolean;
  readonly documentElement: { readonly scrollHeight: number };
}

/** What a click handler reads of an element (CSS selectors, links and buttons). */
export interface ElementLike {
  readonly nodeType: number;
  readonly localName?: string;
  readonly id?: string;
  readonly classList?: ArrayLike<string>;
  readonly parentElement?: ElementLike | null;
  closest?(selector: string): ElementLike | null;
  getAttribute?(name: string): string | null;
}

/** A Core Web Vital as web-vitals reports it (every change, soft navigations included). */
export interface VitalReport {
  readonly name: 'lcp' | 'inp' | 'cls';
  readonly value: number;
  /** The element or interaction target behind it (attribution). */
  readonly el?: string | undefined;
  /** For a soft navigation (an SPA route change the browser recognized), not the page load. */
  readonly soft: boolean;
  /** web-vitals' `navigationId`, and the URL it measured. */
  readonly nav: number;
  readonly url?: string | undefined;
}

export interface AgentEnv {
  readonly win: AgentWindow;
  readonly doc: AgentDocument;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** `bytes` random bytes, as hex. */
  hex(bytes: number): string;
  /** Calls `onChange` on any DOM change until the function it returns is called. */
  watchMutations(onChange: () => void): () => void;
  /** The page load's time to first byte (ms), when navigation timing has it. */
  ttfb(): number | undefined;
  /** Calls `onFcp` with the page load's first contentful paint (ms), at once if it happened; false when the browser can't tell. */
  fcp(onFcp: (ms: number) => void): boolean;
  /** Reports LCP, INP and CLS (web-vitals' attribution build). */
  vitals(report: (vital: VitalReport) => void): void;
  /** Adds a script to the page (the replay recorder). */
  loadScript(src: string): void;
}
