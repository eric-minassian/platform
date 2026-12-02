import {
  GITHUB_LOGIN_PATTERN,
  type MeResponse,
  OrgRecord,
  OrgRole,
  PlatformMember,
  validateOrgName,
} from '@ericminassian/platform-core';
import type { Command } from 'commander';
import { Effect, Schema } from 'effect';
import pc from 'picocolors';
import { Api } from '../api.ts';
import { CliError, EXIT, Output, table } from '../util/output.ts';
import { confirmByTyping } from '../util/prompt.ts';
import { shortTime } from '../util/time.ts';
import { action, type CommonOpts, type Hints, oneOf, usage, withCommon, withHints } from './common.ts';

export function registerOrgs(program: Command): void {
  const orgs = program
    .command('orgs')
    .description("share apps: an org's members manage all its apps, and its owners the org too");

  withCommon(orgs.command('list').description('orgs you belong to (admins: every org)')).action(
    action(
      Effect.fn('orgs.list')(function* () {
        const api = yield* Api;
        const [list, me] = yield* Effect.all([api.orgs.list(), api.session.me()], { concurrency: 2 });
        yield* (yield* Output).encoded(Schema.Array(OrgRecord), list, (l) =>
          table(
            l.map((o) => ({
              org: o.name,
              role: roleOf(o, me),
              members: o.members.length,
              apps: o.apps.length,
              github: o.github ?? '-',
            })),
          ),
        );
      }),
    ),
  );

  withCommon(
    orgs
      .command('create <name>')
      .description('create an org; you become its owner')
      .option('--description <text>', 'one-line description'),
  ).action(
    action(
      Effect.fn('orgs.create')(function* (name: string, opts: CommonOpts & { description?: string }) {
        const err = validateOrgName(name);
        if (err) return yield* usage(err);
        const org = yield* (yield* Api).orgs
          .create({ payload: { name, ...(opts.description ? { description: opts.description } : {}) } })
          .pipe(withHints({ codes: { exists: 'pick another name', reserved: 'pick another name' } }));
        return yield* (yield* Output).encoded(OrgRecord, org, (o) =>
          [
            `${pc.green('✓')} created ${pc.bold(o.name)}; you are its owner`,
            '',
            '  next:',
            `    add members     plat orgs add ${o.name} <github>   (plat members lists who can be added)`,
            `    move an app     plat apps move <app> --org ${o.name}`,
            `    register one    plat apps create <app> --repo <owner/name> --org ${o.name}`,
          ].join('\n'),
        );
      }),
    ),
  );

  withCommon(
    orgs.command('show <name>').description("an org's members, apps and linked GitHub account"),
  ).action(
    action(
      Effect.fn('orgs.show')(function* (name: string) {
        const org = yield* (yield* Api).orgs
          .get({ params: { org: yield* orgName(name) } })
          .pipe(withHints(orgHints(name)));
        yield* (yield* Output).encoded(OrgRecord, org, formatOrg);
      }),
    ),
  );

  withCommon(
    orgs
      .command('add <org> <github>')
      .description('add a platform member to an org')
      .option('--role <role>', 'owner or member; owners also manage the org', 'member'),
  ).action(
    action(
      Effect.fn('orgs.add')(function* (org: string, github: string, opts: CommonOpts & { role: string }) {
        const role = yield* oneOf(OrgRole.literals, opts.role, '--role');
        const updated = yield* (yield* Api).orgs
          .setMember({
            params: { org: yield* orgName(org), github: yield* githubLogin(github) },
            payload: { role },
          })
          .pipe(withHints({ ...orgHints(org), BadRequest: 'plat members lists who can be added' }));
        yield* (yield* Output).encoded(OrgRecord, updated, (o) => memberLine(o, github));
      }),
    ),
  );

  withCommon(
    orgs.command('role <org> <github> <role>').description("change a member's role: owner or member"),
  ).action(
    action(
      Effect.fn('orgs.role')(function* (org: string, github: string, given: string) {
        const role = yield* oneOf(OrgRole.literals, given, 'role');
        const name = yield* orgName(org);
        const login = yield* githubLogin(github);
        const api = yield* Api;
        // The API's PUT adds whoever it names; changing a role shouldn't add someone by mistake.
        const current = yield* api.orgs.get({ params: { org: name } }).pipe(withHints(orgHints(name)));
        if (!current.members.some((m) => sameLogin(m.github, login)))
          return yield* new CliError(`${login} is not a member of ${name}`, {
            hint: `plat orgs add ${name} ${login} --role ${role} adds them`,
            exitCode: EXIT.notFound,
          });
        const updated = yield* api.orgs
          .setMember({ params: { org: name, github: login }, payload: { role } })
          .pipe(withHints(orgHints(name)));
        return yield* (yield* Output).encoded(OrgRecord, updated, (o) => memberLine(o, login));
      }),
    ),
  );

  withCommon(orgs.command('remove <org> <github>').description('remove a member from an org')).action(
    action(
      Effect.fn('orgs.remove')(function* (org: string, github: string) {
        yield* (yield* Api).orgs
          .removeMember({ params: { org: yield* orgName(org), github: yield* githubLogin(github) } })
          .pipe(withHints({ ...orgHints(org), BadRequest: `plat orgs show ${org} lists its members` }));
        yield* (yield* Output).result(
          { org, github, removed: true },
          () => `${pc.green('✓')} removed ${github} from ${org}; they no longer manage its apps`,
        );
      }),
    ),
  );

  withCommon(orgs.command('leave <org>').description('leave an org')).action(
    action(
      Effect.fn('orgs.leave')(function* (org: string) {
        const api = yield* Api;
        const name = yield* orgName(org);
        const { github } = yield* api.session.me();
        yield* api.orgs.removeMember({ params: { org: name, github } }).pipe(withHints(orgHints(name)));
        yield* (yield* Output).result({ org, github, left: true }, () => `${pc.green('✓')} left ${org}`);
      }),
    ),
  );

  withCommon(
    orgs
      .command('link <org> <github-account>')
      .description("let CI deploy the org's apps from a GitHub account's repositories"),
  ).action(
    action(
      Effect.fn('orgs.link')(function* (org: string, account: string) {
        const updated = yield* (yield* Api).orgs
          .update({ params: { org: yield* orgName(org) }, payload: { github: yield* githubLogin(account) } })
          .pipe(withHints(orgHints(org)));
        yield* (yield* Output).encoded(OrgRecord, updated, (o) =>
          [
            `${pc.green('✓')} linked ${o.name} to the GitHub account ${o.github ?? account}`,
            `  CI may deploy ${o.name}'s apps from repositories ${o.github ?? account} owns, as from members' own;`,
            "  whoever can push to such a repository's main can deploy its app's prod",
          ].join('\n'),
        );
      }),
    ),
  );

  withCommon(
    orgs
      .command('describe <org> <text>')
      .description("set an org's one-line description (an empty string clears it)"),
  ).action(
    action(
      Effect.fn('orgs.describe')(function* (org: string, text: string) {
        const updated = yield* (yield* Api).orgs
          .update({ params: { org: yield* orgName(org) }, payload: { description: text } })
          .pipe(withHints(orgHints(org)));
        yield* (yield* Output).encoded(OrgRecord, updated, (o) =>
          o.description
            ? `${pc.green('✓')} ${o.name}: ${o.description}`
            : `${pc.green('✓')} cleared ${o.name}'s description`,
        );
      }),
    ),
  );

  withCommon(orgs.command('unlink <org>').description("remove an org's linked GitHub account")).action(
    action(
      Effect.fn('orgs.unlink')(function* (org: string) {
        const updated = yield* (yield* Api).orgs
          .update({ params: { org: yield* orgName(org) }, payload: { github: null } })
          .pipe(withHints(orgHints(org)));
        yield* (yield* Output).encoded(
          OrgRecord,
          updated,
          (o) =>
            `${pc.green('✓')} unlinked ${o.name}'s GitHub account; CI deploys its apps only from members' own repositories`,
        );
      }),
    ),
  );

  withCommon(
    orgs
      .command('delete <name>')
      .description('delete an org that has no apps')
      .option('--yes', 'skip the confirmation prompt'),
  ).action(
    action(
      Effect.fn('orgs.delete')(function* (name: string, opts: CommonOpts & { yes?: boolean }) {
        yield* orgName(name);
        yield* confirmByTyping(`delete the org ${name}?`, name, opts.yes);
        yield* (yield* Api).orgs.remove({ params: { org: name } }).pipe(withHints(orgHints(name)));
        yield* (yield* Output).result({ org: name, deleted: true }, () => `${pc.green('✓')} deleted ${name}`);
      }),
    ),
  );

  withCommon(program.command('members').description('platform members: who can be added to an org')).action(
    action(
      Effect.fn('members')(function* () {
        const list = yield* (yield* Api).orgs.members();
        yield* (yield* Output).encoded(Schema.Array(PlatformMember), list, (l) =>
          table(l.map((m) => ({ github: m.github, role: m.role }))),
        );
      }),
    ),
  );
}

