/**
 * The CLI reference, from the `Command` tree `plat` itself runs
 * (`createProgram()`): one page per help group (`plat --help`'s headings),
 * every command with its usage, arguments and options.
 */
import { createProgram } from '@ericminassian/plat';
import { cell, code, pageSlugger, sentence } from '../lib/markdown.ts';
import { pageUrl, type Site } from '../lib/site.ts';

// commander's types, through the CLI (the docs package doesn't depend on commander itself).
type Command = ReturnType<typeof createProgram>;
type Option = Command['options'][number];
type Argument = Command['registeredArguments'][number];

export interface CliArgument {
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
  readonly variadic: boolean;
}

export interface CliOption {
  readonly flags: string;
  readonly description: string;
  readonly default?: string | undefined;
  readonly env?: string | undefined;
  readonly choices?: readonly string[] | undefined;
}

export interface CliCommand {
  /** `plat jobs dead` */
  readonly path: string;
  readonly usage: string;
  readonly description: string;
  readonly group: string;
  readonly arguments: readonly CliArgument[];
  readonly options: readonly CliOption[];
  readonly subcommands: readonly CliCommand[];
  /** Its section on the reference page. */
  readonly url: string;
}

export interface CliModel {
  readonly program: { readonly description: string; readonly version: string };
  readonly commands: readonly CliCommand[];
  /** Every command and subcommand by path. */
  readonly byPath: ReadonlyMap<string, CliCommand>;
}

const groupSlug = (heading: string) =>
  heading
    .replace(/:$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const fmtDefault = (o: Option): string | undefined => {
  if (o.defaultValueDescription) return o.defaultValueDescription;
  if (o.defaultValue === undefined || o.defaultValue === false) return undefined;
  return typeof o.defaultValue === 'string' ? o.defaultValue : JSON.stringify(o.defaultValue);
};

function readOptions(cmd: Command): CliOption[] {
  return cmd.options
    .filter((o) => !o.hidden)
    .map((o) => ({
      flags: o.flags,
      description: o.description,
      default: fmtDefault(o),
      env: o.envVar,
      choices: o.argChoices,
    }));
}

const readArgument = (a: Argument): CliArgument => ({
  name: a.name(),
  description: a.description,
  required: a.required,
  variadic: a.variadic,
});

/** Reads the CLI and records a gap for every command or option without a description. */
export function readCli(site: Site): CliModel {
  const program = createProgram();
  const byPath = new Map<string, CliCommand>();
  // Each group's page gives every command a heading; ids are per page, in order.
  const slugs = new Map<string, (heading: string) => string>();

  const read = (cmd: Command, parentPath: string, group: string): CliCommand => {
    const path = `${parentPath} ${cmd.name()}`;
    const page = `reference/cli/${groupSlug(group)}.md`;
    let slug = slugs.get(page);
    if (!slug) slugs.set(page, (slug = pageSlugger()));
    const url = `${pageUrl(page)}#${slug(path)}`;
    const description = cmd.description();
    if (!description.trim()) site.gap(path, 'the command has no description');
    const options = readOptions(cmd);
    for (const o of options)
      if (!o.description.trim()) site.gap(`${path} ${o.flags}`, 'the option has no description');
    const command: CliCommand = {
      path,
      usage: `${path} ${cmd.usage()}`.trim(),
      description,
      group,
      arguments: cmd.registeredArguments.map(readArgument),
      options,
      subcommands: cmd.commands.filter((c) => c.name() !== 'help').map((c) => read(c, path, group)),
      url,
    };
    byPath.set(path, command);
    return command;
  };

  const commands = program.commands
    .filter((c) => c.name() !== 'help')
    .map((c) => {
      const group = c.helpGroup();
      if (!group) site.gap(`plat ${c.name()}`, 'the command has no help group (`commandsGroup` in main.ts)');
      return read(c, 'plat', group || 'Commands:');
    });
  return {
    program: { description: program.description(), version: program.version() ?? '' },
    commands,
    byPath,
  };
}

function optionsTable(options: readonly CliOption[]): string {
  if (!options.length) return '';
  const rows = options.map((o) => {
    const notes = [
      o.default !== undefined ? `Default ${code(o.default)}.` : '',
      o.env ? `Env ${code(o.env)}.` : '',
      o.choices ? `One of ${o.choices.map(code).join(', ')}.` : '',
    ].filter(Boolean);
    return `| ${code(o.flags)} | ${cell([sentence(o.description), ...notes].join(' '))} |`;
  });
  return ['| Option | Description |', '| --- | --- |', ...rows].join('\n');
}

function argumentsTable(args: readonly CliArgument[]): string {
  if (!args.length) return '';
  const rows = args.map((a) => {
    const shape = `${a.required ? '<' : '['}${a.name}${a.variadic ? '...' : ''}${a.required ? '>' : ']'}`;
    return `| ${code(shape)} | ${a.required ? 'Required' : 'Optional'}${a.description ? `. ${cell(a.description)}` : ''} |`;
  });
  return ['| Argument | |', '| --- | --- |', ...rows].join('\n');
}

function commandSection(c: CliCommand, depth: number): string {
  const parts = [
    `${'#'.repeat(depth)} ${c.path}`,
    sentence(c.description),
    '```sh\n' + c.usage + '\n```',
    argumentsTable(c.arguments),
    optionsTable(c.options),
    ...c.subcommands.map((s) => commandSection(s, depth + 1)),
  ];
  return parts.filter(Boolean).join('\n\n');
}

export function generateCli(site: Site, cli: CliModel): void {
  const groups = new Map<string, CliCommand[]>();
  for (const c of cli.commands) groups.set(c.group, [...(groups.get(c.group) ?? []), c]);

  let order = 1;
  for (const [group, commands] of groups) {
    const title = group.replace(/:$/, '');
    site.add({
      path: `reference/cli/${groupSlug(group)}.md`,
      data: {
        title,
        description: `plat ${commands.map((c) => c.path.slice(5)).join(', ')}`,
        sidebar: { order: ++order },
        editUrl: false,
      },
      body: commands.map((c) => commandSection(c, 2)).join('\n\n'),
    });
  }

  const rows = [...groups].flatMap(([group, commands]) => [
    `| **${group.replace(/:$/, '')}** | |`,
    ...commands
      .flatMap((c) => [c, ...c.subcommands])
      .map((c) => `| [${code(c.path)}](${c.url}) | ${cell(sentence(c.description))} |`),
  ]);
  site.add({
    path: 'reference/cli/index.md',
    data: {
      title: 'CLI',
      description: 'Every plat command, generated from the CLI itself.',
      sidebar: { order: 1, label: 'All commands' },
      editUrl: false,
    },
    body: [
      `${sentence(cli.program.description)} This reference is read from the CLI's own command tree, so it matches \`plat --help\` for the version it was built from (${code(cli.program.version)}).`,
      'Install it with `npm install -g @ericminassian/plat`. Commands that act on an app run in its directory (the nearest `plat.config.ts`) or take `--app <name>`; `--stage` defaults to `prod`. Every command takes `--json` and prints machine-readable output on stdout.',
      ['| Command | What it does |', '| --- | --- |', ...rows].join('\n'),
    ].join('\n\n'),
  });
}
