import { fileURLToPath } from 'node:url';
import { defineConfig, defineProject } from 'vitest/config';

/**
 * The console's tests. They run on Effect UI's test host, which needs no DOM:
 * Stories drive `update`, Scenes the rendered view, and Plays mount whole
 * pages over the demo API in process.
 */
export const consoleProject = defineProject({
  root: fileURLToPath(new URL('.', import.meta.url)),
  test: {
    name: 'console',
    include: ['src/**/*.test.ts'],
    setupFiles: ['src/testing/storage.ts'],
    environment: 'node',
    testTimeout: 20_000,
  },
});

/** The console's tests alone (`vitest` in web/); the control plane's config runs them with the server's. */
export default defineConfig({ test: { projects: [consoleProject] } });
