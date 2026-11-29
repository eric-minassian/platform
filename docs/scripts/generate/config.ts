/**
 * The plat.config.ts and platform.config.ts references, from what `types.ts`
 * read. plat.config.ts: a table of `AppConfig`'s fields, a section per field
 * (its type, default, comment, and the fields of its value), then the helpers
 * `/config` exports. platform.config.ts: `PlatformConfig`'s fields beside the
 * values this platform runs with, from the repo's own file.
 */
import platformConfig from '../../../platform.config.ts';
import { cell, code, pageSlugger } from '../lib/markdown.ts';
import { githubUrl, headCommit, readRepoFile } from '../lib/repo.ts';
import { pageUrl, type Site } from '../lib/site.ts';
import {
  CONFIG_PAGE,
  type ConfigField,
  firstSentence,
  PLATFORM_CONFIG_PAGE,
  type SdkSymbol,
  type TypesModel,
} from './types.ts';

/** The example on the plat.config.ts reference: the template every new app starts from. */
const EXAMPLE = 'templates/app/plat.config.ts';
const PLATFORM_CONFIG_FILE = 'platform.config.ts';

/** Throws when a heading isn't where the model's URL says it is. */
function headingCheck(path: string) {
  const slug = pageSlugger();
  const base = pageUrl(path);
  return (heading: string, url: string) => {
    const at = `${base}#${slug(heading)}`;
    if (at !== url)
      throw new Error(`${path}: the heading "${heading}" is at ${at}, but the model links ${url}`);
  };
}

/** Whether `rows[i]` has rows nested under it (they follow it). */
const hasNested = (rows: readonly ConfigField[], i: number) => {
  const next = rows[i + 1]?.name;
  const name = rows[i]!.name;
  return Boolean(next && (next.startsWith(`${name}.`) || next.startsWith(`${name}[]`)));
};

/** An inline object type whose fields have rows of their own reads as `object`. */
const rowType = (rows: readonly ConfigField[], i: number) =>
  hasNested(rows, i) && rows[i]!.type.startsWith('{') ? 'object' : rows[i]!.type;

const requiredOrDefault = (f: ConfigField) => (f.optional ? (f.default ?? '') : 'Required');

function fieldsTable(rows: readonly ConfigField[]): string {
  if (!rows.length) return '';
  return [
    '| Field | Type | Default | Description |',
    '| --- | --- | --- | --- |',
    ...rows.map(
      (f, i) =>
        `| ${code(f.name)} | ${cell(code(rowType(rows, i)))} | ${cell(requiredOrDefault(f))} | ${cell(f.comment)} |`,
    ),
  ].join('\n');
}

const signatures = (s: SdkSymbol) => ['```ts', s.overloads.map((o) => o.code).join('\n'), '```'].join('\n');

function appConfigPage(site: Site, types: TypesModel, ref: string): void {
  const check = headingCheck(CONFIG_PAGE);
  const fields = [...types.appConfig.values()];
  const register = types.sdk.get('@ericminassian/platform/config#Register');
  check('Fields', types.config.fieldsUrl);
  const overview = [
    '| Field | Type | Default | Description |',
    '| --- | --- | --- | --- |',
    ...fields.map(
      (f) =>
        `| [${code(f.name)}](${f.url}) | ${cell(code(f.type))} | ${cell(requiredOrDefault(f))} | ${cell(firstSentence(f.comment))} |`,
    ),
  ].join('\n');

  const sections = fields.map((f) => {
    check(f.name, f.url);
    const line = [
      `${code(f.type)}, ${f.optional ? 'optional' : 'required'}.`,
      f.default ? `Default ${f.default}.` : '',
    ].filter(Boolean);
    const valueTypes = f.valueTypes
      .filter((v) => v.comment)
      .map((v) => `${code(v.name)}: ${lowerFirst(v.comment)}`);
    return [`## ${f.name}`, line.join(' '), f.comment, ...valueTypes, fieldsTable(f.fields)]
      .filter(Boolean)
      .join('\n\n');
  });

  check('Helpers', types.config.helpersUrl);
  const helpers = types.config.helpers.map((h) => {
    check(h.name, h.url);
    return [`### ${h.name}`, signatures(h), h.comment, `[Source](${h.source})`].filter(Boolean).join('\n\n');
  });

  site.add({
    path: CONFIG_PAGE,
    data: {
      title: 'plat.config.ts',
      description: "Every field of an app's plat.config.ts, generated from the AppConfig type.",
      editUrl: false,
    },
    body: [
      types.config.intro,
      `The template app's, which \`plat init\` copies for a new app ([source](${githubUrl(EXAMPLE, undefined, ref)})):`,
      ['```ts', readRepoFile(EXAMPLE).trim(), '```'].join('\n'),
      register
        ? `Its \`declare module\` block registers the config ([${code('Register')}](${register.url})), so the SDK checks names and payload types in code against it.`
        : '',
      `## Fields\n\n${overview}`,
      ...sections,
      `## Helpers\n\n${code('@ericminassian/platform/config')} exports these with the types above.`,
      ...helpers,
    ]
      .filter(Boolean)
      .join('\n\n'),
  });
}

