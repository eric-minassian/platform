import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DevToolsVite } from '@effect/ui-devtools/node';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';
import { COLOR_SCHEME_KEY, COLOR_SCHEMES } from './src/domain/prefs.ts';

// The local API (`pnpm api:dev` or `pnpm web:demo`); another port when worktrees run side by side.
const api = process.env.PLATFORM_DEV_API ?? 'http://127.0.0.1:8787';
// Under `plat dev`, the port it picked; it waits for exactly that one.
const platDevPort = Number(process.env.PLATFORM_DEV_WEB_PORT) || undefined;
const guidePath = fileURLToPath(new URL('./src/agent-guide.md', import.meta.url));
const readGuide = () => readFileSync(guidePath, 'utf8');
const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Agents usually fetch the console URL without running JavaScript, so the
 * signed-out page (the agent guide plus the sign-in link) is also written into
 * index.html, where the app replaces it when it mounts. The guide is published
 * as `/llms.txt` too, for fetch tools that summarize HTML instead of returning it.
 */
function agentGuide(): Plugin {
  return {
    name: 'agent-guide',
    transformIndexHtml: (html) =>
      html.replace(
        '<!--agent-guide-->',
        `<div data-static><p><a href="/auth/github/login?redirect=%2F">Sign in with GitHub</a></p>` +
          `<pre><code>${escapeHtml(readGuide())}</code></pre></div>`,
      ),
    configureServer(server) {
      server.middlewares.use('/llms.txt', (_req, res) => {
        res.setHeader('content-type', 'text/plain; charset=utf-8');
        res.end(readGuide());
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'llms.txt', source: readGuide() });
    },
  };
}

/**
 * Applies the saved color scheme as the page loads, before the app's JavaScript, so a dark choice
 * never flashes light. The stylesheet reads `data-color-scheme` on `<html>`.
 */
function colorSchemeScript(): Plugin {
  const script =
    `(function(){var v=null;try{v=localStorage.getItem(${JSON.stringify(COLOR_SCHEME_KEY)})}catch(e){}` +
    `if(${JSON.stringify(COLOR_SCHEMES)}.indexOf(v)<0)v="system";` +
    `document.documentElement.setAttribute("data-color-scheme",v)})()`;
  return {
    name: 'color-scheme-script',
    transformIndexHtml: () => [{ tag: 'script', children: script, injectTo: 'head-prepend' }],
  };
}

/** The UI fonts' latin faces: what nearly every page's text needs first. */
const FONTS = [
  '@fontsource-variable/geist/files/geist-latin-wght-normal.woff2',
  '@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2',
];

/**
 * Preloads the UI fonts with the page. Otherwise the browser finds them only once the stylesheet
 * and the first render ask, and on a slow link text paints in a fallback face, then reflows.
 * The links point where the stylesheet's `url()`s do: the hashed copies in a build, the files'
 * real paths under `/@fs` in dev.
 */
function preloadFonts(): Plugin {
  const require = createRequire(import.meta.url);
  return {
    name: 'preload-fonts',
    transformIndexHtml: {
      order: 'post',
      handler: (_html, ctx) => {
        const bundle = ctx.bundle;
        const hrefs = bundle
          ? FONTS.flatMap((font) => {
              const stem = basename(font, '.woff2');
              const file = Object.keys(bundle).find((f) => basename(f).startsWith(`${stem}-`));
              return file ? [`/${file}`] : [];
            })
          : FONTS.map((font) => `/@fs${realpathSync(require.resolve(font))}`);
        return hrefs.map((href) => ({
          tag: 'link',
          attrs: { rel: 'preload', href, as: 'font', type: 'font/woff2', crossorigin: true },
          injectTo: 'head' as const,
        }));
      },
    },
  };
}

const PRELOAD = /[\\/]src[\\/]preload\.ts$/;

/**
 * Runs `src/preload.ts` as the page's first script. A build makes one entry of the page's scripts, which
 * runs once all of it has arrived: too late to start the page's code beside it.
 */
function preloadFirst(): Plugin {
  return {
    name: 'preload-first',
    transformIndexHtml: {
      order: 'post',
      handler: (_html, { bundle }) => {
        const chunk = Object.values(bundle ?? {}).find(
          (file) => file.type === 'chunk' && file.moduleIds.some((id) => PRELOAD.test(id)),
        );
        return chunk === undefined
          ? []
          : [
              {
                tag: 'script',
                attrs: { type: 'module', crossorigin: true, src: `/${chunk.fileName}` },
                injectTo: 'head-prepend' as const,
              },
            ];
      },
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [
    tailwindcss(),
    agentGuide(),
    colorSchemeScript(),
    preloadFonts(),
    preloadFirst(),
    // The message log's inspector, during `vite dev` only: builds and tests never include it, and
    // screenshots (`web:shots`) turn it off.
    ...(process.env.PLATFORM_DEVTOOLS === 'off'
      ? []
      : [DevToolsVite.plugin({ overlay: { position: 'BottomRight' } })]),
  ],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    rolldownOptions: {
      output: {
        // What changes far less often than the console has a chunk of its own, which stays cached across
        // deploys: the chart library, and what every address needs of Effect. The rest of Effect stays
        // where the pages need it.
        codeSplitting: {
          groups: [
            {
              name: 'charts',
              test: /[\\/]node_modules[\\/](@tanstack[\\/]charts|d3-[a-z-]+|internmap)[\\/]/,
            },
            { name: 'effect', test: /[\\/]node_modules[\\/]/, tags: ['$initial'], priority: 5 },
            // Its own few lines, so it runs while the rest is still on its way.
            { name: 'preload', test: PRELOAD, priority: 4 },
            // What every address needs, then the parts each page draws with (the sign-in page too), then what
            // the console needs once signed in: one chunk each, where splitting by which pages share a module
            // would make dozens that are always read together.
            { name: 'console', tags: ['$initial'], priority: 3 },
            { name: 'parts', test: /[\\/]src[\\/]ui[\\/]parts\.ts$/, priority: 2 },
            { name: 'shell', test: /[\\/]src[\\/]shell[\\/]SignedIn\.ts$/, priority: 1 },
          ],
        },
      },
    },
  },
  server: {
    port: platDevPort ?? 5173,
    strictPort: platDevPort !== undefined,
    proxy: { '/v1': { target: api, changeOrigin: false }, '/auth': { target: api, changeOrigin: false } },
  },
});
