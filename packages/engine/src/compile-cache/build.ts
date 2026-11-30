import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import module from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, posix, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { crc32 } from 'node:zlib';
import { appendToZip, entryData, readZip } from './zip.ts';

/**
 * The compile cache builder: what foundation's `platform-compile-cache`
 * function runs, and the layout the bundle's entry (the CLI's `ENTRY_SHIM`)
 * reads.
 *
 * A deploy hands it a server or worker zip from `plat build` and gets the zip
 * back with a V8 code cache of each module the bundle loads before it answers
 * (`main.mjs` and its static imports), in Node's compile cache format, under
 * `.compile-cache/<Node's cache tag>/`. The entry turns Node's compile cache
 * on there before it loads the bundle, so V8 reads that code instead of
 * compiling it again.
 *
 * - None of the bundle runs: each module is only compiled
 *   (`vm.SourceTextModule`). Node's loader makes a module's code cache right
 *   after compiling it too, the same way, so it's the same cache. No app code
 *   runs here, so none sees anyone's credentials, not even the builder's.
 * - It runs on the functions' runtime (nodejs24.x, arm64): a cache works only
 *   for the Node build and V8 flags that made it, which the tag names. Lambda
 *   sizes the heap flags to each function's memory, which V8 leaves out of
 *   the tag (the same from 128 to 3,008 MB, November 2026), so one build
 *   serves a worker and its handlers' functions of other sizes alike.
 * - It holds no permissions: it reads the bundle and writes the result through
 *   URLs the deploy presigns for that bundle only.
 * - A cache is code the function will run, so no build can reach another's:
 *   each runs in a process of its own (`handler`).
 * - Node's file format is Node's own, so the builder first has Node cache a
 *   probe module, and builds nothing if what Node wrote isn't what it would.
 */

export const COMPILE_CACHE_FUNCTION = 'platform-compile-cache';
/** Where a bundle carries its cache: `<dir>/<tag>/<Node's file for each module>`. */
export const SHIPPED_CACHE_DIR = '.compile-cache';
/** The directory, under the temp directory, a function's entry turns the cache on in. */
export const RUNTIME_CACHE_DIR = 'platform-compile-cache';
/** The module the entry loads, and where the builder starts. */
export const BUNDLE_MAIN = 'main.mjs';

/** Lambda's: the task (the zip, read-only) and the temp directory. */
const TASK_ROOT = '/var/task';
const TMP_DIR = '/tmp';

const MAGIC = 0x8adfdbb2;
/** `CachedCodeType::kESM`. */
const ESM = 1;

export interface CompileCacheRequest {
  v: 1;
  /** Presigned GET of the bundle's zip. */
  source: string;
  /** Presigned PUT of the zip with its cache. */
  target: string;
}

export type CompileCacheResult =
  | { ok: true; tag: string; modules: number; bytes: number; ms: number }
  | { ok: false; reason: string };

/**
 * The builder function's handler: one build per process. Once the deploy has
 * the answer (posted to Lambda's runtime API here) the process exits, and
 * Lambda runs the next build in a new one, killing whatever this one left
 * running. Only `/tmp` outlives it, so each process empties it first. Lambda
 * logs each exit as a `Runtime.ExitError`; the caller gets the answer.
 */
export async function handler(
  request: CompileCacheRequest,
  context: { awsRequestId: string },
): Promise<never> {
  // Emptying /tmp anywhere but in the builder's own sandbox would be a disaster.
  const runtimeApi = process.env.AWS_LAMBDA_RUNTIME_API;
  if (!runtimeApi || !process.env.LAMBDA_TASK_ROOT)
    throw new Error(`${COMPILE_CACHE_FUNCTION} runs only in Lambda`);
  return buildOnce(request, {
    tmp: TMP_DIR,
    respond: `http://${runtimeApi}/2018-06-01/runtime/invocation/${context.awsRequestId}/response`,
    exit: (code) => process.exit(code),
  });
}

/** `handler`'s life, with Lambda's parts given: what to empty first, where to answer, how to end. */
export async function buildOnce(
  request: CompileCacheRequest,
  life: { tmp: string; respond: string; exit: (code: number) => never },
): Promise<never> {
  for (const entry of readdirSync(life.tmp)) rmSync(join(life.tmp, entry), { recursive: true, force: true });
  const result = await build(request);
  try {
    await fetch(life.respond, { method: 'POST', body: JSON.stringify(result) });
  } finally {
    life.exit(0);
  }
}

/** One build: the bundle at `request.source`, with its cache, to `request.target`. Never throws. */
export async function build(request: CompileCacheRequest): Promise<CompileCacheResult> {
  const started = performance.now();
  try {
    if (request?.v !== 1) throw new Error('unknown request version');
    const { tag } = await nodeFormat();
    const zip = await transfer(request.source, { method: 'GET' });
    const built = addCompileCache(zip, tag);
    await transfer(request.target, { method: 'PUT', body: built.zip });
    return {
      ok: true,
      tag,
      modules: built.modules,
      bytes: built.bytes,
      ms: Math.round(performance.now() - started),
    };
  } catch (e) {
    const cause = e instanceof Error && e.cause instanceof Error ? `: ${e.cause.message}` : '';
    return { ok: false, reason: e instanceof Error ? `${e.message}${cause}` : String(e) };
  }
}

