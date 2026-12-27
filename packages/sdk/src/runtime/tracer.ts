import { newSpanId, newTraceId } from '@ericminassian/platform-core';
import { Cause, Clock, Context, Effect, Exit, Fiber, Option, Tracer } from 'effect';
import { currentContext, type RootContext } from './context.ts';
import { tally } from './tallies.ts';
import { emitSpan } from './telemetry.ts';

/**
 * Effect's spans as the platform's `span` lines. `Effect.fn('Todos.create')`,
 * `Effect.withSpan('flush')` and the SDK's own calls (`db.get`, `queue.send`,
 * outgoing `fetch`) are spans of the request or job they run in, under the
 * span that called them, and its trace keeps or drops them like the rest
 * (`endRoot`). A span outside any request or job has no trace to join and
 * writes nothing.
 */

/** The SDK's own spans name their op (`db.get`) and resource (the collection) with these. */
const OP = 'platform.op';
const NAME = 'platform.name';

/** An `HttpClient` call's span: written as the `fetch` it is. */
const HTTP_URL = 'url.full';
const HTTP_METHOD = 'http.request.method';
const HTTP_STATUS = 'http.response.status_code';

export class PlatformSpan implements Tracer.Span {
  readonly _tag = 'Span';
  readonly name: string;
  readonly spanId: string;
  readonly traceId: string;
  readonly parent: Option.Option<Tracer.AnySpan>;
  readonly annotations: Context.Context<never>;
  readonly links: Array<Tracer.SpanLink>;
  readonly sampled: boolean;
  readonly kind: Tracer.SpanKind;
  readonly attributes = new Map<string, unknown>();
  /** The request or job the span belongs to: its parent's. */
  readonly root: RootContext | undefined;
  status: Tracer.SpanStatus;

  constructor(
    options: Parameters<Tracer.Tracer['span']>[0],
    own?: { readonly spanId: string; readonly traceId: string; readonly root: RootContext },
  ) {
    const parent = Option.getOrUndefined(options.parent);
    this.name = options.name;
    this.parent = options.parent;
    this.annotations = options.annotations;
    this.links = options.links;
    this.sampled = options.sampled;
    this.kind = options.kind;
    this.status = { _tag: 'Started', startTime: options.startTime };
    this.spanId = own?.spanId ?? newSpanId();
    this.traceId = own?.traceId ?? parent?.traceId ?? newTraceId();
    this.root = own?.root ?? (parent instanceof PlatformSpan ? parent.root : undefined);
  }

  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    if (this.status._tag === 'Ended') return;
    const { startTime } = this.status;
    this.status = { _tag: 'Ended', startTime, endTime, exit };
    const root = this.root;
    const parent = Option.getOrUndefined(this.parent);
    if (!root || !parent || !this.sampled) return;
    const call = this.opAndName();
    const dur = millis(endTime - startTime);
    if (root.spans && !root.spans.ended && call.op !== 'traced') {
      const answered = this.attributes.get(HTTP_STATUS);
      const status = typeof answered === 'number' ? answered : undefined;
      // `HttpClient` ends its span as failed for a 4xx or 5xx: its status says so already.
      const failed = status === undefined && wentWrong(call.op, exit);
      tally(root.spans.calls, { ...call, ms: dur, failed, status });
    }
    emitSpan(root, {
      ts: Number(endTime / 1_000_000n),
      trace: root.trace,
      ...call,
      dur,
      status: Exit.isSuccess(exit) ? 'ok' : 'error',
      span: this.spanId,
      parent: parent.spanId,
      start: millis(startTime - root.startedAt),
    });
  }

  attribute(key: string, value: unknown): void {
    if (this.status._tag === 'Ended') return;
    this.attributes.set(key, value);
  }

  event(): void {}

  addLinks(links: ReadonlyArray<Tracer.SpanLink>): void {
    if (this.status._tag === 'Ended') return;
    this.links.push(...links);
  }

  /** Whether this is an `HttpClient` call's span, which is its outgoing `fetch`. */
  get isHttpClient(): boolean {
    return this.kind === 'client' && typeof this.attributes.get(HTTP_URL) === 'string';
  }

  private opAndName(): { op: string; name?: string } {
    const op = this.attributes.get(OP);
    if (typeof op === 'string') {
      const name = this.attributes.get(NAME);
      return typeof name === 'string' ? { op, name } : { op };
    }
    if (this.isHttpClient) {
      const method = this.attributes.get(HTTP_METHOD);
      const url = this.attributes.get(HTTP_URL);
      return {
        op: 'fetch',
        name: fetchName(typeof method === 'string' ? method : 'GET', typeof url === 'string' ? url : ''),
      };
    }
    return { op: 'traced', name: this.name };
  }
}

