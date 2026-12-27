import { format } from 'node:util';
import {
  type ErrorEvent,
  errorFingerprint,
  JOB_PAYLOAD_LOG_CHARS,
  JOB_SAID_CHARS,
  SLOW_TRACE_MS,
  type TelemetryEvent,
  type TelemetryKind,
  traceSampled,
  type Vital,
  vitalRating,
} from '@ericminassian/platform-core';
import { Clock, Context, Effect, Fiber, Layer, Predicate } from 'effect';
import { Bindings, PlatformEnv } from './bindings.ts';
import {
  currentContext,
  type HeldSpans,
  RequestContext,
  type RootContext,
  type Sink,
  type SpanFields,
} from './context.ts';
import { callTallies } from './tallies.ts';

/**
 * Telemetry writer. Every line is one core `TelemetryEvent` as JSON on stdout
 * (Lambda ships stdout to CloudWatch Logs; the account-level subscription
 * filter forwards `_p: 1` lines to the telemetry processor). Under `plat dev`
 * (`PLATFORM_LOG_PRETTY=1`) lines are printed compactly for humans instead.
 * Nothing here may ever throw into app code.
 *
 * A request's or job's spans are held until it ends (`endRoot`), which writes
 * them only when they're worth their bytes; see core's `TRACE_SAMPLE_RATE`.
 */

export type { Sink } from './context.ts';

// Captured before console is patched so telemetry never recurses through it.
const rawWrite = process.stdout.write.bind(process.stdout);

/** Lines on stdout: JSON for the pipeline, or for people under `plat dev`. */
export const stdoutSink = (who: Pick<Sink, 'app' | 'stage' | 'rev'>, pretty: boolean): Sink => ({
  ...who,
  pretty,
  sampled: traceSampled,
  write: (line) => void rawWrite(`${pretty ? prettyLine(line) : JSON.stringify(line)}\n`),
});

/**
 * Where the current fiber's telemetry goes. Entry points install the stage's
 * (`TelemetryLive`); tests install one that keeps lines (`captureTelemetry`).
 */
export const TelemetrySink = Context.Reference<Sink>('@ericminassian/platform/TelemetrySink', {
  defaultValue: () => stdoutSink({ app: 'unknown', stage: 'unknown', rev: 'unknown' }, false),
});

/** The stage's telemetry on stdout, its lines naming the app, stage and deployment its bindings do. */
export const TelemetryLive: Layer.Layer<never, never, Bindings | PlatformEnv> = Layer.effect(
  TelemetrySink,
  Effect.gen(function* () {
    const b = yield* Bindings;
    const env = yield* PlatformEnv;
    return stdoutSink({ app: b.app, stage: b.stage, rev: b.revision }, env.pretty);
  }),
);

/** The sink for code that runs outside fibers: the request's or job's, else `fallback`. */
export function currentSink(fallback: Sink): Sink {
  const fiber = Fiber.getCurrent();
  if (fiber) return fiber.getRef(TelemetrySink);
  return currentContext()?.sink ?? fallback;
}

type Fields<K extends TelemetryKind> = Omit<
  Extract<TelemetryEvent, { t: K }>,
  '_p' | 'ts' | 'app' | 'stage' | 'rev' | 't'
> & {
  ts?: number;
};

/** Writes one line to `sink`, with the trace of `ctx` when there is one. */
export function emit<K extends TelemetryKind>(
  sink: Sink,
  ctx: RootContext | undefined,
  t: K,
  fields: Fields<K>,
): void {
  try {
    const event = {
      _p: 1,
      t,
      ts: Date.now(),
      app: sink.app,
      stage: sink.stage,
      rev: sink.rev,
      ...(ctx ? { trace: ctx.trace } : {}),
      ...fields,
    } as unknown as TelemetryEvent;
    if (event.t === 'log' && event.level !== 'debug' && ctx?.job !== undefined) ctx.said = event.msg;
    sink.write(compact(event));
  } catch {
    // never throw from telemetry
  }
}

