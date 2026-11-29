/**
 * Inline Markdown (code spans, links, bold, italics) to HTML, for text the
 * site shows outside Markdown pages: decision log rows and changelog entries,
 * both written in the repo's own Markdown.
 */

export const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** `href` for a link target, or undefined for one that isn't safe to emit. */
function safeHref(target: string): string | undefined {
  return /^(https?:\/\/|\/|#)/.test(target) ? target : undefined;
}

/**
 * Renders inline Markdown. `resolve` maps a link's target to where it should
 * point (see `rewriteLinks`); targets it can't place become plain text.
 */
export function renderInline(markdown: string, resolve: (target: string) => string = (t) => t): string {
  const out: string[] = [];
  // Code spans first: nothing inside them is Markdown.
  for (const part of markdown.split(/(`+)([\s\S]*?)\1/).reduce<string[][]>((acc, cur, i) => {
    if (i % 3 === 0) acc.push([cur]);
    else acc[acc.length - 1]!.push(cur);
    return acc;
  }, [])) {
    const [text = '', , codeText] = part;
    out.push(renderText(text, resolve));
    if (codeText !== undefined) out.push(`<code>${escapeHtml(codeText.trim())}</code>`);
  }
  return out.join('');
}

function renderText(text: string, resolve: (target: string) => string): string {
  let html = escapeHtml(text);
  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, target: string) => {
    const href = safeHref(resolve(target.replace(/&amp;/g, '&')));
    return href ? `<a href="${escapeHtml(href)}">${label}</a>` : label;
  });
  html = html.replace(/\*\*(\S(?:[\s\S]*?\S)?)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|[\s(])\*(\S(?:[^*]*?\S)?)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
  html = html.replace(/(^|[\s(])_(\S(?:[^_]*?\S)?)_(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
  return html;
}

/** Plain text of inline Markdown, for search and filtering. */
export const plainInline = (markdown: string) =>
  markdown
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*|__/g, '')
    .trim();
