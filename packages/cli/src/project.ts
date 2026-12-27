import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  APP_CONFIG_FILE,
  type AppConfig,
  PAYLOAD_SCHEMAS_MAX_CHARS,
  payloadJsonSchema,
  payloadSchemaOf,
  type ResolvedManifest,
} from '@ericminassian/platform-core';
import { parseManifestSync } from '@ericminassian/platform-core/parse-manifest';
import { InvalidManifest } from '@ericminassian/platform-core/platform-api';
import { build as esbuild } from 'esbuild';
import { buildFailureList } from './util/esbuild.ts';
import { CliError, EXIT } from './util/output.ts';

/** Apps configured with JSON before `plat.config.ts`; only detected to say how to move. */
const LEGACY_MANIFEST_FILE = 'platform.json';

export interface LoadedProject {
  /** Directory containing plat.config.ts. */
  root: string;
  /**
   * The config's default export as JSON, with its payloads' JSON Schemas (`payloadSchemas`): exactly
   * what is validated, built and deployed.
   */
  raw: Record<string, unknown>;
  manifest: ResolvedManifest;
}

/** The promise-based modules (build.ts, dev/*) still name it this; commands use the `Project` service. */
export type Project = LoadedProject;

/** Walk up from `cwd` to the nearest directory containing `name`. */
function findUp(cwd: string, name: string): string | null {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, name))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Walk up from `cwd` to the nearest plat.config.ts. */
export function findProjectRoot(cwd: string): string | null {
  return findUp(cwd, APP_CONFIG_FILE);
}

export async function loadProject(cwd: string): Promise<LoadedProject> {
  const root = findProjectRoot(cwd);
  if (!root) {
    const legacy = findUp(cwd, LEGACY_MANIFEST_FILE);
    throw new CliError(`no ${APP_CONFIG_FILE} found in ${cwd} or its parents`, {
      hint: legacy
        ? `${join(legacy, LEGACY_MANIFEST_FILE)} is no longer read: move its fields into ${APP_CONFIG_FILE} as \`export default defineApp({ ... })\` from '@ericminassian/platform/config'`
        : 'run this inside an app, or create one with `plat init <dir> --name <app>`',
      exitCode: EXIT.usage,
    });
  }
  const exported = await importConfig(root);
  if (exported === null || typeof exported !== 'object' || Array.isArray(exported)) {
    throw new CliError(`${APP_CONFIG_FILE} must default-export the app config`, {
      hint: "export default defineApp({ name: '...' }) from '@ericminassian/platform/config'",
      exitCode: EXIT.usage,
    });
  }
  // The platform receives JSON, so validate (and later deploy) the JSON form.
  const raw = JSON.parse(JSON.stringify(exported)) as Record<string, unknown>;
  try {
    // Once it's known to be a config: a broken one's issues come before what its schemas hold.
    parseManifestSync(raw);
    const schemas = payloadSchemas(exported as AppConfig);
    if (schemas) raw.schemas = schemas;
    return { root, raw, manifest: parseManifestSync(raw) };
  } catch (err) {
    if (err instanceof InvalidManifest) throw new CliError(err.message, { exitCode: EXIT.usage });
    throw err;
  }
}

type PayloadSchemas = NonNullable<ResolvedManifest['schemas']>;

/**
 * The JSON Schemas of the queue, event and channel payloads the config declares: its Effect schemas
 * don't survive as JSON, and the console, which sends messages by hand, never runs app code. A
 * payload with no JSON form is left out, and so are the largest past `PAYLOAD_SCHEMAS_MAX_CHARS`.
 * Undefined when that leaves none.
 */
function payloadSchemas(config: AppConfig): PayloadSchemas | undefined {
  const declared = {
    queues: config.queues,
    events: Array.isArray(config.events) ? undefined : config.events,
    channels: config.realtime?.channels,
  };
  const found = (Object.keys(declared) as Array<keyof typeof declared>).flatMap((kind) =>
    Object.entries(declared[kind] ?? {}).flatMap(([name, declaration]) => {
      const payload = payloadSchemaOf(declaration);
      const schema = payload && payloadJsonSchema(payload);
      return schema ? [{ kind, name, schema, chars: JSON.stringify(schema).length }] : [];
    }),
  );
  const largestFirst = found.toSorted((a, b) => b.chars - a.chars);
  for (;;) {
    if (!largestFirst.length) return undefined;
    const kept = new Set(largestFirst);
    const schemasOf = (kind: keyof typeof declared) =>
      Object.fromEntries(found.filter((f) => f.kind === kind && kept.has(f)).map((f) => [f.name, f.schema]));
    const schemas = {
      queues: schemasOf('queues'),
      events: schemasOf('events'),
      channels: schemasOf('channels'),
    };
    if (JSON.stringify(schemas).length <= PAYLOAD_SCHEMAS_MAX_CHARS) return schemas;
    largestFirst.shift();
  }
}

/**
 * Bundles the config (its relative imports included, packages left external)
 * into `.plat/` and imports that, like Vite does for vite.config.ts. This
 * works whatever the app's package `type` is, and a fresh file name means a
 * changed config is always re-read.
 */
async function importConfig(root: string): Promise<unknown> {
  const outfile = join(root, '.plat', `config-${process.pid}-${Date.now()}.mjs`);
  try {
    await esbuild({
      entryPoints: [join(root, APP_CONFIG_FILE)],
      outfile,
      bundle: true,
      packages: 'external',
      platform: 'node',
      format: 'esm',
      target: 'node24',
      sourcemap: 'inline',
      logLevel: 'silent',
      absWorkingDir: root,
    });
  } catch (err) {
    throw new CliError(`could not compile ${APP_CONFIG_FILE}:${buildFailureList(err)}`, {
      exitCode: EXIT.usage,
    });
  }
  try {
    const mod = (await import(pathToFileURL(outfile).href)) as { default?: unknown };
    return mod.default;
  } catch (err) {
    throw new CliError(`${APP_CONFIG_FILE} threw while loading: ${(err as Error).message}`, {
      exitCode: EXIT.usage,
    });
  } finally {
    rmSync(outfile, { force: true });
  }
}

export function cliVersion(): string {
  return (cliPackageJson().version as string | undefined) ?? '0.0.0';
}

export function cliPackageRoot(): string {
  return fileURLToPath(new URL('..', import.meta.url));
}

function cliPackageJson(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(cliPackageRoot(), 'package.json'), 'utf8')) as Record<string, unknown>;
}

/**
 * Resolve a module the way the *app* would (its own node_modules first), so
 * the server wrapper and app code share one copy of the SDK. Falls back to the
 * CLI's own dependency.
 */
export function resolveFromApp(appRoot: string, specifier: string): string {
  try {
    return createRequire(join(appRoot, 'package.json')).resolve(specifier);
  } catch {
    return createRequire(import.meta.url).resolve(specifier);
  }
}

/**
 * The version of `@ericminassian/platform` the app's bundles are built with:
 * its own install, else the CLI's. Undefined when neither can be read.
 */
export function appSdkVersion(appRoot: string): string | undefined {
  // The package's exports don't include package.json; walk up from its entry instead.
  let dir = dirname(resolveFromApp(appRoot, '@ericminassian/platform'));
  for (;;) {
    const file = join(dir, 'package.json');
    if (existsSync(file)) {
      const pkg = JSON.parse(readFileSync(file, 'utf8')) as { name?: string; version?: string };
      if (pkg.name === '@ericminassian/platform') return pkg.version;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
