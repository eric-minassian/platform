/**
 * ⌘K: the console's command palette, over the docs. Empty, it lists the
 * sidebar's pages; typed into, it searches every page's text with Pagefind
 * (the index the build writes to /pagefind/), with the matching pages from
 * the sidebar first.
 */
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
} from '@ericminassian/platform-control-plane/ui/command.tsx';
import { backdrop } from '@ericminassian/platform-control-plane/ui/dialog.tsx';
import {
  createDialogController,
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogTitle,
} from '@ui-sdk/react/dialog';
import { useShortcut } from '@ui-sdk/react/shortcuts';
import { FileText, Hash } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

export interface SearchPage {
  readonly label: string;
  readonly href: string;
  readonly section: string;
}

interface Hit {
  readonly url: string;
  readonly title: string;
  /** Pagefind's excerpt: escaped text with the matches in `<mark>`. */
  readonly excerpt: string;
}

interface Pagefind {
  search(
    query: string,
  ): Promise<{ results: { data(): Promise<{ url: string; meta: { title?: string }; excerpt: string }> }[] }>;
}

/** The section a result's page is in, from its URL, to tell same-named pages apart (Jobs in Build and in the design). */
const SECTIONS: Record<string, string> = {
  start: 'Start',
  concepts: 'Concepts',
  build: 'Build',
  reference: 'Reference',
  design: 'Design doc',
  runbooks: 'Design doc',
  changelog: 'Changelog',
};
const sectionOf = (url: string) => SECTIONS[url.split('/')[1] ?? ''] ?? '';

/** The index exists only in a build; `astro dev` searches page titles alone. */
let pagefind: Promise<Pagefind | undefined> | undefined;
const loadPagefind = () =>
  (pagefind ??= import(/* @vite-ignore */ `${location.origin}/pagefind/pagefind.js`).then(
    (m: Pagefind) => m,
    () => undefined,
  ));

export default function SearchPalette({ pages }: { pages: readonly SearchPage[] }) {
  const [controller] = useState(() => createDialogController<unknown, unknown>());
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<readonly Hit[]>([]);
  const [indexed, setIndexed] = useState(true);
  const latest = useRef('');

  useShortcut('mod+k', () => controller.toggle(), { description: 'Search', allowInInput: true });
  useEffect(() => {
    const open = () => {
      void controller.open();
    };
    for (const b of document.querySelectorAll('[data-open-search]')) b.addEventListener('click', open);
    return () => {
      for (const b of document.querySelectorAll('[data-open-search]')) b.removeEventListener('click', open);
    };
  }, [controller]);

  useEffect(() => {
    const q = query.trim();
    latest.current = q;
    if (!q) {
      setHits([]);
      return undefined;
    }
    const search = async () => {
      const pf = await loadPagefind();
      setIndexed(Boolean(pf));
      if (!pf) return;
      const found = await pf.search(q);
      const data = await Promise.all(found.results.slice(0, 8).map((r) => r.data()));
      if (latest.current !== q) return;
      setHits(data.map((d) => ({ url: d.url, title: d.meta.title ?? d.url, excerpt: d.excerpt })));
    };
    const timer = setTimeout(() => void search(), 120);
    return () => clearTimeout(timer);
  }, [query]);

  const q = query.trim().toLowerCase();
  const matching = q
    ? pages.filter((p) => `${p.label} ${p.section}`.toLowerCase().includes(q)).slice(0, 6)
    : pages;
  const shown = new Set(matching.map((p) => p.href));

  return (
    <Dialog controller={controller} onOpenChange={(open) => open && setQuery('')}>
      <DialogBackdrop className={backdrop} />
      <DialogContent className="fixed inset-x-0 top-[12dvh] z-50 mx-auto mb-0 flex h-fit max-h-[min(36rem,76dvh)] w-[min(42rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl bg-popover p-0 text-foreground shadow-dialog outline-hidden popup-motion">
        <DialogTitle className="sr-only">Search the docs</DialogTitle>
        <Command
          query={query}
          onQueryChange={setQuery}
          filter={false}
          onAction={(href) => {
            controller.close();
            window.location.assign(href);
          }}
        >
          <CommandInput
            aria-label="Search the docs"
            placeholder="Search pages, commands, config fields, endpoints…"
          />
          <CommandEmpty>
            {indexed
              ? 'Nothing matches.'
              : 'Full-text search works on the built site; nothing here matches by title.'}
          </CommandEmpty>
          <CommandList>
            {matching.length > 0 && (
              <CommandGroup>
                <CommandGroupLabel>Pages</CommandGroupLabel>
                {matching.map((p) => (
                  <CommandItem key={p.href} value={p.href} label={p.label}>
                    <FileText />
                    <span className="flex-1 truncate">{p.label}</span>
                    <span className="text-xs text-subtle">{p.section}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {hits.some((h) => !shown.has(h.url)) && (
              <CommandGroup>
                <CommandGroupLabel>In the text</CommandGroupLabel>
                {hits
                  .filter((h) => !shown.has(h.url))
                  .map((h) => (
                    <CommandItem key={h.url} value={h.url} label={h.title} className="items-start">
                      <Hash className="mt-0.5" />
                      <span className="grid min-w-0 flex-1 gap-0.5">
                        <span className="flex min-w-0 items-baseline gap-2">
                          <span className="truncate">{h.title}</span>
                          <span className="shrink-0 text-xs text-subtle">{sectionOf(h.url)}</span>
                        </span>
                        <span
                          className="line-clamp-2 text-xs text-muted-foreground [&_mark]:bg-transparent [&_mark]:font-medium [&_mark]:text-foreground"
                          // Pagefind's excerpt is the page's own text, escaped, with `<mark>` around matches.
                          dangerouslySetInnerHTML={{ __html: h.excerpt }}
                        />
                      </span>
                    </CommandItem>
                  ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
