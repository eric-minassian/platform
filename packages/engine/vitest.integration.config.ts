import { defineConfig } from 'vitest/config';

/**
 * Runs against a real AWS Emulator (set PLAT_EMULATOR_BIN or install `aws-emulator`): one for the
 * run, with the local platform in it (test/integration/setup.ts). Files run in parallel against it,
 * each on an app and stage of its own.
 */
export default defineConfig({
  test: {
    include: ['test/integration/**/*.test.ts'],
    globalSetup: ['test/integration/setup.ts'],
    testTimeout: 300_000,
    hookTimeout: 120_000,
  },
});