/**
 * Whether a call that ended in `exit` counts as an error of what it was made to. A document that is
 * already there, or isn't, is the database's answer (its only typed failures: the rest are
 * defects), and a call that was interrupted was given up on, not refused.
 */
const wentWrong = (op: string, exit: Exit.Exit<unknown, unknown>): boolean =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.some((r) => Cause.isDieReason(r) || (Cause.isFailReason(r) && !op.startsWith('db.')));

/** Milliseconds, to a tenth. */
const millis = (nanos: bigint) => Math.round(Number(nanos) / 100_000) / 10;

/** `GET api.example.com`: an outgoing call by method and host, never its path or query (secrets). */
function fetchName(method: string, url: string): string {
  try {
    return `${method.toUpperCase()} ${new URL(url).host}`;
  } catch {
    return 'fetch';
  }
}

/** Makes every Effect span a `PlatformSpan`. `observability` installs it. */
export const platformTracer: Tracer.Tracer = Tracer.make({ span: (options) => new PlatformSpan(options) });

/** The span of a request or job itself: the parent of its spans, written by `endRoot` as its line. */
export function rootSpan(ctx: RootContext): PlatformSpan {
  return new PlatformSpan(
    {
      name: ctx.job ?? 'request',
      parent: Option.none(),
      annotations: Context.empty(),
      links: [],
      startTime: ctx.startedAt,
      kind: ctx.job ? 'consumer' : 'server',
      root: true,
      sampled: true,
    },
    { spanId: ctx.span, traceId: ctx.trace, root: ctx },
  );
}

/**
 * An SDK call as a span: `op` (`db.get`) and the resource it touched
 * (`todos`). Its spans are what the trace views and `calls` count.
 */
export const sdkSpan =
  (op: string, name?: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, Exclude<R, Tracer.ParentSpan>> =>
    Effect.withSpan(self, op, {
      kind: 'client',
      attributes: name === undefined ? { [OP]: op } : { [OP]: op, [NAME]: name },
    });

// ---------------------------------------------------------------- fetch spans

let fetchPatched = false;
let originalFetch: typeof fetch | undefined;

/** The span a `fetch` called now runs under: the calling fiber's, else its request's or job's. */
function callerSpan(): { readonly parent: Tracer.AnySpan; readonly clock: Clock.Clock } | undefined {
  const fiber = Fiber.getCurrent();
  if (fiber) {
    const parent = Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
    return parent ? { parent, clock: fiber.getRef(Clock.Clock) } : undefined;
  }
  const ctx = currentContext();
  return ctx ? { parent: rootSpan(ctx), clock: Clock.Clock.defaultValue() } : undefined;
}

/**
 * Records outgoing `fetch` calls (method and host only) as spans under the
 * span that made them. Effect's `FetchHttpClient` reads `globalThis.fetch` on
 * each request, so its calls go through here too; an `HttpClient` call is
 * already its own span (`PlatformSpan.isHttpClient`), so it isn't counted twice.
 */
export function installFetchInstrumentation(): void {
  if (fetchPatched || typeof globalThis.fetch !== 'function') return;
  fetchPatched = true;
  originalFetch = globalThis.fetch;
  const original = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const caller = callerSpan();
    if (!caller || (caller.parent instanceof PlatformSpan && caller.parent.isHttpClient))
      return original(input, init);
    const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const span = new PlatformSpan({
      name: 'fetch',
      parent: Option.some(caller.parent),
      annotations: Context.empty(),
      links: [],
      startTime: caller.clock.currentTimeNanosUnsafe(),
      kind: 'client',
      root: false,
      sampled: caller.parent.sampled,
    });
    span.attribute(OP, 'fetch');
    span.attribute(NAME, fetchName(method, url));
    const end = (exit: Exit.Exit<unknown, unknown>) => span.end(caller.clock.currentTimeNanosUnsafe(), exit);
    return original(input, init).then(
      (response) => {
        span.attribute(HTTP_STATUS, response.status);
        end(Exit.void);
        return response;
      },
      (error: unknown) => {
        end(Exit.die(error));
        throw error;
      },
    );
  };
}

/**
 * `fetch` without the span wrapper, for SDK calls that record their own span
 * (`realtime.publish`), so a trace doesn't show the same request twice.
 */
export function uninstrumentedFetch(): typeof fetch {
  return fetchPatched && originalFetch ? originalFetch : globalThis.fetch;
}

/** Undo the `fetch` patch (tests). */
export function uninstallFetchInstrumentation(): void {
  if (fetchPatched && originalFetch) {
    globalThis.fetch = originalFetch;
    fetchPatched = false;
  }
}
