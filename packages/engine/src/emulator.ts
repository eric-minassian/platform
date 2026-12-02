import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { NodeServices } from '@effect/platform-node';
import { Cause, Deferred, Duration, Effect, Exit, Schema, Scope, Stream } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';

/**
 * Thin wrapper around the AWS Emulator (https://docs.aws.amazon.com/emulator/):
 * one local HTTPS endpoint for many AWS APIs, state in memory. Used by
 * `plat dev`, `plat test` and the engine's own integration tests.
 *
 * Install once per machine (Linux): see docs/SETUP.md, or the AWS docs. On
 * macOS/Windows run it in Docker and point `PLAT_EMULATOR_ENDPOINT` at it.
 */
export interface EmulatorConnection {
  endpoint: string;
  /** PEM bundle for the emulator's self-signed TLS certificate. */
  caFile: string;
  credentials: { accessKeyId: string; secretAccessKey: string };
  region: string;
  /** Fixed by the emulator. */
  accountId: '000000000000';
  /**
   * Environment for child processes (web server, tests) so the AWS SDK and CLI
   * talk to the emulator: endpoint, CA bundle, credentials, region.
   */
  env: Record<string, string>;
  /** Variables to delete from a child environment (a developer's real AWS profile/session). */
  unsetEnv: readonly string[];
}

/** An emulator started outside a scope (`startEmulator`). */
export interface StartedEmulator extends EmulatorConnection {
  /** Stops the emulator (state is discarded). No-op for an external emulator. */
  stop(): Promise<void>;
}

export interface StartEmulatorOptions {
  /** Path to the `aws-emulator` binary. Default: `$PLAT_EMULATOR_BIN`, then `PATH`. */
  bin?: string;
  /** 0 picks a free port. */
  port?: number;
  region?: string;
  /** Exit after this many idle seconds (safety net for crashed parents). */
  idleTimeoutSeconds?: number;
  /** Isolated HOME for the emulator's generated credentials. Default: a temp dir. */
  home?: string;
  /** Forward emulator log lines. */
  onLog?: (line: string) => void;
  startupTimeout?: Duration.Input;
}

/** The emulator couldn't be found, started or read. */
export class EmulatorError extends Schema.TaggedError<EmulatorError, { readonly brand: unique symbol }>()(
  'EmulatorError',
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export const EMULATOR_INSTALL_HINT = `AWS Emulator not found. Install it once (Debian/Ubuntu):
  curl -fsSLo aws-emulator.deb https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/latest/aws-emulator_amd64.deb
  sudo apt-get install -y ./aws-emulator.deb
RPM, arm64 and Docker (macOS/Windows) instructions: https://docs.aws.amazon.com/emulator/latest/userguide/getting-started.html
Or set PLAT_EMULATOR_BIN to the binary, or PLAT_EMULATOR_ENDPOINT (+ PLAT_EMULATOR_HOME) to a running emulator.`;

export function findEmulatorBinary(explicit?: string): string | null {
  const candidates = [explicit, process.env.PLAT_EMULATOR_BIN].filter(Boolean) as string[];
  for (const c of candidates) if (existsSync(c)) return c;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const p = join(dir, 'aws-emulator');
    if (dir && existsSync(p)) return p;
  }
  const opt = '/opt/aws-emulator/bin/aws-emulator';
  return existsSync(opt) ? opt : null;
}

export function emulatorVersion(bin: string): string | null {
  const r = spawnSync(bin, ['-v'], { encoding: 'utf8' });
  const m = /Version:\s*(\S+)/.exec(r.stdout ?? '');
  return m?.[1] ?? null;
}

/**
 * The AWS Emulator, for as long as the current scope: started on a free port
 * (or `PLAT_EMULATOR_ENDPOINT`'s, already running), with a temporary HOME
 * for its certificate and credentials. Closing the scope stops it (SIGTERM,
 * SIGKILL after 5 s, its whole process group) and removes that HOME, however
 * the scope ends: a failed startup, a failure after it, an interrupt.
 */
