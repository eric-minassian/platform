import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { builtinModules, isBuiltin } from 'node:module';
import { delimiter, join, resolve } from 'node:path';
import type { ArtifactFile, BuildStep, ResolvedManifest } from '@ericminassian/platform-core';
import {
  BUNDLE_MAIN,
  RUNTIME_CACHE_DIR,
  SHIPPED_CACHE_DIR,
} from '@ericminassian/platform-engine/compile-cache';
import { type BuildOptions as EsbuildOptions, build as esbuild, type Metafile, type Plugin } from 'esbuild';
import { cliVersion, loadProject, type Project } from './project.ts';
import { buildFailureList } from './util/esbuild.ts';
import { CliError, EXIT, formatBytes, step } from './util/output.ts';
import { dirExists, listFiles, zipDirectory } from './util/zip.ts';

export const SDK_SERVER = '@ericminassian/platform/server';
export const SDK_WORKER = '@ericminassian/platform/worker';

export type BuildPart = 'server' | 'worker' | 'static';

export interface BuildOptions {
  cwd: string;
  /** Already-loaded project (skips evaluating plat.config.ts again). */
  project?: Project;
  /** Default `<app>/.plat/build`. */
  outDir?: string;
  /** Skip `web.build` (e.g. `plat dev`, which runs the dev server instead). */
  skipWebBuild?: boolean;
  /** Only build these parts. Default: everything the manifest declares. */
  only?: BuildPart[];
  /**
   * Replace module specifiers during bundling (absolute paths). Tests use it to
   * stand in for the SDK; nothing else should need it.
   */
  resolveOverrides?: Record<string, string>;
  minify?: boolean;
  quiet?: boolean;
  /** Where progress lines go (default: the terminal, unless `quiet`). */
  log?: (line: string) => void;
}

export interface BuildResult {
  manifest: ResolvedManifest;
  /** Absolute paths of the produced artifacts. */
  files: Partial<Record<ArtifactFile, string>>;
  /** What each part took and made. They run at once, so their times overlap. */
  steps: BuildStep[];
}

/**
 * Builds an app into deployable artifacts:
 *  - `server.zip`  → `index.mjs` loading `main.mjs` (+ chunks and maps): the app's fetch handler
 *                    wrapped by the SDK server; it listens as a Web Function and exports `handler`
 *                    for request mode
 *  - `worker.zip`  → `index.mjs` loading `main.mjs` (+ chunks and maps): `export const handler` for
 *                    the worker Lambda
 *  - `static.zip`  → the built frontend
 *  - `manifest.json` → `{ manifest, resolved, build }` (`manifest` is plat.config.ts evaluated to JSON)
 *
 * The server and worker bundles and `web.build` run at once: none reads what another writes.
 */