/** `show`'s human output. */
function formatOrg(o: OrgRecord): string {
  return [
    `${pc.bold(o.name)}  ${pc.dim(o.description ?? '')}`,
    `created: ${shortTime(o.createdAt)} by ${o.createdBy}`,
    o.github
      ? `GitHub account: ${o.github} (CI may deploy the org's apps from its repositories)`
      : 'GitHub account: none',
    '',
    table(
      o.members.map((m) => ({
        member: m.github,
        role: m.role,
        added: `${shortTime(m.addedAt)} by ${m.addedBy}`,
      })),
    ),
    '',
    `apps: ${o.apps.length ? o.apps.join(', ') : pc.dim('none')}`,
  ].join('\n');
}

/** The caller's role in `org`: theirs as a member, else `admin` for a platform admin who sees it. */
function roleOf(org: OrgRecord, me: MeResponse): string {
  const mine = org.members.find((m) => sameLogin(m.github, me.github));
  if (mine) return mine.role;
  return me.role === 'admin' ? pc.dim('admin') : '-';
}

function memberLine(org: OrgRecord, github: string): string {
  const role = org.members.find((m) => sameLogin(m.github, github))?.role;
  if (role === 'owner') return `${pc.green('✓')} ${github} is an owner of ${org.name}`;
  return `${pc.green('✓')} ${github} is a member of ${org.name}`;
}

/** GitHub logins are case-insensitive. */
const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** `name` if it can name an org, else a usage error before anything is sent. */
function orgName(name: string): Effect.Effect<string, CliError> {
  const err = validateOrgName(name);
  return err ? Effect.fail(usage(err)) : Effect.succeed(name);
}

function githubLogin(login: string): Effect.Effect<string, CliError> {
  return GITHUB_LOGIN_PATTERN.test(login)
    ? Effect.succeed(login)
    : Effect.fail(usage(`"${login}" isn't a GitHub account name`));
}

/** Hints for the org endpoints' refusals; the API's messages say what was wrong. */
function orgHints(org: string): Hints {
  return {
    Forbidden: `only ${org}'s owners and platform admins can; plat orgs show ${org} lists its owners`,
    NotFound: 'plat orgs list shows the orgs you belong to',
    codes: {
      last_owner: `plat orgs role ${org} <github> owner makes another member an owner`,
      has_apps: 'plat apps move <app> --org <org> moves an app to another org',
      admins_only: 'a platform admin can add them',
    },
  };
}
