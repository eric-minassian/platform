/**
 * Control plane HTTP API (`/v1/*`, the `PlatformApi` contract) and console
 * sign-in (`/auth/*`). The console SPA itself is static (web/dist) and served
 * by the router; the platform's server wrapper adds health, telemetry and traces.
 */
import { toFetchHandler } from '@ericminassian/platform';
import { Layer } from 'effect';
import controlPlane from '../plat.config.ts';
import { HttpLive } from './api/http.ts';
import { ApiServices } from './layers.ts';

/** The API on AWS. `src/dev.ts` serves the same layer locally. */
export const ServerLive = HttpLive.pipe(Layer.provide(ApiServices));

export default toFetchHandler(ServerLive, { app: controlPlane });