export async function buildApp(opts: BuildOptions): Promise<BuildResult> {
  const project = opts.project ?? (await loadProject(opts.cwd));
  const { root, manifest, raw } = project;
  const outDir = resolve(opts.outDir ?? join(root, '.plat', 'build'));
  const want = (part: BuildPart) => !opts.only || opts.only.includes(part);
  const log = opts.log ?? (opts.quiet ? () => {} : step);

  validateForBuild(root, manifest);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const files: BuildResult['files'] = {};
  const steps: BuildStep[] = [];
  /** Ends `part`, which began at `start` and leaves `data` as its artifact. */
  const finish = (part: BuildPart, start: number, data: Uint8Array, note: string) => {
    const name = `${part}.zip` as const;
    files[name] = writeZip(outDir, name, data);
    steps.push({
      name: part,
      ms: Math.round(performance.now() - start),
      note: `${note}, ${formatBytes(data.byteLength)} zipped`.slice(0, 200),
    });
  };
  const plugins = opts.resolveOverrides ? [overridePlugin(opts.resolveOverrides)] : [];
  const minify = opts.minify ?? true;

  const server = async () => {
    if (!manifest.web?.server || !want('server')) return;
    const start = performance.now();
    log('bundling server');
    const entry = resolve(root, manifest.web.server);
    // One bundle for both compute modes: a Web Function runs the module (which listens), a
    // request-mode function calls `index.handler`. `web.headers` go in with it: the server adds
    // them to its 4xx and 5xx, which the edge's viewer-response function never sees.
    const headers = manifest.web.headers;
    const options = headers && Object.keys(headers).length ? `, ${JSON.stringify({ headers })}` : '';
    const dir = await bundle({
      root,
      outDir: join(outDir, 'server'),
      contents: `import app from ${JSON.stringify(entry)};\nimport { serve } from ${JSON.stringify(SDK_SERVER)};\nexport const handler = await serve(app${options});\n`,
      plugins,
      minify,
      log,
    });
    finish('server', start, zipDirectory(dir), `${formatBytes(sourceBytes(dir))} of code`);
  };

  const worker = async () => {
    if (!manifest.worker || !want('worker')) return;
    const start = performance.now();
    log('bundling worker');
    const dir = await bundleWorker(root, manifest, join(outDir, 'worker'), { plugins, minify, log });
    finish('worker', start, zipDirectory(dir), `${formatBytes(sourceBytes(dir))} of code`);
  };

  const frontend = async () => {
    if (!manifest.web?.static || !want('static')) return;
    const start = performance.now();
    if (manifest.web.build && !opts.skipWebBuild) {
      log(`building frontend: ${manifest.web.build}`);
      await runCommand(manifest.web.build, root);
    }
    const staticDir = resolve(root, manifest.web.static);
    if (!dirExists(staticDir)) {
      throw new CliError(`web.static directory ${manifest.web.static} does not exist`, {
        hint: manifest.web.build
          ? 'check that web.build writes to web.static'
          : 'add a web.build command or build the frontend first',
        exitCode: EXIT.usage,
      });
    }
    if (!existsSync(join(staticDir, 'index.html')) && manifest.web.spa) {
      throw new CliError(`${manifest.web.static}/index.html is missing but web.spa is true`, {
        exitCode: EXIT.usage,
      });
    }
    const count = listFiles(staticDir).length;
    finish('static', start, zipDirectory(staticDir), `${count} ${count === 1 ? 'file' : 'files'}`);
  };

  // Every part finishes (or fails) before the build does, so a failed one never leaves another
  // still writing into the output.
  const results = await Promise.allSettled([server(), worker(), frontend()]);
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;

  const manifestPath = join(outDir, 'manifest.json');
  writeFileSync(
    manifestPath,
    `${JSON.stringify(
      {
        manifest: raw,
        resolved: manifest,
        build: {
          cli: cliVersion(),
          builtAt: new Date().toISOString(),
          files: ARTIFACT_ORDER.filter((f) => files[f]),
        },
      },
      null,
      2,
    )}\n`,
  );
  files['manifest.json'] = manifestPath;
  return {
    manifest,
    files: Object.fromEntries(ARTIFACT_ORDER.flatMap((f) => (files[f] ? [[f, files[f]]] : []))),
    steps: BUILD_PARTS.flatMap((part) => steps.filter((s) => s.name === part)),
  };
}

const BUILD_PARTS: readonly BuildPart[] = ['server', 'worker', 'static'];

/** The order artifacts are listed in, whichever finished building first. */
const ARTIFACT_ORDER: readonly ArtifactFile[] = ['server.zip', 'worker.zip', 'static.zip', 'manifest.json'];

/** Bundle just the worker into `outDir`: entry, bundle and chunks (used by build and `plat dev`). */
export async function bundleWorker(
  root: string,
  manifest: ResolvedManifest,
  outDir: string,
  opts: { plugins?: Plugin[]; minify?: boolean; log?: (msg: string) => void } = {},
): Promise<string> {
  if (!manifest.worker) throw new Error('manifest has no worker');
  const entry = resolve(root, manifest.worker.entry);
  return bundle({
    root,
    outDir,
    contents: `import def from ${JSON.stringify(entry)};\nimport { createWorkerHandler } from ${JSON.stringify(SDK_WORKER)};\nexport const handler = createWorkerHandler(def);\n`,
    plugins: opts.plugins ?? [],
    minify: opts.minify ?? true,
    ...(opts.log ? { log: opts.log } : {}),
  });
}

/** The code a bundled directory holds, without its source maps. */
const sourceBytes = (dir: string): number =>
  listFiles(dir)
    .filter((f) => f.zipPath.endsWith('.mjs'))
    .reduce((sum, f) => sum + statSync(f.absPath).size, 0);

/** Zip of a bundled directory, for UpdateFunctionCode. */
export function zipBundle(dir: string): Uint8Array {
  return zipDirectory(dir);
}

