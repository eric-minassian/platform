import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Clock, Context, Effect, Layer, Schema } from 'effect';
import { Env, type EnvRecord } from './runtime/env.ts';
import { CliError } from './util/output.ts';

const NonEmpty = Schema.String.check(Schema.isNonEmpty());

/** What `plat login` stores. The token is a platform token, never a GitHub token. */
export const StoredCredentials = Schema.Struct({
  apiUrl: NonEmpty,
  token: NonEmpty,
  github: Schema.String,
  expiresAt: Schema.String,
});
export type StoredCredentials = typeof StoredCredentials.Type;

const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(StoredCredentials));

export function configDir(env: EnvRecord = process.env): string {
  if (env.PLAT_CONFIG_DIR) return env.PLAT_CONFIG_DIR;
  const base = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'plat');
}

export function credentialsPath(env: EnvRecord = process.env): string {
  return join(configDir(env), 'credentials.json');
}

export function saveCredentials(creds: StoredCredentials, path = credentialsPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600 });
  // writeFileSync only applies `mode` when creating; enforce it on overwrite too.
  chmodSync(path, 0o600);
}

/** The stored login, or null when there is none or the file isn't one. */
export function loadCredentials(path = credentialsPath()): StoredCredentials | null {
  if (!existsSync(path)) return null;
  try {
    const decoded = decodeFile(readFileSync(path, 'utf8'));
    return decoded._tag === 'Some' ? decoded.value : null;
  } catch {
    return null;
  }
}

export function clearCredentials(path = credentialsPath()): boolean {
  if (!existsSync(path)) return false;
  rmSync(path);
  return true;
}

export function isExpired(c: StoredCredentials, now = Date.now()): boolean {
  const t = Date.parse(c.expiresAt);
  return Number.isFinite(t) && t <= now;
}

/** `isExpired` by the Clock. */
export const hasExpired = (c: StoredCredentials): Effect.Effect<boolean> =>
  Effect.map(Clock.currentTimeMillis, (now) => isExpired(c, now));

/** A failed read or write of the credentials file, as the command reports it. */
const fileError = (cause: unknown) => new CliError(cause instanceof Error ? cause.message : String(cause));

export interface CredentialsService {
  /** Where they are kept. */
  readonly path: string;
  readonly load: Effect.Effect<StoredCredentials | undefined>;
  readonly save: (creds: StoredCredentials) => Effect.Effect<void, CliError>;
  /** False when there was nothing to remove. */
  readonly clear: Effect.Effect<boolean, CliError>;
}

/** The platform login `plat login` stores and every other command sends. */
export class Credentials extends Context.Service<Credentials, CredentialsService>()(
  '@ericminassian/plat/Credentials',
) {
  /** The file at `path`. */
  static layerFile(path: string): Layer.Layer<Credentials> {
    return Layer.succeed(
      Credentials,
      Credentials.of({
        path,
        load: Effect.sync(() => loadCredentials(path) ?? undefined),
        save: (creds) => Effect.try({ try: () => saveCredentials(creds, path), catch: fileError }),
        clear: Effect.try({ try: () => clearCredentials(path), catch: fileError }),
      }),
    );
  }

  /** `credentials.json` in `PLAT_CONFIG_DIR`, else `$XDG_CONFIG_HOME/plat` or `~/.config/plat`. */
  static readonly layer: Layer.Layer<Credentials> = Layer.unwrap(
    Effect.gen(function* () {
      return Credentials.layerFile(credentialsPath(yield* Env));
    }),
  );

  /** Kept in `store`, which outlives the command so tests can read what it saved. */
  static layerTest(store: { current: StoredCredentials | undefined }): Layer.Layer<Credentials> {
    return Layer.succeed(
      Credentials,
      Credentials.of({
        path: '<memory>',
        load: Effect.sync(() => store.current),
        save: (creds) => Effect.sync(() => void (store.current = creds)),
        clear: Effect.sync(() => {
          const had = store.current !== undefined;
          store.current = undefined;
          return had;
        }),
      }),
    );
  }
}
