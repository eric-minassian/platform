import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildApp } from '@ericminassian/plat';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

/** The chunks a module loads before it runs: its static imports, and theirs (not `import()`). */
function staticClosure(dir: string, entry: string): Set<string> {
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const code = readFileSync(join(dir, file), 'utf8');
    for (const [, spec] of code.matchAll(/(?:\bfrom|\bimport)\s*"\.\/([^"]+)"/g)) visit(spec!);
  };
  visit(entry);
  return seen;
}

describe('the control plane server’s cold start', () => {
  const out = mkdtempSync(join(tmpdir(), 'plat-cold-start-'));
  const dir = join(out, 'server');
  beforeAll(() => buildApp({ cwd: root, only: ['server'], outDir: out, quiet: true }), 120_000);
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it('loads neither the engine nor the Lambda client, which only the worker’s jobs need', () => {
    const all = readdirSync(dir).filter((f) => f.endsWith('.mjs'));
    // `index.mjs` only turns the compile cache on and loads the bundle.
    const loaded = staticClosure(dir, 'main.mjs');
    const text = (files: Iterable<string>) =>
      [...files].map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    // An engine message and the Lambda client's invoke header: in the bundle, behind an `import()`.
    const engine = 'manifest declares a worker but no worker artifact was provided';
    const invoke = 'X-Amz-Invocation-Type';
    expect(text(all)).toContain(engine);
    expect(text(all)).toContain(invoke);
    expect(text(loaded)).not.toContain(engine);
    expect(text(loaded)).not.toContain(invoke);
  });

  // 0.7.0 shipped chunks of the AWS SDK's CommonJS builds, which export only `default`, so
  // `new (await import('@aws-sdk/client-s3')).S3Client(…)` threw and every deploy's create failed.
  it('gives every package it loads on demand its named exports', async () => {
    const lazy = new Set(
      readdirSync(dir)
        .filter((f) => f.endsWith('.mjs'))
        .flatMap((f) =>
          [...readFileSync(join(dir, f), 'utf8').matchAll(/import\("\.\/([^"]+)"\)/g)].map((m) => m[1]!),
        ),
    );
    expect(lazy.size).toBeGreaterThan(5);
    const defaultOnly: string[] = [];
    for (const chunk of lazy) {
      const ns = (await import(pathToFileURL(join(dir, chunk)).href)) as Record<string, unknown>;
      const keys = Object.keys(ns);
      if (keys.length === 1 && keys[0] === 'default' && typeof ns.default === 'object' && ns.default)
        defaultOnly.push(chunk);
    }
    expect(defaultOnly).toEqual([]);
  }, 60_000);
});
