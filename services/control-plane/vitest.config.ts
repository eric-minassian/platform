import { defineConfig } from 'vitest/config';
import { consoleProject } from './web/vitest.config.ts';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'server', include: ['test/**/*.test.ts'], environment: 'node' } },
      consoleProject,
    ],
  },
});