/** `emit` from Effect code: the fiber's sink and request or job, at its clock's time. */
export const line = <K extends TelemetryKind>(t: K, fields: Fields<K>): Effect.Effect<void> =>
  Effect.withFiber((fiber) => {
    emit(fiber.getRef(TelemetrySink), fiber.getRef(RequestContext), t, {
      ts: fiber.getRef(Clock.Clock).currentTimeMillisUnsafe(),
      ...fields,
    });
    return Effect.void;
  });

/** Leaves out what a reader can tell without it: a `path` that is its `route`, a first `attempt`. */
function compact(event: TelemetryEvent): TelemetryEvent {
  if (event.t === 'req' && event.path === event.route) {
    const { path, ...rest } = event;
    return rest;
  }
  if (event.t === 'job' && event.attempt === 1) {
    const { attempt, ...rest } = event;
    return rest;
  }
  return event;
}

/** A request or job holds at most this many spans; it only counts the rest. */
export const MAX_HELD_SPANS = 500;

/**
 * A finished span of `ctx`'s trace. A request or job (`startRoot`) holds it
 * until `endRoot`; any other context writes it now.
 */
export function emitSpan(ctx: RootContext, span: SpanFields): void {
  const held = ctx.spans;
  if (!held || held.keep || ctx.sink.pretty) return emit(ctx.sink, ctx, 'span', span);
  // One that ends after its request or job (work it didn't wait for) follows the choice made then.
  if (held.ended) return;
  if (held.lines.length < MAX_HELD_SPANS) held.lines.push(span);
  else {
    held.unwritten += 1;
    held.unwrittenMs += span.dur;
  }
}

/** Keeps a request's or job's spans: writes those it holds, and the rest as they end. */
function keepSpans(ctx: RootContext, held: HeldSpans): void {
  held.keep = true;
  for (const span of held.lines) emit(ctx.sink, ctx, 'span', span);
  held.lines = [];
}

/**
 * Ends the request or job `ctx` is the root of (`startRoot`) by writing its
 * `req` or `job` line. Its spans are written first if it failed (a 5xx, a
 * failed job, or an `err` line while it ran), took `SLOW_TRACE_MS` or longer,
 * or its trace is sampled; otherwise they're dropped and the line counts them
 * (`calls`, `callMs`). The line names its own `span` id only when spans that
 * point to it are written.
 */
export function endRoot<K extends 'req' | 'job'>(
  ctx: RootContext,
  t: K,
  fields: Fields<K> & { readonly status: number | 'ok' | 'error'; readonly dur: number },
): void {
  const held = ctx.spans;
  if (!held) return emit(ctx.sink, ctx, t, { ...fields, span: ctx.span });
  if (!held.ended) {
    held.ended = true;
    const failed = typeof fields.status === 'number' ? fields.status >= 500 : fields.status === 'error';
    if (failed || fields.dur >= SLOW_TRACE_MS || ctx.sink.sampled(ctx.trace)) keepSpans(ctx, held);
    for (const span of held.lines) {
      held.unwritten += 1;
      held.unwrittenMs += span.dur;
    }
    held.lines = [];
  }
  const uses = callTallies(held.calls, held.flags);
  emit(ctx.sink, ctx, t, {
    ...fields,
    ...(held.keep || ctx.sink.pretty ? { span: ctx.span } : {}),
    // The caller's span (a page view): the trace draws this request under it.
    ...(ctx.parent ? { parent: ctx.parent } : {}),
    ...(held.unwritten > 0 ? { calls: held.unwritten, callMs: Math.round(held.unwrittenMs) } : {}),
    ...(uses ? { uses } : {}),
  });
}

/** `text` in at most `max` characters, never ending in half of one. */
const cut = (text: string, max: number) => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');

/** A job line's `said`: what the run failed with, else the last thing it logged. */
export function jobSaid(ctx: RootContext, error?: Error): { said?: string } {
  const text = error ? `${error.name}: ${error.message}` : ctx.said;
  // Read off the start: a message can be a page long, and only its first line's worth is kept.
  const said =
    text &&
    cut(
      text
        .slice(0, JOB_SAID_CHARS * 4)
        .replace(/\s+/g, ' ')
        .trim(),
      JOB_SAID_CHARS,
    );
  return said ? { said } : {};
}

