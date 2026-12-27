import { readFileSync } from 'node:fs';
import {
  DeadLettersResponse,
  DeploymentRecord,
  ENV_NAME_PATTERN,
  INVOKE_NAME_PATTERN,
  invokePayload,
  JOB_PAYLOAD_MAX_BYTES,
  jobPayloadBytes,
  PROD_STAGE,
  RollbackResponse,
  SecretInfo,
  StageRecord,
} from '@ericminassian/platform-core';
import type { Command } from 'commander';
import { Effect, Redacted, Schema } from 'effect';
import pc from 'picocolors';
import { Api } from '../api.ts';
import { givenStage, targetApp, targetStage } from '../runtime/project.ts';
import { Stdio } from '../runtime/stdio.ts';
import { CliError, EXIT, Output, table } from '../util/output.ts';
import { confirmByTyping, prompt } from '../util/prompt.ts';
import { shortTime } from '../util/time.ts';
import { action, type CommonOpts, usage, withTarget } from './common.ts';

export function registerManage(program: Command): void {
  // ------------------------------------------------------------ secrets
  const secrets = program.command('secrets').description('app secrets (values never shown)');

  withTarget(secrets.command('list').description('secret names for a stage (and shared ones)')).action(
    action(
      Effect.fn('secrets.list')(function* () {
        const out = yield* Output;
        const answer = yield* (yield* Api).manage.secrets({
          params: { app: yield* targetApp },
          query: { stage: yield* targetStage },
        });
        const { secrets: list, missing, descriptions = {} } = answer;
        const described = Object.keys(descriptions).length > 0;
        yield* out.encoded(Schema.Array(SecretInfo), list, (l) =>
          table(
            l.map((s) => ({
              name: s.name,
              scope: s.scope,
              stage: s.stage ?? '',
              updated: s.updatedAt ? shortTime(s.updatedAt) : '',
              ...(described ? { 'what for': descriptions[s.name] ?? '' } : {}),
            })),
          ),
        );
        yield* Effect.forEach(missing, (name) =>
          out.warn(
            `${name} is declared but not set${descriptions[name] ? pc.dim(` (${descriptions[name]})`) : ''}`,
          ),
        );
      }),
    ),
  );

  withTarget(
    secrets
      .command('set <name> [value]')
      .description('set a secret (value from the argument or stdin)')
      .option('--shared', 'app-wide: every stage without its own value uses it'),
  ).action(
    action(
      Effect.fn('secrets.set')(function* (
        name: string,
        value: string | undefined,
        opts: CommonOpts & { shared?: boolean },
      ) {
        yield* checkSecretName(name);
        const io = yield* Stdio;
        const v = value ?? (io.isTTY ? yield* prompt(`value for ${name}: `) : yield* io.readAll);
        if (!v) return yield* new CliError('empty secret value', { exitCode: EXIT.usage });
        const app = yield* targetApp;
        const stage = opts.shared ? undefined : yield* targetStage;
        yield* (yield* Api).manage.putSecret({
          params: { app, name },
          query: stage === undefined ? { scope: 'shared' } : { stage },
          payload: { value: Redacted.make(v) },
        });
        // The API answers 204; this is the secret as `plat secrets list` shows it.
        const info: SecretInfo =
          stage === undefined ? { name, scope: 'shared' } : { name, scope: 'stage', stage };
        return yield* (yield* Output).result(
          info,
          () => `${pc.green('✓')} set ${name} (${stage ?? 'shared'}); new value applies within ~5 minutes`,
        );
      }),
    ),
  );

  withTarget(
    secrets
      .command('rm <name>')
      .description('delete a secret')
      .option('--shared', 'delete the app-wide value'),
  ).action(
    action(
      Effect.fn('secrets.rm')(function* (name: string, opts: CommonOpts & { shared?: boolean }) {
        yield* checkSecretName(name);
        const app = yield* targetApp;
        const stage = opts.shared ? undefined : yield* targetStage;
        yield* (yield* Api).manage.deleteSecret({
          params: { app, name },
          query: stage === undefined ? { scope: 'shared' } : { stage },
        });
        yield* (yield* Output).result({ deleted: name }, () => `${pc.green('✓')} deleted ${name}`);
      }),
    ),
  );

  // ------------------------------------------------------------ deployments & stages
  withTarget(program.command('deployments').description('recent deployments'), false).action(
    action(
      Effect.fn('deployments')(function* () {
        const list = yield* (yield* Api).deployments.list({
          params: { app: yield* targetApp },
          query: { stage: yield* givenStage },
        });
        yield* (yield* Output).encoded(Schema.Array(DeploymentRecord), list, (l) =>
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
    ),
  );

  withTarget(program.command('stages').description('stages of an app'), false).action(
    action(
      Effect.fn('stages')(function* () {
        const list = yield* (yield* Api).stages.list({ params: { app: yield* targetApp } });
        yield* (yield* Output).encoded(Schema.Array(StageRecord), list, (l) =>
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
    ),
  );

  withTarget(
    program
      .command('rollback')
      .description('point a stage back at its previous deployment')
      .option('--to <deploymentId>', 'a specific earlier deployment')
      .option('--no-wait', "don't wait for this machine to be served the deployment"),
  ).action(
    action(
      Effect.fn('rollback')(function* (opts: CommonOpts & { to?: string; wait: boolean }) {
        const app = yield* targetApp;
        const stage = yield* targetStage;
        const r = yield* (yield* Api).stages.rollback({
          params: { app, stage },
          payload: opts.to ? { deploymentId: opts.to } : {},
        });
        // Not while the name is answered elsewhere (an adopted app's prod before its DNS moves).
        if (opts.wait && r.servedElsewhere === undefined) {
          const { confirmServedHere } = yield* Effect.promise(() => import('../edge.ts'));
          // Every routed stage answers health (its server or the edge), with the deployment id.
          yield* confirmServedHere(r.url, r.currentDeployment, { health: true });
        }
        yield* (yield* Output).encoded(RollbackResponse, r, (v) =>
          [
            `${pc.green('✓')} rolled back ${stage} to ${v.currentDeployment}: ${v.url}`,
            ...(v.servedElsewhere
              ? [pc.yellow(`  ${new URL(v.url).host} is still answered elsewhere (${v.servedElsewhere})`)]
              : []),
          ].join('\n'),
        );
      }),
    ),
  );

  withTarget(
    program
      .command('destroy')
      .description('delete a stage and its resources')
      .option('--yes', 'skip the confirmation prompt')
      .option('--force', 'required to destroy prod'),
    false,
  ).action(
    action(
      Effect.fn('destroy')(function* (opts: CommonOpts & { yes?: boolean; force?: boolean }) {
        const stage = yield* targetStage;
        if (stage === PROD_STAGE && !opts.force) {
          return yield* new CliError('refusing to destroy prod', {
            hint: 'pass --force if you really mean it',
            exitCode: EXIT.usage,
          });
        }
        const app = yield* targetApp;
        yield* confirmByTyping(`destroy ${app}/${stage}?`, stage, opts.yes);
        yield* (yield* Api).stages.destroy({
          params: { app, stage },
          // The API requires an explicit confirmation to destroy prod.
          query: stage === PROD_STAGE ? { confirm: app } : {},
        });
        return yield* (yield* Output).result(
          { app, stage, destroyed: true },
          () => `${pc.green('✓')} destroying ${app}/${stage}`,
        );
      }),
    ),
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
    action(
      Effect.fn('jobs.invoke')(function* (
        name: string,
        opts: CommonOpts & { payload?: string; payloadFile?: string },
      ) {
        if (!INVOKE_NAME_PATTERN.test(name)) return yield* usage(`"${name}" isn't an invoke handler's name`);
        const payload = yield* invokeJobInput(opts);
        // The control plane checks it too; this answers before anything is sent.
        const bytes = jobPayloadBytes(invokePayload(name, payload, '0'.repeat(32)));
        if (bytes > JOB_PAYLOAD_MAX_BYTES)
          return yield* new CliError(
            `the job is ${Math.ceil(bytes / 1024)} KB of JSON as the worker gets it, and a job is at most ${JOB_PAYLOAD_MAX_BYTES / 1024} KB`,
            { hint: 'put a large payload in a store and pass its key', exitCode: EXIT.usage },
          );
        const app = yield* targetApp;
        const r = yield* (yield* Api).manage.invokeJob({
          params: { app, name },
          query: { stage: yield* targetStage },
          payload: payload === undefined ? {} : { payload },
        });
        const target = `${opts.app ? ` --app ${app}` : ''} --stage ${r.stage}`;
        return yield* (yield* Output).result(
          { app, job: r.invoked, stage: r.stage, trace: r.trace, bytes: r.bytes },
          () =>
            [
              `${pc.green('✓')} invoked ${r.invoked} on ${r.stage}`,
              `  trace   ${r.trace}`,
              `  follow  plat logs${target} --trace ${r.trace} --follow`,
              `          plat traces ${r.trace}${target}`,
              pc.dim(`  a name the worker has no handler for fails there: plat errors${target}`),
            ].join('\n'),
        );
      }),
    ),
  );
  withTarget(jobs.command('dead').description('list the stage’s dead letters')).action(
    action(
      Effect.fn('jobs.dead')(function* () {
        const res = yield* (yield* Api).observe.deadLetters({
          params: { app: yield* targetApp },
          query: { stage: yield* targetStage },
        });
        yield* (yield* Output).encoded(DeadLettersResponse, res, (r) => {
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
    ),
  );
  const deadLetterAction = (verb: 'redrive' | 'discard', what: string) =>
    withTarget(
      jobs
        .command(`${verb} [ids...]`)
        .description(`${what} the given dead letters (ids from \`plat jobs dead\`), or with --all every one`)
        .option('--all', `${verb} every dead letter on the stage`)
        .option('--yes', 'skip the confirmation (discarding all)'),
    ).action(
      action(
        Effect.fn(`jobs.${verb}`)(function* (
          ids: string[],
          opts: CommonOpts & { all?: boolean; yes?: boolean },
        ) {
          // The dead letters named, or with --all every one.
          const named = opts.all
            ? undefined
            : ids.length
              ? ids
              : yield* usage('name the dead letters to act on, or pass --all');
          const app = yield* targetApp;
          const stage = yield* targetStage;
          if (verb === 'discard' && opts.all)
            yield* confirmByTyping(`discard every dead letter of ${app}/${stage}?`, stage, opts.yes);
          const api = yield* Api;
          const request = {
            params: { app },
            query: { stage },
            payload: named === undefined ? {} : { ids: named },
          };
          const r = yield* verb === 'redrive' ? api.manage.redrive(request) : api.manage.discard(request);
          yield* (yield* Output).result(
            { [verb === 'redrive' ? 'redriven' : 'discarded']: r.count, stage },
            () =>
              verb === 'redrive'
                ? `${pc.green('✓')} redrove ${r.count} dead letter${r.count === 1 ? '' : 's'} on ${stage}`
                : `${pc.green('✓')} discarded ${r.count} dead letter${r.count === 1 ? '' : 's'} on ${stage}`,
          );
        }),
      ),
    );
  deadLetterAction('redrive', 'run again, from the first attempt,');
  deadLetterAction('discard', 'delete');

  // ------------------------------------------------------------ crons
  const cron = program.command('cron').description('scheduled jobs');
  withTarget(cron.command('run <name>').description('run a cron now on a deployed stage')).action(
    action(
      Effect.fn('cron.run')(function* (name: string) {
        const app = yield* targetApp;
        const stage = yield* targetStage;
        yield* (yield* Api).manage.runCron({
          params: { app, name },
          query: { stage },
        });
        yield* (yield* Output).result(
          { cron: name, stage, triggered: true },
          () => `${pc.green('✓')} triggered ${name} on ${stage}`,
        );
      }),
    ),
  );
}

/** `plat jobs invoke`'s payload: `--payload`, `--payload-file` (`-`: stdin), or piped stdin; undefined for none. */
const invokeJobInput = Effect.fnUntraced(function* (opts: { payload?: string; payloadFile?: string }) {
  if (opts.payload !== undefined && opts.payloadFile !== undefined)
    return yield* usage('pass --payload or --payload-file, not both');
  const io = yield* Stdio;
  let text: string;
  let from: string;
  if (opts.payload !== undefined) {
    text = opts.payload;
    from = '--payload';
  } else if (opts.payloadFile !== undefined) {
    const file = opts.payloadFile;
    from = file === '-' ? 'stdin' : file;
    text =
      file === '-'
        ? yield* io.readAll
        : yield* Effect.try({
            try: () => readFileSync(file, 'utf8'),
            catch: (err) => usage(`can't read ${file}: ${(err as Error).message}`),
          });
  } else {
    if (io.isTTY) return undefined;
    text = yield* io.readAll;
    from = 'stdin';
  }
  if (!text.trim()) {
    if (from === '--payload' || opts.payloadFile !== undefined)
      return yield* new CliError(`${from} is empty`, {
        hint: 'leave it out to send no payload',
        exitCode: EXIT.usage,
      });
    return undefined;
  }
  return yield* Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: () => usage(`${from} is not JSON`),
  });
});

function checkSecretName(name: string): Effect.Effect<void, CliError> {
  return ENV_NAME_PATTERN.test(name)
    ? Effect.void
    : Effect.fail(usage(`secret names are UPPER_SNAKE_CASE, got "${name}"`));
}
