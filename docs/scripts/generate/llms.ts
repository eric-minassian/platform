/**
 * The site as plain text for agents: `/llms.txt` lists every page, and
 * `/llms-full.txt` holds them all in Markdown, as written (the generated
 * pages and the hand-written ones alike).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { contentRoot, SITE_URL } from '../lib/repo.ts';
import { GENERATED_CONTENT, type Page, pageUrl, type Site } from '../lib/site.ts';

interface Doc {
  readonly url: string;
  readonly title: string;
  readonly description: string;
  readonly body: string;
}

/** The pages written by hand: everything in the content directory the generators don't own. */
function handWritten(): Doc[] {
  const files = readdirSync(contentRoot, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.mdx?$/.test(e.name))
    .map((e) => relative(contentRoot, join(e.parentPath, e.name)))
    .filter((p) => !GENERATED_CONTENT.some((g) => p === g || p.startsWith(`${g}/`)));
  return files.map((path) => {
    const raw = readFileSync(join(contentRoot, path), 'utf8');
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(raw);
    const field = (name: string) =>
      new RegExp(`^${name}:\\s*(.+)$`, 'm').exec(fm?.[1] ?? '')?.[1]?.replace(/^["']|["']$/g, '') ?? '';
    // MDX imports and island tags mean nothing as text.
    const body = raw
      .slice(fm?.[0].length ?? 0)
      .replace(/^import .*$/gm, '')
      .replace(/^<[A-Z][\w.]*[^>]*\/>$/gm, '')
      .trim();
    return { url: pageUrl(path), title: field('title'), description: field('description'), body };
  });
}

const fromPage = (p: Page): Doc => ({
  url: pageUrl(p.path),
  title: p.data.title,
  description: typeof p.data.description === 'string' ? p.data.description : '',
  body: p.body,
});

export function generateLlms(site: Site): void {
  const docs = [...handWritten(), ...site.pages.map(fromPage)].toSorted((a, b) => a.url.localeCompare(b.url));
  site.publicFiles.set(
    'llms.txt',
    [
      '# platform',
      '',
      "> A personal, AI-first PaaS on one AWS account. Apps are TypeScript (Effect) code plus plat.config.ts; the `plat` CLI creates, runs, deploys and observes them. Every page below is also in /llms-full.txt; the HTTP API's OpenAPI document is /openapi.json.",
      '',
      ...docs.map((d) => `- [${d.title}](${SITE_URL}${d.url})${d.description ? `: ${d.description}` : ''}`),
      '',
    ].join('\n'),
  );
  site.publicFiles.set(
    'llms-full.txt',
    docs.map((d) => `# ${d.title}\n\nSource: ${SITE_URL}${d.url}\n\n${d.body}\n`).join('\n---\n\n'),
  );
}
