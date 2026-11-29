/**
 * The Markdown the repo already has (DESIGN.md, the guides) is read in place
 * and split into pages by heading. These helpers do the splitting, give
 * headings the ids Astro gives them, and point links at where their targets
 * end up: another page of the site, or the file on GitHub.
 */
import GithubSlugger from 'github-slugger';

/** A heading's text as Astro renders it: code spans, links and emphasis reduced to their text. */
export function headingText(markdown: string): string {
  return markdown
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|\*|_)(\S(?:.*?\S)?)\1/g, '$2')
    .trim();
}

/** Ids for one page's headings, in order, the way Astro assigns them (github-slugger, deduplicated). */
export function pageSlugger() {
  const slugger = new GithubSlugger();
  return (heading: string) => slugger.slug(headingText(heading));
}

export interface Heading {
  readonly depth: number;
  readonly text: string;
  /** The line it's on, 0-based, within the Markdown it was read from. */
  readonly line: number;
}

/** Lines of `markdown` outside fenced code blocks, with their 0-based numbers. */
function proseLines(markdown: string): { line: string; n: number }[] {
  const out: { line: string; n: number }[] = [];
  let fence: string | undefined;
  markdown.split('\n').forEach((line, n) => {
    const m = /^\s*(```+|~~~+)/.exec(line);
    if (m) {
      if (!fence) fence = m[1];
      else if (line.trim().startsWith(fence)) fence = undefined;
      return;
    }
    if (!fence) out.push({ line, n });
  });
  return out;
}

export function headings(markdown: string): Heading[] {
  return proseLines(markdown).flatMap(({ line, n }) => {
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    return m ? [{ depth: m[1]!.length, text: m[2]!, line: n }] : [];
  });
}

export interface Section {
  readonly title: string;
  readonly slug: string;
  /** The section's Markdown without its heading line. */
  readonly body: string;
}

/**
 * Splits at every heading of `depth` (code blocks excepted). `intro` is what
 * comes before the first one, without a leading `# Title`.
 */
export function splitSections(markdown: string, depth: number): { intro: string; sections: Section[] } {
  const lines = markdown.split('\n');
  const cuts = headings(markdown).filter((h) => h.depth === depth);
  const slug = pageSlugger();
  const introLines = lines.slice(0, cuts[0]?.line ?? lines.length);
  const intro = introLines
    .join('\n')
    .replace(/^\s*#\s+.*\n/, '')
    .trim();
  const sections = cuts.map((h, i) => ({
    title: headingText(h.text),
    slug: slug(h.text),
    body: lines
      .slice(h.line + 1, cuts[i + 1]?.line ?? lines.length)
      .join('\n')
      .trim(),
  }));
  return { intro, sections };
}

/**
 * Applies `f` to the prose of `markdown`: everything outside fenced code
 * blocks and code spans, which stay as written.
 */
export function mapProse(markdown: string, f: (prose: string) => string): string {
  const lines = markdown.split('\n');
  const prose = new Set(proseLines(markdown).map((l) => l.n));
  return lines
    .map((line, n) => {
      if (!prose.has(n)) return line;
      // Code spans become placeholders `f` passes over, so a link whose text is code stays one link.
      const spans: string[] = [];
      const masked = line.replace(/`+[^`]*`+/g, (span) => `\uE000${spans.push(span) - 1}\uE000`);
      return f(masked).replace(/\uE000(\d+)\uE000/g, (_m, i: string) => spans[Number(i)]!);
    })
    .join('\n');
}

/**
 * Every Markdown link and image target outside code, rewritten by `resolve`
 * (which returns the target unchanged to keep it). Inline links only, which
 * is all the repo's docs use.
 */
export const rewriteLinks = (markdown: string, resolve: (target: string) => string): string =>
  mapProse(markdown, (prose) =>
    prose.replace(
      /(!?\[[^\]]*\]\()([^)\s]+)((?:\s+"[^"]*")?\))/g,
      (_m, open: string, target: string, close: string) => `${open}${resolve(target)}${close}`,
    ),
  );

const HTML_TAGS = new Set([
  'a',
  'b',
  'br',
  'code',
  'details',
  'em',
  'i',
  'img',
  'kbd',
  'p',
  'pre',
  'strong',
  'sub',
  'summary',
  'sup',
]);

/**
 * Escapes `<` in prose unless it opens a real HTML tag, so a placeholder like
 * `<app>` written outside backticks shows as text instead of vanishing as an
 * unknown element.
 */
export const escapePlaceholders = (markdown: string): string =>
  mapProse(markdown, (prose) =>
    prose.replace(/<(\/?)([^\s<>]*)/g, (m, slash: string, rest: string) => {
      const tag = /^[a-z]+/i.exec(rest)?.[0]?.toLowerCase();
      return tag && HTML_TAGS.has(tag) && /^[a-z]+(\s|>|\/|$)/i.test(rest) ? m : `&lt;${slash}${rest}`;
    }),
  );

/** Moves every heading up `by` levels (`###` → `##` for 1), outside code. */
export function promoteHeadings(markdown: string, by: number): string {
  if (!by) return markdown;
  const lines = markdown.split('\n');
  for (const h of headings(markdown)) {
    lines[h.line] = lines[h.line]!.replace(/^#+/, '#'.repeat(Math.max(1, h.depth - by)));
  }
  return lines.join('\n');
}

/** YAML frontmatter from plain values: JSON is valid YAML, and quoting every string avoids YAML's surprises. */
export function frontmatter(data: Record<string, unknown>): string {
  const lines = Object.entries(data)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
  return `---\n${lines.join('\n')}\n---\n`;
}

/** A description as a sentence: capitalized, with a full stop. */
export function sentence(s: string): string {
  const t = s.trim().replace(/\n+/g, ' ');
  return t ? `${t.charAt(0).toUpperCase()}${t.slice(1)}${/[.!?)]$/.test(t) ? '' : '.'}` : '';
}

/** Text that goes into a Markdown table cell: no pipes or line breaks. */
export const cell = (s: string) =>
  s
    .replace(/\|/g, '\\|')
    .replace(/\s*\n\s*/g, ' ')
    .trim();

/** Text for inline code that may itself contain backticks. */
export function code(s: string): string {
  const longest = Math.max(0, ...[...s.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return longest ? `${fence} ${s} ${fence}` : `${fence}${s}${fence}`;
}

/** Escapes characters MDX would read as JSX or expressions in running text. */
export const mdxText = (s: string) => s.replace(/[{}<>]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The first paragraph of some Markdown, without headings, tables or code; when
 * a list comes first, its first item.
 */
export function firstParagraph(markdown: string): string {
  const para: string[] = [];
  const item: string[] = [];
  let inList = false;
  let itemDone = false;
  for (const { line } of proseLines(markdown)) {
    const t = line.trim();
    const indented = /^\s/.test(line);
    if (!t) {
      if (para.length) break;
      inList = false;
      if (item.length) itemDone = true;
      continue;
    }
    if (!indented && /^([-*+]|\d+\.)\s/.test(t)) {
      if (para.length) break;
      if (item.length) itemDone = true;
      if (!itemDone) item.push(t.replace(/^([-*+]|\d+\.)\s+/, ''));
      inList = true;
      continue;
    }
    if (inList && indented) {
      if (!itemDone && item.length) item.push(t);
      continue;
    }
    if (/^(#|\||>|<)/.test(t)) {
      if (para.length) break;
      continue;
    }
    // Whichever block comes first wins: a list item already read ends the search.
    if (item.length) break;
    inList = false;
    para.push(t);
  }
  return (para.length ? para : item).join(' ');
}
