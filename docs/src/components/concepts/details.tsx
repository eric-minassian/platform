/**
 * The small lists the concept pieces end their cards with: where the code
 * is on GitHub, which pages go deeper, what changed lately.
 */
import type { CodeLink, CommitRow } from '../architecture/model.ts';
import { RepoPath } from '../inline.tsx';

/** A row label in a card: `Code`, `Read`, `Recent commits`. */
export function Label({ children }: { children: string }) {
  return <h4 className="text-xs font-medium text-subtle">{children}</h4>;
}

export function CodeLinks({
  links,
  label = 'Where it happens',
}: {
  links: readonly CodeLink[];
  label?: string;
}) {
  if (!links.length) return null;
  return (
    <div className="grid content-start gap-1.5">
      <Label>{label}</Label>
      <ul className="grid gap-1">
        {links.map((c) => (
          <li key={`${c.path}:${c.line ?? ''}`} className="font-mono text-[12px] leading-5">
            <a
              href={c.url}
              className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              <RepoPath path={c.path} />
              {c.line ? <span className="text-subtle">:{c.line}</span> : null}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface PageLink {
  readonly kind: string;
  readonly label: string;
  readonly href: string;
}

export function PageLinks({ links }: { links: readonly PageLink[] }) {
  if (!links.length) return null;
  return (
    <div className="grid content-start gap-1.5">
      <Label>Read</Label>
      <ul className="flex flex-wrap gap-1.5">
        {links.map((l) => (
          <li key={l.href}>
            <a
              href={l.href}
              className="inline-flex h-6 items-center gap-1.5 rounded-md border border-border-strong px-2 text-[12px] transition-colors hover:bg-accent"
            >
              <span className="text-subtle">{l.kind}</span>
              <span className="font-medium">{l.label}</span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Commits({ rows }: { rows: readonly CommitRow[] }) {
  if (!rows.length) return null;
  return (
    <div className="grid content-start gap-1.5">
      <Label>Recent commits</Label>
      <ul className="grid divide-y rounded-lg border text-[12.5px]">
        {rows.map((c) => (
          <li
            key={c.hash}
            className="grid grid-cols-[5.75rem_minmax(0,1fr)] gap-x-3 px-2.5 py-1.5 @md:grid-cols-[5.75rem_4rem_minmax(0,1fr)]"
          >
            <span className="font-mono text-[11.5px] leading-5 text-subtle tabular-nums">{c.date}</span>
            <a
              href={c.url}
              className="hidden font-mono text-[11.5px] leading-5 text-subtle hover:text-foreground @md:block"
            >
              {c.hash}
            </a>
            <span className="min-w-0 leading-5 text-pretty">{c.subject}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
