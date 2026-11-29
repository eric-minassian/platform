/**
 * The resource names reference: what every stage's resources and the
 * platform's shared ones are called. Names are the platform's state (the
 * engine finds what it owns by name), so this is read from `names` and
 * `platformNames` in core: each function is called with example arguments,
 * and its doc comment is read from the source.
 */
import { names, platformNames } from '@ericminassian/platform-core/naming';
import { cell, code } from '../lib/markdown.ts';
import { githubUrl, readRepoFile } from '../lib/repo.ts';
import type { Site } from '../lib/site.ts';

const NAMING = 'packages/core/src/naming.ts';

/** An example value for each parameter name the naming functions take. */
const EXAMPLES: Record<string, unknown> = {
  app: 'todo',
  stage: 'pr-12',
  deploymentId: 'd01jdz8x4m',
  file: 'server.zip',
  key: 'emails',
  cronKey: 'digest',
  eventType: 'todo.created',
  component: 'web',
  store: 'uploads',
  path: 'assets/index-abc123.js.map',
  day: '2026-11-29',
  sid: 's01jdz8x4m',
  seq: 1,
  kind: 'queue',
  name: 'emails',
  accountId: '123456789012',
  region: 'us-east-1',
};

interface Entry {
  readonly key: string;
  readonly params: readonly string[];
  readonly comment: string;
  readonly line: number;
}

/** The properties of `export const <object> = {` in naming.ts, with their parameters and doc comments. */
function readObject(source: string, object: string): Entry[] {
  const lines = source.split('\n');
  const start = lines.findIndex((l) => l.startsWith(`export const ${object} = {`));
  const entries: Entry[] = [];
  let comment: string[] = [];
  let inComment = false;
  for (let i = start + 1; i < lines.length && !lines[i]!.startsWith('}'); i++) {
    const line = lines[i]!;
    const t = line.trim();
    if (t.startsWith('/**')) {
      inComment = !t.endsWith('*/');
      comment = [t.replace(/^\/\*\*\s?/, '').replace(/\s?\*\/$/, '')];
      continue;
    }
    if (inComment) {
      if (t.endsWith('*/')) inComment = false;
      comment.push(t.replace(/^\*\/?\s?/, '').replace(/\s?\*\/$/, ''));
      continue;
    }
    // Two-space indent: a property of the object itself, not a line inside a function body.
    const m = /^ {2}(\w+): (?:\(([^)]*)\)\s*(?::[^=]*)?=>|['"`])/.exec(line);
    if (m) {
      const params = (m[2] ?? '')
        .split(',')
        .map((p) => p.trim().split(/[?:]/)[0]!.trim())
        .filter(Boolean);
      entries.push({
        key: m[1]!,
        params,
        comment: comment.join(' ').replace(/\s+/g, ' ').trim(),
        line: i + 1,
      });
    }
    if (!/^\s*\/\//.test(line)) comment = [];
  }
  return entries;
}

function example(site: Site, object: string, entry: Entry, value: unknown): string {
  if (typeof value !== 'function') return Array.isArray(value) ? value.join(', ') : String(value);
  const args = entry.params.map((p) => {
    if (!(p in EXAMPLES))
      site.gap(`${object}.${entry.key}(${p})`, 'the docs have no example value for this naming parameter');
    return EXAMPLES[p];
  });
  const out = (value as (...a: unknown[]) => unknown)(...args);
  return Array.isArray(out) ? out.join(', ') : String(out);
}

const linkComment = (s: string) => s.replace(/\{@link ([^}]+)\}/g, '`$1`');

export function generateNames(site: Site): void {
  const source = readRepoFile(NAMING);
  const table = (object: 'names' | 'platformNames', values: Record<string, unknown>) => {
    const entries = readObject(source, object);
    for (const key of Object.keys(values)) {
      if (!entries.some((e) => e.key === key))
        site.gap(`${object}.${key}`, 'the docs could not read this name from naming.ts');
    }
    const rows = entries.map((e) => {
      if (!e.comment) site.gap(`${NAMING}: ${object}.${e.key}`, 'the name has no doc comment');
      const call = e.params.length ? `${e.key}(${e.params.join(', ')})` : e.key;
      return `| [${code(call)}](${githubUrl(NAMING, e.line)}) | ${code(example(site, object, e, values[e.key]))} | ${cell(linkComment(e.comment))} |`;
    });
    return [`| In ${code(object)} | Example | What it is |`, '| --- | --- | --- |', ...rows].join('\n');
  };
  const sample = Object.entries(EXAMPLES)
    .filter(([k]) => ['app', 'stage', 'accountId', 'region'].includes(k))
    .map(([k, v]) => `${code(k)} = ${code(String(v))}`)
    .join(', ');

  site.add({
    path: 'reference/names.md',
    data: {
      title: 'Resource names',
      description: "What a stage's AWS resources and the platform's shared ones are called.",
      editUrl: false,
    },
    body: [
      `The engine finds what it owns from names and tags, with no state file, so these names are part of the platform's contract (see [Naming](/design/naming/)). The examples are computed by core's \`names\` and \`platformNames\` with ${sample}; [Data and files](/concepts/data/) computes them for any app and stage.`,
      '## Per stage',
      "Everything for a stage shares the base `<app>--<stage>`; `--` can't appear in app or stage names, so one stage's resources never match another's.",
      table('names', names),
      '## Shared',
      "The platform's own resources, one of each per account.",
      table('platformNames', platformNames),
    ].join('\n\n'),
  });
}
