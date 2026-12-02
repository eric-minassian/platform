import { spawnSync } from 'node:child_process';
import { MeResponse } from '@ericminassian/platform-core';
import { type Command, Option } from 'commander';
import { Effect, Schema } from 'effect';
import pc from 'picocolors';
import { Api, apiBaseUrl, platformClient } from '../api.ts';
import { Credentials } from '../credentials.ts';
import { Env } from '../runtime/env.ts';
import { CliError, EXIT, Output } from '../util/output.ts';
import { action, type CommonOpts, withCommon } from './common.ts';

/** `plat whoami --json`: the member, and until when the stored login lasts. */
const WhoAmI = Schema.Struct({ ...MeResponse.fields, expiresAt: Schema.optional(Schema.String) });

export function registerAccount(program: Command): void {
  withCommon(
    program
      .command('login')
      .description('sign in to the platform with your GitHub identity (uses `gh auth token`)')
      .addOption(
        new Option('--github-token <token>', 'GitHub token to use instead of `gh auth token`').env(
          'PLAT_GITHUB_TOKEN',
        ),
      ),
  ).action(
    action(
      Effect.fn('login')(function* (opts: CommonOpts & { githubToken?: string }) {
        const baseUrl = opts.apiUrl ?? apiBaseUrl(yield* Env);
        const githubToken = opts.githubToken ?? (yield* ghToken);
        // Signs in without a platform token: this is where it comes from.
        const client = yield* platformClient({ baseUrl: baseUrl.replace(/\/$/, '') });
        const res = yield* client.session.cliLogin({ payload: { githubToken } });
        yield* (yield* Credentials).save({
          apiUrl: baseUrl,
          token: res.token,
          github: res.github,
          expiresAt: res.expiresAt,
        });
        const out = yield* Output;
        if (!out.json)
          yield* out.success(`signed in as ${pc.bold(res.github)} (${res.role}) until ${res.expiresAt}`);
        yield* out.result(
          { github: res.github, role: res.role, expiresAt: res.expiresAt, apiUrl: baseUrl },
          () => undefined,
        );
      }),
    ),
  );

  withCommon(program.command('logout').description('forget the stored platform login')).action(
    action(
      Effect.fn('logout')(function* () {
        const credentials = yield* Credentials;
        const removed = yield* credentials.clear;
        yield* (yield* Output).result({ loggedOut: removed, path: credentials.path }, (r) =>
          r.loggedOut ? 'logged out' : 'not logged in',
        );
      }),
    ),
  );

  withCommon(program.command('whoami').description('show the signed-in platform member')).action(
    action(
      Effect.fn('whoami')(function* () {
        const me = yield* (yield* Api).session.me();
        const stored = yield* (yield* Credentials).load;
        yield* (yield* Output).encoded(
          WhoAmI,
          { ...me, expiresAt: stored?.expiresAt },
          (r) => `${pc.bold(r.github)} (${r.role})`,
        );
      }),
    ),
  );
}

/** `gh auth token`, else GH_TOKEN or GITHUB_TOKEN. */
const ghToken = Effect.gen(function* () {
  const env = yield* Env;
  const r = yield* Effect.sync(() => spawnSync('gh', ['auth', 'token'], { encoding: 'utf8' }));
  const token = r.status === 0 ? r.stdout.trim() : env.GH_TOKEN || env.GITHUB_TOKEN;
  if (!token) {
    return yield* new CliError('could not get a GitHub token', {
      hint: 'install the GitHub CLI and run `gh auth login`, or pass --github-token',
      exitCode: EXIT.auth,
    });
  }
  return token;
});