/** A job line's `payload`: what the run was given, as JSON. */
export function jobPayload(value: unknown): { payload?: string; payloadCut?: true } {
  // Given as JSON, so it's JSON again; `undefined` (a cron's) has none.
  const json = JSON.stringify(value) as string | undefined;
  if (json === undefined) return {};
  return json.length <= JOB_PAYLOAD_LOG_CHARS
    ? { payload: json }
    : { payload: cut(json, JOB_PAYLOAD_LOG_CHARS), payloadCut: true };
}

/** Writes an `err` line for a thrown value, keeping the spans of the request or job it happened in. */
export function emitError(
  sink: Sink,
  ctx: RootContext | undefined,
  err: unknown,
  source: ErrorEvent['source'],
  extra: { route?: string; job?: string; ts?: number } = {},
): void {
  const e = toError(err);
  const held = ctx?.spans;
  if (ctx && held && !held.keep) keepSpans(ctx, held);
  emit(sink, ctx, 'err', {
    source,
    name: e.name,
    message: e.message,
    ...(e.stack ? { stack: e.stack } : {}),
    ...extra,
    fingerprint: errorFingerprint(e.name, e.message, e.stack),
  });
}

/** `emitError` from Effect code. */
export const errorLine = (
  err: unknown,
  source: ErrorEvent['source'],
  extra: { route?: string; job?: string } = {},
): Effect.Effect<void> =>
  Effect.withFiber((fiber) => {
    emitError(fiber.getRef(TelemetrySink), fiber.getRef(RequestContext), err, source, {
      ts: fiber.getRef(Clock.Clock).currentTimeMillisUnsafe(),
      ...extra,
    });
    return Effect.void;
  });

export function toError(err: unknown): Error {
  if (err instanceof Error) return err;
  return new Error(Predicate.isString(err) ? err : safeStringify(err));
}

/** Where an error happened, for its `err` line: the request's route or the job. */
export function jobOrRoute(ctx: RootContext | undefined): { route?: string; job?: string } {
  if (!ctx) return {};
  return { ...(ctx.route ? { route: ctx.route } : {}), ...(ctx.job ? { job: ctx.job } : {}) };
}

// ---------------------------------------------------------------- console capture

type Level = 'debug' | 'info' | 'warn' | 'error';

let consolePatched = false;
const originalConsole: Partial<Record<keyof Console, unknown>> = {};

/**
 * Routes console.* through telemetry so app logs carry the trace id, to the
 * sink of whatever calls it: a fiber's, a request's or job's, else `fallback`.
 */
export function installConsoleCapture(fallback: Sink): void {
  if (consolePatched) return;
  consolePatched = true;
  const map: Array<[keyof Console, Level]> = [
    ['log', 'info'],
    ['info', 'info'],
    ['debug', 'debug'],
    ['warn', 'warn'],
    ['error', 'error'],
  ];
  for (const [method, level] of map) {
    originalConsole[method] = console[method];
    (console as unknown as Record<string, (...a: unknown[]) => void>)[method] = (...args: unknown[]) => {
      emit(currentSink(fallback), currentContext(), 'log', { level, msg: format(...args) });
    };
  }
}

/** Undo console patching (tests). */
export function uninstallConsoleCapture(): void {
  if (!consolePatched) return;
  for (const [k, v] of Object.entries(originalConsole))
    (console as unknown as Record<string, unknown>)[k] = v;
  consolePatched = false;
}

// ---------------------------------------------------------------- pretty printing