export function validateForBuild(root: string, manifest: ResolvedManifest): void {
  const problems: string[] = [];
  if (manifest.auth.enabled && !manifest.web?.server)
    problems.push('auth needs web.server (sign-in routes run in the server)');
  if (manifest.web?.server && !existsSync(resolve(root, manifest.web.server))) {
    problems.push(`web.server entry ${manifest.web.server} does not exist`);
  }
  if (manifest.worker && !existsSync(resolve(root, manifest.worker.entry))) {
    problems.push(
      `worker entry ${manifest.worker.entry} does not exist (needed for ${describeWorkerNeeds(manifest)})`,
    );
  }
  if (problems.length)
    throw new CliError(`can't build ${manifest.name}:\n  - ${problems.join('\n  - ')}`, {
      exitCode: EXIT.usage,
    });
}

function describeWorkerNeeds(m: ResolvedManifest): string {
  const parts = [
    ...Object.keys(m.queues).map((q) => `queue ${q}`),
    ...m.events.map((e) => `event ${e}`),
    ...Object.keys(m.crons).map((c) => `cron ${c}`),
  ];
  return parts.join(', ') || 'worker';
}

/**
 * Bundles `contents` into `outDir/main.mjs`, which `index.mjs` (`ENTRY_SHIM`)
 * loads. With `splitting`, each dynamic
 * `import()` becomes a chunk of its own next to it (`<name>-<hash>.mjs`),
 * which Node loads only when that import runs: a cold start reads and
 * compiles what the first request needs, not the whole app. Chunks sit in
 * the same directory so code that finds files next to its own module
 * (`import.meta.url`) finds them wherever it ended up. Each file gets its
 * source map beside it.
 *
 * A split chunk of a CommonJS module exports only `default` (esbuild 0.28),
 * where Node's own `import()` also gives its named exports: `(await
 * import('@aws-sdk/client-s3')).S3Client` would be undefined. So packages
 * resolve to their ES build (`module`) first, as the AWS SDK's and most dual
 * packages have one, and a bundle that still `import()`s a CommonJS module is
 * built again without splitting, where esbuild keeps Node's interop.
 */
async function bundle(o: {
  root: string;
  outDir: string;
  contents: string;
  plugins: Plugin[];
  minify: boolean;
  log?: (msg: string) => void;
}): Promise<string> {
  const options = {
    stdin: { contents: o.contents, resolveDir: o.root, sourcefile: 'platform-entry.ts', loader: 'ts' },
    outdir: o.outDir,
    entryNames: BUNDLE_MAIN.replace(/\.mjs$/, ''),
    chunkNames: '[name]-[hash]',
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    mainFields: ['module', 'main'],
    minify: o.minify,
    sourcemap: 'external',
    sourcesContent: false,
    legalComments: 'none',
    logLevel: 'silent',
    metafile: true,
    // ESM bundles of CJS dependencies still call require(). process.getBuiltinModule
    // (not a static `import 'node:module'`) keeps the bundle loadable in runtimes
    // without node:module, such as the AWS Emulator's Lambda sandbox. Every chunk gets it.
    banner: {
      js: "const require = globalThis.process?.getBuiltinModule?.('module')?.createRequire(import.meta.url);",
    },
    plugins: [...o.plugins, builtinsPlugin()],
    absWorkingDir: o.root,
  } satisfies EsbuildOptions;
  const run = async (splitting: boolean) => {
    // A rebuild into the same directory (`plat dev`) mustn't leave the last build's chunks behind.
    rmSync(o.outDir, { recursive: true, force: true });
    mkdirSync(o.outDir, { recursive: true });
    try {
      return await esbuild({ ...options, splitting });
    } catch (err) {
      throw new CliError(`bundling failed:${buildFailureList(err)}`);
    }
  };
  const split = await run(true);
  const commonJs = dynamicCommonJsImports(split.metafile);
  if (commonJs.length) {
    await run(false);
    o.log?.(`bundled without code splitting: import() of CommonJS ${commonJs.join(', ')}`);
  }
  writeFileSync(join(o.outDir, 'index.mjs'), ENTRY_SHIM);
  return o.outDir;
}