/** "A file store." → "a file store.", leaving code and names like "SES" as they are. */
const lowerFirst = (s: string) => (/^[A-Z][a-z]/.test(s) ? `${s.charAt(0).toLowerCase()}${s.slice(1)}` : s);

/** A config value the way the file writes it: `'www'`, `{ prod: 30, other: 7 }`. */
function literal(v: unknown): string {
  if (typeof v === 'string') return `'${v}'`;
  if (Array.isArray(v)) return `[${v.map(literal).join(', ')}]`;
  if (v && typeof v === 'object')
    return `{ ${Object.entries(v)
      .map(([k, x]) => `${/^[A-Za-z_$][\w$]*$/.test(k) ? k : `'${k}'`}: ${literal(x)}`)
      .join(', ')} }`;
  return String(v);
}

/** The value at `path` (`[]` maps over an array's items). */
function valueAt(v: unknown, path: readonly string[]): unknown {
  if (!path.length || v === undefined) return v;
  const [head, ...rest] = path;
  if (head === '[]') return Array.isArray(v) ? v.map((x) => valueAt(x, rest)) : undefined;
  return valueAt((v as Record<string, unknown>)[head!], rest);
}

/** This platform's value for a field, as Markdown. */
function platformValue(f: ConfigField): string {
  const v = valueAt(platformConfig, f.path);
  if (v === undefined) return f.default ? `${f.default} (default)` : 'Not set';
  const one = (x: unknown) => code(typeof x === 'string' ? x : literal(x));
  // A list of names, or one value per item (`members[].github`): a code span each, so it wraps.
  if (Array.isArray(v) && v.every((x) => typeof x !== 'object')) return v.map(one).join(', ');
  return one(v);
}

/** A field's comment, with its default when the value shown isn't the default. */
const platformComment = (f: ConfigField) =>
  [f.comment, f.default && valueAt(platformConfig, f.path) !== undefined ? `Default ${f.default}.` : '']
    .filter(Boolean)
    .join(' ');

function platformTable(rows: readonly ConfigField[]): string {
  if (!rows.length) return '';
  return [
    '| Field | Type | Value | Description |',
    '| --- | --- | --- | --- |',
    ...rows.map(
      (f, i) =>
        `| ${code(f.name)} | ${cell(code(rowType(rows, i)))} | ${hasNested(rows, i) ? '' : cell(platformValue(f))} | ${cell(platformComment(f))} |`,
    ),
  ].join('\n');
}

function platformConfigPage(site: Site, types: TypesModel, ref: string): void {
  const check = headingCheck(PLATFORM_CONFIG_PAGE);
  const { fields, fieldsUrl, define, intro } = types.platformConfig;
  const typeOf = (f: ConfigField) => (f.fields.length && f.type.startsWith('{') ? 'object' : f.type);
  check('Fields', fieldsUrl);
  const overview = [
    '| Field | Type | Description |',
    '| --- | --- | --- |',
    ...fields.map(
      (f) => `| [${code(f.name)}](${f.url}) | ${cell(code(typeOf(f)))} | ${cell(firstSentence(f.comment))} |`,
    ),
  ].join('\n');
  const sections = fields.map((f) => {
    check(f.name, f.url);
    const line = [
      `${code(typeOf(f))}, ${f.optional ? 'optional' : 'required'}.`,
      f.fields.length ? '' : `Value: ${platformValue(f)}.`,
    ];
    return [`## ${f.name}`, line.filter(Boolean).join(' '), platformComment(f), platformTable(f.fields)]
      .filter(Boolean)
      .join('\n\n');
  });
  check(define.name, define.url);
  site.add({
    path: PLATFORM_CONFIG_PAGE,
    data: {
      title: 'platform.config.ts',
      description:
        "The platform's own settings, generated from the PlatformConfig type, with the values it runs with.",
      editUrl: false,
    },
    body: [
      intro,
      `Values are this platform's, from its [${code(PLATFORM_CONFIG_FILE)}](${githubUrl(PLATFORM_CONFIG_FILE, undefined, ref)}).`,
      `## Fields\n\n${overview}`,
      ...sections,
      [`## ${define.name}`, signatures(define), define.comment, `[Source](${define.source})`].join('\n\n'),
    ]
      .filter(Boolean)
      .join('\n\n'),
  });
}

export function generateConfig(site: Site, types: TypesModel): void {
  const ref = headCommit();
  appConfigPage(site, types, ref);
  platformConfigPage(site, types, ref);
}
