import { PLATFORM_DEFAULTS } from '@ericminassian/platform-core';
import { Command } from 'commander';
import { registerAccount } from './commands/account.ts';
import { registerAlerts } from './commands/alerts.ts';
import { registerAnalytics } from './commands/analytics.ts';
import { registerApps } from './commands/apps.ts';
import { registerEmail } from './commands/email.ts';
import { registerFlags } from './commands/flags.ts';
import { registerLifecycle } from './commands/lifecycle.ts';
import { registerManage } from './commands/manage.ts';
import { registerObserve } from './commands/observe.ts';
import { cliVersion } from './project.ts';

export function createProgram(): Command {
  const program = new Command('plat')
    .description(
      'The platform CLI: create, run locally (AWS Emulator), deploy and observe apps.\nEvery command accepts --json for machine-readable output.',
    )
    .version(cliVersion(), '-v, --version')
    .showHelpAfterError('(run with --help for usage)')
    .configureHelp({ sortSubcommands: false })
    .addHelpText('after', `\nDocs: ${PLATFORM_DEFAULTS.docsUrl}`);

  // `plat --help` lists commands under these headings, and the docs site's CLI reference is grouped by them.
  program.commandsGroup('Develop and deploy:');
  registerLifecycle(program);
  program.commandsGroup('Apps and account:');
  registerApps(program);
  registerAccount(program);
  program.commandsGroup('Observe:');
  registerObserve(program);
  registerAlerts(program);
  program.commandsGroup('Analytics:');
  registerAnalytics(program);
  program.commandsGroup('Flags and experiments:');
  registerFlags(program);
  program.commandsGroup('Operate:');
  registerManage(program);
  registerEmail(program);
  return program;
}

export async function main(argv: string[]): Promise<void> {
  await createProgram().parseAsync(argv);
}
