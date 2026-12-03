import {
  ACCESS_EMAIL_PATTERN,
  ACCESS_PROTECT,
  ACCESS_TOKEN_ENV,
  ACCESS_TOKEN_MAX_SECONDS,
  type AccessProtect,
  AccessToken,
  AppAccess,
  type AppSummary,
  emailAllowed,
  GITHUB_LOGIN_PATTERN,
  OPEN_ACCESS,
  PROD_STAGE,
  stageProtected,
} from '@ericminassian/platform-core';
import type { AppName } from '@ericminassian/platform-core/platform-api';
import type { Command } from 'commander';
import { Effect, Option } from 'effect';
import pc from 'picocolors';
import { Api, isRefusal } from '../api.ts';
import { exportEnv, maskValue } from '../github.ts';
import { targetApp, targetStage } from '../runtime/project.ts';
import { CliError, EXIT, Output } from '../util/output.ts';
import { parseDuration } from '../util/time.ts';
import { action, oneOf, usage, withApp, withHints, withTarget } from './common.ts';

/** What each `protect` closes, in words. */
const PROTECTS: Record<AccessProtect, string> = {
  none: 'every stage is open to anyone',
  previews: 'every stage but prod is protected',
  all: 'every stage is protected',
};

/** How visitors who aren't signed in get in. */
const SIGN_IN = 'visitors sign in at the console: platform members with GitHub, anyone else with email';

/** `plat apps show`'s line about access: none while every stage is open. */
export function accessLine(app: string, access: AppAccess | undefined): string[] {
  if (!access || access.protect === 'none') return [];
  return [`access: ${PROTECTS[access.protect]} (plat access --app ${app} shows who gets in)`];
}

