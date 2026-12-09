/**
 * Session replay's uploads, over an injected `RecorderEnv` (tests drive it
 * without rrweb or a browser). Every 10 s the buffered rrweb events go up as
 * one gzipped JSON array to `REPLAY_PATH`; the page being hidden sends what's
 * buffered at once, with keepalive when it fits the browser's quota. A page
 * records for at most `BEACON_LIMITS.replayMs`, across its SPA views.
 */
import { BEACON_LIMITS, REPLAY_PATH, REPLAY_SEQ_PER_PAGE } from '@ericminassian/platform-core/analytics';
import type { RecorderOptions } from './protocol.ts';

export const CHUNK_MS = 10_000;
/** Keepalive requests share 64 KiB in flight; a final chunk over this goes without it. */
export const KEEPALIVE_BYTES = 60_000;

export interface RecordedEvent {
  readonly timestamp: number;
}

export interface RecorderEnv {
  /**
   * Starts rrweb, masking every text node it can when `maskText`; returns the
   * function that stops it, or undefined when it couldn't start.
   */
  record(emit: (event: RecordedEvent) => void, options: { maskText: boolean }): (() => void) | undefined;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  gzip(text: string): Promise<Uint8Array>;
  post(url: string, body: Uint8Array, keepalive: boolean): Promise<unknown>;
  /** Calls `fn` each time the page is hidden (and on pagehide). */
  onHidden(fn: () => void): void;
}

/**
 * Records session `sid`, numbering chunks from `seq`; returns the function
 * that stops it. With `maskText`, every event goes through `textMasker`.
 */
export function startRecorder(
  env: RecorderEnv,
  sid: string,
  seq: number,
  options: RecorderOptions = {},
): () => void {
  const maskText = options.maskText === true;
  const mask = maskText ? textMasker() : undefined;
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

  const stopRecording = env.record(
    (event) => {
      if (!stopped) buffer.push(mask ? mask(event) : event);
    },
    { maskText },
  );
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

// ---------------------------------------------------------------------------
// Masking every text (`data-mask="text"`, an `e2ee` stage)

/** rrweb's event, incremental source and node types this reads (`@rrweb/types`, rrweb-snapshot). */
const FULL_SNAPSHOT = 2;
const INCREMENTAL = 3;
const MUTATION = 0;
const INPUT = 5;
const ELEMENT = 2;
const TEXT = 3;
const CDATA = 4;
const COMMENT = 5;

/** Elements whose text is code, not words: rrweb keeps a `<style>`'s CSS and a placeholder for a `<script>`. */
const CODE_ELEMENTS = new Set(['style', 'script']);

/** Attributes whose values are words a person reads or hears. */
export const TEXT_ATTRIBUTES: ReadonlySet<string> = new Set([
  'title',
  'alt',
  'placeholder',
  'label',
  'value',
  'abbr',
  'download',
  'aria-label',
  'aria-description',
  'aria-valuetext',
  'aria-roledescription',
  'aria-placeholder',
  'aria-braillelabel',
  'aria-brailleroledescription',
]);

/** As rrweb masks: each character but whitespace becomes `*`, so the layout replays. */
const masked = (text: string) => text.replace(/\S/g, '*');

interface SerializedNode {
  readonly type: number;
  readonly id: number;
  readonly tagName?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly textContent?: string;
  readonly childNodes?: readonly SerializedNode[];
}

interface MutationData {
  readonly source: number;
  readonly texts?: ReadonlyArray<{ readonly id: number; readonly value: string | null }>;
  readonly attributes?: ReadonlyArray<{
    readonly id: number;
    readonly attributes: Readonly<Record<string, unknown>>;
  }>;
  readonly adds?: ReadonlyArray<{ readonly parentId: number; readonly node: SerializedNode }>;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

function maskAttributes(attributes: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(attributes))
    out[name] = typeof value === 'string' && TEXT_ATTRIBUTES.has(name.toLowerCase()) ? masked(value) : value;
  return out;
}

/**
 * Masks what rrweb records of a page's words, whatever its selectors miss:
 * `maskTextSelector` looks only at a text node's parent element, so text right
 * inside a shadow root (in the first snapshot, added later, or changed) would
 * be recorded, and it never masks attributes. Every text node, comment and
 * text change but a `<style>`'s or `<script>`'s, every input's value, and
 * the attributes in `TEXT_ATTRIBUTES` come out as `*`s; the page's structure,
 * classes and other attributes stay. Copies what it changes: rrweb keeps the
 * nodes it emits.
 *
 * One per recording: it remembers which nodes are a `<style>`'s or a
 * `<script>`'s text, to tell later changes to them apart.
 */
export function textMasker(): (event: RecordedEvent) => RecordedEvent {
  const codeElements = new Set<number>();
  const codeTexts = new Set<number>();

  const node = (n: SerializedNode, inCode: boolean): SerializedNode => {
    if (n.type === TEXT || n.type === CDATA || n.type === COMMENT) {
      if (inCode && n.type === TEXT) {
        codeTexts.add(n.id);
        return n;
      }
      return typeof n.textContent === 'string' ? { ...n, textContent: masked(n.textContent) } : n;
    }
    const code = n.type === ELEMENT && CODE_ELEMENTS.has(String(n.tagName).toLowerCase());
    if (code) codeElements.add(n.id);
    return {
      ...n,
      ...(n.attributes ? { attributes: maskAttributes(n.attributes) } : {}),
      ...(n.childNodes ? { childNodes: n.childNodes.map((c) => node(c, code)) } : {}),
    };
  };

  const mutation = (d: MutationData): MutationData => ({
    ...d,
    ...(d.adds
      ? { adds: d.adds.map((a) => ({ ...a, node: node(a.node, codeElements.has(a.parentId)) })) }
      : {}),
    ...(d.texts
      ? {
          texts: d.texts.map((t) =>
            t.value === null || codeTexts.has(t.id) ? t : { ...t, value: masked(t.value) },
          ),
        }
      : {}),
    ...(d.attributes
      ? { attributes: d.attributes.map((a) => ({ ...a, attributes: maskAttributes(a.attributes) })) }
      : {}),
  });

  return (event) => {
    const e = event as RecordedEvent & { readonly type?: unknown; readonly data?: unknown };
    if (!isObject(e.data)) return event;
    if (e.type === FULL_SNAPSHOT && isObject(e.data.node)) {
      // A snapshot describes the page anew: what was code before may not be now.
      codeElements.clear();
      codeTexts.clear();
      return { ...e, data: { ...e.data, node: node(e.data.node as unknown as SerializedNode, false) } };
    }
    if (e.type !== INCREMENTAL) return event;
    if (e.data.source === MUTATION) return { ...e, data: mutation(e.data as unknown as MutationData) };
    if (e.data.source === INPUT && typeof e.data.text === 'string')
      return { ...e, data: { ...e.data, text: masked(e.data.text) } };
    return event;
  };
}
