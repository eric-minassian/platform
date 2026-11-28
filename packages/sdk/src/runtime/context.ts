import { AsyncLocalStorage } from 'node:async_hooks';
import { newSpanId, newTraceId, type PlatformUser, type SpanEvent } from '@ericminassian/platform-core';

/** Per-request / per-job context carried through async calls. */
export interface RequestContext {
  trace: string;
  /** Span id of the root (request or job). */
  span: string;
  /** The caller's span, from a W3C `traceparent` (the analytics agent's page view). */
  parent?: string;
  /** The browser session that made the request (`SESSION_HEADER`, from the analytics agent). */
  sid?: string;
  /** Flags this request or job has read: each writes one `exposure` line. */
  exposed?: Set<string>;
  /** performance.now() when the root started, for span offsets. */
  startedAt: number;
  /** Set-Cookie values produced while handling the request (e.g. token refresh). */
  cookies: string[];
  /** Matched route pattern, set by the router integration. */
  route?: string;
  /** Resolved user (undefined = not looked up yet, null = signed out). */
  user?: PlatformUser | null;
  /** Job name for error attribution in workers. */
  job?: string;
  /** The error behind a response the app answered itself (`toFetchHandler` records it), for telemetry. */
  error?: unknown;
  /** Whether `error` was a defect (an unexpected failure) rather than an expected one. */
  errorIsDefect?: boolean;
  /** Spans held until the request or job ends (`startRoot`); without it they're written as they end. */
  spans?: HeldSpans;
}

/** A span line as `emit` takes it. */
export type SpanFields = Omit<SpanEvent, '_p' | 't' | 'app' | 'stage' | 'rev'>;

/** The spans of a request or job, held until it ends and decides whether to write them (`endRoot`). */
export interface HeldSpans {
  lines: SpanFields[];
  /** Spans that won't be written (dropped, or past the cap): how many, and their total ms. */
  unwritten: number;
  unwrittenMs: number;
  /**
   * They're written: an error was reported in the context, or it ended and
   * kept them. Spans that end after that are written as they end.
   */
  keep: boolean;
  /** The request or job has ended: later spans are written if `keep`, else dropped. */
  ended: boolean;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function currentContext(): RequestContext | undefined {
  return storage.getStore();
}

export function runWithContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/** A context whose spans are written as they end: for code that no `req` or `job` line ends. */
export function newContext(trace?: string | null): RequestContext {
  return { trace: trace || newTraceId(), span: newSpanId(), startedAt: performance.now(), cookies: [] };
}

/**
 * The context of a request or job: its spans are held until `endRoot`, called
 * for its `req` or `job` line, writes or drops them.
 */
export function startRoot(trace?: string | null, parent?: string): RequestContext {
  return {
    ...newContext(trace),
    ...(parent ? { parent } : {}),
    spans: { lines: [], unwritten: 0, unwrittenMs: 0, keep: false, ended: false },
  };
}

/** Trace id of the current request/job, or a fresh one outside any context. */
export function currentTrace(): string {
  return storage.getStore()?.trace ?? newTraceId();
}

/**
 * Parse a W3C `traceparent` header (`00-<32 hex trace>-<16 hex parent span>-<flags>`).
 * An all-zero parent is no parent.
 */
export function parseTraceparent(
  header: string | null | undefined,
): { trace: string; parent?: string } | undefined {
  if (!header) return undefined;
  const m = /^[\da-f]{2}-([\da-f]{32})-([\da-f]{16})-[\da-f]{2}$/i.exec(header.trim());
  if (!m) return undefined;
  const parent = m[2]!.toLowerCase();
  return { trace: m[1]!.toLowerCase(), ...(/^0+$/.test(parent) ? {} : { parent }) };
}

/**
 * Record an error a framework turned into a response itself, so a 5xx is
 * reported with that error's stack. A defect replaces an earlier expected
 * failure (a 4xx a handler chose), never the other way round.
 */
export function recordError(error: unknown, options: { defect: boolean }): void {
  const ctx = storage.getStore();
  if (!ctx) return;
  if (ctx.error === undefined || (options.defect && !ctx.errorIsDefect)) {
    ctx.error = error;
    ctx.errorIsDefect = options.defect;
  }
}

/**
 * Record the route pattern (e.g. `/api/todos/:id`) for the current request's
 * telemetry. `toFetchHandler` calls it with the matched `HttpRouter` route.
 */
export function setRoute(pattern: string): void {
  const ctx = storage.getStore();
  if (ctx) ctx.route = pattern;
}
