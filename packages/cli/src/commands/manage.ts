import { readFileSync } from 'node:fs';
import {
  ENV_NAME_PATTERN,
  INVOKE_NAME_PATTERN,
  invokePayload,
  JOB_PAYLOAD_MAX_BYTES,
  jobPayloadBytes,
  PROD_STAGE,
} from '@ericminassian/platform-core';
import type { Command } from 'commander';
import pc from 'picocolors';
import { CliError, EXIT, result, table } from '../util/output.ts';
import { confirmByTyping, prompt } from '../util/prompt.ts';
import { shortTime } from '../util/time.ts';
import { action, apiFor, appFor, type CommonOpts, withTarget } from './common.ts';
import { readStdin } from './observe.ts';

type TargetOpts = CommonOpts & { stage: string };

export function registerManage(program: Command): void {
  // ------------------------------------------------------------ secrets
  const secrets = program.command('secrets').description('app secrets (values never shown)');

  withTarget(secrets.command('list').description('secret names for a stage (and shared ones)')).action(
    action(async (opts: TargetOpts) => {
      const list = await apiFor(opts).listSecrets(await appFor(opts), { stage: opts.stage });
      result(list, (l) =>
        table(
          l.map((s) => ({
            name: s.name,
            scope: s.scope,
            stage: s.stage ?? '',
            updated: s.updatedAt ? shortTime(s.updatedAt) : '',
          })),
        ),
      );
    }),
  );

  withTarget(
    secrets
      .command('set <name> [value]')
      .description('set a secret (value from the argument or stdin)')
      .option('--shared', 'app-wide: every stage without its own value uses it'),
  ).action(
    action(async (name: string, value: string | undefined, opts: TargetOpts & { shared?: boolean }) => {
      checkSecretName(name);
      const v = value ?? (process.stdin.isTTY ? await prompt(`value for ${name}: `) : readStdin());
      if (!v) throw new CliError('empty secret value', { exitCode: EXIT.usage });
      const info = await apiFor(opts).setSecret(
        await appFor(opts),
        name,
        opts.shared ? { value: v, shared: true } : { value: v, stage: opts.stage },
      );
      result(
        info,
        () =>
          `${pc.green('✓')} set ${name} (${opts.shared ? 'shared' : opts.stage}); new value applies within ~5 minutes`,
      );
    }),
  );

  withTarget(
    secrets
      .command('rm <name>')
      .description('delete a secret')
      .option('--shared', 'delete the app-wide value'),
  ).action(
    action(async (name: string, opts: TargetOpts & { shared?: boolean }) => {
      checkSecretName(name);
      await apiFor(opts).deleteSecret(
        await appFor(opts),
        name,
        opts.shared ? { shared: true } : { stage: opts.stage },
      );
      result({ deleted: name }, () => `${pc.green('✓')} deleted ${name}`);
    }),
  );

  // ------------------------------------------------------------ deployments & stages
  withTarget(program.command('deployments').description('recent deployments'), false).action(
    action(async (opts: CommonOpts & { stage?: string }) => {
      const list = await apiFor(opts).listDeployments(await appFor(opts), opts.stage);
      result(list, (l) =>
        table(
          l.map((d) => ({
            id: d.id,
            stage: d.stage,
            status:
              d.status === 'succeeded'
                ? pc.green(d.status)
                : d.status === 'failed'
                  ? pc.red(d.status)
                  : d.status,
            commit: d.commit?.slice(0, 7) ?? '',
            message: (d.message ?? '').slice(0, 50),
            by: d.actor,
            at: shortTime(d.createdAt),
          })),
        ),
      );
    }),
  );

  withTarget(program.command('stages').description('stages of an app'), false).action(
    action(async (opts: CommonOpts) => {
      const list = await apiFor(opts).listStages(await appFor(opts));
      result(list, (l) =>
        table(
          l.map((s) => ({
            stage: s.stage,
            status: s.status,
            url: s.url,
            deployment: s.currentDeployment ?? '',
            updated: shortTime(s.updatedAt),
          })),
        ),
      );
    }),
  );

  withTarget(
    program
      .command('rollback')
      .description('point a stage back at its previous deployment')
      .option('--to <deploymentId>', 'a specific earlier deployment')
      .option('--no-wait', "don't wait for this machine to be served the deployment"),
  ).action(
    action(async (opts: TargetOpts & { to?: string; wait: boolean }) => {
      const r = await apiFor(opts).rollback(await appFor(opts), opts.stage, opts.to);
      // Not while the name is answered elsewhere (an adopted app's prod before its DNS moves).
      if (opts.wait && r.servedElsewhere === undefined) {
        const { confirmServedHere } = await import('../edge.ts');
        // Every routed stage answers health (its server or the edge), with the deployment id.
        await confirmServedHere(r.url, r.currentDeployment, { health: true });
      }
      result(r, (v) =>
        [
          `${pc.green('✓')} rolled back ${opts.stage} to ${v.currentDeployment}: ${v.url}`,
          ...(v.servedElsewhere
            ? [pc.yellow(`  ${new URL(v.url).host} is still answered elsewhere (${v.servedElsewhere})`)]
            : []),
        ].join('\n'),
      );
    }),
  );

  withTarget(
    program
      .command('destroy')
      .description('delete a stage and its resources')
      .option('--yes', 'skip the confirmation prompt')
      .option('--force', 'required to destroy prod'),
    false,
  ).action(
    action(async (opts: CommonOpts & { stage?: string; yes?: boolean; force?: boolean }) => {
      if (!opts.stage) throw new CliError('--stage is required', { exitCode: EXIT.usage });
      if (opts.stage === PROD_STAGE && !opts.force) {
        throw new CliError('refusing to destroy prod', {
          hint: 'pass --force if you really mean it',
          exitCode: EXIT.usage,
        });
      }
      const app = await appFor(opts);
      await confirmByTyping(`destroy ${app}/${opts.stage}?`, opts.stage, opts.yes);
      await apiFor(opts).destroyStage(app, opts.stage);
      result(
        { app, stage: opts.stage, destroyed: true },
        () => `${pc.green('✓')} destroying ${app}/${opts.stage}`,
      );
    }),
  );

  // ------------------------------------------------------------ jobs: invoke handlers, dead letters
  const jobs = program
    .command('jobs')
    .description(
      "the worker's jobs: run an invoke handler, and dead letters (runs that failed every attempt)",
    );
  withTarget(
    jobs
      .command('invoke <name>')
      .description(
        "run the worker's invoke.<name> handler on a deployed stage, as Jobs.invoke does from app code; " +
          'the payload is JSON from --payload, --payload-file or stdin (none: no payload)',
      )
      .option('--payload <json>', 'the payload, as JSON')
      .option('--payload-file <path>', 'a file holding the payload as JSON (`-` for stdin)'),
  ).action(
    action(async (name: string, opts: TargetOpts & { payload?: string; payloadFile?: string }) => {
      if (!INVOKE_NAME_PATTERN.test(name))
        throw new CliError(`"${name}" isn't an invoke handler's name`, { exitCode: EXIT.usage });
      const payload = invokeJobInput(opts);
      // The control plane checks it too; this answers before anything is sent.
      const bytes = jobPayloadBytes(invokePayload(name, payload, '0'.repeat(32)));
      if (bytes > JOB_PAYLOAD_MAX_BYTES)
        throw new CliError(
          `the job is ${Math.ceil(bytes / 1024)} KB of JSON as the worker gets it, and a job is at most ${JOB_PAYLOAD_MAX_BYTES / 1024} KB`,
          { hint: 'put a large payload in a store and pass its key', exitCode: EXIT.usage },
        );
      const app = await appFor(opts);
      const r = await apiFor(opts).invokeJob(app, name, opts.stage, payload);
      const target = `${opts.app ? ` --app ${app}` : ''} --stage ${r.stage}`;
      result({ app, job: r.invoked, stage: r.stage, trace: r.trace, bytes: r.bytes }, () =>
        [
          `${pc.green('✓')} invoked ${r.invoked} on ${r.stage}`,
          `  trace   ${r.trace}`,
          `  follow  plat logs${target} --trace ${r.trace} --follow`,
          `          plat traces ${r.trace}${target}`,
          pc.dim(`  a name the worker has no handler for fails there: plat errors${target}`),
        ].join('\n'),
      );
    }),
  );
  withTarget(jobs.command('dead').description('list the stage’s dead letters')).action(
    action(async (opts: TargetOpts) => {
      const res = await apiFor(opts).deadLetters(await appFor(opts), opts.stage);
      result(res, (r) => {
        if (r.total === 0) return pc.dim('no dead letters');
        const lines = [
          table(
            r.items.map((d) => ({
              id: d.id,
              job: d.kind === 'unknown' ? '?' : `${d.kind} ${d.name}`,
              attempts: d.attempts ?? '-',
              failed: d.failedAt ? shortTime(d.failedAt) : '-',
              error: `${d.error.name}: ${d.error.message}`.slice(0, 80),
            })),
          ),
        ];
        if (r.total > r.items.length) lines.push(pc.dim(`${r.items.length} of about ${r.total} shown`));
        return lines.join('\n');
      });
    }),
  );
  const deadLetterAction = (verb: 'redrive' | 'discard', what: string) =>
    withTarget(
      jobs
        .command(`${verb} [ids...]`)
        .description(`${what} the given dead letters (ids from \`plat jobs dead\`), or with --all every one`)
        .option('--all', `${verb} every dead letter on the stage`)
        .option('--yes', 'skip the confirmation (discarding all)'),
    ).action(
      action(async (ids: string[], opts: TargetOpts & { all?: boolean; yes?: boolean }) => {
        if (!ids.length && !opts.all)
          throw new CliError('name the dead letters to act on, or pass --all', { exitCode: EXIT.usage });
        const app = await appFor(opts);
        if (verb === 'discard' && opts.all)
          await confirmByTyping(`discard every dead letter of ${app}/${opts.stage}?`, opts.stage, opts.yes);
        const r = await apiFor(opts).deadLetterAction(app, opts.stage, verb, opts.all ? undefined : ids);
        result({ [verb === 'redrive' ? 'redriven' : 'discarded']: r.count, stage: opts.stage }, () =>
          verb === 'redrive'
            ? `${pc.green('✓')} redrove ${r.count} dead letter${r.count === 1 ? '' : 's'} on ${opts.stage}`
            : `${pc.green('✓')} discarded ${r.count} dead letter${r.count === 1 ? '' : 's'} on ${opts.stage}`,
        );
      }),
    );
  deadLetterAction('redrive', 'run again, from the first attempt,');
  deadLetterAction('discard', 'delete');

  // ------------------------------------------------------------ crons
  const cron = program.command('cron').description('scheduled jobs');
  withTarget(cron.command('run <name>').description('run a cron now on a deployed stage')).action(
    action(async (name: string, opts: TargetOpts) => {
      await apiFor(opts).runCron(await appFor(opts), name, opts.stage);
      result(
        { cron: name, stage: opts.stage, triggered: true },
        () => `${pc.green('✓')} triggered ${name} on ${opts.stage}`,
      );
    }),
  );
}