/**
 * The function's entry (`index.handler`; a Web Function's entrypoint). A deploy ships a V8 compile
 * cache of the bundle's modules beside it when it can (engine `compile-cache/`), made by the Node
 * build the function runs, and Node then reads their compiled code instead of compiling them. It
 * has to be on before the bundle loads, hence a module of its own, and in a directory Node can
 * write (the task's is read-only): the shipped files are linked into one in the temp directory.
 * Nothing shipped for this Node build (a runtime update since the deploy, `plat dev`) loads the
 * bundle as before, and Node checks each file it reads (the source's checksum and its own, then
 * V8's version and flags), compiling what it rejects.
 */
export const ENTRY_SHIM = `const p = globalThis.process;
try {
  const fs = p.getBuiltinModule('fs');
  const shipped = import.meta.dirname + '/${SHIPPED_CACHE_DIR}/';
  if (fs.existsSync(shipped)) {
    const m = p.getBuiltinModule('module');
    m.enableCompileCache({ directory: p.getBuiltinModule('os').tmpdir() + '/${RUNTIME_CACHE_DIR}', portable: true });
    const dir = m.getCompileCacheDir();
    const from = shipped + dir.slice(dir.lastIndexOf('/') + 1) + '/';
    if (fs.existsSync(from))
      for (const f of fs.readdirSync(from))
        try {
          fs.symlinkSync(from + f, dir + '/' + f);
        } catch {}
  }
} catch {}
export const { handler } = await import('./${BUNDLE_MAIN}');
`;

/**
 * Reads a static `import` of a Node built-in through `process.getBuiltinModule`, as a CommonJS
 * module, instead of Node's ES module facade, which copies every export when it loads and so runs
 * the lazy ones: `node:http`'s `WebSocket`, `CloseEvent` and `MessageEvent` load undici (~20 ms),
 * `node:process`'s `stdin`, `stdout` and `stderr` open them. esbuild reads a CommonJS module's
 * named imports where they're used. `import()` of one stays Node's, as a split chunk of a
 * CommonJS module would export only `default` (see `bundle`).
 */
export function builtinsPlugin(): Plugin {
  const names = builtinModules.map((m) => m.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|');
  return {
    name: 'plat-builtins',
    setup(b) {
      b.onResolve({ filter: new RegExp(`^(?:node:.+|${names})$`) }, (args) =>
        args.kind === 'import-statement' && isBuiltin(args.path)
          ? { path: args.path, namespace: 'plat-builtin' }
          : undefined,
      );
      b.onLoad({ filter: /.*/, namespace: 'plat-builtin' }, (args) => ({
        contents: `module.exports = process.getBuiltinModule(${JSON.stringify(args.path)});`,
        loader: 'js',
      }));
    },
  };
}

/** Packages (or files) a bundle `import()`s that esbuild read as CommonJS. */
export function dynamicCommonJsImports(metafile: Metafile): string[] {
  const found = new Set<string>();
  for (const input of Object.values(metafile.inputs))
    for (const i of input.imports)
      if (i.kind === 'dynamic-import' && metafile.inputs[i.path]?.format === 'cjs')
        found.add(packageOf(i.path));
  return [...found].toSorted();
}

const packageOf = (path: string): string => {
  const at = path.lastIndexOf('node_modules/');
  if (at === -1) return path;
  const [first, second] = path.slice(at + 'node_modules/'.length).split('/');
  return first?.startsWith('@') ? `${first}/${second}` : (first ?? path);
};

function overridePlugin(map: Record<string, string>): Plugin {
  const keys = Object.keys(map);
  const filter = new RegExp(`^(${keys.map((k) => k.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|')})$`);
  return {
    name: 'plat-resolve-overrides',
    setup(b) {
      b.onResolve({ filter }, (args) => ({ path: map[args.path]! }));
    },
  };
}

function writeZip(outDir: string, name: string, data: Uint8Array): string {
  const p = join(outDir, name);
  writeFileSync(p, data);
  return p;
}

/** Run a manifest shell command with the app's `node_modules/.bin` on PATH. */
export function runCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: withLocalBin(cwd, env),
    });
    child.once('exit', (code) =>
      code === 0 ? resolvePromise() : reject(new CliError(`\`${command}\` exited with code ${code}`)),
    );
    child.once('error', reject);
  });
}

export function withLocalBin(cwd: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, PATH: [join(cwd, 'node_modules', '.bin'), env.PATH ?? ''].join(delimiter) };
}

export function readBuildManifest(outDir: string): unknown {
  return JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'));
}
