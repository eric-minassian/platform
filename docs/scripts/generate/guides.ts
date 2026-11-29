/**
 * The repo's own Markdown, read in place and split into pages: the console's
 * agent guide (Quickstart), the app template's AGENTS.md (Build an app),
 * DESIGN.md (Design) and the runbooks. Nothing is copied into the site's
 * source, so editing those files is editing the docs.
 *
 * Links between them are written against GitHub's heading ids for the whole
 * file; once a file is split, an id lives on one page, so every link is
 * pointed at the page (and the id on it) it ended up on.
 */
import { posix } from 'node:path';
import { TEMPLATE_APP_NAME } from '@ericminassian/plat';
import { plainInline, renderInline } from '../lib/inline.ts';
import {
  cell,
  escapePlaceholders,
  firstParagraph,
  headingText,
  headings,
  pageSlugger,
  promoteHeadings,
  rewriteLinks,
} from '../lib/markdown.ts';
import { githubEditUrl, githubUrl, readRepoFile, repoFileExists } from '../lib/repo.ts';
import { pageUrl, type Site } from '../lib/site.ts';

const AGENT_GUIDE = 'services/control-plane/web/src/agent-guide.md';
const APP_GUIDE = 'templates/app/AGENTS.md';
const DESIGN = 'docs/DESIGN.md';
const SETUP = 'docs/SETUP.md';
const MOVE_APP = 'docs/MOVE-APP.md';

export interface DesignSection {
  readonly slug: string;
  readonly title: string;
  readonly url: string;
  /** The section's first paragraph, links pointed at the site. */
  readonly intro: string;
}

export interface Recipe {
  readonly label: string;
  readonly url: string;
  /** The recipe's Markdown, ready for a page: links pointed at the site, placeholders escaped. */
  readonly markdown: string;
}

export interface GuidesModel {
  /** DESIGN.md's sections by page slug (`routing`, `jobs`, …). */
  readonly design: ReadonlyMap<string, DesignSection>;
  /** The app guide's recipes by label (`Queue`, `Cron`, …). */
  readonly recipes: ReadonlyMap<string, Recipe>;
}

/** Page slugs and sidebar labels for headings whose own ids are long. */
const DESIGN_PAGES: Record<string, { slug: string; label?: string }> = {
  'the-app-contract': { slug: 'app-contract' },
  'naming-names-are-the-state': { slug: 'naming', label: 'Naming' },
  'local-development-the-aws-emulator': { slug: 'local-development', label: 'Local development' },
  'observability-built-in-0-per-app': { slug: 'observability', label: 'Observability' },
  'feature-flags-and-experiments': { slug: 'flags' },
  'risks-and-open-items': { slug: 'open-items' },
  'decision-log': { slug: 'decisions' },
};

interface Part {
  readonly path: string;
  readonly data: { title: string } & Record<string, unknown>;
  /** First and last (exclusive) line of the part's body in the source. */
  readonly from: number;
  readonly to: number;
  /** Levels to move headings up: a `##` section's `###` become its page's `##`. */
  readonly shift: number;
  /** Markdown to put before the body (a section that becomes a page's heading). */
  readonly prefix?: string;
}

interface Source {
  readonly path: string;
  readonly markdown: string;
  readonly parts: readonly Part[];
}

/** Turns the Recipes section's `- **Queue.** …` bullets into `## Queue` sections, so each has an id. */
function recipesToSections(markdown: string): string {
  const out: string[] = [];
  for (const line of markdown.split('\n')) {
    const m = /^- \*\*(.+?)\.?\*\*\s*(.*)$/.exec(line);
    if (m) {
      // `###`: the page promotes the section's headings by one, like every other section's.
      out.push('', `### ${m[1]}`, '');
      if (m[2]) out.push(m[2]);
    } else out.push(line.startsWith('  ') ? line.slice(2) : line);
  }
  return out.join('\n');
}

/** The app guide with its Recipes section's bullets turned into `###` sections. */
function recipesInGuide(markdown: string): string {
  const hs = headings(markdown);
  const at = hs.find((h) => h.depth === 2 && headingText(h.text) === 'Recipes');
  if (!at) return markdown;
  const end = hs.find((h) => h.depth === 2 && h.line > at.line)?.line;
  const lines = markdown.split('\n');
  const section = lines.slice(at.line + 1, end).join('\n');
  return [
    ...lines.slice(0, at.line + 1),
    recipesToSections(section),
    ...(end === undefined ? [] : lines.slice(end)),
  ].join('\n');
}

