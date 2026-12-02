import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';
import { afterAll, describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { strToU8, unzipSync, zipSync } from 'fflate';
import {
  addCompileCache,
  cacheFile,
  cacheFileName,
  COMPILE_CACHE_FUNCTION,
  SHIPPED_CACHE_DIR,
  writesAsNode,
} from '../src/compile-cache/build.ts';
import { compileCacheJob, compileCacheKey, runtimeVersion } from '../src/compile-cache/deploy.ts';
import { appendToZip, entryData, readZip } from '../src/compile-cache/zip.ts';
import { awsError, type Call, fakeAws, until } from './support.ts';

const byName = (a: string | undefined, b: string | undefined) => (a ?? '').localeCompare(b ?? '');
const BUILD = pathToFileURL(fileURLToPath(new URL('../src/compile-cache/build.ts', import.meta.url))).href;
const scratch = mkdtempSync(join(tmpdir(), 'compile-cache-test-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A bundle as `plat build` lays one out: the entry, the bundle, a static chunk and a lazy one, maps. */
const bundle = () =>
  zipSync({
    'index.mjs': strToU8("export const { handler } = await import('./main.mjs');\n"),
    'main.mjs': strToU8(
      "import { a } from './chunk-a.mjs';\nexport const handler = async () => a + (await import('./lazy.mjs')).b;\n",
    ),
    'main.mjs.map': strToU8('{}'),
    'chunk-a.mjs': strToU8('export const a = 1;\n'),
    'lazy.mjs': strToU8('export const b = 2;\n'),
  });

/**
 * Runs `script` (ES module source) in a Node of its own with the flags the builder runs with, and
 * the temp directory under `root`: Node turns its compile cache on once per process, and the vm
 * modules the builder compiles with need a flag. Asynchronously, so servers in this process answer it.
 */
function inNode(
  script: string,
  root: string,
  env: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string }> {
  mkdirSync(join(root, 'tmp'), { recursive: true });
  return new Promise((resolve, reject) =>
    execFile(
      process.execPath,
      [
        '--experimental-vm-modules',
        '--disable-warning=ExperimentalWarning',
        '--input-type=module',
        '-e',
        script,
      ],
      { encoding: 'utf8', env: { ...process.env, TMPDIR: join(root, 'tmp'), ...env }, timeout: 60_000 },
      (error, stdout, stderr) =>
        error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve({ stdout, stderr }),
    ),
  );
}

describe('the zip the builder adds to', () => {
  it('keeps every entry as it was and adds the new ones after them', () => {
    const zip = bundle();
    const dir = readZip(zip);
    const out = appendToZip(zip, dir, [
      ['.compile-cache/t/0000abcd', new Uint8Array([1, 2, 3])],
      ['.compile-cache/t/1234beef', new Uint8Array(5000).fill(7)],
    ]);
    // The original's entries and their data are the first bytes, unchanged.
    expect(Buffer.compare(out.subarray(0, dir.centralOffset), zip.subarray(0, dir.centralOffset))).toBe(0);
    const files = unzipSync(out);
    expect(Object.keys(files).toSorted(byName)).toEqual(
      [
        '.compile-cache/t/0000abcd',
        '.compile-cache/t/1234beef',
        'chunk-a.mjs',
        'index.mjs',
        'lazy.mjs',
        'main.mjs',
        'main.mjs.map',
      ].toSorted(byName),
    );
    expect([...files['.compile-cache/t/0000abcd']!]).toEqual([1, 2, 3]);
    expect(files['.compile-cache/t/1234beef']!.every((b) => b === 7)).toBe(true);
    expect(new TextDecoder().decode(files['chunk-a.mjs'])).toBe('export const a = 1;\n');
    // And reads back with its own reader.
    const again = readZip(out);
    expect(new TextDecoder().decode(entryData(out, again.entries.get('main.mjs')!))).toContain(
      './chunk-a.mjs',
    );
  });

  it('refuses what isn’t a zip', () => {
    expect(() => readZip(strToU8('not a zip at all, not even close to one'))).toThrow(/not a zip/);
  });
});

describe('Node’s compile cache files, as the builder writes them', () => {
  it('names a module’s file by its type and its path from the cache directory', () => {
    const path = '../../../var/task/main.mjs';
    const expected = crc32(Buffer.concat([Buffer.from([1]), Buffer.from(path)]));
    expect(cacheFileName(path)).toBe(expected.toString(16).padStart(8, '0'));
    expect(cacheFileName(path)).toMatch(/^[0-9a-f]{8}$/);
  });

  it('heads the cache with its magic number, the source’s size and hash, and its own', () => {
    const file = Buffer.from(cacheFile('export {};\n', new Uint8Array([9, 8, 7])));
    expect(file.readUInt32LE(0)).toBe(0x8adfdbb2);
    expect(file.readUInt32LE(4)).toBe(11);
    expect(file.readUInt32LE(8)).toBe(3);
    expect(file.readUInt32LE(12)).toBe(crc32(Buffer.from('export {};\n')));
    expect(file.readUInt32LE(16)).toBe(crc32(Buffer.from([9, 8, 7])));
    expect([...file.subarray(20)]).toEqual([9, 8, 7]);
  });

  it('checks a probe’s file against Node’s, and refuses a name, header or count that differs', () => {
    const probe = { pathFromCacheDir: '../../../var/task/probe.mjs', source: 'export const probe = 1;\n' };
    const name = cacheFileName(probe.pathFromCacheDir);
    const good = cacheFile(probe.source, new Uint8Array([1, 2, 3, 4]));
    expect(writesAsNode(probe, [name], () => good)).toBe(true);
    expect(writesAsNode(probe, ['00000000'], () => good)).toBe(false);
    expect(writesAsNode(probe, [name, 'ffffffff'], () => good)).toBe(false);
    const magic = Buffer.from(good);
    magic.writeUInt32LE(0x12345678, 0);
    expect(writesAsNode(probe, [name], () => magic)).toBe(false);
    expect(writesAsNode({ ...probe, source: 'export const probe = 2;\n' }, [name], () => good)).toBe(false);
    expect(writesAsNode(probe, [name], () => good.subarray(0, 22))).toBe(false);
  });

  it('this Node writes them the same way, and takes what the builder made for the bundle it loads', async () => {
    const root = mkdtempSync(join(scratch, 'node-'));
    writeFileSync(join(root, 'in.zip'), bundle());
    // Built as the builder builds; loaded below as Lambda lays a function out, under `root`.
    const built = await inNode(
      `import { addCompileCache, nodeFormat } from '${BUILD}';
       import { readFileSync, writeFileSync } from 'node:fs';
       const { tag } = await nodeFormat();
       const out = addCompileCache(readFileSync('${join(root, 'in.zip')}'), tag);
       writeFileSync('${join(root, 'out.zip')}', out.zip);
       console.log(JSON.stringify({ tag, modules: out.modules }));`,
      root,
    );
    const { tag, modules } = JSON.parse(built.stdout) as { tag: string; modules: number };
    expect(modules).toBe(2); // main.mjs and the chunk it imports; not the lazy one
    expect(tag).toMatch(new RegExp(`^${process.version}-${process.arch}-[0-9a-f]{8}`));
    const files = unzipSync(readFileSync(join(root, 'out.zip')));
    const task = join(root, 'var', 'task');
    for (const [name, data] of Object.entries(files)) {
      mkdirSync(dirname(join(task, name)), { recursive: true });
      writeFileSync(join(task, name), data);
    }
    expect(readdirSync(join(task, SHIPPED_CACHE_DIR))).toEqual([tag]);
    // Loaded as the entry does: the cache on in the temp directory, the shipped files there.
    const loaded = await inNode(
      `import module from 'node:module';
       import { copyFileSync, readdirSync } from 'node:fs';
       import { tmpdir } from 'node:os';
       module.enableCompileCache({ directory: tmpdir() + '/platform-compile-cache', portable: true });
       const dir = module.getCompileCacheDir();
       const from = '${join(task, SHIPPED_CACHE_DIR)}/' + dir.split('/').pop() + '/';
       for (const f of readdirSync(from)) copyFileSync(from + f, dir + '/' + f);
       const { handler } = await import('${pathToFileURL(join(task, 'main.mjs')).href}');
       console.log(await handler());`,
      root,
      { NODE_DEBUG_NATIVE: 'COMPILE_CACHE' },
    );
    expect(loaded.stdout.trim()).toBe('3');
    const accepted = loaded.stderr.match(/V8 code cache for ESM \S+ was accepted/g) ?? [];
    expect(accepted.map((l) => l.split('/').pop()?.split(' ')[0]).toSorted(byName)).toEqual([
      'chunk-a.mjs',
      'main.mjs',
    ]);
  });
});

describe('the bundles the builder takes', () => {
  it('needs the flag that gives it vm modules', () => {
    expect(() => addCompileCache(bundle(), 'tag')).toThrow(/--experimental-vm-modules/);
  });

  it('refuses a bundle from before the entry that reads the cache, and one that has one', async () => {
    const root = mkdtempSync(join(scratch, 'refuse-'));
    writeFileSync(join(root, 'old.zip'), zipSync({ 'index.mjs': strToU8('export const handler = 1;\n') }));
    writeFileSync(
      join(root, 'cached.zip'),
      zipSync({ 'main.mjs': strToU8(''), [`${SHIPPED_CACHE_DIR}/t/00000000`]: new Uint8Array(1) }),
    );
    const r = await inNode(
      `import { addCompileCache } from '${BUILD}';
       import { readFileSync } from 'node:fs';
       for (const f of ['old.zip', 'cached.zip'])
         try { addCompileCache(readFileSync('${root}/' + f), 'tag'); console.log('built'); }
         catch (e) { console.log(e.message); }`,
      root,
    );
    expect(r.stdout.trim().split('\n')).toEqual([
      'the bundle has no main.mjs: its CLI predates the compile cache',
      'the bundle already has a compile cache',
    ]);
  });
});

describe('a build', () => {
  /** A stand-in for S3's presigned URLs: GET /bundle.zip answers `zip`, PUT /out.zip keeps what it's sent. */
  async function storage(zip: Uint8Array | undefined) {
    const put: Buffer[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'GET' && req.url === '/bundle.zip' && zip)
          res.writeHead(200).end(Buffer.from(zip));
        else if (req.method === 'PUT' && req.url === '/out.zip') {
          put.push(Buffer.concat(chunks));
          res.writeHead(200).end();
        } else res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { base, put, close: () => new Promise((r) => server.close(r)) };
  }

  it('reads the bundle, writes it back with its cache, and answers what it made', async () => {
    const s3 = await storage(bundle());
    try {
      const root = mkdtempSync(join(scratch, 'build-'));
      const r = await inNode(
        `import { build } from '${BUILD}';
         console.log(JSON.stringify(await build({ v: 1, source: '${s3.base}/bundle.zip', target: '${s3.base}/out.zip' })));`,
        root,
      );
      const result = JSON.parse(r.stdout) as { ok: boolean; tag: string; modules: number; bytes: number };
      expect(result).toMatchObject({ ok: true, modules: 2 });
      expect(s3.put).toHaveLength(1);
      const names = Object.keys(unzipSync(s3.put[0]!));
      expect(names.filter((n) => n.startsWith(`${SHIPPED_CACHE_DIR}/${result.tag}/`))).toHaveLength(2);
    } finally {
      await s3.close();
    }
  });

  it('answers why it made nothing, and writes nothing, when it can’t read the bundle or build it', async () => {
    const missing = await storage(undefined);
    const old = await storage(zipSync({ 'index.mjs': strToU8('export const handler = 1;\n') }));
    try {
      const root = mkdtempSync(join(scratch, 'fail-'));
      const r = await inNode(
        `import { build } from '${BUILD}';
         for (const [source, target] of [['${missing.base}/bundle.zip', '${missing.base}/out.zip'], ['${old.base}/bundle.zip', '${old.base}/out.zip']])
           console.log(JSON.stringify(await build({ v: 1, source, target })));
         console.log(JSON.stringify(await build({ v: 2 })));`,
        root,
      );
      expect(
        r.stdout
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as unknown),
      ).toEqual([
        { ok: false, reason: 'GET of the bundle answered 404' },
        { ok: false, reason: 'the bundle has no main.mjs: its CLI predates the compile cache' },
        { ok: false, reason: 'unknown request version' },
      ]);
      expect([...missing.put, ...old.put]).toEqual([]);
    } finally {
      await Promise.all([missing.close(), old.close()]);
    }
  });

  it('empties the temp directory first, answers the runtime API, then ends its process', async () => {
    const s3 = await storage(bundle());
    const answered: string[] = [];
    const runtime = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        answered.push(`${req.method} ${req.url} ${body}`);
        res.writeHead(202).end();
      });
    });
    await new Promise<void>((r) => runtime.listen(0, '127.0.0.1', r));
    try {
      const root = mkdtempSync(join(scratch, 'once-'));
      const tmp = join(root, 'lambda-tmp');
      mkdirSync(join(tmp, 'left-by-the-last-build'), { recursive: true });
      writeFileSync(join(tmp, 'stale'), 'x');
      const port = (runtime.address() as AddressInfo).port;
      const r = await inNode(
        `import { buildOnce } from '${BUILD}';
         await buildOnce({ v: 1, source: '${s3.base}/bundle.zip', target: '${s3.base}/out.zip' }, {
           tmp: '${tmp}',
           respond: 'http://127.0.0.1:${port}/2018-06-01/runtime/invocation/req-1/response',
           exit: (code) => { console.log('exit', code); process.exit(code); },
         });
         console.log('still running');`,
        root,
      );
      expect(r.stdout.trim()).toBe('exit 0');
      expect(readdirSync(tmp)).toEqual([]);
      expect(answered).toHaveLength(1);
      expect(answered[0]).toMatch(/^POST \/2018-06-01\/runtime\/invocation\/req-1\/response \{"ok":true/);
    } finally {
      await Promise.all([s3.close(), new Promise((r) => runtime.close(r))]);
    }
  });

  it('runs its handler only in Lambda, where emptying /tmp is safe', async () => {
    const { handler } = await import('../src/compile-cache/build.ts');
    const runtimeApi = process.env.AWS_LAMBDA_RUNTIME_API;
    delete process.env.AWS_LAMBDA_RUNTIME_API;
    try {
      await expect(handler({ v: 1, source: '', target: '' }, { awsRequestId: 'r' })).rejects.toThrow(
        /runs only in Lambda/,
      );
    } finally {
      if (runtimeApi !== undefined) process.env.AWS_LAMBDA_RUNTIME_API = runtimeApi;
    }
  });
});

