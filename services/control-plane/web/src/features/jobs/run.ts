/**
 * What a job's run says of itself, read from its row and its trace: which run it was (what it was
 * given, in a few words), what it ended with, and the part of its trace that's its own.
 */
import type { JobKind, TelemetryEvent, TraceSummary } from '@ericminassian/platform-core';
import { layoutTrace, type TraceSpan } from '#domain/trace';

export type JobEvent = Extract<TelemetryEvent, { readonly t: 'job' }>;

/** The most of a payload's gist: a row cuts it to its column anyway. */
const GIST = 120;

const gistOf = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? `[${value.length}]`
      : typeof value === 'object' && value !== null
        ? '{…}'
        : String(value);

/** A field and its whole value, in JSON that was cut before its end. */
const WHOLE = /"(?:[^"\\]|\\.)*"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|true|false|null)(?=\s*[,}])/g;

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/**
 * What tells one run from another, from what it was given: `{"source":"src_27","reason":"manual"}`
 * is "src_27 · manual". The start of a payload cut short says as much as it has.
 */
export const payloadGist = (payload: string | undefined): string | undefined => {
  if (payload === undefined || payload === '') return undefined;
  const value = parsed(payload);
  const parts =
    value === undefined
      ? [...payload.matchAll(WHOLE)].map((m) => gistOf(parsed(m[1]!)))
      : typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.values(value).map(gistOf)
        : [gistOf(value)];
  const text = parts.filter((part) => part !== '').join(' · ') || payload;
  return text.length > GIST ? `${text.slice(0, GIST)}…` : text;
};

/** What a failed run said: its error's name, and the rest. */
export const errorParts = (said: string): { readonly name?: string; readonly message: string } => {
  const found = /^(?<name>[A-Za-z_$][\w$.]*): (?<message>[\s\S]+)$/.exec(said)?.groups;
  return found === undefined ? { message: said } : { name: found['name']!, message: found['message']! };
};

/** A row's trace and the moment it started, from its id (`requestId`). */
export const runOf = (item: string): { readonly trace: string; readonly at?: number } => {
  const dot = item.lastIndexOf('.');
  const at = dot === -1 ? Number.NaN : Number(item.slice(dot + 1));
  return Number.isFinite(at) && at > 0 ? { trace: item.slice(0, dot), at } : { trace: item };
};

const startOf = (event: JobEvent) => event.ts - event.dur;

/**
 * What the run did, alone: its trace also has the request that queued it, its other tries and what it queued.
 */
export interface Run {
  readonly event: JobEvent;
  readonly events: ReadonlyArray<TelemetryEvent>;
}

export const runIn = (
  events: ReadonlyArray<TelemetryEvent>,
  job: { readonly kind: JobKind; readonly name: string },
  at: number | undefined,
): Run | undefined => {
  const runs = events.filter(
    (e): e is JobEvent => e.t === 'job' && e.kind === job.kind && e.name === job.name,
  );
  // Without a moment, the last try.
  const event =
    at === undefined
      ? runs.toSorted((a, b) => b.ts - a.ts)[0]
      : runs.toSorted((a, b) => Math.abs(startOf(a) - at) - Math.abs(startOf(b) - at))[0];
  if (event === undefined) return undefined;
  const layout = layoutTrace(events);
  const own = new Set<string>();
  const spans: TelemetryEvent[] = [];
  const walk = (span: TraceSpan) => {
    own.add(span.value);
    spans.push(span.event);
    for (const child of span.children ?? []) if (child.event.t !== 'job') walk(child);
  };
  const root = [...layout.byValue.values()].find((span) => span.event === event);
  if (root === undefined) return { event, events: [event] };
  walk(root);
  return {
    event,
    events: [
      ...spans,
      ...layout.lines.filter((l) => l.span !== undefined && own.has(l.span)).map((l) => l.event),
    ],
  };
};

/** "2 of 3", or "2" where the config no longer says how many it gets. */
export const attemptOf = (run: Pick<TraceSummary, 'attempt'>, most: number | undefined): string =>
  most === undefined ? String(run.attempt ?? 1) : `${run.attempt ?? 1} of ${most}`;