function splitAtH2(
  markdown: string,
  place: (heading: string, slug: string, index: number) => Omit<Part, 'from' | 'to' | 'shift'>,
  intro?: Omit<Part, 'from' | 'to' | 'shift'>,
): Part[] {
  const hs = headings(markdown);
  const cuts = hs.filter((h) => h.depth === 2);
  const slug = pageSlugger();
  const lineCount = markdown.split('\n').length;
  const h1 = hs.find((h) => h.depth === 1);
  const parts: Part[] = [];
  if (intro) parts.push({ ...intro, from: h1 ? h1.line + 1 : 0, to: cuts[0]?.line ?? lineCount, shift: 0 });
  cuts.forEach((h, i) => {
    const placed = place(h.text, slug(h.text), i);
    // A section that keeps its own `##` heading on a shared page keeps its levels too.
    const shift = placed.prefix ? 0 : 1;
    parts.push({ ...placed, from: h.line + 1, to: cuts[i + 1]?.line ?? lineCount, shift });
  });
  return parts;
}

function sources(): Source[] {
  const design = readRepoFile(DESIGN);
  const appGuide = readRepoFile(APP_GUIDE);
  const agentGuide = readRepoFile(AGENT_GUIDE);
  const whole = (
    path: string,
    markdown: string,
    page: string,
    title: string,
    description: string,
  ): Source => {
    const h1 = headings(markdown).find((h) => h.depth === 1);
    return {
      path,
      markdown,
      parts: [
        {
          path: page,
          data: {
            title: title || headingText(h1?.text ?? ''),
            description,
            sidebar: { order: 100 },
            editUrl: githubEditUrl(path),
          },
          from: h1 ? h1.line + 1 : 0,
          to: markdown.split('\n').length,
          shift: 0,
        },
      ],
    };
  };

  return [
    whole(
      AGENT_GUIDE,
      agentGuide,
      'start/agents.md',
      'For agents',
      'The guide the console gives AI agents: set up plat, create and ship an app, operate it.',
    ),
    whole(
      APP_GUIDE,
      appGuide,
      'build/app-guide.md',
      'The app guide',
      'Every app gets this guide as AGENTS.md: the layout, the code, every recipe, testing, deploying and debugging.',
    ),
    {
      path: DESIGN,
      markdown: design,
      parts: splitAtH2(
        design,
        (heading, slug, i) => {
          const o = DESIGN_PAGES[slug];
          return {
            path: `design/${o?.slug ?? slug}.${slug === 'decision-log' ? 'mdx' : 'md'}`,
            data: {
              title: headingText(heading),
              sidebar: { order: i + 2, ...(o?.label ? { label: o.label } : {}) },
              editUrl: githubEditUrl(DESIGN),
            },
          };
        },
        {
          path: 'design/index.md',
          data: {
            title: 'Design',
            description:
              'The platform design in full: contracts, mechanisms, costs and the reasons behind them.',
            sidebar: { order: 1, label: 'Contents' },
            editUrl: githubEditUrl(DESIGN),
          },
        },
      ),
    },
    whole(
      SETUP,
      readRepoFile(SETUP),
      'runbooks/setup.md',
      '',
      'The one-time manual setup of the platform account, DNS, GitHub and npm.',
    ),
    whole(
      MOVE_APP,
      readRepoFile(MOVE_APP),
      'runbooks/move-app.md',
      '',
      'Moving an app to its own AWS account (rare, manual).',
    ),
  ];
}

/** Records where each heading of each source ended up, under GitHub's ids for the whole file. */
function placeAnchors(site: Site, all: readonly Source[]): void {
  for (const source of all) {
    const fileSlug = pageSlugger();
    const pageSlugs = new Map<string, (h: string) => string>();
    for (const h of headings(source.markdown)) {
      const id = fileSlug(h.text);
      const part =
        source.parts.find((p) => h.line + 1 === p.from && h.depth <= 2) ??
        source.parts.find((p) => h.line >= p.from && h.line < p.to);
      if (!part) {
        // The file's `# Title`: links to it go to its first page.
        site.anchors.set(`${source.path}#${id}`, pageUrl(source.parts[0]!.path));
        continue;
      }
      const url = pageUrl(part.path);
      if (h.line + 1 === part.from && !part.prefix) {
        site.anchors.set(`${source.path}#${id}`, url);
        continue;
      }
      let slug = pageSlugs.get(part.path);
      if (!slug) pageSlugs.set(part.path, (slug = pageSlugger()));
      site.anchors.set(`${source.path}#${id}`, `${url}#${slug(h.text)}`);
    }
    site.anchors.set(`${source.path}#`, pageUrl(source.parts[0]!.path));
  }
}

/** A link target in `from`, pointed at the site, at GitHub, or left as is. */
export function linkResolver(site: Site, from: string, included: ReadonlySet<string>) {
  return (target: string): string => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return target;
    const [path, hash = ''] = target.split('#', 2) as [string, string?];
    const file = path ? posix.normalize(posix.join(posix.dirname(from), path)).replace(/\/$/, '') : from;
    if (included.has(file)) {
      const url = site.anchors.get(`${file}#${hash}`);
      if (url) return url;
      site.gap(`${from} → ${target}`, 'the link points at a heading that does not exist');
      return target;
    }
    if (repoFileExists(file)) return `${githubUrl(file)}${hash ? `#${hash}` : ''}`;
    site.gap(`${from} → ${target}`, 'the link points at a file that does not exist');
    return target;
  };
}

