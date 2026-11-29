/**
 * The sidebar: the site's sections, each listing its pages from the content
 * collection (by `sidebar.order`, then title) or, for the HTTP API, the
 * groups of the OpenAPI document. A section's pages are whatever the
 * generators wrote into its directory, so a new page needs no edit here.
 */
import { type CollectionEntry, getCollection } from 'astro:content';
import { groups as apiGroups } from '../components/api/model.ts';

export interface NavLink {
  readonly label: string;
  readonly href: string;
}
export interface NavGroup {
  readonly label: string;
  readonly items: readonly NavItem[];
}
export type NavItem = NavLink | NavGroup;

export const isGroup = (item: NavItem): item is NavGroup => 'items' in item;

/** The URL a page is served at: `build/jobs` → `/build/jobs/`, `index` → `/`. */
export function pageHref(id: string): string {
  const bare = id.replace(/(^|\/)index$/, '');
  return bare ? `/${bare}/` : '/';
}

const byOrder = (a: CollectionEntry<'docs'>, b: CollectionEntry<'docs'>) =>
  (a.data.sidebar?.order ?? 1_000) - (b.data.sidebar?.order ?? 1_000) ||
  a.data.title.localeCompare(b.data.title);

function dir(entries: readonly CollectionEntry<'docs'>[], path: string): NavLink[] {
  return entries
    .filter((e) => pageHref(e.id).startsWith(`/${path}/`))
    .toSorted(byOrder)
    .map((e) => ({ label: e.data.sidebar?.label ?? e.data.title, href: pageHref(e.id) }));
}

export async function sidebar(): Promise<NavGroup[]> {
  const entries = await getCollection('docs');
  return [
    {
      label: 'Start',
      items: [
        { label: 'Home', href: '/' },
        { label: 'Quickstart', href: '/start/quickstart/' },
        { label: 'For agents', href: '/start/agents/' },
      ],
    },
    { label: 'Concepts', items: dir(entries, 'concepts') },
    { label: 'Build', items: dir(entries, 'build') },
    {
      label: 'Reference',
      items: [
        { label: 'plat.config.ts', href: '/reference/config/' },
        { label: 'SDK', items: dir(entries, 'reference/sdk') },
        { label: 'CLI', items: dir(entries, 'reference/cli') },
        {
          label: 'HTTP API',
          items: [
            { label: 'Overview', href: '/reference/api/' },
            ...apiGroups.map((g) => ({ label: g.title, href: g.href })),
          ],
        },
        { label: 'platform.config.ts', href: '/reference/platform-config/' },
        { label: 'Resource names', href: '/reference/names/' },
      ],
    },
    {
      label: 'Design doc',
      items: [...dir(entries, 'design'), { label: 'Runbooks', items: dir(entries, 'runbooks') }],
    },
    { label: 'Changelog', items: [{ label: 'Changelog', href: '/changelog/' }] },
  ];
}

export function contains(item: NavItem, path: string): boolean {
  return isGroup(item) ? item.items.some((i) => contains(i, path)) : item.href === path;
}

/** Pages not listed in the sidebar (an API operation, say) belong to the section of their directory. */
const SECTION_OF_DIR: Record<string, string> = {
  start: 'Start',
  concepts: 'Concepts',
  build: 'Build',
  reference: 'Reference',
  design: 'Design doc',
  runbooks: 'Design doc',
  changelog: 'Changelog',
};

/** The sidebar section a page is in, for the top bar's breadcrumb. */
export function sectionOf(groups: readonly NavGroup[], path: string): string | undefined {
  return (
    groups.find((g) => g.items.some((i) => contains(i, path)))?.label ??
    SECTION_OF_DIR[path.split('/')[1] ?? '']
  );
}
