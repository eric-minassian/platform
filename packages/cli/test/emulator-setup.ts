import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findEmulatorBinary, startEmulator } from '@ericminassian/platform-engine';

/**
 * One AWS Emulator for the run. It's exported as an external emulator
 * (PLAT_EMULATOR_ENDPOINT + PLAT_EMULATOR_HOME, what `startEmulator` connects to
 * instead of starting one) before the test workers spawn, so they inherit it:
 * every suite's `startLocalStage` deploys into it, on an app of its own, and the
 * local platform is created once rather than per suite. Without the emulator the
 * suites skip; an emulator the developer exported is used as it is.
 */
export default async function setup() {
  if (process.env.PLAT_EMULATOR_ENDPOINT || !findEmulatorBinary()) return async () => {};
  const home = mkdtempSync(join(tmpdir(), 'plat-emulator-'));
  const conn = await startEmulator({ home, idleTimeoutSeconds: 900 });
  process.env.PLAT_EMULATOR_ENDPOINT = conn.endpoint;
  process.env.PLAT_EMULATOR_HOME = home;
  return async () => {
    await conn.stop();
    rmSync(home, { recursive: true, force: true });
  };
}