const COLORS = {
  dim: '\x1b[2m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  reset: '\x1b[0m',
};

/** One telemetry line for humans (`PLATFORM_LOG_PRETTY=1`). */
export function prettyLine(e: TelemetryEvent): string {
  const time = new Date(e.ts).toISOString().slice(11, 23);
  const c = (color: keyof typeof COLORS, s: string) => `${COLORS[color]}${s}${COLORS.reset}`;
  switch (e.t) {
    case 'req': {
      const color = e.status >= 500 ? 'red' : e.status >= 400 ? 'yellow' : 'green';
      return `${c('dim', time)} ${c(color, String(e.status))} ${e.method} ${e.path ?? e.route} ${c('dim', `${e.dur}ms${e.cold ? ' cold' : ''}`)}`;
    }
    case 'err': {
      const where = e.source === 'browser' && e.path ? ` ${c('dim', `(browser ${e.path})`)}` : '';
      return `${c('dim', time)} ${c('red', `✖ ${e.name}: ${e.message}`)}${where}${e.stack ? `\n${c('dim', e.stack.split('\n').slice(1, 6).join('\n'))}` : ''}`;
    }
    case 'job':
      return `${c('dim', time)} ${c(e.status === 'ok' ? 'cyan' : 'red', `${e.kind}:${e.name}`)} ${e.status} ${c('dim', duration(e.dur))}`;
    case 'span':
      return c(
        'dim',
        `${time}   ↳ ${e.op}${e.name ? ` ${e.name}` : ''} ${e.dur}ms${e.status === 'error' ? ' error' : ''}`,
      );
    case 'log': {
      const { _p, t, ts, app, stage, rev, trace, span: _s, parent, level, msg, ...rest } = e;
      const extra = Object.keys(rest).length ? ` ${c('dim', safeStringify(rest))}` : '';
      const color = level === 'error' ? 'red' : level === 'warn' ? 'yellow' : 'reset';
      return `${c('dim', time)} ${c(color, msg)}${extra}`;
    }
    case 'metric':
      return c('dim', `${time} metric ${e.name}=${e.value}${e.unit ? ` ${e.unit}` : ''}`);
    case 'limit':
      return e.ok ? c('dim', `${time} limit ${e.name} ok`) : c('yellow', `${time} limit ${e.name} over`);
    case 'env': {
      const detail = e.initMs !== undefined ? ` (${e.initMs}ms)` : '';
      return c('dim', `${time} ${e.runtime} ${e.event}${detail}`);
    }
    case 'view': {
      const timing = [e.ttfb !== undefined && `ttfb ${e.ttfb}ms`, e.fcp !== undefined && `fcp ${e.fcp}ms`]
        .filter(Boolean)
        .join(' ');
      return `${c('dim', time)} ${c('cyan', 'view')} ${e.path} ${c('dim', `#${e.n}${timing ? ` ${timing}` : ''}`)}`;
    }
    case 'leave': {
      const vitals = (['lcp', 'inp', 'cls'] as const satisfies readonly Vital[])
        .filter((v) => e[v] !== undefined)
        .map((v) => {
          const value = e[v]!;
          const rating = vitalRating(v, value);
          const text = `${v} ${v === 'cls' ? value : `${value}ms`}${rating === 'good' ? '' : ` (${e[`${v}El`] ?? rating})`}`;
          return rating === 'poor'
            ? c('red', text)
            : rating === 'needs-improvement'
              ? c('yellow', text)
              : c('dim', text);
        });
      const frustration = [e.rage && `${e.rage} rage`, e.dead && `${e.dead} dead`].filter(Boolean).join(' ');
      return `${c('dim', `${time} leave ${e.path} ${duration(e.ms)}`)}${vitals.length ? ` ${vitals.join(' ')}` : ''}${frustration ? ` ${c('yellow', frustration)}` : ''}`;
    }
    case 'track':
      return `${c('dim', time)} ${c('cyan', `track ${e.name}`)}${e.props ? ` ${c('dim', safeStringify(e.props))}` : ''}${c('dim', e.src === 'server' ? ' (server)' : '')}`;
    case 'call':
      return `${c('dim', time)} ${c('red', `✖ ${e.method} ${e.route} ${e.status || e.reason}`)} ${c('dim', `${e.ms}ms (browser)`)}`;
    case 'exposure':
      return c('dim', `${time} flag ${e.flag}=${e.variant}${e.src === 'server' ? ' (server)' : ''}`);
    case 'replay':
      return c('dim', `${time} replay #${e.seq} ${Math.round(e.bytes / 1024)} KB`);
    case 'coll': {
      const { name, partition, sort, indexes } = e.def;
      const key = [...partition, ...sort].join(' + ');
      return c('dim', `${time} collection ${name} by ${key}${indexes.map((i) => `, ${i.name}`).join('')}`);
    }
    default:
      return e satisfies never;
  }
}

/** `12.3ms`, `4.2s`, `3m 05s`. */
function duration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m ${String(Math.floor((ms % 60_000) / 1_000)).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
