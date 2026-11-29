/**
 * What the generators produce: pages under `src/content/docs`, JSON under
 * `src/generated`, and gaps. A gap is something the docs can't say because the
 * code doesn't (an endpoint without a summary, an option without a
 * description). The build fails on any, so the docs stay complete as the code
 * grows.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { frontmatter } from './markdown.ts';
import { contentRoot, docsRoot, generatedRoot } from './repo.ts';

/**
 * Paths under `src/content/docs` the generators own: deleted and rewritten on
 * every run, and git-ignored. Everything else there is written by hand.
 */
export const GENERATED_CONTENT = [
  'build',
  'blocks',
  'reference',
  'design',
  'runbooks',
  'changelog.md',
  'start/quickstart.md',
] as const;

export interface Page {
  /** Relative to `src/content/docs`, e.g. `build/recipes.md`. */
  readonly path: string;
  /** Starlight frontmatter: `title` at least. */
  readonly data: { readonly title: string } & Record<string, unknown>;
  readonly body: string;
}

/** The URL a content path is served at: `build/recipes.md` → `/build/recipes/`. */
export function pageUrl(path: string): string {
  const bare = path.replace(/\.mdx?$/, '').replace(/(^|\/)index$/, '');
  return bare ? `/${bare}/` : '/';
}

export interface Gap {
  /** What the gap is in: a repo path, or a name like `plat logs --since`. */
  readonly where: string;
  readonly problem: string;
}

export class Site {
  readonly pages: Page[] = [];
  readonly json = new Map<string, unknown>();
  readonly gaps: Gap[] = [];
  /** Markdown fragments pages import (`src/generated/<name>`), e.g. a section of DESIGN.md. */
  readonly fragments = new Map<string, string>();
  /** Files beside the built site (`public/`), by their path there. */
  readonly publicFiles = new Map<string, string>();
  /**
   * Where each heading of an included Markdown file ended up, keyed
   * `<repo path>#<heading id>`; `<repo path>#` is the file's first page.
   */
  readonly anchors = new Map<string, string>();

  add(page: Page): string {
    if (this.pages.some((p) => p.path === page.path)) throw new Error(`two pages at ${page.path}`);
    this.pages.push(page);
    return pageUrl(page.path);
  }

  addJson(name: string, value: unknown): void {
    this.json.set(name, value);
  }

  gap(where: string, problem: string): void {
    this.gaps.push({ where, problem });
  }

  /** Writes everything, after removing what an earlier run wrote. */
  write(): void {
    for (const p of GENERATED_CONTENT) rmSync(join(contentRoot, p), { recursive: true, force: true });
    rmSync(generatedRoot, { recursive: true, force: true });
    for (const page of this.pages) {
      const file = join(contentRoot, page.path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${frontmatter(page.data)}\n${page.body.trim()}\n`);
    }
    mkdirSync(generatedRoot, { recursive: true });
    for (const [name, value] of this.json) {
      writeFileSync(join(generatedRoot, `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
    }
    for (const [name, content] of this.fragments)
      writeFileSync(join(generatedRoot, name), `${content.trim()}\n`);
    for (const [path, content] of this.publicFiles) {
      const file = join(docsRoot, 'public', path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
  }
}