export function registerAccess(program: Command): void {
  const access = program
    .command('access')
    .description(
      "who may open an app's stages: protect its previews or every stage, and let people in by GitHub username or email",
    );

  // The default subcommand, so `plat access --app shop` reaches it.
  withApp(
    access
      .command('show', { isDefault: true })
      .description('which stages are protected, and who may open them'),
  ).action(
    action(
      Effect.fn('access.show')(function* () {
        const summary = yield* (yield* Api).apps.get({ params: { app: yield* targetApp } });
        yield* (yield* Output).result(viewOf(summary), formatView);
      }),
    ),
  );

  withApp(
    access
      .command('protect')
      .argument('<stages>', 'none, previews (every stage but prod) or all')
      .description("choose the stages only the app's org, platform admins and those allowed may open"),
  ).action(
    action(
      Effect.fn('access.protect')(function* (given: string) {
        const protect = yield* oneOf(ACCESS_PROTECT, given, 'stages');
        const app = yield* targetApp;
        const summary = yield* (yield* Api).apps.get({ params: { app } });
        const current = accessOf(summary);
        yield* change(app, summary, { ...current, protect }, (next) => {
          const name = summary.app.name;
          if (next.protect === 'none') return [`${pc.green('✓')} ${name}: ${PROTECTS.none}`];
          const live = protectedStages(summary, next.protect);
          return [
            `${pc.green('✓')} ${name}: ${PROTECTS[next.protect]}${live.length ? ` (${live.join(', ')})` : ''}`,
            `  ${summary.app.org}'s members and platform admins get in, and whoever plat access allow adds`,
            ...(next.protect === 'all' ? ['  prod is left out of the public directory'] : []),
          ];
        });
      }),
    ),
  );

  withApp(
    access
      .command('allow')
      .argument(
        '<who...>',
        'GitHub usernames of platform members, email addresses, or @domain for every address at a domain',
      )
      .description("let people open the app's protected stages"),
  ).action(
    action(
      Effect.fn('access.allow')(function* (who: string[]) {
        const entries = yield* Effect.forEach(who, entryOf);
        const api = yield* Api;
        const app = yield* targetApp;
        const summary = yield* api.apps.get({ params: { app } });
        const current = accessOf(summary);
        const logins = entries.flatMap((e) => (e.kind === 'member' ? [e.login] : []));
        const toAdd = logins.filter((l) => !current.members.some((m) => sameLogin(m, l)));
        // Only platform members sign in with GitHub; say so here rather than after a 400.
        const members = toAdd.length ? yield* api.orgs.members() : [];
        const canonical = yield* Effect.forEach(toAdd, (login) => {
          const found = members.find((m) => sameLogin(m.github, login));
          return found
            ? Effect.succeed(found.github)
            : Effect.fail(
                new CliError(`${login} is not a platform member`, {
                  hint: 'plat members lists them; let anyone else in by email address',
                  exitCode: EXIT.notFound,
                }),
              );
        });
        const emails = entries.flatMap((e) => (e.kind === 'email' ? [e.email] : []));
        const next: AppAccess = {
          ...current,
          members: unique([...current.members, ...canonical], (l) => l.toLowerCase()),
          emails: unique([...current.emails, ...emails], (e) => e),
        };
        const named = entries
          .map((e) =>
            e.kind === 'member'
              ? (next.members.find((m) => sameLogin(m, e.login)) ?? e.login)
              : describeEntry(e),
          )
          .join(', ');
        yield* change(app, summary, next, (n) =>
          n.protect === 'none'
            ? [
                `${pc.green('✓')} ${summary.app.name} admits ${named} once a stage is protected`,
                '  plat access protect previews|all protects its previews or every stage',
              ]
            : [`${pc.green('✓')} ${summary.app.name} admits ${named}`],
        );
      }),
    ),
  );

  withApp(
    access
      .command('deny')
      .argument('<who...>', 'GitHub usernames, email addresses or @domains that plat access allow added')
      .description("take people off the app's access list"),
  ).action(
    action(
      Effect.fn('access.deny')(function* (who: string[]) {
        const entries = yield* Effect.forEach(who, entryOf);
        const target = yield* targetApp;
        const summary = yield* (yield* Api).apps.get({ params: { app: target } });
        const { app } = summary;
        const current = accessOf(summary);
        for (const entry of entries) {
          if (entry.kind === 'member') {
            if (current.members.some((m) => sameLogin(m, entry.login))) continue;
            return yield* app.owners.some((o) => sameLogin(o, entry.login))
              ? new CliError(`${entry.login} is a member of ${app.org}, whose members always get in`, {
                  hint: `plat orgs remove ${app.org} ${entry.login} takes them out of the org`,
                  exitCode: EXIT.notFound,
                })
              : notListed(entry.login, app.name);
          }
          if (current.emails.includes(entry.email)) continue;
          const domain = current.emails.find((x) => x.startsWith('@') && emailAllowed([x], entry.email));
          return yield* domain
            ? new CliError(`${entry.email} gets in through ${domain}, not by name`, {
                hint: `plat access deny ${domain} takes the whole domain off`,
                exitCode: EXIT.notFound,
              })
            : notListed(entry.email, app.name);
        }
        const next: AppAccess = {
          ...current,
          members: current.members.filter(
            (m) => !entries.some((e) => e.kind === 'member' && sameLogin(e.login, m)),
          ),
          emails: current.emails.filter((x) => !entries.some((e) => e.kind === 'email' && e.email === x)),
        };
        const stillIn = entries.flatMap((e) => {
          if (e.kind === 'member')
            return app.owners.some((o) => sameLogin(o, e.login))
              ? [`  ${e.login} still gets in as a member of ${app.org}`]
              : [];
          const domain = e.email.startsWith('@')
            ? undefined
            : next.emails.find((x) => x.startsWith('@') && emailAllowed([x], e.email));
          return domain ? [`  ${e.email} still gets in through ${domain}`] : [];
        });
        return yield* change(target, summary, next, () => [
          `${pc.green('✓')} ${app.name} no longer admits ${entries.map(describeEntry).join(', ')}`,
          ...stillIn,
        ]);
      }),
    ),
  );

  withTarget(
    access
      .command('token')
      .description(
        "a protected stage's access cookie, for a script that can't sign in: send it as the Cookie header",
      )
      .option('--for <duration>', 'how long it lasts, from 1m to 30d', '1h')
      .option(
        '--export',
        `CI: mask it and leave it in ${ACCESS_TOKEN_ENV} for the job's later steps (the browser tests send it); nothing for a stage open to anyone`,
      ),
  ).action(
    action(
      Effect.fn('access.token')(function* (opts: { for: string; export?: boolean }) {
        const seconds = Math.round((yield* parseDuration(opts.for)) / 1000);
        if (seconds < 60 || seconds > ACCESS_TOKEN_MAX_SECONDS)
          return yield* usage(`a token lasts from 1m to 30d, not ${opts.for}`);
        const app = yield* targetApp;
        const stage = yield* targetStage;
        const out = yield* Output;
        const create = (yield* Api).stages.createAccessToken({
          params: { app },
          query: { stage },
          payload: { seconds },
        });
        if (opts.export) {
          // An open stage needs nothing, so a pipeline can run this for every app.
          const token = yield* create.pipe(
            Effect.map(Option.some),
            Effect.catchIf(
              (e) => isRefusal(e) && e.code === 'not_protected',
              () => Effect.succeedNone,
            ),
          );
          if (Option.isNone(token))
            return yield* out.result(
              { app, stage, exported: false },
              (v) => `${v.app}'s ${v.stage} is open to anyone: no token needed`,
            );
          yield* maskValue(token.value.value);
          yield* exportEnv(ACCESS_TOKEN_ENV, token.value.value);
          return yield* out.result(
            { app, stage, exported: true, expiresAt: token.value.expiresAt },
            (v) => `${pc.green('✓')} ${ACCESS_TOKEN_ENV} opens ${token.value.url} until ${v.expiresAt}`,
          );
        }
        const token = yield* create.pipe(
          withHints({
            codes: {
              not_protected: 'anyone can open it without a cookie; plat access protect closes it',
              changed: 'its access changed a moment ago; the edge has the new key within a minute',
            },
          }),
        );
        // The cookie alone on stdout, so `curl -b "$(plat access token)"` works.
        yield* out.encoded(AccessToken, token, (t) => t.cookie);
        return yield* out.success(
          `opens ${token.url} until ${token.expiresAt}; anyone holding it gets in until then, or until plat access rotate`,
        );
      }),
    ),
  );

  withApp(
    access
      .command('rotate')
      .description(
        "end everyone's access to the app's protected stages, tokens included: everyone signs in again",
      ),
  ).action(
    action(
      Effect.fn('access.rotate')(function* () {
        const api = yield* Api;
        const app = yield* targetApp;
        const summary = yield* api.apps.get({ params: { app } });
        const { protect } = accessOf(summary);
        const out = yield* Output;
        if (protect === 'none') {
          yield* out.result(
            { app: summary.app.name, rotated: false },
            (v) => `${v.app}: ${PROTECTS.none}, so there's no access to end`,
          );
          return;
        }
        yield* api.apps.rotateAccess({ params: { app } });
        const stages = protectedStages(summary, protect);
        yield* out.result({ app: summary.app.name, rotated: true, stages }, (v) =>
          [
            `${pc.green('✓')} ${v.app}: every cookie and token for ${v.stages.length ? v.stages.join(', ') : 'its protected stages'} has ended`,
            `  ${SIGN_IN}`,
          ].join('\n'),
        );
      }),
    ),
  );
}