/** `plat jobs invoke`'s payload: `--payload`, `--payload-file` (`-`: stdin), or piped stdin; undefined for none. */
function invokeJobInput(opts: { payload?: string; payloadFile?: string }): unknown {
  if (opts.payload !== undefined && opts.payloadFile !== undefined)
    throw new CliError('pass --payload or --payload-file, not both', { exitCode: EXIT.usage });
  let text: string;
  let from: string;
  if (opts.payload !== undefined) {
    text = opts.payload;
    from = '--payload';
  } else if (opts.payloadFile !== undefined) {
    from = opts.payloadFile === '-' ? 'stdin' : opts.payloadFile;
    try {
      text = opts.payloadFile === '-' ? readStdin() : readFileSync(opts.payloadFile, 'utf8');
    } catch (err) {
      throw new CliError(`can't read ${opts.payloadFile}: ${(err as Error).message}`, {
        exitCode: EXIT.usage,
      });
    }
  } else {
    if (process.stdin.isTTY) return undefined;
    text = readStdin();
    from = 'stdin';
  }
  if (!text.trim()) {
    if (from === '--payload' || opts.payloadFile !== undefined)
      throw new CliError(`${from} is empty`, {
        hint: 'leave it out to send no payload',
        exitCode: EXIT.usage,
      });
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new CliError(`${from} is not JSON`, { exitCode: EXIT.usage });
  }
}

function checkSecretName(name: string): void {
  if (!ENV_NAME_PATTERN.test(name)) {
    throw new CliError(`secret names are UPPER_SNAKE_CASE, got "${name}"`, { exitCode: EXIT.usage });
  }
}
