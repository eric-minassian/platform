import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { LOCAL_MAIL_URL_ENV } from '@ericminassian/platform-core';
import { EMULATOR_INSTALL_HINT } from '@ericminassian/platform-engine';
import { Effect } from 'effect';
import { withLocalBin } from '../build.ts';
import { loadProject } from '../project.ts';
import { freePort } from '../util/net.ts';
import { CliError, step, success } from '../util/output.ts';
import { acquireLocalStage, localEnv } from './local-stage.ts';
import { createInbox, startInboxServer } from './mail.ts';
import { killTree } from './proc.ts';
import { signalled } from './signals.ts';
import { acquireLocalWorker, acquireWorkerDispatch, type Dispatcher } from './worker.ts';

export const INTEGRATION_CONFIG = 'vitest.integration.config.ts';

/**
 * `plat test`: a throwaway emulator with this app's resources (stage `test`),
 * then vitest with the same environment the deployed code gets. Uses
 * `vitest.integration.config.ts` when present. Mail goes to an inbox on a
 * loopback port that tests read (`localInbox` in the SDK's testing module).
 * Everything it starts is released when vitest exits, or when starting it
 * fails or is interrupted. Answers vitest's exit code.
 */
export const runTests = (opts: { cwd: string; args: string[] }) =>
  Effect.raceFirst(
    tests(opts),
    // Ctrl+C reaches vitest too; the emulator and the rest stop with the run's scope.
    Effect.flatMap(signalled, (signal) =>
      Effect.fail(new CliError('interrupted', { exitCode: signal === 'SIGINT' ? 130 : 143 })),
    ),
  );

const tests = Effect.fn('runTests')(function* (opts: { cwd: string; args: string[] }) {
  const { root, manifest } = yield* Effect.promise(() => loadProject(opts.cwd));
  step('starting the AWS Emulator');
  const stage = yield* acquireLocalStage({ root, manifest, stage: 'test', port: 3999 }).pipe(
    Effect.catchTag('EmulatorError', (e) =>
      Effect.fail(
        e.message === EMULATOR_INSTALL_HINT
          ? new CliError('the AWS Emulator is not installed', { hint: EMULATOR_INSTALL_HINT })
          : new CliError(e.message),
      ),
    ),
    Effect.mapError((e) => (e instanceof CliError ? e : new CliError(e.message))),
  );
  success(`provisioned ${manifest.name} (stage test)`);
  const inbox = yield* Effect.acquireRelease(
    Effect.promise(() => startInboxServer(createInbox({ app: manifest.name }))),
    (opened) => Effect.promise(() => opened.stop()),
  );
  let dispatcher: Dispatcher | undefined;
  if (manifest.worker) {
    // The dispatcher's port first: the worker posts its own retries and sends there.
    const jobsPort = yield* Effect.promise(() => freePort());
    const worker = yield* acquireLocalWorker(stage, manifest, root, {
      watch: false,
      mailUrl: inbox.url,
      jobsUrl: `http://127.0.0.1:${jobsPort}/`,
    });
    worker.child.stdout?.pipe(process.stdout);
    worker.child.stderr?.pipe(process.stderr);
    dispatcher = yield* acquireWorkerDispatch(stage, manifest, worker, () => {}, { port: jobsPort });
  }
  const args = ['run'];
  if (existsSync(join(root, INTEGRATION_CONFIG)) && !opts.args.includes('--config'))
    args.push('--config', INTEGRATION_CONFIG);
  args.push(...opts.args);
  const env = withLocalBin(
    root,
    localEnv(stage, manifest, {
      PLATFORM_TEST: '1',
      [LOCAL_MAIL_URL_ENV]: inbox.url,
      ...(dispatcher ? { PLATFORM_LOCAL_WORKER_URL: dispatcher.url } : {}),
    }),
  );
  return yield* Effect.callback<number, CliError>((resume) => {
    const child = spawn('vitest', args, {
      cwd: root,
      stdio: 'inherit',
      shell: process.platform === 'win32',
      env,
    });
    child.once('exit', (code) => resume(Effect.succeed(code ?? 1)));
    child.once('error', (err) =>
      resume(
        Effect.fail(
          new CliError(`could not run vitest: ${err.message}`, { hint: 'add vitest to devDependencies' }),
        ),
      ),
    );
    // Interrupted (Ctrl+C reaches vitest itself too): its process group goes with the rest.
    return Effect.sync(() => killTree(child));
  });
}, Effect.scoped);