/** `show`'s answer: the app's access with who else always gets in and the stages it protects now. */
interface AccessView extends AppAccess {
  app: string;
  org: string;
  /** The org's members, who always get in (as do platform admins). */
  orgMembers: ReadonlyArray<string>;
  /** The app's stages that only those admitted may open. */
  protectedStages: ReadonlyArray<string>;
}

function viewOf(summary: AppSummary): AccessView {
  const access = accessOf(summary);
  return {
    app: summary.app.name,
    org: summary.app.org,
    ...access,
    orgMembers: summary.app.owners,
    protectedStages: protectedStages(summary, access.protect),
  };
}

function formatView(v: AccessView): string {
  const none = pc.dim('none');
  const lists = [
    `members: ${v.members.length ? v.members.join(', ') : none}`,
    `emails: ${v.emails.length ? v.emails.join(', ') : none}`,
  ];
  if (v.protect === 'none')
    return [
      `${pc.bold(v.app)}  ${PROTECTS.none}`,
      ...(v.members.length || v.emails.length ? ['', 'admitted once a stage is protected:', ...lists] : []),
      '',
      'plat access protect previews|all protects its previews or every stage',
    ].join('\n');
  const prodHidden = v.protectedStages.includes(PROD_STAGE)
    ? ' (prod is left out of the public directory)'
    : '';
  return [
    `${pc.bold(v.app)}  ${PROTECTS[v.protect]}`,
    `protected now: ${v.protectedStages.length ? v.protectedStages.join(', ') : none}${prodHidden}`,
    `always admitted: ${v.org}'s members (${v.orgMembers.join(', ')}) and platform admins`,
    ...lists,
    '',
    SIGN_IN,
  ].join('\n');
}

