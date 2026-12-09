import { type ChildProcess, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import {
  DEV_STORAGE_PATH,
  DEV_STORAGE_RELAY_ENV,
  EMAIL_INBOX_PATH,
  edgeSessionKey,
  headerNeeds,
  LOCAL_MAIL_URL_ENV,
  LOCAL_STAGE,
  type ResolvedManifest,
  publicStores,
} from '@ericminassian/platform-core';
import { EMULATOR_INSTALL_HINT } from '@ericminassian/platform-engine';
import { Effect } from 'effect';
import pc from 'picocolors';
import { SDK_SERVER } from '../build.ts';
import { loadProject, resolveFromApp } from '../project.ts';
import { freePort, portFree, waitForPort } from '../util/net.ts';
import { CliError, info, step, success, warn } from '../util/output.ts';
import { localFlagValues, startLocalAnalytics } from './analytics.ts';
import { type CronScheduler, forkCrons, type LocalCron } from './crons.ts';
import { tsxArgs } from './entries.ts';
import { acquireLocalStage, type LocalStage, localEnv } from './local-stage.ts';
import { createInbox, localMailUrl } from './mail.ts';
import { formatEvent, formatMail, prefixer } from './pretty.ts';
import { killTree } from './proc.ts';
import {
  type Interceptor,
  type LocalRouterState,
  localResponseHeaders,
  localRouteRecord,
  startLocalRouter,
} from './router.ts';
import { signalled } from './signals.ts';
import { relayStorage } from './storage-relay.ts';
import { localVault, localVaultFile } from './vault.ts';
import { startWebDev } from './web-dev.ts';
import { acquireLocalWorker, acquireWorkerDispatch, type Dispatcher } from './worker.ts';

export interface DevOptions {
  cwd: string;
  port: number;
  /** Print SDK trace spans too. */
  spans?: boolean;
  /** `--flag name=value`, repeatable: flags fixed for the run. */
  flags?: string[];
}

export const DEV_CONTROL_PREFIX = '/__plat_dev/';

/** Environment for `plat dev`'s processes: storage URLs go through the router's relay (see `DEV_STORAGE_PATH`). */
const DEV_STORAGE = { [DEV_STORAGE_RELAY_ENV]: '1' };

/**
 * `plat dev`: the whole app locally against the AWS Emulator.
 *
 *  emulator ← engine (same code as prod; `webMode: 'external'`)
 *  web server (SDK wrapper, tsx watch) ─┐
 *  frontend dev server (web.dev) ───────┼─ local router (core `decide()`)
 *  local sign-in page ──────────────────┤
 *  mail inbox (`Email.send` posts here) ┘
 *  worker (real Node, tsx watch) ← dispatcher (emulator SQS + EventBridge tap + local crons)
 *
 * Everything it starts lives in one scope, each piece released by its own
 * finalizer: Ctrl+C (SIGINT, SIGTERM) or a piece that fails to start ends the
 * scope, which stops what started before it in reverse order, the emulator
 * last.
 */
export const runDev = Effect.fn('runDev')(function* (opts: DevOptions) {
  // A signal is how `plat dev` ends: it interrupts the run, and the scope's finalizers stop the rest.
  yield* Effect.raceFirst(
    Effect.scoped(dev(opts)),
    Effect.tap(signalled, () => Effect.sync(() => info(pc.dim('\nstopping…')))),
  );
});

const dev = Effect.fnUntraced(function* (opts: DevOptions) {
  const { root, manifest } = yield* Effect.promise(() => loadProject(opts.cwd));
  const flags = localFlagValues(manifest, opts.flags ?? []);
  // The router binds last, after the slow emulator start; find out now.
  if (!(yield* Effect.promise(() => portFree(opts.port)))) {
    return yield* new CliError(`port ${opts.port} is in use`, {
      hint: 'another `plat dev` may be running; pick a free port with --port <port> or PLAT_DEV_PORT',
    });
  }
  let stopping = false;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stopping = true;
    }),
  );

  step('starting the AWS Emulator');
  const stage = yield* acquireLocalStage({
    root,
    manifest,
    stage: LOCAL_STAGE,
    port: opts.port,
    ...(flags ? { flags } : {}),
    log: (e) => {
      if (e.level !== 'info' || process.env.PLAT_DEV_VERBOSE) info(pc.dim(`  engine ${e.level}: ${e.msg}`));
    },
  }).pipe(
    Effect.catchTag('EmulatorError', (e) =>
      e.message === EMULATOR_INSTALL_HINT
        ? Effect.fail(new CliError('the AWS Emulator is not installed', { hint: EMULATOR_INSTALL_HINT }))
        : Effect.fail(new CliError(e.message)),
    ),
    Effect.mapError((e) => (e instanceof CliError ? e : new CliError(e.message))),
  );
  success(`provisioned ${manifest.name} (${stage.result.resources.length} resources) in the emulator`);

  // `auth.required`: the router checks sign-in before the server, as the edge does, with the key
  // the local server signs the session cookie with.
  const stageKey = manifest.auth?.required ? stage.bindings.stageKey : undefined;
  const sessionKey = stageKey ? yield* Effect.promise(() => edgeSessionKey(stageKey)) : undefined;
  const state: LocalRouterState = {
    record: localRouteRecord({
      app: manifest.name,
      stage: LOCAL_STAGE,
      deploymentId: stage.deploymentId,
      hasServer: !!manifest.web?.server,
      hasStatic: !!(manifest.web?.static || manifest.web?.dev),
      serverRoutes: manifest.web?.serverRoutes ?? ['/api/'],
      spa: manifest.web?.spa ?? true,
      ...(stage.realtime
        ? {
            realtime: {
              namespace: stage.realtime.config.namespace,
              subscribe: stage.realtime.config.subscribe,
            },
          }
        : {}),
      publicStores: publicStores(manifest),
      ...(manifest.analytics ? { analytics: { replay: manifest.analytics.replay } } : {}),
      ...(sessionKey ? { sessionKey } : {}),
    }),
    ...(manifest.web?.static ? { staticDir: resolve(root, manifest.web.static) } : {}),
    ...(stage.realtime ? { realtime: stage.realtime } : {}),
    ...(stage.publicFiles ? { publicFiles: stage.publicFiles } : {}),
    // As the edge sends them; presigned URLs name the emulator.
    ...(manifest.web
      ? {
          headers: localResponseHeaders(
            manifest.web.headers,
            headerNeeds(stage.bindings, { storageOrigin: new URL(stage.conn.endpoint).origin }),
          ),
        }
      : {}),
  };

  // ------------------------------------------------------------ analytics
  // The router answers beacons with the platform's ingest, run here against the emulator; the
  // page's errors, failed calls and poor vitals print like the server's lines.
  if (manifest.analytics) {
    const label = pc.blueBright('page  │');
    state.analytics = startLocalAnalytics(stage, manifest, {
      ...(state.staticDir ? { staticDir: state.staticDir } : {}),
      ...(flags ? { flags } : {}),
      ca: readFileSync(stage.conn.caFile),
      print: (line) => {
        const pretty = formatEvent(line, { spans: opts.spans });
        if (pretty !== null) info(`${label} ${pretty.split('\n').join(`\n${label} `)}`);
      },
      onError: (e) => warn(`analytics ingest: ${(e as Error).message}`),
    });
  }

  // ------------------------------------------------------------ mail
  // Nothing is sent locally: the server and worker post each message to the
  // inbox the router serves, and every message gets a line here.
  const inboxUrl = `http://${manifest.name}.localhost:${opts.port}${EMAIL_INBOX_PATH}`;
  const inbox = yield* Effect.acquireRelease(
    Effect.sync(() =>
      createInbox({
        app: manifest.name,
        onMessage: (mail) => info(`${pc.cyan('mail  │')} ${formatMail(mail, `${inboxUrl}/${mail.id}`)}`),
      }),
    ),
    (opened) => Effect.sync(() => opened.close()),
  );
  const mailUrl = localMailUrl(`http://127.0.0.1:${opts.port}`);

  // ------------------------------------------------------------ worker
  let dispatcher: Dispatcher | undefined;
  if (manifest.worker) {
    // The dispatcher's port first: the worker posts its own retries and sends there.
    const jobsPort = yield* Effect.promise(() => freePort());
    const worker = yield* acquireLocalWorker(stage, manifest, root, {
      mailUrl,
      jobsUrl: `http://127.0.0.1:${jobsPort}/`,
      env: DEV_STORAGE,
    });
    const out = prefixer(pc.yellow('worker│'), (s) => process.stdout.write(s), { spans: opts.spans });
    worker.child.stdout!.on('data', out);
    worker.child.stderr!.on('data', out);
    dispatcher = yield* acquireWorkerDispatch(
      stage,
      manifest,
      worker,
      (kind, name, outcome, detail) => {
        if (outcome === 'error') warn(`${kind} ${name} failed${detail ? `: ${detail}` : ''}`);
      },
      { port: jobsPort },
    );
  }
  const workerUrl = dispatcher?.url;

  const runCron = async (name: string) => {
    if (!dispatcher) throw new CliError('this app has no worker');
    if (!manifest.crons[name]) {
      throw new CliError(`no cron named ${name}`, {
        hint: `crons: ${Object.keys(manifest.crons).join(', ') || '(none)'}`,
      });
    }
    info(`${pc.magenta('cron  │')} running ${name}`);
    const r = await dispatcher.runCron(name);
    if (!r.ok) throw new CliError(`cron ${name} failed: ${r.error?.message}`);
  };
  const crons = dispatcher
    ? yield* forkCrons(
        Object.entries(manifest.crons).map(([name, c]): LocalCron => ({ name, ...c })),
        (name) => Effect.promise(() => runCron(name).catch((err: unknown) => warn((err as Error).message))),
      )
    : undefined;

  // ------------------------------------------------------------ web server
  if (manifest.web?.server) {
    const { child, port: serverPort } = yield* acquireWebServer(stage, manifest, root, {
      ...(workerUrl ? { workerUrl } : {}),
      mailUrl,
    });
    const out = prefixer(pc.green('web   │'), (s) => process.stdout.write(s), { spans: opts.spans });
    child.stdout!.on('data', out);
    child.stderr!.on('data', out);
    child.once('exit', (code) => {
      if (!stopping) warn(`web server exited (code ${code})`);
    });
    yield* Effect.tryPromise(() => waitForPort(serverPort, '127.0.0.1', 60_000)).pipe(
      Effect.match({
        onSuccess: () => {
          state.server = { host: '127.0.0.1', port: serverPort };
        },
        onFailure: (e) => warn(`web server did not start: ${messageOf(e.cause)}`),
      }),
      Effect.forkScoped,
    );
  }

  // ------------------------------------------------------------ frontend dev server
  if (manifest.web?.dev) {
    const preferred = manifest.web.dev.port;
    const devConfig = manifest.web.dev;
    const { child, port, ready } = yield* Effect.acquireRelease(
      Effect.promise(() => startWebDev(root, devConfig, opts.port)),
      (started) => Effect.sync(() => killTree(started.child)),
    );
    if (preferred && port !== preferred) {
      info(pc.dim(`  web.dev.port ${preferred} is in use; the frontend dev server gets port ${port}`));
    }
    const out = prefixer(pc.blue('front │'), (s) => process.stdout.write(s));
    child.stdout!.on('data', out);
    child.stderr!.on('data', out);
    child.once('exit', (code) => {
      if (!stopping && state.webDev) warn(`frontend dev server exited (code ${code})`);
    });
    state.webDevStarting = true;
    yield* Effect.tryPromise(() => ready).pipe(
      Effect.match({
        onSuccess: () => {
          state.webDev = { host: 'localhost', port };
        },
        onFailure: (e) => {
          if (!stopping) warn(`frontend dev server did not start: ${messageOf(e.cause)}`);
        },
      }),
      Effect.ensuring(
        Effect.sync(() => {
          state.webDevStarting = false;
        }),
      ),
      Effect.forkScoped,
    );
  }

  // ------------------------------------------------------------ vault
  // `e2ee`: the stage's bindings name this stand-in, which hands the app each local user's key.
  const vault = manifest.e2ee
    ? localVault({
        root,
        app: manifest.name,
        port: opts.port,
        onHandoff: (user) => info(pc.dim(`vault │ handed ${manifest.name} its key for user ${user}`)),
      })
    : undefined;

  // ------------------------------------------------------------ router
  const emulatorCa = readFileSync(stage.conn.caFile);
  const intercept: Interceptor[] = [
    async (req, res, url) => {
      if (url.pathname !== DEV_STORAGE_PATH) return false;
      await relayStorage(req, res, url, {
        endpoint: stage.conn.endpoint,
        ca: emulatorCa,
        port: opts.port,
      });
      return true;
    },
    async (req, res, url) => {
      if (!url.pathname.startsWith(DEV_CONTROL_PREFIX)) return false;
      const cron = /^\/__plat_dev\/cron\/([^/]+)$/.exec(url.pathname);
      if (cron && req.method === 'POST') {
        try {
          await runCron(decodeURIComponent(cron[1]!));
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
        } catch (err) {
          res
            .writeHead(400, { 'content-type': 'application/json' })
            .end(JSON.stringify({ error: (err as Error).message }));
        }
        return true;
      }
      if (vault && (await vault.handle(req, res, url))) return true;
      if (url.pathname === `${DEV_CONTROL_PREFIX}status`) {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(
            JSON.stringify({ app: manifest.name, bindings: stage.bindings, emulator: stage.conn.endpoint }),
          );
        return true;
      }
      res.writeHead(404).end();
      return true;
    },
  ];
  // Local sign-in (`/__platform/auth/*`) is served by the SDK's server wrapper in local mode.
  yield* Effect.acquireRelease(
    Effect.promise(() =>
      startLocalRouter({ port: opts.port, host: '127.0.0.1', state: () => state, inbox, intercept }),
    ),
    (router) => Effect.sync(() => router.close()),
  );

  printBanner(manifest, stage, opts.port, crons, inboxUrl, flags, root);
  return yield* Effect.never;
});

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** `spawnWebServer` for as long as the current scope: closing it kills the server's process group. */
export const acquireWebServer = (...args: Parameters<typeof spawnWebServer>) =>
  Effect.acquireRelease(
    Effect.promise(() => spawnWebServer(...args)),
    ({ child }) => Effect.sync(() => killTree(child)),
  );

