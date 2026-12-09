import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { get } from 'node:https';
import { join } from 'node:path';
import {
  type AuthBindings,
  agentPath,
  agentScriptTag,
  agentSitesKey,
  type FlagsDocument,
  flagDefaults,
  names,
  REPLAY_SESSIONS_PER_DAY,
  type ResolvedManifest,
  type TelemetryEvent,
} from '@ericminassian/platform-core';
import { agentBundle, Aws } from '@ericminassian/platform-engine';
import {
  cloudWatchLogSink,
  createIngest,
  dynamoIngestStore,
  jwksTokenVerifier,
  type LogSink,
  type MapSource,
  s3ReplaySink,
  type TokenVerifier,
} from '@ericminassian/platform-engine/analytics';
import { Context } from 'effect';
import { CliError } from '../util/output.ts';
import type { LocalStage } from './local-stage.ts';
import type { LocalAnalytics } from './router.ts';

/**
 * `plat dev --flag name=value`: every declared flag's value for the run, the
 * defaults (`flagDefaults`) where none is given. `true`/`false` for an on/off
 * flag, a declared variant for the others.
 */
export function localFlagValues(
  manifest: Pick<ResolvedManifest, 'flags'>,
  specs: readonly string[],
): Record<string, boolean | string> | undefined {
  const declared = manifest.flags;
  const declaredNames = Object.keys(declared);
  if (!declaredNames.length) {
    if (specs.length)
      throw new CliError('--flag: this app declares no flags', {
        hint: 'declare them in plat.config.ts `flags`',
      });
    return undefined;
  }
  const values = flagDefaults(declared);
  for (const spec of specs) {
    const eq = spec.indexOf('=');
    const name = eq < 0 ? spec : spec.slice(0, eq);
    const flag = declared[name];
    if (!flag)
      throw new CliError(`--flag: no flag named ${name}`, { hint: `flags: ${declaredNames.join(', ')}` });
    const value = eq < 0 ? '' : spec.slice(eq + 1);
    if (flag.variants) {
      if (!flag.variants.includes(value))
        throw new CliError(`--flag: ${name} has no variant "${value}"`, {
          hint: `variants: ${flag.variants.join(', ')}`,
        });
      values[name] = value;
    } else {
      if (value !== 'true' && value !== 'false')
        throw new CliError(`--flag: ${name} is on or off`, {
          hint: `--flag ${name}=true or --flag ${name}=false`,
        });
      values[name] = value === 'true';
    }
  }
  return values;
}

/** The flags document the local ingest answers views from: each flag fixed at its value for everyone. */
export function localFlagsDocument(
  manifest: Pick<ResolvedManifest, 'flags'>,
  values: Readonly<Record<string, boolean | string>>,
): FlagsDocument {
  return {
    v: 1,
    updatedAt: 0,
    flags: Object.fromEntries(
      Object.entries(manifest.flags).map(([name, f]) => [
        name,
        {
          ...(f.variants ? { variants: [...f.variants] } : {}),
          enabled: true,
          rollout: 100,
          serve: String(values[name]),
          salt: 'local',
        },
      ]),
    ),
  };
}

/**
 * The issuers a local token may name, as the SDK takes them (`acceptedIssuers`):
 * the emulator has named its issuer three ways across versions.
 */
export function localIssuers(auth: Pick<AuthBindings, 'issuer' | 'jwksUri'>): string[] {
  const ofKeys = auth.jwksUri.replace(/\/\.well-known\/jwks\.json$/, '');
  const local = new URL(ofKeys);
  local.hostname = new URL(auth.issuer).hostname.replace(/\.amazonaws\.com$/, '.localhost');
  return [...new Set([auth.issuer, ofKeys, local.href])];
}

/** `fetch` for the emulator's HTTPS endpoint, whose certificate only its own CA signs. */
function emulatorFetch(ca: Buffer) {
  return (url: string) =>
    new Promise<Response>((resolve, reject) => {
      get(url, { ca }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.once('end', () =>
          resolve(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode ?? 502,
              headers: { 'content-type': res.headers['content-type'] ?? 'application/json' },
            }),
          ),
        );
        res.once('error', reject);
      }).once('error', reject);
    });
}

/**
 * Source maps of a `web.static` build, where the deploy would have put them:
 * the ingest asks for `names.sourceMapKey` of this run's deployment.
 */
function staticMaps(
  app: string,
  stage: string,
  deploymentId: string,
  staticDir: string | undefined,
): MapSource {
  const prefix = names.sourceMapKey(app, stage, deploymentId, '');
  return async (key) => {
    if (!staticDir || !key.startsWith(prefix)) return undefined;
    const rel = key.slice(prefix.length);
    if (rel.split('/').some((p) => p === '..' || p === '')) return undefined;
    return readFile(join(staticDir, rel), 'utf8').catch(() => undefined);
  };
}

/** Lines to the emulator's log group, and each to the terminal too. */
function teeLogs(sink: LogSink, print: (line: TelemetryEvent) => void): LogSink {
  return {
    async write(group, lines) {
      for (const line of lines) print(line);
      await sink.write(group, lines);
    },
  };
}

/**
 * The stage's browser analytics under `plat dev`: the same ingest the
 * platform runs, against the emulator (its telemetry table, the stage's
 * browser log group, the replay bucket), with the run's flag values.
 */
export function startLocalAnalytics(
  stage: LocalStage,
  manifest: ResolvedManifest,
  opts: {
    staticDir?: string;
    flags?: Readonly<Record<string, boolean | string>>;
    ca: Buffer;
    print: (line: TelemetryEvent) => void;
    onError: (e: unknown) => void;
  },
): LocalAnalytics {
  const { clients } = Context.get(stage.services, Aws);
  const replayBucket = stage.platform.analytics?.replayBucket;
  if (!replayBucket) throw new Error('the local platform has no replay bucket');
  const auth = stage.bindings.auth;
  const tokens: TokenVerifier = auth
    ? jwksTokenVerifier({ jwksUri: auth.jwksUri, issuer: localIssuers(auth), fetch: emulatorFetch(opts.ca) })
    : { verify: async () => undefined };
  const store = dynamoIngestStore(clients.dynamodb, stage.platform.telemetryTable);
  const doc = opts.flags ? localFlagsDocument(manifest, opts.flags) : undefined;
  const secret = randomBytes(32).toString('base64url');
  const ingest = createIngest({
    // No control plane writes the flags row locally: the run's values stand in for it.
    store: { ...store, flags: async () => doc },
    logs: teeLogs(cloudWatchLogSink(clients.logs), opts.print),
    maps: staticMaps(manifest.name, stage.stage, stage.deploymentId, opts.staticDir),
    replays: s3ReplaySink(clients.s3, replayBucket),
    tokens,
    secret: async () => secret,
    replaySessionsPerDay: REPLAY_SESSIONS_PER_DAY,
    onError: opts.onError,
  });
  const { agent, recorder } = agentBundle;
  return {
    files: { [agentSitesKey(agent.hash)]: agent.code, [agentSitesKey(recorder.hash)]: recorder.code },
    tag: agentScriptTag({
      path: agentPath(agent.hash),
      rev: stage.deploymentId,
      flags: flagDefaults(manifest.flags),
      ...(manifest.e2ee ? { maskText: true } : {}),
    }),
    ingest,
    secret,
  };
}
