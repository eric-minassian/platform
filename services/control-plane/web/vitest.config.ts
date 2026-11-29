import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import {
  configDefaults,
  defineConfig,
  defineProject,
  type TestProjectInlineConfiguration,
} from 'vitest/config';

/** Tests that render the whole console against the demo API, in process. */
const PAGES = ['src/pages/**/*.test.tsx', 'src/components/shell/**/*.test.tsx'];

const project = (test: NonNullable<TestProjectInlineConfiguration['test']>) =>
  defineProject({
    root: fileURLToPath(new URL('.', import.meta.url)),
    plugins: [react()],
    resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
    test: {
      environment: 'jsdom',
      environmentOptions: { jsdom: { url: 'http://console.test/' } },
      setupFiles: ['./src/test/setup.ts'],
      css: false,
      testTimeout: 20_000,
      ...test,
    },
  });

/**
 * The console's tests, in jsdom. Page tests share their worker's modules and document from one
 * file to the next (no isolation): loading a fresh console, demo API and jsdom for each file took
 * longer than most files take to run. The setup puts back what one file can leave for the next,
 * and each render gets an atom registry of its own. The other tests check modules' own state, so
 * they stay isolated.
 */
export const consoleProjects = [
  project({ name: 'console', include: PAGES, isolate: false }),
  project({
    name: 'console-units',
    include: ['src/**/*.test.tsx'],
    exclude: [...configDefaults.exclude, ...PAGES],
  }),
];

/** The console's tests alone (`vitest` in web/); the control plane's config runs them with the server's. */
export default defineConfig({ test: { projects: consoleProjects } });
