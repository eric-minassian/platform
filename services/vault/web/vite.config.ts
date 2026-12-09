import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, type Plugin } from 'vite';
import platform from '../../../platform.config.ts';

const PLATFORM_MODULE = 'virtual:platform';

/**
 * The platform's domain and host aliases, as `virtual:platform`: what
 * `vaultTarget` decides with which origin may receive a key. They're part of
 * the page's own code, never asked of the server, so whoever runs the server
 * can't steer one app's key to another origin.
 */
function platformModule(): Plugin {
  return {
    name: 'vault-platform',
    resolveId: (id) => (id === PLATFORM_MODULE ? `\0${PLATFORM_MODULE}` : undefined),
    load: (id) =>
      id === `\0${PLATFORM_MODULE}`
        ? `export const domain = ${JSON.stringify(platform.domain)};\nexport const hosts = ${JSON.stringify(platform.hosts ?? {})};\n`
        : undefined,
  };
}

/**
 * The commit the page was built from, as `build.json` beside `index.html`,
 * which the hourly served-code check (.github/workflows/vault-check.yml)
 * reads to rebuild the same files and compare them byte for byte. The
 * checkout's own HEAD first: in a `workflow_run` deploy `GITHUB_SHA` is the
 * default branch's head, not necessarily the commit checked out and built.
 */
function buildStamp(): Plugin {
  const commit = () => {
    try {
      return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    } catch {
      const sha = process.env.GITHUB_SHA;
      if (sha) return sha;
      throw new Error('build.json needs the commit: run in a git checkout, or set GITHUB_SHA');
    }
  };
  return {
    name: 'vault-build-stamp',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'build.json',
        source: `${JSON.stringify({ commit: commit() })}\n`,
      });
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [tailwindcss(), platformModule(), buildStamp()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    // Every file named by its content and nothing by the machine or the moment it was built on, so a
    // build of the same commit gives the same bytes (the served-code check depends on it).
    assetsInlineLimit: 0,
  },
});
