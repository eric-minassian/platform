/**
 * Screenshots of the built site (`pnpm build` first), for pull requests that
 * change how it looks.
 *
 *   pnpm shots [--out <dir>] [--theme light|dark|both] [--width <px>] [page…]
 *
 * Serves `dist/` with `astro preview` on a free port and takes every page in
 * PAGES (or the ones named) into `shots/`, full length.
 */
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { preview } from 'astro';
import { chromium } from 'playwright';
import { docsRoot } from './lib/repo.ts';

const PAGES: Record<string, string> = {
  home: '/',
  quickstart: '/start/quickstart/',
  'big-picture': '/concepts/big-picture/',
  anatomy: '/concepts/anatomy/',
  request: '/concepts/request/',
  deploy: '/concepts/deploy/',
  jobs: '/concepts/jobs/',
  data: '/concepts/data/',
  observability: '/concepts/observability/',
  cost: '/concepts/cost/',
  access: '/concepts/access/',
  block: '/build/jobs/',
  config: '/reference/config/',
  sdk: '/reference/sdk/',
  cli: '/reference/cli/observe/',
  api: '/reference/api/',
  'api-operation': '/reference/api/operations/deploymentscreate/',
  design: '/design/routing/',
  decisions: '/design/decisions/',
  changelog: '/changelog/',
};

const { values, positionals } = parseArgs({
  options: {
    out: { type: 'string', default: 'shots' },
    theme: { type: 'string', default: 'both' },
    width: { type: 'string', default: '1440' },
  },
  allowPositionals: true,
});
const unknown = positionals.filter((p) => !(p in PAGES));
if (unknown.length) {
  console.error(`Unknown pages: ${unknown.join(', ')}. Pages: ${Object.keys(PAGES).join(', ')}`);
  process.exit(1);
}
if (!existsSync(join(docsRoot, 'dist/index.html'))) {
  console.error('No build in dist/: run `pnpm build` first.');
  process.exit(1);
}
const pages = positionals.length ? positionals : Object.keys(PAGES);
const themes =
  values.theme === 'both' ? (['light', 'dark'] as const) : ([values.theme as 'light' | 'dark'] as const);
const width = Number(values.width);

/** A port nothing listens on, so other worktrees' servers are left alone. */
const freePort = () =>
  new Promise<number>((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() =>
        address && typeof address === 'object' ? done(address.port) : fail(new Error('no port')),
      );
    });
  });

const port = await freePort();
const server = await preview({ root: docsRoot, server: { host: '127.0.0.1', port }, logLevel: 'warn' });
const browser = await chromium.launch();
try {
  const out = resolve(values.out);
  await mkdir(out, { recursive: true });
  for (const theme of themes) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme });
    // The site's color scheme preference (src/lib/color-scheme.ts), applied before the page paints.
    await context.addInitScript((t) => localStorage.setItem('platform-docs:color-scheme', t), theme);
    const page = await context.newPage();
    const problems: string[] = [];
    page.on('pageerror', (e) => problems.push(String(e)));
    page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
    for (const name of pages) {
      problems.length = 0;
      await page.goto(`http://127.0.0.1:${port}${PAGES[name]}`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(500);
      const file = join(out, themes.length > 1 ? `${name}-${theme}.png` : `${name}.png`);
      await page.screenshot({ path: file, fullPage: true });
      console.log(file);
      for (const p of problems) console.warn(`  ${name}: ${p.split('\n')[0]}`);
    }
    await context.close();
  }
} finally {
  await browser.close();
  await server.stop();
}