/**
 * The app's server exactly as the Web Function runs it (SDK wrapper, bindings,
 * `AWS_LAMBDA_HTTP_ENDPOINT`), under `tsx watch` so edits restart it.
 */
export async function spawnWebServer(
  stage: LocalStage,
  manifest: ResolvedManifest,
  root: string,
  opts: {
    watch?: boolean;
    workerUrl?: string;
    /** `PLATFORM_LOCAL_MAIL_URL`: the local inbox the SDK posts mail to. */
    mailUrl?: string;
  } = {},
): Promise<{ child: ChildProcess; port: number }> {
  if (!manifest.web?.server) throw new Error('manifest has no web.server');
  const port = await freePort();
  const env = localEnv(stage, manifest, {
    AWS_LAMBDA_HTTP_ENDPOINT: `127.0.0.1:${port}`,
    PLATFORM_LOG_PRETTY: '1',
    ...DEV_STORAGE,
    PLATFORM_ENTRY: resolve(root, manifest.web.server),
    PLATFORM_SDK_SERVER: resolveFromApp(root, SDK_SERVER),
    // Queue sends and `Jobs.invoke` locally: the SDK posts to the dispatcher instead of invoking the
    // emulator's sandboxed Lambda.
    ...(opts.workerUrl ? { PLATFORM_LOCAL_WORKER_URL: opts.workerUrl } : {}),
    ...(opts.mailUrl ? { [LOCAL_MAIL_URL_ENV]: opts.mailUrl } : {}),
  });
  const child = spawn(process.execPath, tsxArgs('server-entry', opts.watch !== false), {
    cwd: root,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { child, port };
}

function printBanner(
  manifest: ResolvedManifest,
  stage: LocalStage,
  port: number,
  crons: CronScheduler | undefined,
  inboxUrl: string,
  flags: Readonly<Record<string, boolean | string>> | undefined,
  root: string,
): void {
  const b = stage.bindings;
  const lines = [
    '',
    `  ${pc.bold(manifest.name)} ${pc.dim('running locally on the AWS Emulator')}`,
    '',
    `  ${pc.green('➜')} App:       ${pc.underline(`http://${manifest.name}.localhost:${port}`)}  ${pc.dim(`(or http://localhost:${port})`)}`,
    `  ${pc.dim('➜')} Emulator:  ${stage.conn.endpoint}`,
  ];
  if (b.table) lines.push(`  ${pc.dim('➜')} Database:  ${b.table}`);
  const queues = b.jobs?.queues ?? [];
  if (queues.length) lines.push(`  ${pc.dim('➜')} Queues:    ${queues.join(', ')}`);
  if (manifest.events.length) lines.push(`  ${pc.dim('➜')} Events:    ${manifest.events.join(', ')}`);
  if (b.storage) {
    const stores = b.storage.stores.map((s) =>
      b.storage?.public?.includes(s) ? `${s} ${pc.dim('(public)')}` : s,
    );
    lines.push(`  ${pc.dim('➜')} Storage:   ${stores.join(', ')}`);
  }
  if (b.auth) lines.push(`  ${pc.dim('➜')} Auth:      local sign-in at /__platform/auth/login (any email)`);
  if (manifest.realtime) {
    // The emulator never calls the authorizer, so signed-in subscribe tokens aren't checked locally.
    const who =
      manifest.realtime.subscribe === 'signed-in' ? 'signed-in (tokens not checked locally)' : 'public';
    lines.push(`  ${pc.dim('➜')} Realtime:  ${manifest.realtime.channels.join(', ')} ${pc.dim(`· ${who}`)}`);
  }
  if (manifest.email) {
    const from = b.email ? `from ${b.email.from}, ` : '';
    lines.push(`  ${pc.dim('➜')} Mail:      ${pc.underline(inboxUrl)} ${pc.dim(`· ${from}nothing is sent`)}`);
  }
  if (manifest.analytics) {
    const replay = manifest.analytics.replay > 0 ? ', replays recorded' : '';
    lines.push(
      `  ${pc.dim('➜')} Analytics: ${pc.dim(`beacons answered locally${replay}; page errors and poor vitals print here`)}`,
    );
  }
  if (manifest.e2ee) {
    const keys = relative(root, localVaultFile(root));
    lines.push(
      `  ${pc.dim('➜')} E2EE:      ${pc.dim(`a stand-in vault hands out each user's key, kept in ${keys}`)}`,
    );
  }
  if (flags) {
    const set = Object.entries(flags).map(([name, value]) => `${name}=${String(value)}`);
    lines.push(`  ${pc.dim('➜')} Flags:     ${set.join(', ')} ${pc.dim('· change with --flag name=value')}`);
  }
  for (const name of Object.keys(manifest.crons)) {
    const next = crons?.next(name);
    lines.push(
      `  ${pc.dim('➜')} Cron:      ${name} ${pc.dim(`next ${next?.toISOString() ?? '?'} · now: plat dev run-cron ${name}`)}`,
    );
  }
  lines.push('', pc.dim('  Ctrl+C to stop. Emulator state lives in memory and is discarded on exit.'), '');
  info(lines.join('\n'));
}

/** `plat dev run-cron <name>`: ask a running `plat dev` to fire a cron now. */
export async function runCronOnDev(name: string, port: number): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}${DEV_CONTROL_PREFIX}cron/${encodeURIComponent(name)}`, {
      method: 'POST',
    });
  } catch {
    throw new CliError(`no \`plat dev\` running on port ${port}`, {
      hint: 'start it with `plat dev` (or pass --port)',
    });
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new CliError(body.error ?? `HTTP ${res.status}`);
  }
}
