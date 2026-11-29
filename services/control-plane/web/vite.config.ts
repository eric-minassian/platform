import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { preferencesScript } from '@ui-sdk/core';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { colorScheme } from './src/lib/color-scheme.ts';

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
 * index.html, where React replaces it on mount. The guide is published as
 * `/llms.txt` too, for fetch tools that summarize HTML instead of returning it.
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

/** Applies the saved color scheme as the page loads, before the app's JavaScript, so a dark choice never flashes light. */
function colorSchemeScript(): Plugin {
  return {
    name: 'color-scheme-script',
    transformIndexHtml: () => [
      { tag: 'script', children: preferencesScript([colorScheme]), injectTo: 'head-prepend' },
    ],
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

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react(), tailwindcss(), agentGuide(), colorSchemeScript(), preloadFonts()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    rolldownOptions: {
      output: {
        // Libraries change far less often than the console: their own chunks stay cached across deploys.
        codeSplitting: {
          groups: [
            // A group takes its modules' dependencies too, so React gets its own group first: inside
            // charts, every component's `react/jsx-runtime` import made each page load the charts.
            { name: 'react', test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 2 },
            { name: 'effect', test: /[\\/]node_modules[\\/](effect|@effect)[\\/]/, priority: 1 },
            {
              name: 'charts',
              test: /[\\/]node_modules[\\/](@tanstack[\\/]charts|d3-[a-z-]+|internmap)[\\/]/,
            },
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
