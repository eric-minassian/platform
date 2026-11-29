import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '@ericminassian/plat';
import { afterAll, describe, expect, it } from 'vitest';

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
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it('loads neither the engine nor the Lambda client, which only the worker’s jobs need', async () => {
    await buildApp({ cwd: root, only: ['server'], outDir: out, quiet: true });
    const dir = join(out, 'server');
    const all = readdirSync(dir).filter((f) => f.endsWith('.mjs'));
    const loaded = staticClosure(dir, 'index.mjs');
    const text = (files: Iterable<string>) =>
      [...files].map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    // An engine message and the Lambda client's invoke header: in the bundle, behind an `import()`.
    const engine = 'manifest declares a worker but no worker artifact was provided';
    const invoke = 'X-Amz-Invocation-Type';
    expect(text(all)).toContain(engine);
    expect(text(all)).toContain(invoke);
    expect(text(loaded)).not.toContain(engine);
    expect(text(loaded)).not.toContain(invoke);
  }, 120_000);
});
