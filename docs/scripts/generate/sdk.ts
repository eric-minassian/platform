/**
 * The SDK reference (`reference/sdk/`), from what `types.ts` read: an
 * overview of the entry points, then the pages `layoutSdk` laid out. Each
 * symbol is a heading with its declaration, comment, fields and members.
 * Headings are written in the order their anchors were assigned, and checked
 * against them, so a link in the model can't point at a heading that moved.
 */
import { cell, code, pageSlugger } from '../lib/markdown.ts';
import { readRepoFile } from '../lib/repo.ts';
import { pageUrl, type Site } from '../lib/site.ts';
import {
  CONFIG_PAGE,
  firstSentence,
  type SdkEntry,
  type SdkField,
  type SdkMember,
  type SdkOverload,
  type SdkPage,
  type SdkSymbol,
  type TypesModel,
} from './types.ts';

interface PageCopy {
  readonly title: string;
  /** The main entry's pages open with this; the others with their module's or namespace's comment. */
  readonly intro?: string;
}

/** The pages `layoutSdk` makes, by slug. One it makes that isn't here is a gap. */
const PAGES: Record<string, PageCopy> = {
  services: {
    title: 'Services',
    intro:
      "Every platform resource is an Effect service: `yield* Queues` inside `Effect.gen` gets one. `Platform.layer` provides them all from the stage's resources, and `Platform.layerMemory` in memory for unit tests.",
  },
  platform: { title: 'Platform' },
  'server-and-worker': {
    title: 'Server and worker',
    intro:
      "The web server's and the worker's entry points (`web.server` and `worker.entry` in `plat.config.ts`), and what code running in them can use.",
  },
  api: { title: 'API definitions' },
  client: { title: 'Browser client' },
  testing: { title: 'Testing' },
  errors: {
    title: 'Errors',
    intro:
      'Typed failures, each a `Schema.TaggedError`: `Effect.catchTag` handles one by its tag. One with an HTTP status answers with it from an `HttpApi` endpoint that lists it in its `error`.',
  },
  types: {
    title: 'Types',
    intro:
      'The interfaces and types the main entry exports. Names and payloads typed from `plat.config.ts` (`QueueName`, `ChannelEvent`, …) are any string and `any` until the app registers its config with `Register`.',
  },
};

const sdkPackage = () =>
  JSON.parse(readRepoFile('packages/sdk/package.json')) as {
    name: string;
    version: string;
    description: string;
  };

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

const codeBlock = (codes: readonly string[]) =>
  ['```ts', codes.join(codes.some((c) => c.includes('\n')) ? '\n\n' : '\n'), '```'].join('\n');

/**
 * Overloads as one block and one comment, or, when their comments differ,
 * each with its own.
 */
function overloadsMarkdown(overloads: readonly SdkOverload[], comment: string): string[] {
  const comments = [...new Set(overloads.map((o) => o.comment).filter(Boolean))];
  if (comments.length > 1) return overloads.flatMap((o) => [codeBlock([o.code]), o.comment]);
  const out = overloads.length ? [codeBlock(overloads.map((o) => o.code))] : [];
  return [...out, comment || comments[0] || ''];
}

function fieldsTable(fields: readonly SdkField[]): string {
  if (!fields.length) return '';
  const described = fields.some((f) => f.comment);
  const rows = fields.map((f) => {
    const cells = [code(`${f.name}${f.optional ? '?' : ''}`), cell(code(oneLineType(f.type)))];
    return `| ${[...cells, ...(described ? [cell(f.comment)] : [])].join(' | ')} |`;
  });
  const head = described
    ? ['| Field | Type | Description |', '| --- | --- | --- |']
    : ['| Field | Type |', '| --- | --- |'];
  return [...head, ...rows].join('\n');
}

const oneLineType = (t: string) =>
  t
    .replace(/\s*\n\s*/g, ' ')
    .replace(/[;,]\s*([}\])>])/g, ' $1')
    .replace(/\s+/g, ' ');

const list = (items: readonly string[]) =>
  items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/** The line under a symbol: where it's imported from, its role, its source. */
function facts(s: SdkSymbol, types: TypesModel): string {
  // A namespace's exports are imported with it.
  const parts = s.name.includes('.') ? [] : [`From ${list(s.entries.map((e) => code(e)))}`];
  if (s.role === 'service') {
    const layer = types.sdk.get(`${s.entry}#Platform.layer`);
    parts.push(
      s.inPlatformLayer && layer
        ? `provided by [${code('Platform.layer')}](${layer.url})`
        : '`Context.Service`',
    );
  }
  if (s.tag) parts.push(`tag ${code(JSON.stringify(s.tag))}`);
  if (s.status) parts.push(`HTTP ${s.status}`);
  if (s.source) parts.push(`[Source](${s.source})`);
  return parts.join(' · ');
}

