import type { TestProject } from 'vitest/node';
import { createEngine, ensureLocalPlatform, findEmulatorBinary, startEmulator } from '../../src/index.ts';
import type { SharedEmulator } from './emulator.ts';

/**
 * One AWS Emulator and one local platform for the whole run, shared by every
 * file (each deploys its own app and stage), so files run in parallel and none
 * pays the platform's startup (its tables take seconds to become ACTIVE).
 * Without the emulator installed nothing is provided and the suites skip.
 */
export default async function setup(project: TestProject) {
  if (!findEmulatorBinary() && !process.env.PLAT_EMULATOR_ENDPOINT) return async () => {};
  const conn = await startEmulator({ idleTimeoutSeconds: 900 });
  try {
    const engine = createEngine({
      region: conn.region,
      emulator: { endpoint: conn.endpoint, caFile: conn.caFile, credentials: conn.credentials },
    });
    const platform = await ensureLocalPlatform(engine, { port: 3000, jwksBaseUrl: conn.endpoint });
    const shared: SharedEmulator = {
      conn: {
        endpoint: conn.endpoint,
        caFile: conn.caFile,
        credentials: conn.credentials,
        region: conn.region,
        accountId: conn.accountId,
      },
      platform,
    };
    project.provide('emulator', shared);
  } catch (err) {
    await conn.stop();
    throw err;
  }
  return async () => {
    await conn.stop();
  };
}
