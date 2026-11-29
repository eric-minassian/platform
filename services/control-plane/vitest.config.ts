import { defineConfig } from 'vitest/config';
import { consoleProjects } from './web/vitest.config.ts';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'server', include: ['test/**/*.test.ts'], environment: 'node' } },
      ...consoleProjects,
    ],
  },
});
