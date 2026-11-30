/** The demo API in this process, as the console's `fetch`. */
import { resolve } from 'node:path';
import { vi } from 'vitest';

// Server code, typechecked with the server's settings: a computed path, so this project doesn't follow it.
const demoModule = resolve(import.meta.dirname, '../../../src/demo/fetch.ts');
const demo = (await import(/* @vite-ignore */ demoModule)) as {
  demoFetch: (request: Request) => Promise<Response>;
  resetDemo: () => void;
  signInAs: (github: string) => void;
};

/**
 * The console's `fetch`, answered by the demo API; tests read its calls to see which requests a
 * page made. It's the one function every file of a worker gets: the API client keeps the `fetch`
 * it first reads, for as long as the worker runs.
 */
export const fetched = vi.fn<typeof fetch>((input, init) =>
  demo.demoFetch(
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init),
  ),
);

/** The demo as it starts: what earlier files' writes changed, put back. */
export const resetDemo = demo.resetDemo;

/** Signs the demo in as another of its members (it starts as `demo`, an admin), until the next file. */
export const signInAs = demo.signInAs;
