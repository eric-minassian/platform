import { errorFingerprint } from '@ericminassian/platform-core';
/**
 * Browser stacks, made readable and groupable: each frame of the
 * deployment's own scripts is mapped with its source map (`names.sourceMapKey`,
 * moved there by the deploy), and the stack is rewritten in V8's format,
 * which `topFrame` and `errorFingerprint` in core read. Chrome writes
 * `at fn (url:line:col)`, Firefox and Safari `fn@url:line:col`.
 *
 * The fingerprint is taken over mapped frames, and over unmapped ones without
 * their content hash and line:column, so a group survives deploys even when a
 * build has no maps.
 */
import { FlattenMap, type OriginalMapping, originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { Lru } from './lru.ts';

export interface StackFrame {
  fn?: string;
  /** The script's path on the page's own host, or its full URL on another. */
  file: string;
  line: number;
  col: number;
  /** The file is on the page's own host, so the deployment's maps may cover it. */
  own: boolean;
}

const CHROME = /^\s*at (?:async )?(?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/;
const GECKO = /^\s*(?:(.*?)@)?(.+?):(\d+):(\d+)\s*$/;

/** Frames of a browser stack, top first, with the page's host stripped from its own scripts' URLs. */
export function parseStack(stack: string, pageHost: string | undefined, maxFrames = 50): StackFrame[] {
  const frames: StackFrame[] = [];
  for (const raw of stack.split('\n')) {
    if (frames.length >= maxFrames) break;
    const line = raw.trimEnd();
    const m = CHROME.exec(line) ?? (line.includes('@') || /^\s*https?:/.test(line) ? GECKO.exec(line) : null);
    if (!m) continue;
    const [, fn, url, l, c] = m;
    // `eval at …` and native frames carry no script location worth keeping.
    if (!url || url.includes(' ') || url === '<anonymous>' || url === 'native') continue;
    const { file, own } = scriptPath(url, pageHost);
    const name = fn?.trim();
    frames.push({ ...(name ? { fn: name } : {}), file, line: Number(l), col: Number(c), own });
  }
  return frames;
}

function scriptPath(url: string, pageHost: string | undefined): { file: string; own: boolean } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // A bare path: the page's own.
    return { file: url.split(/[?#]/)[0]!, own: url.startsWith('/') };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { file: url, own: false };
  const own = !pageHost || parsed.host === pageHost;
  return own ? { file: parsed.pathname, own } : { file: `${parsed.origin}${parsed.pathname}`, own };
}

export interface MappedFrame extends StackFrame {
  mapped: boolean;
}

/** Reads a source map (raw JSON) by its key; undefined when there's none. */
export type MapSource = (key: string) => Promise<string | undefined>;

/** Max decoded maps' worth of JSON (characters) a warm ingest keeps. */
const MAP_CACHE_CHARS = 64_000_000;
/** Bigger maps aren't read at all: the ingest's memory is small. */
const MAX_MAP_CHARS = 20_000_000;

/** Frames of one error that are mapped; the rest keep their place in the build. */
export const MAPPED_FRAMES = 30;
/** Maps one beacon may read that no warm ingest has cached: a beacon is cheap, and reads aren't. */
export const MAP_READS_PER_BEACON = 8;
/** A map that takes longer is left out for this beacon (and read again for the next one). */
const MAP_READ_TIMEOUT_MS = 2_000;

/** What one beacon may still spend on reading maps (`MAP_READS_PER_BEACON`). */
export interface MapBudget {
  reads: number;
}

/**
 * Symbolication with caches: decoded maps by key (LRU by size), and keys
 * known to have no map (a build without them, or a path that isn't the
 * deployment's), so one missing map costs one read per warm ingest. Reads
 * are bounded per beacon (`MapBudget`) and run in parallel with a timeout.
 */
export class StackMapper {
  readonly #maps = new Lru<string, TraceMap>(10_000, MAP_CACHE_CHARS);
  readonly #missing = new Lru<string, true>(10_000);
  readonly #pending = new Map<string, Promise<TraceMap | undefined>>();

  /** `key` names a script's map (`names.sourceMapKey`); the cache is shared by every deployment. */
  async map(
    frames: readonly StackFrame[],
    key: (file: string) => string,
    read: MapSource,
    budget: MapBudget = { reads: MAP_READS_PER_BEACON },
  ): Promise<MappedFrame[]> {
    const mappable = (f: StackFrame, i: number) => i < MAPPED_FRAMES && f.own && /\.m?js$/.test(f.file);
    const files = [...new Set(frames.filter(mappable).map((f) => f.file))];
    const loaded = new Map(
      await Promise.all(
        files.map(async (file) => [file, await this.#load(key(file), file, read, budget)] as const),
      ),
    );
    const positions = frames.map((f, i): OriginalMapping | undefined => {
      const map = mappable(f, i) ? loaded.get(f.file) : undefined;
      const pos = map
        ? originalPositionFor(map, { line: f.line, column: Math.max(0, f.col - 1) })
        : undefined;
      return pos?.source && pos.line !== null ? pos : undefined;
    });
    return frames.map((f, i): MappedFrame => {
      const pos = positions[i];
      if (!pos) return { ...f, mapped: false };
      // A frame's position is a call, and the name there is what it called: the function of the
      // frame above it (as source-map-support names frames). The minified name is no use.
      const name = positions[i + 1]?.name ?? undefined;
      return {
        ...(name ? { fn: name } : {}),
        file: sourcePath(pos.source!),
        line: pos.line,
        col: pos.column + 1,
        own: true,
        mapped: true,
      };
    });
  }

  async #load(
    cacheKey: string,
    file: string,
    read: MapSource,
    budget: MapBudget,
  ): Promise<TraceMap | undefined> {
    const hit = this.#maps.get(cacheKey);
    if (hit) return hit;
    if (this.#missing.get(cacheKey)) return undefined;
    let pending = this.#pending.get(cacheKey);
    if (!pending) {
      if (budget.reads <= 0) return undefined;
      budget.reads--;
      pending = (async () => {
        const raw = await withTimeout(read(cacheKey), MAP_READ_TIMEOUT_MS);
        // A slow or failed read isn't remembered as missing: the next beacon tries again.
        if (raw === TIMED_OUT) return undefined;
        const map = raw && raw.length <= MAX_MAP_CHARS ? decodeMap(raw, file) : undefined;
        if (map) this.#maps.set(cacheKey, map, raw!.length);
        else this.#missing.set(cacheKey, true);
        return map;
      })().finally(() => this.#pending.delete(cacheKey));
      this.#pending.set(cacheKey, pending);
    }
    return pending;
  }
}

const TIMED_OUT = Symbol('timed out');

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  try {
    return await Promise.race([p.catch((): typeof TIMED_OUT => TIMED_OUT), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function decodeMap(raw: string, file: string): TraceMap | undefined {
  try {
    const json = JSON.parse(raw) as { sections?: unknown; mappings?: unknown };
    // Sources resolve against the map's own place in the build.
    const url = `${file}.map`;
    if (Array.isArray(json.sections)) return FlattenMap(json as never, url);
    return typeof json.mappings === 'string' ? new TraceMap(json as never, url) : undefined;
  } catch {
    return undefined;
  }
}

/** `/assets/../src/App.tsx`, `webpack://app/./src/App.tsx` → `src/App.tsx`. */
function sourcePath(source: string): string {
  return source
    .replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '')
    .replace(/^(?:\.?\/)+/, '')
    .replace(/(?:^|\/)\.\//g, '/')
    .replace(/^\/+/, '');
}

const HASHED = /[.-](?=[A-Za-z0-9_-]*[A-Z0-9])[A-Za-z0-9_-]{8,}(?=\.m?js$)/;

const frameLine = (f: { fn?: string; file: string }, at: string) =>
  `    at ${f.fn ?? '<anonymous>'} (${f.file}${at})`;

/** The stack as written on the `err` line: mapped frames where there were maps, V8's format. */
export function formatStack(name: string, message: string, frames: readonly MappedFrame[]): string {
  return [`${name}: ${message}`, ...frames.map((f) => frameLine(f, `:${f.line}:${f.col}`))].join('\n');
}

/**
 * The group an error belongs to (core `errorFingerprint`): mapped frames as
 * they are, unmapped ones without what changes with every build.
 */
export function browserFingerprint(name: string, message: string, frames: readonly MappedFrame[]): string {
  const stable = frames.map((f) =>
    f.mapped
      ? frameLine(f, `:${f.line}:${f.col}`)
      : frameLine({ ...f, file: f.file.replace(HASHED, '') }, ''),
  );
  return errorFingerprint(name, message, [`${name}: ${message}`, ...stable].join('\n'));
}
