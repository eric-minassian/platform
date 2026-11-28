/**
 * `platform-analytics`: the browser analytics ingest behind its function URL.
 * The router sends it every stage's beacons and replay chunks (core
 * `analytics.ts`) with the secret it checks; the logic is the engine's, which
 * `plat dev` runs too.
 */
// The subpath, not the engine's root: the root carries every deploy driver.
import { functionUrlHandler, ingestFromEnvironment } from '@ericminassian/platform-engine/analytics';

export const handler = functionUrlHandler(ingestFromEnvironment(process.env));