function decisionLog(site: Site, body: string, resolve: (t: string) => string): string {
  const rows = body
    .split('\n')
    .filter((l) => l.startsWith('|'))
    .slice(2)
    .map((l) =>
      l
        .slice(1, l.trimEnd().endsWith('|') ? l.trimEnd().length - 1 : undefined)
        .split(/(?<!\\)\|/)
        .map((c) => c.trim().replace(/\\\|/g, '|')),
    )
    .filter((cells) => cells.length >= 2);
  site.addJson(
    'decisions',
    rows.map(([decision = '', why = '']) => ({
      decisionHtml: renderInline(decision, resolve),
      whyHtml: renderInline(why, resolve),
      text: `${plainInline(decision)} ${plainInline(why)}`,
    })),
  );
  const prose = body
    .split('\n')
    .filter((l) => !l.startsWith('|'))
    .join('\n')
    .trim();
  return [
    "import DecisionTable from '../../../components/DecisionTable.tsx';",
    prose,
    `Every decision recorded in the design, with why it was made: ${rows.length} so far. Filter by any word in either column.`,
    '<DecisionTable client:load />',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function generateGuides(site: Site): GuidesModel {
  const all = sources();
  const included = new Set(all.map((s) => s.path));
  placeAnchors(site, all);

  const design = new Map<string, DesignSection>();
  const recipes = new Map<string, Recipe>();
  const designIndex: string[] = [];

  for (const source of all) {
    const lines = source.markdown.split('\n');
    const resolve = linkResolver(site, source.path, included);
    // Several of a source's parts can share a page (the overview takes the intro and the first section).
    const bodies = new Map<string, { part: Part; chunks: string[] }>();
    for (const part of source.parts) {
      let body = lines.slice(part.from, part.to).join('\n').trim();
      if (source.path === APP_GUIDE) body = recipesInGuide(body.replaceAll(TEMPLATE_APP_NAME, '<app>'));
      body = escapePlaceholders(rewriteLinks(promoteHeadings(body, part.shift), resolve));
      if (part.prefix) body = `${part.prefix}\n\n${body}`;
      // The guide is written to an app's own repo ("this app"); say so where it starts.
      if (source.path === APP_GUIDE) {
        body = `<div class="pd-note">This is the guide <code>plat init</code> puts in every new app as <code>AGENTS.md</code> (from <code>templates/app</code>), so it speaks to the app's own repo.</div>\n\n${body}`;
      }
      const entry = bodies.get(part.path) ?? { part, chunks: [] };
      entry.chunks.push(body);
      bodies.set(part.path, entry);
    }

    for (const [path, { part, chunks }] of bodies) {
      let body = chunks.join('\n\n');
      if (source.path === DESIGN && path !== 'design/index.md') {
        const slug = posix.basename(path).replace(/\.mdx?$/, '');
        const url = pageUrl(path);
        const intro =
          slug === 'decisions'
            ? 'Every decision recorded in the design, with why it was made.'
            : firstParagraph(body);
        design.set(slug, { slug, title: part.data.title, url, intro });
        // How it works shows the goals as the design states them.
        if (slug === 'goals-and-constraints') site.fragments.set('design-goals.md', body);
        designIndex.push(`| [${part.data.title}](${url}) | ${cell(intro.split(/(?<=\.)\s/)[0] ?? '')} |`);
        if (slug === 'decisions')
          body = decisionLog(site, lines.slice(part.from, part.to).join('\n'), resolve);
      }
      if (source.path === APP_GUIDE) {
        const slug = pageSlugger();
        const hs = headings(body);
        const pageLines = body.split('\n');
        const recipesAt = hs.findIndex((h) => h.depth === 2 && headingText(h.text) === 'Recipes');
        hs.forEach((h, i) => {
          const id = slug(h.text);
          if (recipesAt < 0 || i <= recipesAt || h.depth !== 3) return;
          if (hs.slice(recipesAt + 1, i).some((o) => o.depth === 2)) return;
          const end = hs.slice(i + 1).find((o) => o.depth <= 3)?.line ?? pageLines.length;
          const label = headingText(h.text);
          recipes.set(label, {
            label,
            url: `${pageUrl(path)}#${id}`,
            markdown: lines
              .slice(h.line + 1, end)
              .join('\n')
              .trim(),
          });
        });
      }
      site.add({ path, data: part.data, body });
    }
  }

  // The design's contents page: its intro, then every section with its first sentence.
  const index = site.pages.find((p) => p.path === 'design/index.md');
  if (index) {
    site.pages.splice(site.pages.indexOf(index), 1, {
      ...index,
      body: `${index.body}\n\n| Section | |\n| --- | --- |\n${designIndex.join('\n')}`,
    });
  }
  return { design, recipes };
}