async function transfer(
  url: string,
  init: { method: 'GET' | 'PUT'; body?: Uint8Array },
): Promise<Uint8Array> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`${init.method} of the bundle answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** `vm.SourceTextModule` as the builder uses it (@types/node leaves out `createCachedData`). */
type CompiledModuleConstructor = new (
  source: string,
  options: { identifier: string },
) => { createCachedData(): Uint8Array; readonly moduleRequests: ReadonlyArray<{ specifier: string }> };

/**
 * The bundle zip with its compile cache added for Node cache tag `tag`. Throws
 * when there's nothing to add it to: a bundle from before the entry that reads
 * it (no `main.mjs`), or one that already has one.
 */
export function addCompileCache(
  zip: Uint8Array,
  tag: string,
): { zip: Uint8Array; modules: number; bytes: number } {
  const { SourceTextModule } = vm as unknown as { SourceTextModule?: CompiledModuleConstructor };
  if (!SourceTextModule) throw new Error('the builder needs --experimental-vm-modules');
  const dir = readZip(zip);
  if ([...dir.entries.keys()].some((n) => n.startsWith(`${SHIPPED_CACHE_DIR}/`)))
    throw new Error('the bundle already has a compile cache');
  if (!dir.entries.has(BUNDLE_MAIN))
    throw new Error(`the bundle has no ${BUNDLE_MAIN}: its CLI predates the compile cache`);
  const cacheDir = posix.join(TMP_DIR, RUNTIME_CACHE_DIR, tag);
  const files: Array<[string, Uint8Array]> = [];
  const seen = new Set<string>();
  const visit = (name: string) => {
    const entry = dir.entries.get(name);
    if (seen.has(name) || !entry) return;
    seen.add(name);
    const source = new TextDecoder().decode(entryData(zip, entry));
    const path = posix.join(TASK_ROOT, name);
    const compiled = new SourceTextModule(source, { identifier: pathToFileURL(path).href });
    const file = cacheFileName(posix.relative(cacheDir, path));
    files.push([`${SHIPPED_CACHE_DIR}/${tag}/${file}`, cacheFile(source, compiled.createCachedData())]);
    for (const { specifier } of compiled.moduleRequests)
      if (specifier.startsWith('./') || specifier.startsWith('../'))
        visit(posix.normalize(posix.join(posix.dirname(name), specifier)));
  };
  visit(BUNDLE_MAIN);
  return {
    zip: appendToZip(zip, dir, files),
    modules: files.length,
    bytes: files.reduce((n, [, data]) => n + data.length, 0),
  };
}

/** Node's name for a module's cache file: a hash of its type and its path from the cache directory. */
export function cacheFileName(pathFromCacheDir: string): string {
  const key = crc32(Buffer.concat([Buffer.from([ESM]), Buffer.from(pathFromCacheDir, 'utf8')]));
  return key.toString(16).padStart(8, '0');
}

/** A cache file as Node writes one: magic, source size and hash, cache size and hash, the cache. */
export function cacheFile(source: string, cache: Uint8Array): Uint8Array {
  const code = Buffer.from(source, 'utf8');
  const out = Buffer.alloc(20 + cache.length);
  out.writeUInt32LE(MAGIC, 0);
  out.writeUInt32LE(code.length, 4);
  out.writeUInt32LE(cache.length, 8);
  out.writeUInt32LE(crc32(code), 12);
  out.writeUInt32LE(crc32(cache), 16);
  out.set(cache, 20);
  return out;
}

let format: Promise<{ tag: string }> | undefined;

/**
 * This Node's cache tag, once it has shown it writes cache files as
 * `cacheFileName` and `cacheFile` do: it caches a probe module laid out as a
 * function's (`<root>/var/task`, the cache under `<root>/tmp`), and its file
 * must have the name and header they give. Once per process: Node turns its
 * compile cache on only once.
 */
export function nodeFormat(): Promise<{ tag: string }> {
  format ??= (async () => {
    const root = mkdtempSync(join(tmpdir(), 'compile-cache-check-'));
    const task = join(root, 'var', 'task');
    mkdirSync(task, { recursive: true });
    const probe = join(task, 'probe.mjs');
    const source = 'export const probe = 1;\n';
    writeFileSync(probe, source);
    const enabled = module.enableCompileCache({
      directory: join(root, 'tmp', RUNTIME_CACHE_DIR),
      portable: true,
    });
    const dir = module.getCompileCacheDir();
    if (enabled.status !== module.constants.compileCacheStatus.ENABLED || !dir)
      throw new Error(
        `Node's compile cache is unavailable: ${enabled.message ?? 'already enabled elsewhere'}`,
      );
    await import(pathToFileURL(probe).href);
    module.flushCompileCache();
    const written = readdirSync(dir);
    if (
      !writesAsNode({ pathFromCacheDir: relative(dir, probe), source }, written, (f) =>
        readFileSync(join(dir, f)),
      )
    )
      throw new Error(`Node ${process.version} writes its compile cache in a format this builder doesn't`);
    return { tag: basename(dir) };
  })();
  return format;
}

/**
 * Whether what Node wrote for a probe module (the names in its cache
 * directory, and a way to read one) is the one file `cacheFileName` names,
 * with the header `cacheFile` gives it.
 */
export function writesAsNode(
  probe: { pathFromCacheDir: string; source: string },
  written: readonly string[],
  read: (file: string) => Uint8Array,
): boolean {
  const name = cacheFileName(probe.pathFromCacheDir);
  if (written.length !== 1 || written[0] !== name) return false;
  const bytes = Buffer.from(read(name));
  const code = Buffer.from(probe.source, 'utf8');
  return (
    bytes.length >= 20 &&
    bytes.readUInt32LE(0) === MAGIC &&
    bytes.readUInt32LE(4) === code.length &&
    bytes.readUInt32LE(8) === bytes.length - 20 &&
    bytes.readUInt32LE(12) === crc32(code) &&
    bytes.readUInt32LE(16) === crc32(bytes.subarray(20))
  );
}
