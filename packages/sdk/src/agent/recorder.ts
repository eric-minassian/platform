/**
 * The replay recorder's browser entry: its own content-hashed file
 * (`page.<hash>.js`), which the agent adds to the page only for sessions the
 * ingest says to record. It hands the agent its start function through
 * `window.__platform` (`protocol.ts`).
 *
 * Privacy: every input is masked, `[data-plat-mask]` masks an element's text,
 * `[data-plat-block]` leaves an element out, and canvases, fonts, images'
 * pixels and cross-origin frames aren't recorded. On an `e2ee` stage
 * (`maskText`) no text is: every element masks its own, and `textMasker`
 * masks what rrweb's selectors can't reach.
 */
import { record } from '@rrweb/record';
import type { AgentCall, PlatformGlobal, RecorderStart } from './protocol.ts';
import { type RecordedEvent, startRecorder } from './replay.ts';

interface RecorderGlobals {
  __platform?: PlatformGlobal;
  readonly CompressionStream?: new (format: 'gzip') => unknown;
  readonly Blob: new (parts: string[]) => { stream(): { pipeThrough(transform: unknown): unknown } };
  readonly Response: new (body: unknown) => { arrayBuffer(): Promise<ArrayBuffer> };
  fetch(url: string, init: Record<string, unknown>): Promise<unknown>;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  addEventListener(type: string, fn: () => void, capture?: boolean): void;
  readonly document: {
    readonly visibilityState: string;
    addEventListener(type: string, fn: () => void): void;
  };
}

try {
  const g = globalThis as unknown as RecorderGlobals;
  const Gzip = g.CompressionStream;
  if (Gzip) {
    const start: RecorderStart = (sid, seq, options) =>
      startRecorder(
        {
          record: (emit, { maskText }) =>
            record<RecordedEvent>({
              emit,
              maskAllInputs: true,
              maskTextSelector: maskText ? '*' : '[data-plat-mask]',
              blockSelector: '[data-plat-block]',
              recordCanvas: false,
              recordCrossOriginIframes: false,
              collectFonts: false,
              inlineImages: false,
            }),
          now: () => Date.now(),
          setTimeout: (fn, ms) => g.setTimeout(fn, ms),
          clearTimeout: (handle) => g.clearTimeout(handle),
          gzip: async (text) =>
            new Uint8Array(
              await new g.Response(new g.Blob([text]).stream().pipeThrough(new Gzip('gzip'))).arrayBuffer(),
            ),
          post: (url, body, keepalive) => g.fetch(url, { method: 'POST', body, keepalive }),
          onHidden: (fn) => {
            g.document.addEventListener('visibilitychange', () => {
              if (g.document.visibilityState === 'hidden') fn();
            });
            g.addEventListener('pagehide', fn, true);
          },
        },
        sid,
        seq,
        options,
      );
    const call: AgentCall = ['recorder', start];
    const q = (g.__platform ??= []);
    q.push(call);
  }
} catch {}