function memberSection(m: SdkMember, depth: number, check: ReturnType<typeof headingCheck>): string {
  check(m.name, m.url);
  return [`${'#'.repeat(depth)} ${m.name}`, ...overloadsMarkdown(m.overloads, '')]
    .filter(Boolean)
    .join('\n\n');
}

function symbolSection(
  s: SdkSymbol,
  depth: number,
  types: TypesModel,
  check: ReturnType<typeof headingCheck>,
): string {
  check(s.name, s.url);
  const shape = s.shape && types.sdk.get(`${s.entry}#${s.shape}`);
  return [
    `${'#'.repeat(depth)} ${s.name}`,
    ...overloadsMarkdown(s.overloads, s.comment),
    facts(s, types),
    s.shape ? `Its service is ${shape ? `[${code(s.shape)}](${shape.url})` : code(s.shape)}.` : '',
    fieldsTable(s.fields),
    ...s.members.map((m) => memberSection(m, depth + 1, check)),
    ...s.children.map((c) => symbolSection(c, depth + 1, types, check)),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** A module comment without its leading "`@ericminassian/platform/x`: ". */
const entryProse = (e: SdkEntry) => {
  const text = e.comment.replace(/^`[^`]+`:\s*/, '');
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
};

const summaryTable = (symbols: readonly SdkSymbol[]) =>
  [
    '| Export | |',
    '| --- | --- |',
    ...symbols.map((s) => `| [${code(s.name)}](${s.url}) | ${cell(s.summary)} |`),
  ].join('\n');

export function generateSdk(site: Site, types: TypesModel): void {
  const pkg = sdkPackage();
  const copy = (p: SdkPage): PageCopy => {
    const c = PAGES[p.slug];
    if (!c) site.gap(p.path, 'the SDK page has no title (PAGES in docs/scripts/generate/sdk.ts)');
    return c ?? { title: p.slug };
  };

  types.sdkPages.forEach((p, i) => {
    const c = copy(p);
    const check = headingCheck(p.path);
    const intro = p.namespace
      ? p.namespace.comment
      : p.entry.subpath === '.'
        ? (c.intro ?? '')
        : entryProse(p.entry);
    const body = [
      intro,
      ...p.symbols.map((s) => symbolSection(s, 2, types, check)),
      p.elsewhere.length
        ? `${code(p.entry.specifier)} also exports these, documented with the rest of their kind:\n\n${summaryTable(p.elsewhere)}`
        : '',
    ];
    site.add({
      path: p.path,
      data: {
        title: c.title,
        description: firstSentence(intro) || `${p.symbols.map((s) => s.name).join(', ')}.`,
        sidebar: { order: i + 2 },
        editUrl: false,
      },
      body: body.filter(Boolean).join('\n\n'),
    });
  });

  // The overview: what each entry is for and where its exports are.
  const pagesOf = (e: SdkEntry) => {
    const own = types.sdkPages.filter((p) => p.entry === e);
    const links = own.map((p) => `[${copy(p).title}](${pageUrl(p.path)})`);
    if (!own.length && [...types.sdk.values()].some((s) => s.entry === e.specifier && s.page === CONFIG_PAGE))
      links.push(`[plat.config.ts](${pageUrl(CONFIG_PAGE)})`);
    return links.join(', ');
  };
  const entryRows = types.entries.map(
    (e) => `| ${code(e.specifier)} | ${cell(firstParagraph(entryProse(e)))} | ${pagesOf(e)} |`,
  );
  const configExports = [...new Set(types.sdk.values())].filter((s) => s.page === CONFIG_PAGE);
  const sections = [
    ...types.sdkPages.map((p) => `## ${copy(p).title}\n\n${summaryTable(p.symbols)}`),
    configExports.length ? `## plat.config.ts\n\n${summaryTable(configExports)}` : '',
  ];
  site.add({
    path: 'reference/sdk/index.md',
    data: {
      title: 'SDK',
      description: `Every export of ${pkg.name}, generated from its source.`,
      sidebar: { order: 1, label: 'Overview' },
      editUrl: false,
    },
    body: [
      `${code(pkg.name)}: ${pkg.description.replace(/^Runtime SDK/, 'the runtime SDK')} This reference is read from its source and doc comments, so it matches the version it was built from (${code(pkg.version)}).`,
      `## Entry points\n\n${["| Import | What it's for | Reference |", '| --- | --- | --- |', ...entryRows].join('\n')}`,
      ...sections,
    ]
      .filter(Boolean)
      .join('\n\n'),
  });
}

const firstParagraph = (md: string) => md.split(/\n\s*\n/)[0] ?? '';
