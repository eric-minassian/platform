import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import type { CliRuntime } from '../src/commands/common.ts';
import { Credentials, type StoredCredentials } from '../src/credentials.ts';
import { createProgram } from '../src/main.ts';
import { Env, type EnvRecord } from '../src/runtime/env.ts';
import { Stdio, type TestIo } from '../src/runtime/stdio.ts';

export const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));

export const SDK_STUBS = {
  '@ericminassian/platform/server': join(FIXTURES, 'sdk-stub', 'server.mjs'),
  '@ericminassian/platform/worker': join(FIXTURES, 'sdk-stub', 'worker.mjs'),
};

export function tempDir(prefix = 'plat-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Copy a fixture app to a temp dir so builds don't write into the repo. */
export function copyFixture(name: string): string {
  const dir = join(tempDir(), name);
  cpSync(join(FIXTURES, name), dir, { recursive: true });
  return dir;
}

/** A request the CLI sent: to the platform API, an edge or a presigned upload. */
export interface Sent {
  readonly method: string;
  readonly url: URL;
  readonly headers: Headers;
  /** A JSON body parsed, a form as is, else null. */
  readonly body: unknown;
}

/** Answers each request the CLI sends, as a server would. */
export type Answer = (request: Sent) => Response | Promise<Response>;

/** A login to https://api.test that lasts another hour. */
export const login = (): StoredCredentials => ({
  apiUrl: 'https://api.test',
  token: 't',
  github: 'bob',
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
});

async function bodyOf(body: RequestInit['body']): Promise<unknown> {
  if (body === undefined || body === null) return null;
  if (body instanceof FormData) return body;
  const text = typeof body === 'string' ? body : await new Response(body).text();
  return text === '' ? null : (JSON.parse(text) as unknown);
}

/**
 * `fetch` answered by `answer`, recording what was sent into `sent`: the
 * network every request of a test goes to (`FetchHttpClient.Fetch`).
 */
export function fakeFetch(answer: Answer, sent: Sent[] = []): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const request: Sent = {
      method: init?.method ?? 'GET',
      url: new URL(input instanceof Request ? input.url : input),
      headers: new Headers(init?.headers),
      body: await bodyOf(init?.body),
    };
    sent.push(request);
    return answer(request);
  };
}

/** The terminal, network and stored login a test runs commands on. */
export function testRuntime(options: {
  readonly io: TestIo;
  readonly fetch: typeof fetch;
  readonly credentials: { current: StoredCredentials | undefined };
  readonly env?: EnvRecord;
}): Layer.Layer<CliRuntime> {
  return Layer.mergeAll(
    Stdio.layerTest(options.io),
    FetchHttpClient.layer,
    Credentials.layerTest(options.credentials),
  ).pipe(
    Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, options.fetch)),
    // Not the test process's: in CI it would sign in with the workflow's OIDC token.
    Layer.provideMerge(Layer.succeed(Env, options.env ?? {})),
  );
}

/**
 * `plat` as a test runs it: against `answer` for every request, signed in
 * (unless `credentials` says otherwise), printing into `io`.
 */
export function fakePlat(
  answer: Answer,
  options: { credentials?: StoredCredentials; env?: EnvRecord; cwd?: string; io?: Partial<TestIo> } = {},
) {
  const io: TestIo = { out: '', err: '', ...options.io };
  const sent: Sent[] = [];
  const credentials: { current: StoredCredentials | undefined } = { current: options.credentials ?? login() };
  let exitCode: number | undefined;
  const runtime = testRuntime({ io, fetch: fakeFetch(answer, sent), credentials, env: options.env ?? {} });
  return {
    io,
    sent,
    credentials,
    /** The last command's exit code; undefined when it succeeded. */
    get exitCode() {
      return exitCode;
    },
    /** Runs `plat ...args` after clearing what the last command printed and sent. */
    async run(...args: string[]): Promise<void> {
      io.out = '';
      io.err = '';
      sent.length = 0;
      exitCode = undefined;
      await createProgram({
        runtime,
        cwd: options.cwd ?? process.cwd(),
        exit: (code) => {
          exitCode = code;
        },
      }).parseAsync(['node', 'plat', ...args]);
    },
  };
}

/** Output lines without colors or the table's padding. */
export const lines = (text: string): string[] =>
  stripVTControlCharacters(text)
    .trimEnd()
    .split('\n')
    .map((l) => l.trimEnd());

/** A refusal in the API's error body. */
export const refusal = (status: number, code: string, message: string): Response =>
  Response.json({ error: { code, message } }, { status });
