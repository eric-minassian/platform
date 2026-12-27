import { execFile } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { buildApp, ENTRY_SHIM } from '../src/build.ts';
import { CliError } from '../src/util/output.ts';
import { zipFileNames } from '../src/util/zip.ts';
import { copyFixture, SDK_STUBS, tempDir } from './helpers.ts';

describe('buildApp', () => {
  it('produces server, worker, static and manifest artifacts', async () => {
    const root = copyFixture('basic-app');
    const { manifest, files, steps } = await buildApp({
      cwd: root,
      resolveOverrides: SDK_STUBS,
      quiet: true,
    });

    // What the deployment says about its build, in this order whichever part finished first.
    const size = String.raw`\d+(\.\d)? k?B`;
    const code = expect.stringMatching(new RegExp(`^${size} of code, ${size} zipped$`)) as unknown;
    const ms = expect.any(Number) as unknown;
    expect(steps).toEqual([
      { name: 'server', ms, note: code },
      { name: 'worker', ms, note: code },
      {
        name: 'static',
        ms,
        note: expect.stringMatching(new RegExp(`^2 files, ${size} zipped$`)) as unknown,
      },
    ]);

    expect(manifest.name).toBe('basic-app');
    expect(Object.keys(files).toSorted()).toEqual([
      'manifest.json',
      'server.zip',
      'static.zip',
      'worker.zip',
    ]);
    for (const p of Object.values(files)) expect(p.startsWith(root)).toBe(true);

    const bundle = ['index.mjs', 'main.mjs', 'main.mjs.map'];
    expect(zipFileNames(readFileSync(files['server.zip']!))).toEqual(bundle);
    expect(zipFileNames(readFileSync(files['worker.zip']!))).toEqual(bundle);
    expect(zipFileNames(readFileSync(files['static.zip']!))).toEqual(['assets/app.js', 'index.html']);

    const server = readFileSync(join(root, '.plat/build/server/main.mjs'), 'utf8');
    expect(server).toContain('hello from basic-app'); // app code bundled in
    expect(server).toContain('createRequire'); // CJS interop banner
    const worker = readFileSync(join(root, '.plat/build/worker/main.mjs'), 'utf8');
    expect(worker).toMatch(/export\s*\{[^}]*handler/);
    expect(readFileSync(join(root, '.plat/build/server/index.mjs'), 'utf8')).toBe(ENTRY_SHIM);

    const built = JSON.parse(readFileSync(files['manifest.json']!, 'utf8')) as {
      manifest: { name: string };
      resolved: { worker: { entry: string } };
      build: { files: string[] };
    };
    expect(built.manifest.name).toBe('basic-app');
    expect(built.resolved.worker.entry).toBe('src/worker.ts');
    expect(built.build.files).toEqual(['server.zip', 'worker.zip', 'static.zip']);
  });

  it('builds one server bundle that listens as a Web Function and exports a request-mode handler', async () => {
    const root = copyFixture('basic-app');
    await buildApp({ cwd: root, resolveOverrides: SDK_STUBS, quiet: true, minify: false, only: ['server'] });
    const bundle = pathToFileURL(join(root, '.plat/build/server/main.mjs')).href;
    const g = globalThis as { __platStubHandler?: unknown };
    const endpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT;
    try {
      delete process.env.AWS_LAMBDA_HTTP_ENDPOINT;
      g.__platStubHandler = undefined;
      const request = (await import(`${bundle}?request`)) as { handler?: { requestMode?: unknown } };
      expect(request.handler?.requestMode).toBeDefined();
      expect(g.__platStubHandler).toBeUndefined();

      process.env.AWS_LAMBDA_HTTP_ENDPOINT = '127.0.0.1:9001';
      const instance = (await import(`${bundle}?instance`)) as { handler?: unknown };
      expect(instance.handler).toBeUndefined();
      // Each import evaluates its own copy of the bundle, app included.
      expect(typeof g.__platStubHandler).toBe(typeof request.handler?.requestMode);
      expect(g.__platStubHandler).toBeDefined();
    } finally {
      if (endpoint === undefined) delete process.env.AWS_LAMBDA_HTTP_ENDPOINT;
      else process.env.AWS_LAMBDA_HTTP_ENDPOINT = endpoint;
    }
  });

  it('hands the server wrapper web.headers, which it puts on the 4xx and 5xx the edge can’t', async () => {
    const root = copyFixture('basic-app');
    const config = join(root, 'plat.config.ts');
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace(
        'spa: true }',
        "spa: true, headers: { 'Permissions-Policy': 'camera=()' } }",
      ),
    );
    await buildApp({ cwd: root, resolveOverrides: SDK_STUBS, quiet: true, minify: false, only: ['server'] });
    const g = globalThis as { __platStubServeOptions?: unknown };
    await import(`${pathToFileURL(join(root, '.plat/build/server/index.mjs')).href}?headers`);
    expect(g.__platStubServeOptions).toEqual({ headers: { 'Permissions-Policy': 'camera=()' } });
  });

  it('the worker bundle exports a handler that dispatches to the definition', async () => {
    const root = copyFixture('basic-app');
    await buildApp({ cwd: root, resolveOverrides: SDK_STUBS, quiet: true, minify: false, only: ['worker'] });
    const mod = (await import(join(root, '.plat/build/worker/index.mjs'))) as {
      handler: (event: unknown) => Promise<unknown>;
    };
    expect(await mod.handler({ ping: 1 })).toEqual({ handled: ['queues', 'crons'], event: { ping: 1 } });
  });

  it('splits dynamic imports into chunks beside index.mjs, each with its map, which the zip carries', async () => {
    const root = copyFixture('basic-app');
    writeFileSync(
      join(root, 'src/report.ts'),
      'export const report = (path: string) => `report for ${path}`;\n',
    );
    writeFileSync(
      join(root, 'src/server.ts'),
      [
        'export default {',
        '  fetch: async (req: Request): Promise<Response> => {',
        "    const { report } = await import('./report.ts');",
        '    return new Response(report(new URL(req.url).pathname));',
        '  },',
        '};',
        '',
      ].join('\n'),
    );
    const { files } = await buildApp({
      cwd: root,
      resolveOverrides: SDK_STUBS,
      quiet: true,
      only: ['server'],
    });
    const names = zipFileNames(readFileSync(files['server.zip']!));
    const chunk = names.find((n) => /^report-[A-Z0-9]+\.mjs$/.test(n))!;
    expect(chunk).toBeDefined();
    expect(names).toEqual(
      ['index.mjs', 'main.mjs', 'main.mjs.map', chunk, `${chunk}.map`].toSorted((a, b) => a.localeCompare(b)),
    );
    expect(readFileSync(join(root, '.plat/build/server/main.mjs'), 'utf8')).not.toContain('report for');

    // Lambda's `index.handler` loads the entry, and the chunk when the request needs it.
    const endpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT;
    try {
      delete process.env.AWS_LAMBDA_HTTP_ENDPOINT;
      const bundle = pathToFileURL(join(root, '.plat/build/server/main.mjs')).href;
      const mod = (await import(`${bundle}?split`)) as {
        handler: { requestMode: { fetch: (req: Request) => Promise<Response> } };
      };
      const res = await mod.handler.requestMode.fetch(new Request('https://app.example.com/june'));
      expect(await res.text()).toBe('report for /june');
    } finally {
      if (endpoint !== undefined) process.env.AWS_LAMBDA_HTTP_ENDPOINT = endpoint;
    }

    // A rebuild leaves no chunk of the last one behind.
    writeFileSync(
      join(root, 'src/report.ts'),
      'export const report = (path: string) => `summary of ${path}`;\n',
    );
    const again = await buildApp({ cwd: root, resolveOverrides: SDK_STUBS, quiet: true, only: ['server'] });
    expect(
      zipFileNames(readFileSync(again.files['server.zip']!)).filter((n) => n.endsWith('.mjs')),
    ).toHaveLength(3);
  });

  /** A server whose request `import()`s package `pkg` and answers what its `hello` export says. */
  const lazyPackageApp = (pkg: string, files: Record<string, string>) => {
    const root = copyFixture('basic-app');
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, 'node_modules', pkg, path)), { recursive: true });
      writeFileSync(join(root, 'node_modules', pkg, path), text);
    }
    writeFileSync(
      join(root, 'src/server.ts'),
      [
        'export default {',
        '  fetch: async (): Promise<Response> => {',
        `    const { hello } = await import('${pkg}');`,
        '    return new Response(hello());',
        '  },',
        '};',
        '',
      ].join('\n'),
    );
    return root;
  };

  const answer = async (root: string, tag: string) => {
    const endpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT;
    try {
      delete process.env.AWS_LAMBDA_HTTP_ENDPOINT;
      const bundle = pathToFileURL(join(root, '.plat/build/server/main.mjs')).href;
      const mod = (await import(`${bundle}?${tag}`)) as {
        handler: { requestMode: { fetch: (req: Request) => Promise<Response> } };
      };
      return await (await mod.handler.requestMode.fetch(new Request('https://app.example.com/'))).text();
    } finally {
      if (endpoint !== undefined) process.env.AWS_LAMBDA_HTTP_ENDPOINT = endpoint;
    }
  };

  it('loads a dual package’s ES build on demand, named exports and all (the AWS SDK’s shape)', async () => {
    const root = lazyPackageApp('dual', {
      'package.json': JSON.stringify({ name: 'dual', main: 'cjs.js', module: 'esm.js' }),
      'cjs.js': "exports.hello = () => 'from cjs';\n",
      'esm.js': "export const hello = () => 'from esm';\n",
    });
    const { files } = await buildApp({
      cwd: root,
      resolveOverrides: SDK_STUBS,
      quiet: true,
      only: ['server'],
    });
    expect(zipFileNames(readFileSync(files['server.zip']!)).filter((n) => n.endsWith('.mjs'))).toHaveLength(
      3,
    );
    expect(await answer(root, 'dual')).toBe('from esm');
  });

  it('bundles without splitting when it `import()`s a CommonJS-only package, keeping its named exports', async () => {
    const root = lazyPackageApp('@acme/legacy', {
      'package.json': JSON.stringify({ name: '@acme/legacy', main: 'index.js' }),
      'index.js': "exports.hello = () => 'from cjs';\n",
    });
    const lines: string[] = [];
    const { files } = await buildApp({
      cwd: root,
      resolveOverrides: SDK_STUBS,
      only: ['server'],
      log: (line) => lines.push(line),
    });
    expect(zipFileNames(readFileSync(files['server.zip']!))).toEqual([
      'index.mjs',
      'main.mjs',
      'main.mjs.map',
    ]);
    expect(lines).toContain('bundled without code splitting: import() of CommonJS @acme/legacy');
    expect(await answer(root, 'legacy')).toBe('from cjs');
  });

  it('reads static imports of Node built-ins as CommonJS, leaving their lazy exports unread, and import() to Node', async () => {
    const root = copyFixture('basic-app');
    writeFileSync(
      join(root, 'src/server.ts'),
      [
        "import { createServer } from 'node:http';",
        "import * as fs from 'node:fs';",
        "import process from 'process';",
        "import { join } from 'path';",
        'export default {',
        '  fetch: async (): Promise<Response> => {',
        "    const { EOL } = await import('node:os');",
        '    const seen = [typeof createServer, typeof fs.readFileSync, typeof process.cwd, join("a", "b")];',
        '    return new Response([...seen, JSON.stringify(EOL)].join(" "));',
        '  },',
        '};',
        '',
      ].join('\n'),
    );
    await buildApp({ cwd: root, resolveOverrides: SDK_STUBS, quiet: true, only: ['server'] });
    const dir = join(root, '.plat/build/server');
    const code = readdirSync(dir)
      .filter((f) => f.endsWith('.mjs'))
      .map((f) => readFileSync(join(dir, f), 'utf8'))
      .join('\n');
    expect(code).not.toMatch(/\bfrom\s*"(?:node:)?(?:http|fs|process|path)"/);
    expect(code).toContain('process.getBuiltinModule("node:http")');
    expect(code).toContain('process.getBuiltinModule("process")');
    expect(code).toMatch(/import\("node:os"\)/);
    expect(await answer(root, 'builtins')).toBe('function function function a/b "\\n"');
    // Node's own facade for node:http reads its WebSocket export, which loads undici.
    const { stdout } = await node(
      `await import(${JSON.stringify(pathToFileURL(join(dir, 'main.mjs')).href)});
       console.log(process.moduleLoadList.some((m) => m.includes('undici')));`,
    );
    expect(stdout.trim()).toBe('false');
  });

  it('fails when any part fails, once the others are done', async () => {
    const root = copyFixture('basic-app');
    writeFileSync(
      join(root, 'plat.config.ts'),
      [
        'export default {',
        "  name: 'basic-app',",
        "  web: { server: 'src/server.ts', static: 'public', build: 'exit 3' },",
        '  queues: { jobs: {} },',
        '};',
        '',
      ].join('\n'),
    );
    await expect(buildApp({ cwd: root, resolveOverrides: SDK_STUBS, quiet: true })).rejects.toThrow(
      /`exit 3` exited with code 3/,
    );
    // The bundles ran meanwhile and finished.
    expect(zipFileNames(readFileSync(join(root, '.plat/build/server.zip')))).toContain('index.mjs');
    expect(zipFileNames(readFileSync(join(root, '.plat/build/worker.zip')))).toContain('index.mjs');
  });

  it('is deterministic for the same inputs', async () => {
    const root = copyFixture('basic-app');
    const a = await buildApp({ cwd: root, resolveOverrides: SDK_STUBS, quiet: true });
    const first = readFileSync(a.files['static.zip']!);
    const b = await buildApp({ cwd: root, resolveOverrides: SDK_STUBS, quiet: true });
    expect(Buffer.compare(first, readFileSync(b.files['static.zip']!))).toBe(0);
  });

  it('leaves the control plane’s API out of an app, which would evaluate it on every cold start', async () => {
    const { metafile } = await build({
      absWorkingDir: fileURLToPath(new URL('../../../templates/app/', import.meta.url)),
      entryPoints: ['src/server.ts', 'src/worker.ts'],
      outdir: 'out',
      bundle: true,
      splitting: true,
      format: 'esm',
      platform: 'node',
      write: false,
      metafile: true,
      external: ['@aws-sdk/*', '@smithy/*'],
    });
    const bundled = Object.values(metafile.outputs).flatMap(({ inputs }) =>
      Object.entries(inputs).flatMap(([file, { bytesInOutput }]) => (bytesInOutput > 0 ? [file] : [])),
    );
    const core = (module: string) =>
      expect.stringMatching(new RegExp(`/core/src/${module}\\.ts$`)) as unknown;
    expect(bundled).toContainEqual(core('manifest'));
    for (const module of ['api', 'platform-api', 'analytics-api'])
      expect(bundled).not.toContainEqual(core(module));
  });

  it('explains missing entries', async () => {
    const root = copyFixture('basic-app');
    rmSync(join(root, 'src/worker.ts'));
    const err = await buildApp({ cwd: root, resolveOverrides: SDK_STUBS, quiet: true }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).message).toMatch(
      /worker entry src\/worker\.ts does not exist \(needed for queue jobs, cron tick\)/,
    );
  });

  it('rejects auth without a server', async () => {
    const root = copyFixture('basic-app');
    writeFileSync(
      join(root, 'plat.config.ts'),
      "export default { name: 'basic-app', auth: true, web: { static: 'public' } };\n",
    );
    await expect(buildApp({ cwd: root, quiet: true })).rejects.toBeInstanceOf(CliError);
  });

  it('reports bundling errors with file and line', async () => {
    const root = copyFixture('basic-app');
    writeFileSync(
      join(root, 'src/server.ts'),
      "import { nope } from './missing.ts';\nexport default nope;\n",
    );
    await expect(
      buildApp({ cwd: root, resolveOverrides: SDK_STUBS, quiet: true, only: ['server'] }),
    ).rejects.toThrow(/bundling failed:[\s\S]*missing\.ts/);
  });
});

