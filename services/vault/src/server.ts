import { Platform, toFetchHandler } from '@ericminassian/platform';
import { Layer } from 'effect';
import app from '../plat.config.ts';
import { HttpLive } from './http.ts';

// The vault's API (`/api/*`); its page is static (web/dist), served by the edge. The platform's
// server wrapper adds sign-in, request telemetry and traces.
export default toFetchHandler(HttpLive.pipe(Layer.provide(Platform.layer)), { app });