/**
 * PUTs `next` as `app`'s access unless it's what `summary` has, since every
 * change signs everyone out of its protected stages; prints `human`'s lines
 * and, while anything is protected, says so.
 */
const change = Effect.fnUntraced(function* (
  app: AppName,
  summary: AppSummary,
  next: AppAccess,
  human: (access: AppAccess) => string[],
) {
  const out = yield* Output;
  const current = accessOf(summary);
  if (sameAccess(current, next)) {
    yield* out.encoded(AppAccess, current, (a) => [...human(a), '  nothing changed'].join('\n'));
    return;
  }
  const updated = yield* (yield* Api).apps.setAccess({ params: { app }, payload: next });
  yield* out.encoded(AppAccess, updated, (a) =>
    [
      ...human(a),
      ...(a.protect === 'none'
        ? []
        : [
            `  this signs everyone out of ${summary.app.name}'s protected stages until they sign in again;`,
            `  ${SIGN_IN}`,
          ]),
    ].join('\n'),
  );
});

function accessOf(summary: AppSummary): AppAccess {
  return summary.app.access ?? OPEN_ACCESS;
}

/** The app's current stages `protect` closes. */
function protectedStages(summary: AppSummary, protect: AccessProtect): string[] {
  return summary.stages.filter((s) => stageProtected(protect, s.stage)).map((s) => s.stage);
}

function sameAccess(a: AppAccess, b: AppAccess): boolean {
  const same = (x: ReadonlyArray<string>, y: ReadonlyArray<string>) =>
    x.length === y.length && x.every((v, i) => v === y[i]);
  return a.protect === b.protect && same(a.members, b.members) && same(a.emails, b.emails);
}

/** An access list entry from the command line: anything with an `@` is an address or `@domain`. */
type Entry = { kind: 'member'; login: string } | { kind: 'email'; email: string };

function entryOf(given: string): Effect.Effect<Entry, CliError> {
  const value = given.trim();
  if (value.includes('@')) {
    const email = value.toLowerCase();
    if (!ACCESS_EMAIL_PATTERN.test(email))
      return Effect.fail(
        usage(`"${given}" isn't an email address (ann@example.com) or a domain (@example.com)`),
      );
    return Effect.succeed({ kind: 'email', email });
  }
  if (!GITHUB_LOGIN_PATTERN.test(value))
    return Effect.fail(usage(`"${given}" isn't a GitHub username, an email address or an @domain`));
  return Effect.succeed({ kind: 'member', login: value });
}

function describeEntry(e: Entry): string {
  if (e.kind === 'member') return e.login;
  return e.email.startsWith('@') ? `every address at ${e.email}` : e.email;
}

function notListed(who: string, app: string): CliError {
  return new CliError(`${who} isn't on ${app}'s access list`, {
    hint: `plat access --app ${app} shows who's on it`,
    exitCode: EXIT.notFound,
  });
}

/** GitHub logins are case-insensitive. */
const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function unique(values: ReadonlyArray<string>, key: (v: string) => string): string[] {
  const seen = new Set<string>();
  return values.filter((v) => {
    const k = key(v);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
