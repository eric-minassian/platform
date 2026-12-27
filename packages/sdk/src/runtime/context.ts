import { AsyncLocalStorage } from 'node:async_hooks';
import {
  newSpanId,
  newTraceId,
  nodeId,
  normalizePath,
  type PlatformUser,
  type SpanEvent,
  type TelemetryEvent,
} from '@ericminassian/platform-core';
import { Context, Effect, Fiber } from 'effect';
import type { Evaluations, Tallies } from './tallies.ts';

/** Where lines go, and who they're from (`TelemetrySink` in telemetry.ts). */
export interface Sink {
  readonly app: string;
  readonly stage: string;
  readonly rev: string;
  /** Under `plat dev` a person reads every line and nothing is billed, so spans aren't held. */
  readonly pretty: boolean;
  /** Which traces keep their spans: core's `traceSampled`, as deployed. */
  readonly sampled: (trace: string) => boolean;
  readonly write: (line: TelemetryEvent) => void;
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
  /** Its calls so far, counted whether or not their spans are written. */
  readonly calls: Tallies;
  /** The flags it evaluated so far. */
  readonly flags: Evaluations;
}

/** Per-request / per-job state: the root of a trace and what its line reports. */
export interface RootContext {
  /** Where its lines go: the sink of the fiber that started it, so spans that end anywhere find it. */
  readonly sink: Sink;
  trace: string;
  /** Span id of the root (request or job). */
  span: string;
  /** The caller's span, from a W3C `traceparent` (the analytics agent's page view). */
  parent?: string;
  /** The browser session that made the request (`SESSION_HEADER`, from the analytics agent). */
  sid?: string;
  /** Flags this request or job has read: each writes one `exposure` line. */
  exposed?: Set<string>;
  /** When the root started (the fiber clock's nanoseconds), for span offsets. */
  startedAt: bigint;
  /** Set-Cookie values produced while handling the request (e.g. token refresh). */
  cookies: string[];
  /** The request, whose path stands for its route while none is known. */
  request?: { readonly method: string; readonly path: string };
  /** Matched route pattern, set by the router integration. */
  route?: string;
  /** Resolved user (undefined = not looked up yet, null = signed out). */
  user?: PlatformUser | null;
  /** The job (`queue:emails`), for error attribution in workers. */
  job?: string;
  /** The last thing a job logged (its line's `said`). */
  said?: string;
  /** The error behind a response the app answered itself (`toFetchHandler` records it), for telemetry. */
  error?: unknown;
  /** Whether `error` was a defect (an unexpected failure) rather than an expected one. */
  errorIsDefect?: boolean;
  /** Spans held until the request or job ends (`startRoot`); without it they're written as they end. */
  spans?: HeldSpans;
}

/**
 * The request or job the current fiber works for. The server wrapper and the
 * worker provide it to every fiber of a request or job, including the app's.
 */
export const RequestContext = Context.Reference<RootContext | undefined>(
  '@ericminassian/platform/RequestContext',
  { defaultValue: () => undefined },
);

/**
 * The same context for code outside a fiber (a library's promise callback
 * that logs or fetches). Effect's fibers carry it across their suspensions.
 */
const storage = new AsyncLocalStorage<RootContext>();

/** Runs `fn` with `ctx` as the context of code outside fibers. */
export function runWithContext<T>(ctx: RootContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/** The current request or job: the running fiber's, else the one `runWithContext` set. */
export function currentContext(): RootContext | undefined {
  const fiber = Fiber.getCurrent();
  return (fiber ? fiber.getRef(RequestContext) : undefined) ?? storage.getStore();
}

/** A context whose spans are written as they end: for code that no `req` or `job` line ends. */
export function newContext(sink: Sink, startedAt: bigint, trace?: string | null): RootContext {
  return { sink, trace: trace || newTraceId(), span: newSpanId(), startedAt, cookies: [] };
}

/**
 * The context of a request or job: its spans are held until `endRoot`, called
 * for its `req` or `job` line, writes or drops them.
 */
export function startRoot(
  sink: Sink,
  startedAt: bigint,
  trace?: string | null,
  parent?: string,
): RootContext {
  return {
    ...newContext(sink, startedAt, trace),
    ...(parent ? { parent } : {}),
    spans: {
      lines: [],
      unwritten: 0,
      unwrittenMs: 0,
      keep: false,
      ended: false,
      calls: new Map(),
      flags: new Map(),
    },
  };
}

/** The route a request's line and spans name: the matched pattern, else its path with ids as `:id`. */
export const routeOf = (ctx: RootContext): string => ctx.route ?? normalizePath(ctx.request?.path ?? '/');

/**
 * What code running in `ctx` is part of, as the stage's map names it (core's `uses.ts`): the route or
 * the job. Undefined outside both.
 */
export function nodeOf(ctx: RootContext | undefined): string | undefined {
  // A job's name is its node's id: its kind, a colon and its key.
  if (ctx?.job !== undefined) return ctx.job;
  return ctx?.request ? nodeId('route', `${ctx.request.method} ${routeOf(ctx)}`) : undefined;
}

/** Trace id of the current request/job, or a fresh one outside any. */
export const currentTrace: Effect.Effect<string> = Effect.map(
  RequestContext,
  (ctx) => ctx?.trace ?? newTraceId(),
);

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
export function recordError(
  ctx: RootContext | undefined,
  error: unknown,
  options: { defect: boolean },
): void {
  if (!ctx) return;
  if (ctx.error === undefined || (options.defect && !ctx.errorIsDefect)) {
    ctx.error = error;
    ctx.errorIsDefect = options.defect;
  }
}

/**
 * Record the route pattern (e.g. `/api/todos/:id`) for the current request's
 * telemetry. `toFetchHandler` sets it from the matched `HttpRouter` route.
 */
export const setRoute = (pattern: string): Effect.Effect<void> =>
  Effect.map(RequestContext, (ctx) => {
    if (ctx) ctx.route = pattern;
  });
