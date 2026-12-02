/**
 * The demo API as an in-process fetch handler, for the console's tests: they
 * render pages in jsdom and route `fetch` here instead of starting a server.
 */
import { toFetchHandler } from '@ericminassian/platform';
import { BINDINGS_ENV, type Bindings, names } from '@ericminassian/platform-core';
import controlPlane from '../../plat.config.ts';
import { resetCaller, signInAs } from './orgs.ts';
import { DemoLive, demoTables } from './server.ts';
import { seedDemo } from './state.ts';

process.env[BINDINGS_ENV] ??= JSON.stringify({
  v: 2,
  app: 'platform',
  stage: 'demo',
  host: 'console.test',
  url: 'http://console.test',
  revision: 'demo',
  region: 'us-east-1',
  account: '000000000000',
  secrets: {
    path: names.secretsPath('platform', 'demo'),
    sharedPath: names.sharedSecretsPath('platform'),
    names: [],
  },
} satisfies Bindings);

export const demoFetch: (request: Request) => Promise<Response> = toFetchHandler(DemoLive, {
  app: controlPlane,
}).fetch;

/** Signs the demo in as another of its members (`orgs.ts`), until `resetDemo`. */
export { signInAs };

/**
 * The demo as it starts: what its writes changed (orgs, apps, access, flags, experiments, rules,
 * triage, runs) put back, signed in as its admin. Tests that share one demo call it so each file starts
 * from the same state.
 */
export function resetDemo(): void {
  seedDemo(demoTables, Date.now());
  resetCaller();
}