/** Runs ES module `script` in a Node of its own (Node turns its compile cache on once per process). */
function node(
  script: string,
  opts: { env?: Record<string, string>; flags?: string[] } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) =>
    execFile(
      process.execPath,
      [...(opts.flags ?? []), '--input-type=module', '-e', script],
      { encoding: 'utf8', env: { ...process.env, ...opts.env }, timeout: 60_000 },
      (error, stdout, stderr) =>
        error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve({ stdout, stderr }),
    ),
  );
}

describe('the entry and the compile cache a deploy ships', () => {
  const builder = pathToFileURL(
    createRequire(import.meta.url).resolve('@ericminassian/platform-engine/compile-cache'),
  ).href;

  /**
   * The basic app's server bundle laid out as Lambda lays out a function (`<root>/var/task`, the
   * temp directory `<root>/tmp`), with its zip there too.
   */
  async function deployedBundle() {
    const app = copyFixture('basic-app');
    const { files } = await buildApp({
      cwd: app,
      resolveOverrides: SDK_STUBS,
      quiet: true,
      only: ['server'],
    });
    const root = tempDir('plat-compile-cache-');
    const task = join(root, 'var', 'task');
    cpSync(join(app, '.plat/build/server'), task, { recursive: true });
    mkdirSync(join(root, 'tmp'));
    mkdirSync(join(root, 'builder'));
    return { root, task, zip: files['server.zip']! };
  }

  /** What the builder adds to `zip`, as it would in Lambda, unpacked into `task`. Answers the tag. */
  async function shipCache(root: string, task: string, zip: string): Promise<string> {
    const { stdout } = await node(
      `import { addCompileCache, nodeFormat } from '${builder}';
       import { readFileSync, writeFileSync } from 'node:fs';
       const { tag } = await nodeFormat();
       writeFileSync('${join(root, 'shipped.zip')}', addCompileCache(readFileSync('${zip}'), tag).zip);
       console.log(tag);`,
      {
        flags: ['--experimental-vm-modules', '--disable-warning=ExperimentalWarning'],
        env: { TMPDIR: join(root, 'builder') },
      },
    );
    for (const [name, data] of Object.entries(unzipSync(readFileSync(join(root, 'shipped.zip'))))) {
      mkdirSync(dirname(join(task, name)), { recursive: true });
      writeFileSync(join(task, name), data);
    }
    return stdout.trim();
  }

  /** Lambda's start: the entry loaded, its handler called once; with Node's word on each cache file. */
  const start = (root: string, task: string) =>
    node(
      `const { handler } = await import(${JSON.stringify(pathToFileURL(join(task, 'index.mjs')).href)});
       const res = await handler.requestMode.fetch(new Request('https://app.example.com/june'));
       const m = process.getBuiltinModule('module');
       console.log(JSON.stringify({ body: await res.text(), cacheDir: m.getCompileCacheDir() ?? null }));`,
      {
        env: { TMPDIR: join(root, 'tmp'), NODE_DEBUG_NATIVE: 'COMPILE_CACHE', AWS_LAMBDA_HTTP_ENDPOINT: '' },
      },
    ).then(({ stdout, stderr }) => ({
      ...(JSON.parse(stdout) as { body: string; cacheDir: string | null }),
      accepted: [...stderr.matchAll(/V8 code cache for ESM \S+\/([^/\s]+) was accepted/g)].map((m) => m[1]),
      // Compiled with the cache on, but without a usable file for it.
      compiled: [
        ...stderr.matchAll(/V8 code cache for ESM \S+\/([^/\s]+) was (?:rejected|not initialized)/g),
      ].map((m) => m[1]),
    }));

  it('loads the bundle as it is without a shipped cache, and leaves Node’s compile cache off', async () => {
    const { root, task } = await deployedBundle();
    expect(await start(root, task)).toEqual({
      body: 'hello from basic-app /june',
      cacheDir: null,
      accepted: [],
      compiled: [],
    });
    expect(readdirSync(join(root, 'tmp'))).toEqual([]);
  });

  it('turns the cache on before the bundle loads, and Node takes the shipped files for it', async () => {
    const { root, task, zip } = await deployedBundle();
    const tag = await shipCache(root, task, zip);
    const started = await start(root, task);
    expect(started).toMatchObject({ body: 'hello from basic-app /june', compiled: [] });
    expect(started.cacheDir).toBe(join(root, 'tmp', 'platform-compile-cache', tag));
    expect(started.accepted).toContain('main.mjs');
    // Linked, not copied: Node reads the task's own files.
    const shipped = readdirSync(join(task, '.compile-cache', tag));
    expect(shipped.length).toBeGreaterThan(0);
    for (const f of shipped) expect(lstatSync(join(started.cacheDir!, f)).isSymbolicLink()).toBe(true);
  });

  it('only loses the speed-up with a cache another Node build made, or one that’s corrupt', async () => {
    const other = await deployedBundle();
    const tag = await shipCache(other.root, other.task, other.zip);
    cpSync(
      join(other.task, '.compile-cache', tag),
      join(other.task, '.compile-cache', 'v0.0.0-arm64-00000000-0'),
      {
        recursive: true,
      },
    );
    rmSync(join(other.task, '.compile-cache', tag), { recursive: true });
    const elsewhere = await start(other.root, other.task);
    expect(elsewhere).toMatchObject({ body: 'hello from basic-app /june', accepted: [] });
    expect(elsewhere.compiled).toContain('main.mjs');
    const linked = (dir: string) => readdirSync(dir).filter((f) => lstatSync(join(dir, f)).isSymbolicLink());
    expect(linked(elsewhere.cacheDir!)).toEqual([]);

    const corrupt = await deployedBundle();
    const shipped = join(
      corrupt.task,
      '.compile-cache',
      await shipCache(corrupt.root, corrupt.task, corrupt.zip),
    );
    for (const f of readdirSync(shipped)) {
      const bytes = readFileSync(join(shipped, f));
      for (let i = 20; i < bytes.length; i += 7) bytes[i] = bytes[i]! ^ 0xff;
      writeFileSync(join(shipped, f), bytes);
    }
    const started = await start(corrupt.root, corrupt.task);
    expect(started).toMatchObject({ body: 'hello from basic-app /june', accepted: [] });
    expect(started.compiled).toContain('main.mjs');
  });
});
