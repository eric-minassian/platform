/**
 * The changelog, from git: every commit, grouped by the release tag it
 * shipped in (and Unreleased for main past the last tag). Commits follow
 * Conventional Commits (`feat(core,cli)!: …`), so type, packages and breaking
 * changes come from the subject, and the entry from the body's first
 * paragraph.
 */
import { escapeHtml, renderInline } from '../lib/inline.ts';
import { firstParagraph } from '../lib/markdown.ts';
import { type Commit, commits, GITHUB_REPO_URL, releaseTags } from '../lib/repo.ts';
import type { Site } from '../lib/site.ts';

type Kind = 'breaking' | 'feat' | 'fix' | 'other';

export interface Change {
  readonly kind: Kind;
  readonly type: string;
  readonly scopes: readonly string[];
  readonly subject: string;
  readonly summary: string;
  readonly hash: string;
  readonly date: string;
}

const KIND_LABEL: Record<Kind, string> = {
  breaking: 'breaking',
  feat: 'feature',
  fix: 'fix',
  other: 'other',
};
const KIND_BADGE: Record<Kind, string> = { breaking: 'bad', feat: 'ok', fix: 'info', other: 'muted' };
const KIND_ORDER: readonly Kind[] = ['breaking', 'feat', 'fix', 'other'];

export function parseCommit(c: Commit): Change {
  const m = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/.exec(c.subject);
  const type = m?.[1] ?? '';
  const breaking = Boolean(m?.[3]) || /^BREAKING[ -]CHANGE:/m.test(c.body);
  const kind: Kind = breaking ? 'breaking' : type === 'feat' ? 'feat' : type === 'fix' ? 'fix' : 'other';
  const subject = (m?.[4] ?? c.subject).trim();
  return {
    kind,
    type: type || 'other',
    scopes: (m?.[2] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    // Sentence case, except a subject that starts with a command (`plat deploy …`), which keeps its case.
    subject: /^plat\b/.test(subject) ? subject : subject.charAt(0).toUpperCase() + subject.slice(1),
    // Bodies end with trailers (Co-Authored-By); the first paragraph is the change in prose.
    summary:
      kind === 'feat' || kind === 'breaking' ? firstParagraph(c.body.replace(/^[\w-]+: .*$/gm, '')) : '',
    hash: c.hash,
    date: c.date,
  };
}

function entry(c: Change): string {
  const scopes = c.scopes.length
    ? `<span class="pd-change-scopes">${c.scopes.map(escapeHtml).join(' · ')}</span>`
    : '';
  const summary = c.summary ? `<p class="pd-change-summary">${renderInline(c.summary)}</p>` : '';
  return [
    `<div class="pd-change" data-kind="${c.kind}" data-scopes="${c.scopes.map(escapeHtml).join(' ')}">`,
    `<div class="pd-change-head"><span class="pd-badge ${KIND_BADGE[c.kind]}">${KIND_LABEL[c.kind]}</span><span class="pd-change-subject">${renderInline(c.subject)}</span><a class="pd-hash" href="${GITHUB_REPO_URL}/commit/${c.hash}">${c.hash.slice(0, 7)}</a></div>`,
    `${scopes}${summary}</div>`,
  ].join('');
}

/** Filters entries by package and kind; the page works without it, everything shown. */
const FILTER_SCRIPT = `
document.addEventListener('DOMContentLoaded', () => {
  const root = document.querySelector('.pd-changelog-filter');
  if (!root) return;
  const state = { scope: 'all', kind: 'all' };
  const apply = () => {
    for (const el of document.querySelectorAll('.pd-change')) {
      const scopeOk = state.scope === 'all' || el.dataset.scopes.split(' ').includes(state.scope);
      const kindOk = state.kind === 'all' || el.dataset.kind === state.kind;
      el.hidden = !(scopeOk && kindOk);
    }
    for (const group of document.querySelectorAll('.pd-release')) {
      const any = group.querySelector('.pd-change:not([hidden])');
      group.querySelector('.pd-release-empty').hidden = Boolean(any);
    }
  };
  root.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-filter]');
    if (!b) return;
    state[b.dataset.filter] = b.dataset.value;
    for (const other of root.querySelectorAll('button[data-filter="' + b.dataset.filter + '"]'))
      other.setAttribute('aria-pressed', String(other === b));
    apply();
  });
});
`;

export function generateChangelog(site: Site): void {
  const tags = releaseTags();
  const releases: { name: string; date: string; range: string | undefined }[] = [];
  if (tags[0]) releases.push({ name: 'Unreleased', date: '', range: `${tags[0].name}..HEAD` });
  tags.forEach((t, i) =>
    releases.push({
      name: t.name,
      date: t.date,
      range: tags[i + 1] ? `${tags[i + 1]!.name}..${t.name}` : t.name,
    }),
  );
  if (!tags.length) releases.push({ name: 'Unreleased', date: '', range: undefined });

  const sections = releases.map((r) => ({ ...r, changes: commits({ range: r.range }).map(parseCommit) }));
  const scopes = [...new Set(sections.flatMap((s) => s.changes.flatMap((c) => c.scopes)))].toSorted();
  const button = (filter: string, value: string, label: string) =>
    `<button type="button" data-filter="${filter}" data-value="${value}" aria-pressed="${value === 'all'}">${label}</button>`;

  const body = [
    'Every commit on main, by the release it shipped in, read from git when the site was built. The npm packages (`@ericminassian/plat`, `@ericminassian/platform`, `-core`, `-engine`) release together at one version; the control plane and the foundation deploy with the platform on every merge, so their changes reach production before the next release.',
    `<div class="pd-changelog-filter" role="group" aria-label="Filter the changelog"><span>Scope</span>${button('scope', 'all', 'All')}${scopes.map((s) => button('scope', s, escapeHtml(s))).join('')}<span>Kind</span>${button('kind', 'all', 'All')}${KIND_ORDER.map((k) => button('kind', k, KIND_LABEL[k])).join('')}</div>`,
    ...sections
      .filter((s) => s.changes.length || s.name !== 'Unreleased')
      .map((s) => {
        const sorted = KIND_ORDER.flatMap((k) => s.changes.filter((c) => c.kind === k));
        const count = `${s.changes.length} commit${s.changes.length === 1 ? '' : 's'}`;
        const meta =
          s.name === 'Unreleased' ? `On main, not yet released · ${count}` : `Released ${s.date} · ${count}`;
        return [
          `## ${s.name}`,
          meta,
          `<div class="pd-release">${sorted.map(entry).join('')}<p class="pd-release-empty" hidden>Nothing in this release matches.</p></div>`,
        ].join('\n\n');
      }),
  ].join('\n\n');

  site.add({
    path: 'changelog.md',
    data: {
      title: 'Changelog',
      description: 'What changed in the platform, release by release, from git.',
      editUrl: false,
      tableOfContents: { minHeadingLevel: 2, maxHeadingLevel: 2 },
      head: [{ tag: 'script', content: FILTER_SCRIPT }],
    },
    body,
  });
}
