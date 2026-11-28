/**
 * Session replay's uploads, over an injected `RecorderEnv` (tests drive it
 * without rrweb or a browser). Every 10 s the buffered rrweb events go up as
 * one gzipped JSON array to `REPLAY_PATH`; the page being hidden sends what's
 * buffered at once, with keepalive when it fits the browser's quota. A page
 * records for at most `BEACON_LIMITS.replayMs`, across its SPA views.
 */
import { BEACON_LIMITS, REPLAY_PATH, REPLAY_SEQ_PER_PAGE } from '@ericminassian/platform-core/analytics';

export const CHUNK_MS = 10_000;
/** Keepalive requests share 64 KiB in flight; a final chunk over this goes without it. */
export const KEEPALIVE_BYTES = 60_000;

export interface RecordedEvent {
  readonly timestamp: number;
}

export interface RecorderEnv {
  /** Starts rrweb; returns the function that stops it, or undefined when it couldn't start. */
  record(emit: (event: RecordedEvent) => void): (() => void) | undefined;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  gzip(text: string): Promise<Uint8Array>;
  post(url: string, body: Uint8Array, keepalive: boolean): Promise<unknown>;
  /** Calls `fn` each time the page is hidden (and on pagehide). */
  onHidden(fn: () => void): void;
}

/** Records session `sid`, numbering chunks from `seq`; returns the function that stops it. */
export function startRecorder(env: RecorderEnv, sid: string, seq: number): () => void {
  const startedAt = env.now();
  const last = seq + REPLAY_SEQ_PER_PAGE - 1;
  let next = seq;
  let buffer: RecordedEvent[] = [];
  let stopped = false;
  let timer: unknown;

  const upload = async (events: RecordedEvent[], n: number, final: boolean): Promise<void> => {
    const body = await env.gzip(JSON.stringify(events));
    if (body.byteLength > BEACON_LIMITS.replayChunkBytes) {
      // Split until each half fits; a single event that doesn't is left out.
      if (events.length < 2) return;
      const half = Math.ceil(events.length / 2);
      await upload(events.slice(0, half), n, final);
      if (next <= last) await upload(events.slice(half), next++, final);
      return;
    }
    const url = `${REPLAY_PATH}?sid=${encodeURIComponent(sid)}&seq=${n}&start=${events[0]!.timestamp}`;
    await env.post(url, body, final && body.byteLength <= KEEPALIVE_BYTES);
  };

  const flush = (final: boolean) => {
    if (!buffer.length || next > last) return;
    const events = buffer;
    buffer = [];
    upload(events, next++, final).catch(() => {});
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    env.clearTimeout(timer);
    stopRecording?.();
    flush(true);
  };

  const stopRecording = env.record((event) => {
    if (!stopped) buffer.push(event);
  });
  if (!stopRecording) return () => {};

  const tick = () => {
    if (stopped) return;
    if (env.now() - startedAt >= BEACON_LIMITS.replayMs || next > last) return stop();
    flush(false);
    timer = env.setTimeout(tick, CHUNK_MS);
  };
  timer = env.setTimeout(tick, CHUNK_MS);
  env.onHidden(() => {
    if (!stopped) flush(true);
  });
  return stop;
}
