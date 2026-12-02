import { relative, resolve } from 'node:path';
import { NodeServices } from '@effect/platform-node';
import { DeploymentRecord, DEPLOYMENT_HEADER_ENV, PLATFORM_DEFAULTS } from '@ericminassian/platform-core';
import { type Command, Option } from 'commander';
import { Effect, Schema } from 'effect';
import pc from 'picocolors';
import { Api } from '../api.ts';
import { exportEnv, maskValue, setOutput } from '../github.ts';
import { initApp } from '../init.ts';
import { Project } from '../runtime/project.ts';
import { attempt, attemptPromise, CliError, EXIT, Output } from '../util/output.ts';
import { action, type CommonOpts, withCommon } from './common.ts';

/** `plat deploy --json`: the deployment as the API answered it, its URL and the pin later steps send. */
const DeployDocument = Schema.Struct({
  deployment: DeploymentRecord,
  url: Schema.optional(Schema.String),
  pin: Schema.optional(Schema.String),
});

export function registerLifecycle(program: Command): void {
  withCommon(
    program
      .command('init [dir]')
      .description('scaffold a new app from the template (local files only; create the GitHub repo yourself)')
      .option('--name <app>', 'app name (default: directory name)')
      .option('--force', 'write into a non-empty directory'),
  ).action(
    action(
      Effect.fn('init')(function* (
        dir: string | undefined,
        opts: CommonOpts & { name?: string; force?: boolean },
      ) {
        const { cwd } = yield* Project;
        const target = dir ?? opts.name ?? '.';
        const r = yield* attempt(() =>
          initApp({
            dir: resolve(cwd, target),
            ...(opts.name ? { name: opts.name } : {}),
            ...(opts.force ? { force: true } : {}),
          }),
        );
        const rel = relative(cwd, r.dir) || '.';
        yield* (yield* Output).result(r, (v) =>
          [
            `${pc.green('✓')} created ${pc.bold(v.name)} in ${rel} (${v.files.length} files)`,
            '',
            '  next:',
            rel === '.' ? '' : `    cd ${rel}`,
            '    pnpm install                               # creates the lockfile CI installs from',
            '    pnpm dev                                   # local, on the AWS Emulator',
            `    plat apps create ${v.name} --repo <owner>/${v.name}   # register before the first push`,
            `    git init && git add -A && git commit -m "Initial commit"`,
            `    gh repo create <owner>/${v.name} --private --source . --push   # CI deploys https://${v.name}.<domain>`,
          ]
            .filter(Boolean)
            .join('\n'),
        );
      }),
    ),
  );

  withCommon(
    program
      .command('build')
      .description('bundle the app into deployable artifacts (.plat/build)')
      .option('--out <dir>', 'output directory')
      .option('--no-minify', 'skip minification'),
  ).action(
    action(
      Effect.fn('build')(function* (opts: CommonOpts & { out?: string; minify: boolean }) {
        const { cwd } = yield* Project;
        // build.ts is promise-based: its failures are CliErrors, anything else a defect.
        const r = yield* attemptPromise(async () => {
          const { buildApp } = await import('../build.ts');
          return buildApp({ cwd, ...(opts.out ? { outDir: opts.out } : {}), minify: opts.minify });
        });
        const out = yield* Output;
        if (!out.json) yield* out.success(`built ${r.manifest.name}`);
        yield* out.result({ app: r.manifest.name, files: r.files }, (v) =>
          Object.entries(v.files)
            .map(([k, p]) => `  ${k.padEnd(14)} ${relative(cwd, p)}`)
            .join('\n'),
        );
      }),
    ),
  );

  withCommon(
    program
      .command('deploy')
      .description('build and deploy (CI derives the stage: PR → pr-<n>, main → prod)')
      .option('--stage <stage>', 'target stage (required outside CI)')
      .option('--no-wait', "don't wait for the deployment to finish")
      .addOption(
        // An environment variable too, which a CLI from before it ignores (a flag would fail it).
        new Option(
          '--pin',
          "the next steps send the deployment's pin (PLATFORM_DEPLOYMENT_HEADER): return once it serves the new build, not the public route",
        ).env('PLAT_DEPLOY_PIN'),
      ),
  ).action(
    action(
      Effect.fn('deploy')(function* (opts: CommonOpts & { stage?: string; wait: boolean; pin?: boolean }) {
        const { deploy } = yield* Effect.promise(() => import('../deploy.ts'));
        const r = yield* deploy({
          cwd: (yield* Project).cwd,
          ...(opts.stage ? { stage: opts.stage } : {}),
          wait: opts.wait,
          ...(opts.pin ? { pin: true } : {}),
        });
        yield* (yield* Output).encoded(
          DeployDocument,
          { deployment: r.deployment, url: r.url, ...(r.pin ? { pin: r.pin } : {}) },
          (v) => v.url,
        );
      }),
    ),
  );

  withCommon(
    program
      .command('pin <deployment>')
      .description(
        "CI: a deployment's pin, for a job after the deploy's (which keeps it out of its outputs): masked, into PLATFORM_DEPLOYMENT_HEADER",
      ),
  ).action(
    action(
      Effect.fn('pin')(function* (deployment: string) {
        // Only the deploy's own caller is shown it: in CI, the same repository and actor.
        const { pin } = yield* (yield* Api).deployments.get({ params: { id: deployment } });
        if (pin) {
          yield* maskValue(pin);
          yield* exportEnv(DEPLOYMENT_HEADER_ENV, pin);
          yield* setOutput('pinned', 'true');
        }
        yield* (yield* Output).result({ deployment, pinned: pin !== undefined }, (v) =>
          v.pinned
            ? `${deployment}'s pin is in ${DEPLOYMENT_HEADER_ENV} for the job's later steps`
            : `${deployment} has no pin for this caller`,
        );
      }),
    ),
  );

  // `plat dev` and `plat test` run dev/*'s scoped Effects on the Node child processes they start;
  // `plat dev run-cron` is promise-based (`attemptPromise`: a thrown CliError fails it).
  const dev = withCommon(
    program
      .command('dev')
      .description('run the app locally against the AWS Emulator')
      .addOption(
        new Option('--port <port>', 'local router port')
          .default(String(PLATFORM_DEFAULTS.localPort))
          .env('PLAT_DEV_PORT'),
      )
      .option('--spans', 'also print trace spans (db, queue, fetch calls)')
      .option(
        '--flag <name=value>',
        'fix a feature flag for this run (repeatable): true/false, or a variant',
        (value: string, all: string[]) => [...all, value],
        [] as string[],
      ),
  ).action(
    action(
      Effect.fn('dev')(function* (opts: CommonOpts & { port: string; spans?: boolean; flag: string[] }) {
        const port = yield* parsePort(opts.port);
        const { cwd } = yield* Project;
        const { runDev } = yield* Effect.promise(() => import('../dev/index.ts'));
        yield* runDev({
          cwd,
          port,
          ...(opts.spans ? { spans: true } : {}),
          ...(opts.flag.length ? { flags: opts.flag } : {}),
        }).pipe(Effect.provide(NodeServices.layer));
      }),
    ),
  );

  withCommon(
    dev
      .command('run-cron <name>')
      .description('fire a cron now in a running `plat dev` (same --port as `plat dev`)'),
  ).action(
    action(
      Effect.fn('dev.run-cron')(function* (name: string, _opts: CommonOpts, cmd: Command) {
        // `--port` belongs to `plat dev` (the parent); commander parses it there.
        const port = yield* parsePort(
          cmd.parent?.opts<{ port?: string }>().port ?? String(PLATFORM_DEFAULTS.localPort),
        );
        yield* attemptPromise(async () => {
          const { runCronOnDev } = await import('../dev/index.ts');
          await runCronOnDev(name, port);
        });
        yield* (yield* Output).result({ cron: name, triggered: true }, () => `${pc.green('✓')} ran ${name}`);
      }),
    ),
  );

  withCommon(
    program
      .command('test')
      .description('run integration tests against a throwaway AWS Emulator with this app provisioned')
      .argument('[vitestArgs...]', 'extra arguments for vitest')
      .allowUnknownOption(),
  ).action(
    action(
      Effect.fn('test')(function* (vitestArgs: string[] | undefined) {
        const { cwd } = yield* Project;
        const { runTests } = yield* Effect.promise(() => import('../dev/test.ts'));
        const code = yield* runTests({ cwd, args: vitestArgs ?? [] }).pipe(
          Effect.provide(NodeServices.layer),
        );
        return yield* code === 0
          ? Effect.void
          : Effect.fail(new CliError(`tests failed (vitest exit ${code})`, { exitCode: code }));
      }),
    ),
  );
}

export function parsePort(v: string): Effect.Effect<number, CliError> {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || n > 65535)
    return Effect.fail(new CliError(`invalid port ${v}`, { exitCode: EXIT.usage }));
  return Effect.succeed(n);
}