export const acquireEmulator = Effect.fn('acquireEmulator')(function* (
  opts: StartEmulatorOptions = {},
): Effect.fn.Return<
  EmulatorConnection,
  EmulatorError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner
> {
  const region = opts.region ?? 'us-east-1';
  const external = process.env.PLAT_EMULATOR_ENDPOINT;
  if (external) return yield* connectExternal(external, region, process.env.PLAT_EMULATOR_HOME ?? homedir());

  const bin = findEmulatorBinary(opts.bin);
  if (!bin) return yield* new EmulatorError({ message: EMULATOR_INSTALL_HINT });
  // A home of our own holds only this run's certificate and credentials: gone with the emulator.
  const home =
    opts.home ??
    (yield* Effect.acquireRelease(
      Effect.sync(() => {
        const dir = join(tmpdir(), `plat-emulator-${process.pid}-${Date.now()}`);
        mkdirSync(dir, { recursive: true });
        return dir;
      }),
      (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
    ));
  if (opts.home) mkdirSync(home, { recursive: true });
  const args = ['-p', String(opts.port ?? 0), '-t', 'off'];
  if (opts.idleTimeoutSeconds) args.push('--idle-timeout', String(opts.idleTimeoutSeconds));
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make(bin, args, {
        env: { HOME: home, EMULATOR_TELEMETRY: 'off' },
        extendEnv: true,
        stdin: 'ignore',
        killSignal: 'SIGTERM',
        forceKillAfter: '5 seconds',
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new EmulatorError({ message: `could not start the AWS Emulator: ${cause.message}`, cause }),
      ),
    );

  // Its output is read for as long as it runs (a pipe left unread would stall it); the line naming
  // its endpoint ends the startup.
  const started = yield* Deferred.make<{ endpoint: string; caFile: string; credentialsFile: string }>();
  let credentialsFile = '';
  yield* child.all.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) =>
      Effect.sync(() => {
        opts.onLog?.(line);
        let parsed: { fields?: Record<string, string> } | undefined;
        try {
          parsed = JSON.parse(line) as { fields?: Record<string, string> };
        } catch {
          return;
        }
        const f = parsed?.fields ?? {};
        if (f.credentials_file) credentialsFile = f.credentials_file;
        if (f.message === 'emulator server information' && f.endpoint_url && f.ca_file)
          Deferred.doneUnsafe(
            started,
            Effect.succeed({ endpoint: f.endpoint_url, caFile: f.ca_file, credentialsFile }),
          );
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
  const exited = child.exitCode.pipe(
    Effect.orElseSucceed(() => undefined),
    Effect.flatMap((code) =>
      Effect.fail(
        new EmulatorError({ message: `AWS Emulator exited during startup (code ${code ?? 'unknown'})` }),
      ),
    ),
  );
  const info = yield* Deferred.await(started).pipe(
    Effect.raceFirst(exited),
    Effect.timeoutOrElse({
      duration: opts.startupTimeout ?? '20 seconds',
      orElse: () =>
        Effect.fail(new EmulatorError({ message: 'AWS Emulator did not start within the timeout' })),
    }),
  );
  return buildConnection(info.endpoint, info.caFile, yield* readCredentials(info.credentialsFile), region);
});

/**
 * `acquireEmulator` outside a scope, for callers that aren't Effects (test
 * setups): stopping it is the returned `stop`. A failed start leaves nothing
 * running.
 */
export async function startEmulator(opts: StartEmulatorOptions = {}): Promise<StartedEmulator> {
  const scope = Scope.makeUnsafe();
  const exit = await Effect.runPromiseExit(
    acquireEmulator(opts).pipe(Scope.provide(scope), Effect.provide(NodeServices.layer)),
  );
  if (Exit.isFailure(exit)) {
    await Effect.runPromise(Scope.close(scope, exit));
    throw Cause.squash(exit.cause);
  }
  return { ...exit.value, stop: () => Effect.runPromise(Scope.close(scope, Exit.void)) };
}

const connectExternal = (endpoint: string, region: string, home: string) => {
  const port = new URL(endpoint).port || '9297';
  const dir = join(home, '.aws', 'emulator', port);
  return Effect.map(readCredentials(join(dir, 'emulator_credentials')), (credentials) =>
    buildConnection(endpoint, join(dir, 'ca.pem'), credentials, region),
  );
};

function buildConnection(
  endpoint: string,
  caFile: string,
  credentials: EmulatorConnection['credentials'],
  region: string,
): EmulatorConnection {
  return {
    endpoint,
    caFile,
    credentials,
    region,
    accountId: '000000000000',
    env: {
      AWS_ENDPOINT_URL: endpoint,
      AWS_CA_BUNDLE: caFile,
      NODE_EXTRA_CA_CERTS: caFile,
      AWS_ACCESS_KEY_ID: credentials.accessKeyId,
      AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
      AWS_REGION: region,
      AWS_DEFAULT_REGION: region,
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_DISABLE_HOST_PREFIX_INJECTION: 'true',
    },
    unsetEnv: EMULATOR_UNSET_ENV,
  };
}

/** A developer's real AWS identity must never leak into emulator runs. */
export const EMULATOR_UNSET_ENV = [
  'AWS_PROFILE',
  'AWS_SESSION_TOKEN',
  'AWS_CONFIG_FILE',
  'AWS_SHARED_CREDENTIALS_FILE',
] as const;

/** `process.env` + emulator connection env, minus a developer's real AWS identity. */
export function emulatorChildEnv(
  conn: Pick<EmulatorConnection, 'env' | 'unsetEnv'>,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = { ...base, ...conn.env };
  for (const k of conn.unsetEnv) delete env[k];
  return env;
}

const readCredentials = (file: string) =>
  Effect.try({
    try: () => readFileSync(file, 'utf8'),
    catch: (cause) =>
      new EmulatorError({ message: `Could not read emulator credentials from ${file}`, cause }),
  }).pipe(
    Effect.flatMap((text) => {
      const get = (k: string) => new RegExp(`^\\s*${k}\\s*=\\s*(\\S+)`, 'm').exec(text)?.[1];
      const accessKeyId = get('aws_access_key_id');
      const secretAccessKey = get('aws_secret_access_key');
      return accessKeyId && secretAccessKey
        ? Effect.succeed({ accessKeyId, secretAccessKey })
        : Effect.fail(new EmulatorError({ message: `Could not read emulator credentials from ${file}` }));
    }),
  );
