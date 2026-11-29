import { defineConfig } from 'vitest/config';

// Needs the AWS Emulator binary (PATH or PLAT_EMULATOR_BIN); skipped otherwise. One emulator
// serves the run (test/emulator-setup.ts).
export default defineConfig({
  test: {
    include: ['test/**/*.integration.test.ts'],
    globalSetup: ['test/emulator-setup.ts'],
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
