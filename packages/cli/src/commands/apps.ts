import {
  AppRecord,
  AppSummary,
  PROD_STAGE,
  type StageRecord,
  validateAppName,
  validateOrgName,
} from '@ericminassian/platform-core';
import type { Command } from 'commander';
import { Effect, Schema } from 'effect';
import pc from 'picocolors';
import { Api } from '../api.ts';
import { appName } from '../runtime/project.ts';
import { CliError, EXIT, Output, table } from '../util/output.ts';
import { confirmByTyping } from '../util/prompt.ts';
import { shortTime } from '../util/time.ts';
import { accessLine } from './access.ts';
import { action, type CommonOpts, usage, withCommon, withHints } from './common.ts';

const ORGS_HINT = 'plat orgs list shows the orgs you belong to';

const usd = (n: number) => (n > 0 && n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`);

/** `request (≈ $0.04/mo; instance ≈ $3.10)`: how the server runs and, for prod, what each mode costs. */
export function describeCompute(stage: Pick<StageRecord, 'compute' | 'computeEstimate'>): string {
  if (!stage.compute) return '-';
  const e = stage.computeEstimate;
  if (!e) return stage.compute;
  const other = stage.compute === 'request' ? 'instance' : 'request';
  return `${stage.compute} (≈ ${usd(e[stage.compute].monthlyUsd)}/mo; ${other} ≈ ${usd(e[other].monthlyUsd)})`;
}

export function registerApps(program: Command): void {
  const apps = program
    .command('apps')
    .description('register and inspect apps (repos are created by you, not the CLI)');

  withCommon(
    apps
      .command('create <name>')
      .description('register an app with the platform')
      .requiredOption('--repo <owner/name>', 'GitHub repository whose CI may deploy this app')
      .option('--description <text>', 'one-line description')
      .option('--org <org>', 'the org whose members manage it (default: your personal org)')
      .option(
        '--adopt',
        'admins: take a name reservedAppNames holds or DNS answers elsewhere (an app moving onto the platform)',
      ),
  ).action(
    action(
      Effect.fn('apps.create')(function* (
        name: string,
        opts: CommonOpts & { repo: string; description?: string; org?: string; adopt?: boolean },
      ) {
        const err = validateAppName(name) ?? (opts.org === undefined ? null : validateOrgName(opts.org));
        if (err) return yield* usage(err);
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(opts.repo)) {
          return yield* new CliError(`--repo must look like owner/name, got "${opts.repo}"`, {
            exitCode: EXIT.usage,
          });
        }
        const api = yield* Api;
        const app = yield* api.apps
          .create({
            payload: {
              name,
              repo: opts.repo,
              ...(opts.description ? { description: opts.description } : {}),
              ...(opts.org ? { org: opts.org } : {}),
              ...(opts.adopt ? { adopt: true } : {}),
            },
          })
          .pipe(withHints({ codes: { not_in_org: ORGS_HINT } }));
        return yield* (yield* Output).encoded(AppRecord, app, (a) =>
          [
            `${pc.green('✓')} ${a.adopted ? 'adopted' : 'registered'} ${pc.bold(a.name)} (deploys from ${a.repo}) in ${opts.org ? 'the org' : 'your personal org'} ${pc.bold(a.org)}`,
            '',
            '  next:',
            '    1. push the repo with the platform workflow (.github/workflows/platform.yml)',
            `    2. merging to main deploys https://${a.name}.<domain>; PRs get previews`,
            ...(a.adopted
              ? [
                  `    3. previews are served at once; prod goes live here, and the edge answers its name once`,
                  `       the name's own record leaves the root zone and the old distribution drops it`,
                  `       (docs/MOVE-APP.md in the platform repo, "Moving an app onto the platform")`,
                ]
              : []),
          ].join('\n'),
        );
      }),
    ),
  );

  withCommon(apps.command('list').description('list apps you can see')).action(
    action(
      Effect.fn('apps.list')(function* () {
        const list = yield* (yield* Api).apps.list();
        yield* (yield* Output).encoded(Schema.Array(AppSummary), list, (l) =>
          table(
            l.map((s) => ({
              app: s.app.name,
              org: s.app.org,
              repo: s.app.repo,
              stages: s.stages.map((st) => st.stage).join(','),
              up:
                s.health?.up === null || s.health === null
                  ? '-'
                  : s.health.up
                    ? pc.green('up')
                    : pc.red('down'),
              'req/min': s.health?.reqPerMin ?? '-',
              p95: s.health?.p95 != null ? `${s.health.p95}ms` : '-',
              'cost MTD': s.costMonthToDateUsd != null ? `$${s.costMonthToDateUsd.toFixed(2)}` : '-',
              compute: s.stages.find((st) => st.stage === PROD_STAGE)?.compute ?? '-',
            })),
          ),
        );
      }),
    ),
  );

  withCommon(apps.command('show <name>').description('app details, stages and health')).action(
    action(
      Effect.fn('apps.show')(function* (name: string) {
        const s = yield* (yield* Api).apps.get({ params: { app: yield* appName(name) } });
        yield* (yield* Output).encoded(AppSummary, s, (v) =>
          [
            `${pc.bold(v.app.name)}  ${pc.dim(v.app.description ?? '')}`,
            `repo: ${v.app.repo}   org: ${v.app.org} (${v.app.owners.join(', ')})   created: ${shortTime(v.app.createdAt)}${v.app.adopted ? '   (adopted name)' : ''}`,
            ...(v.listed === undefined
              ? []
              : [
                  `public directory: ${v.listed ? 'listed' : 'not listed (listed: false in plat.config.ts)'}`,
                ]),
            ...(v.hosts?.length ? [`prod also at: ${v.hosts.join(', ')} (hosts in platform.config.ts)`] : []),
            ...accessLine(v.app.name, v.app.access),
            ...v.stages.flatMap((st) =>
              st.servedElsewhere
                ? [
                    pc.yellow(
                      `${st.stage}: ${st.host} is still answered elsewhere (${st.servedElsewhere}); nothing checks its edge until it points here`,
                    ),
                  ]
                : [],
            ),
            '',
            table(
              v.stages.map((st) => ({
                stage: st.stage,
                status: st.status,
                url: st.url,
                deployment: st.currentDeployment ?? '',
                compute: describeCompute(st),
                updated: shortTime(st.updatedAt),
              })),
            ),
          ].join('\n'),
        );
      }),
    ),
  );

  withCommon(
    apps
      .command('move <name>')
      .description("move an app to another org: that org's members manage it from then on")
      .requiredOption('--org <org>', 'the org to move it to (one you belong to)')
      .option('--yes', 'skip the confirmation prompt'),
  ).action(
    action(
      Effect.fn('apps.move')(function* (name: string, opts: CommonOpts & { org: string; yes?: boolean }) {
        const app = yield* appName(name);
        const err = validateOrgName(opts.org);
        if (err) return yield* usage(err);
        yield* confirmByTyping(
          `move ${name} to ${opts.org}? only ${opts.org}'s members (and admins) will manage it.`,
          name,
          opts.yes,
        );
        const moved = yield* (yield* Api).apps.update({ params: { app }, payload: { org: opts.org } }).pipe(
          withHints({
            codes: {
              not_in_org: ORGS_HINT,
              owners_only: `plat apps show ${name} names its org, and plat orgs show <org> its owners`,
            },
            NotFound: 'plat apps list and plat orgs list show the apps and orgs you can see',
          }),
        );
        return yield* (yield* Output).encoded(
          AppRecord,
          moved,
          (a) => `${pc.green('✓')} moved ${a.name} to ${pc.bold(a.org)}; its members manage it now`,
        );
      }),
    ),
  );

  withCommon(
    apps
      .command('delete <name>')
      .description('unregister an app (destroy its stages first)')
      .option('--yes', 'skip the confirmation prompt'),
  ).action(
    action(
      Effect.fn('apps.delete')(function* (name: string, opts: CommonOpts & { yes?: boolean }) {
        const app = yield* appName(name);
        yield* confirmByTyping(`unregister ${name}?`, name, opts.yes);
        yield* (yield* Api).apps.remove({ params: { app }, query: {} });
        yield* (yield* Output).result(
          { app: name, deleted: true },
          () => `${pc.green('✓')} unregistered ${name}`,
        );
      }),
    ),
  );
}
