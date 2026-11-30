import {
  GITHUB_LOGIN_PATTERN,
  type MeResponse,
  type OrgRecord,
  OrgRole,
  validateOrgName,
} from '@ericminassian/platform-core';
import type { Command } from 'commander';
import pc from 'picocolors';
import { CliError, EXIT, result, table } from '../util/output.ts';
import { confirmByTyping } from '../util/prompt.ts';
import { shortTime } from '../util/time.ts';
import { action, apiFor, type CommonOpts, oneOf, usage, withCommon, withHints } from './common.ts';

export function registerOrgs(program: Command): void {
  const orgs = program
    .command('orgs')
    .description("share apps: an org's members manage all its apps, and its owners the org too");

  withCommon(orgs.command('list').description('orgs you belong to (admins: every org)')).action(
    action(async (opts: CommonOpts) => {
      const api = apiFor(opts);
      const [list, me] = await Promise.all([api.listOrgs(), api.me()]);
      result(list, (l) =>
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
  );

  withCommon(
    orgs
      .command('create <name>')
      .description('create an org; you become its owner')
      .option('--description <text>', 'one-line description'),
  ).action(
    action(async (name: string, opts: CommonOpts & { description?: string }) => {
      const err = validateOrgName(name);
      if (err) throw usage(err);
      const org = await withHints(
        apiFor(opts).createOrg({ name, ...(opts.description ? { description: opts.description } : {}) }),
        { exists: 'pick another name', reserved: 'pick another name' },
      );
      result(org, (o) =>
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
  );

  withCommon(
    orgs.command('show <name>').description("an org's members, apps and linked GitHub account"),
  ).action(
    action(async (name: string, opts: CommonOpts) => {
      const org = await withHints(apiFor(opts).getOrg(orgName(name)), orgHints(name));
      result(org, formatOrg);
    }),
  );

  withCommon(
    orgs
      .command('add <org> <github>')
      .description('add a platform member to an org')
      .option('--role <role>', 'owner or member; owners also manage the org', 'member'),
  ).action(
    action(async (org: string, github: string, opts: CommonOpts & { role: string }) => {
      const role = oneOf(OrgRole.literals, opts.role, '--role');
      const updated = await withHints(
        apiFor(opts).setOrgMember(orgName(org), githubLogin(github), { role }),
        { ...orgHints(org), '400': 'plat members lists who can be added' },
      );
      result(updated, (o) => memberLine(o, github));
    }),
  );

  withCommon(
    orgs.command('role <org> <github> <role>').description("change a member's role: owner or member"),
  ).action(
    action(async (org: string, github: string, given: string, opts: CommonOpts) => {
      const role = oneOf(OrgRole.literals, given, 'role');
      const name = orgName(org);
      const login = githubLogin(github);
      const api = apiFor(opts);
      // The API's PUT adds whoever it names; changing a role shouldn't add someone by mistake.
      const current = await withHints(api.getOrg(name), orgHints(name));
      if (!current.members.some((m) => sameLogin(m.github, login)))
        throw new CliError(`${login} is not a member of ${name}`, {
          hint: `plat orgs add ${name} ${login} --role ${role} adds them`,
          exitCode: EXIT.notFound,
        });
      const updated = await withHints(api.setOrgMember(name, login, { role }), orgHints(name));
      result(updated, (o) => memberLine(o, login));
    }),
  );

  withCommon(orgs.command('remove <org> <github>').description('remove a member from an org')).action(
    action(async (org: string, github: string, opts: CommonOpts) => {
      await withHints(apiFor(opts).removeOrgMember(orgName(org), githubLogin(github)), {
        ...orgHints(org),
        '400': `plat orgs show ${org} lists its members`,
      });
      result(
        { org, github, removed: true },
        () => `${pc.green('✓')} removed ${github} from ${org}; they no longer manage its apps`,
      );
    }),
  );

  withCommon(orgs.command('leave <org>').description('leave an org')).action(
    action(async (org: string, opts: CommonOpts) => {
      const api = apiFor(opts);
      const name = orgName(org);
      const { github } = await api.me();
      await withHints(api.removeOrgMember(name, github), orgHints(name));
      result({ org, github, left: true }, () => `${pc.green('✓')} left ${org}`);
    }),
  );

  withCommon(
    orgs
      .command('link <org> <github-account>')
      .description("let CI deploy the org's apps from a GitHub account's repositories"),
  ).action(
    action(async (org: string, account: string, opts: CommonOpts) => {
      const updated = await withHints(
        apiFor(opts).updateOrg(orgName(org), { github: githubLogin(account) }),
        orgHints(org),
      );
      result(updated, (o) =>
        [
          `${pc.green('✓')} linked ${o.name} to the GitHub account ${o.github ?? account}`,
          `  CI may deploy ${o.name}'s apps from repositories ${o.github ?? account} owns, as from members' own;`,
          "  whoever can push to such a repository's main can deploy its app's prod",
        ].join('\n'),
      );
    }),
  );

  withCommon(
    orgs
      .command('describe <org> <text>')
      .description("set an org's one-line description (an empty string clears it)"),
  ).action(
    action(async (org: string, text: string, opts: CommonOpts) => {
      const updated = await withHints(
        apiFor(opts).updateOrg(orgName(org), { description: text }),
        orgHints(org),
      );
      result(updated, (o) =>
        o.description
          ? `${pc.green('✓')} ${o.name}: ${o.description}`
          : `${pc.green('✓')} cleared ${o.name}'s description`,
      );
    }),
  );

  withCommon(orgs.command('unlink <org>').description("remove an org's linked GitHub account")).action(
    action(async (org: string, opts: CommonOpts) => {
      const updated = await withHints(apiFor(opts).updateOrg(orgName(org), { github: null }), orgHints(org));
      result(
        updated,
        (o) =>
          `${pc.green('✓')} unlinked ${o.name}'s GitHub account; CI deploys its apps only from members' own repositories`,
      );
    }),
  );

  withCommon(
    orgs
      .command('delete <name>')
      .description('delete an org that has no apps')
      .option('--yes', 'skip the confirmation prompt'),
  ).action(
    action(async (name: string, opts: CommonOpts & { yes?: boolean }) => {
      orgName(name);
      await confirmByTyping(`delete the org ${name}?`, name, opts.yes);
      await withHints(apiFor(opts).deleteOrg(name), orgHints(name));
      result({ org: name, deleted: true }, () => `${pc.green('✓')} deleted ${name}`);
    }),
  );

  withCommon(program.command('members').description('platform members: who can be added to an org')).action(
    action(async (opts: CommonOpts) => {
      const list = await apiFor(opts).members();
      result(list, (l) => table(l.map((m) => ({ github: m.github, role: m.role }))));
    }),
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
function orgName(name: string): string {
  const err = validateOrgName(name);
  if (err) throw usage(err);
  return name;
}

function githubLogin(login: string): string {
  if (!GITHUB_LOGIN_PATTERN.test(login)) throw usage(`"${login}" isn't a GitHub account name`);
  return login;
}

/** Hints for the org endpoints' refusals; the API's messages say what was wrong. */
function orgHints(org: string): Record<string, string> {
  return {
    '403': `only ${org}'s owners and platform admins can; plat orgs show ${org} lists its owners`,
    '404': 'plat orgs list shows the orgs you belong to',
    last_owner: `plat orgs role ${org} <github> owner makes another member an owner`,
    has_apps: 'plat apps move <app> --org <org> moves an app to another org',
    admins_only: 'a platform admin can add them',
  };
}