describe('a deploy’s compile cache job', () => {
  const sha = (b: Uint8Array) => createHash('sha256').update(b);
  const artifact = { bucket: 'artifacts', key: 'shop/prod/d1/worker.zip', versionId: 'a1' };
  const runtime = 'arn:aws:lambda:us-east-1::runtime:0123456789abcdef0123456789abcdef';
  const notFound = (name: string) => awsError(name);

  /**
   * An account with the artifacts bucket (by key; `versionId`s count up) and, unless `builder` is
   * false, the builder, which does what `answer` says with the request's presigned URLs. `runs`
   * answers what runtime a function other than the builder runs.
   */
  function account(opts: {
    builder?: false;
    objects?: Record<string, Uint8Array>;
    answer?: (request: { source: URL; target: URL }, signal: AbortSignal | undefined) => Promise<unknown>;
    target?: 'aws' | 'emulator';
    runs?: Record<string, string>;
  }) {
    const objects = new Map(
      Object.entries(opts.objects ?? {}).map(([k, v]) => [k, { bytes: v, version: 'v1' }]),
    );
    const calls: string[] = [];
    const aborted: string[] = [];
    let versions = 1;
    const aws = fakeAws(
      async ({ name, input, signal }: Call) => {
        calls.push(name);
        signal?.addEventListener('abort', () => aborted.push(name));
        if (name === 'GetObjectCommand') {
          const o = objects.get(String(input.Key));
          if (!o) throw notFound('NoSuchKey');
          return { Body: { transformToByteArray: async () => o.bytes }, VersionId: o.version };
        }
        if (name === 'GetFunctionConfigurationCommand') {
          const runs = opts.runs?.[input.FunctionName as string];
          if (runs) return { RuntimeVersionConfig: { RuntimeVersionArn: runs } };
          if (opts.builder === false) throw notFound('ResourceNotFoundException');
          if (input.FunctionName !== COMPILE_CACHE_FUNCTION) throw new Error('not the builder');
          return { RuntimeVersionConfig: { RuntimeVersionArn: runtime } };
        }
        if (name === 'InvokeCommand') {
          const req = JSON.parse(new TextDecoder().decode(input.Payload as Uint8Array)) as {
            source: string;
            target: string;
          };
          const answer = await opts.answer!(
            { source: new URL(req.source), target: new URL(req.target) },
            signal,
          );
          return 'FunctionError' in (answer as object)
            ? answer
            : { Payload: new TextEncoder().encode(JSON.stringify(answer)) };
        }
        throw new Error(`unexpected ${name}`);
      },
      { target: opts.target ?? 'aws' },
    );
    /** The builder's PUT through its presigned URL. */
    const write = (target: URL, bytes: Uint8Array) =>
      objects.set(decodeURIComponent(target.pathname.replace(/^\/(artifacts\/)?/, '')), {
        bytes,
        version: `v${++versions}`,
      });
    /** A job for `spec` in a scope of its own, taken at once. */
    const take = (spec: Parameters<typeof compileCacheJob>[0]) =>
      aws.run(Effect.scoped(Effect.flatMap(compileCacheJob(spec), (job) => job.take)));
    return { ...aws, calls, aborted, objects, write, take };
  }

  const zip = bundle();
  const hex = sha(zip).digest('hex');
  const asBuilt = { code: artifact, codeSha256: sha(zip).digest('base64') };
  const cacheKey = compileCacheKey(hex, runtimeVersion(runtime));
  const withCache = strToU8('the bundle and its cache');

  it.effect(
    'ships the bundle with its cache: the zip the builder wrote, at that version, with its hash',
    () =>
      Effect.gen(function* () {
        const aws = account({
          objects: { [artifact.key]: zip },
          answer: async ({ source, target }) => {
            expect(source.pathname).toContain(artifact.key);
            expect(source.searchParams.get('versionId')).toBe('a1');
            expect(source.searchParams.get('X-Amz-Signature')).toBeTruthy();
            expect(decodeURIComponent(target.pathname)).toContain(cacheKey);
            aws.write(target, withCache);
            return { ok: true, tag: 'v24-arm64-x-993', modules: 17, bytes: 1_500_000, ms: 300 };
          },
        });
        expect(yield* aws.take({ artifact, resource: 'function shop--prod--worker' })).toEqual({
          code: { bucket: 'artifacts', key: cacheKey, versionId: 'v2' },
          codeSha256: sha(withCache).digest('base64'),
        });
        expect(aws.logs).toContain('info compile cache for v24-arm64-x-993: 17 modules, 1465 KiB, 300 ms');
      }),
  );

  it.effect('says when a function runs another runtime than the one that built its cache', () =>
    Effect.gen(function* () {
      const newer = 'arn:aws:lambda:us-east-1::runtime:fedcba9876543210fedcba9876543210';
      const aws = account({
        objects: { [artifact.key]: zip, [cacheKey]: withCache },
        runs: { 'shop--prod--worker': newer, 'shop--prod--web': runtime },
      });
      yield* aws.run(
        Effect.scoped(
          Effect.gen(function* () {
            const job = yield* compileCacheJob({ artifact, resource: 'r' });
            yield* job.take;
            yield* job.checkRuntime('shop--prod--web');
            expect(aws.logs).toEqual([]);
            yield* job.checkRuntime('shop--prod--worker');
          }),
        ),
      );
      expect(aws.logs).toEqual([
        `warn shop--prod--worker runs runtime fedcba9876543210 and its compile cache was built on 0123456789abcdef: unused until ${COMPILE_CACHE_FUNCTION} runs it too`,
      ]);
      // Shipped as built, there's no cache to check.
      const none = account({ builder: false, objects: { [artifact.key]: zip } });
      yield* none.run(
        Effect.scoped(
          Effect.gen(function* () {
            const plain = yield* compileCacheJob({ artifact, resource: 'r' });
            yield* plain.take;
            yield* plain.checkRuntime('shop--prod--worker');
          }),
        ),
      );
      // Only the builder was looked up.
      expect(none.calls.filter((c) => c === 'GetFunctionConfigurationCommand')).toHaveLength(1);
    }),
  );

  it.effect('reuses the cache an earlier deploy of the same build made, for the builder’s runtime', () =>
    Effect.gen(function* () {
      const aws = account({ objects: { [artifact.key]: zip, [cacheKey]: withCache } });
      expect(yield* aws.take({ artifact, resource: 'r' })).toEqual({
        code: { bucket: 'artifacts', key: cacheKey, versionId: 'v1' },
        codeSha256: sha(withCache).digest('base64'),
      });
      expect(aws.calls).not.toContain('InvokeCommand');
    }),
  );

  it.effect('ships the bundle as built on a platform without the builder, or under the emulator', () =>
    Effect.gen(function* () {
      const none = account({ builder: false, objects: { [artifact.key]: zip } });
      expect(yield* none.take({ artifact, resource: 'r' })).toEqual(asBuilt);
      expect(none.logs).toEqual([
        `info no compile cache: the platform has no ${COMPILE_CACHE_FUNCTION} function yet`,
      ]);
      const local = account({ target: 'emulator', objects: { [artifact.key]: zip } });
      expect(yield* local.take({ artifact, resource: 'r' })).toEqual(asBuilt);
      expect(local.calls).toEqual(['GetObjectCommand']);
    }),
  );

  it.effect('ships the bundle as built when the builder makes nothing, or fails', () =>
    Effect.gen(function* () {
      const old = account({
        objects: { [artifact.key]: zip },
        answer: async () => ({
          ok: false,
          reason: 'the bundle has no main.mjs: its CLI predates the compile cache',
        }),
      });
      expect(yield* old.take({ artifact, resource: 'r' })).toEqual(asBuilt);
      expect(old.logs).toEqual([
        'info no compile cache: the bundle has no main.mjs: its CLI predates the compile cache',
      ]);
      const crashed = account({
        objects: { [artifact.key]: zip },
        answer: async () => ({
          FunctionError: 'Unhandled',
          Payload: strToU8('{"errorType":"Runtime.ExitError"}'),
        }),
      });
      expect(yield* crashed.take({ artifact, resource: 'r' })).toEqual(asBuilt);
      expect(crashed.logs).toEqual([
        `warn deploying without a compile cache: ${COMPILE_CACHE_FUNCTION} failed: {"errorType":"Runtime.ExitError"}`,
      ]);
      const silent = account({
        objects: { [artifact.key]: zip },
        answer: async () => ({ ok: true, tag: 'v24-arm64-x-993', modules: 1, bytes: 1, ms: 1 }),
      });
      expect(yield* silent.take({ artifact, resource: 'r' })).toEqual(asBuilt);
      expect(silent.logs).toEqual([
        `warn deploying without a compile cache: ${COMPILE_CACHE_FUNCTION} answered but wrote nothing`,
      ]);
      // An answer the deploy can't read is a failure like any other.
      const garbled = account({ objects: { [artifact.key]: zip }, answer: async () => ({ ok: true }) });
      expect(yield* garbled.take({ artifact, resource: 'r' })).toEqual(asBuilt);
      expect(garbled.logs).toEqual([
        expect.stringMatching(/^warn deploying without a compile cache: Missing key/),
      ]);
    }),
  );

  /** A builder that never answers: its call ends only when it's stopped. */
  const hanging = async (_: unknown, signal: AbortSignal | undefined) =>
    new Promise((_resolve, reject) =>
      signal?.addEventListener('abort', () =>
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
      ),
    );

  it.effect('waits for a cache still being made only so long, then stops making it', () =>
    Effect.gen(function* () {
      const aws = account({ objects: { [artifact.key]: zip }, answer: hanging });
      const taken = yield* aws.run(
        Effect.scoped(
          Effect.gen(function* () {
            const job = yield* compileCacheJob({ artifact, resource: 'r', grace: '50 millis' });
            const shipped = yield* job.take;
            // Nothing in the builder's call runs on once it's given up on.
            expect(aws.aborted).toContain('InvokeCommand');
            return shipped;
          }),
        ),
      );
      expect(taken).toEqual(asBuilt);
      expect(aws.logs).toEqual(['info deploying without a compile cache: not ready within 50 ms']);
    }),
  );

  it.effect('stops at once for a deploy that failed before it needed the code', () =>
    Effect.gen(function* () {
      const aws = account({ objects: { [artifact.key]: zip }, answer: hanging });
      yield* aws.run(
        Effect.scoped(
          Effect.gen(function* () {
            yield* compileCacheJob({ artifact, resource: 'r' });
            yield* until('the builder’s call', () => aws.calls.includes('InvokeCommand'));
          }),
        ),
      );
      // The deploy's scope closed without taking the code: the builder's call was stopped.
      expect(aws.aborted).toContain('InvokeCommand');
      expect(aws.logs).toEqual([]);
    }),
  );

  it.effect('has nothing to ship without an artifact, and ships one it can’t read without its hash', () =>
    Effect.gen(function* () {
      const aws = account({});
      expect(yield* aws.take({ artifact: undefined, resource: 'r' })).toBeUndefined();
      expect(yield* aws.take({ artifact, resource: 'r' })).toEqual({ code: artifact });
      expect(aws.calls).toEqual(['GetObjectCommand']);
    }),
  );

  it('names a cache by the bundle’s hash and a short form of the runtime version', () => {
    expect(runtimeVersion(runtime)).toBe('0123456789abcdef');
    expect(runtimeVersion(undefined)).toBe('unknown');
    expect(compileCacheKey('ab12', '0123456789abcdef')).toBe('compile-cache/ab12/0123456789abcdef.zip');
  });
});
