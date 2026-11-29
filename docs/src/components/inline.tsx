import { Fragment } from 'react';

/** Inline code inside an interactive piece, where `.prose` doesn't reach. */
const codeClass =
  'rounded-[5px] border bg-muted px-[0.3em] py-[0.05em] font-mono text-[0.85em] [overflow-wrap:anywhere]';

/**
 * Text whose `backtick` spans are code, as the models write their prose.
 * `styled` gives the code its own look, for text outside `.prose`.
 */
export function Inline({ text, styled = false }: { text: string; styled?: boolean }) {
  return (
    <>
      {text.split(/(`[^`]+`)/g).map((part, i) =>
        part.length > 2 && part.startsWith('`') && part.endsWith('`') ? (
          <code key={i} className={styled ? codeClass : undefined}>
            {part.slice(1, -1)}
          </code>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}

/** A path that wraps after a slash, and inside a part only when the part alone is too wide. */
export function RepoPath({ path }: { path: string }) {
  const parts = path.split('/');
  return (
    <>
      {parts.map((part, i) => (
        <Fragment key={i}>
          {i > 0 && <wbr />}
          <span className="inline-block max-w-full [overflow-wrap:anywhere]">
            {i < parts.length - 1 ? `${part}/` : part}
          </span>
        </Fragment>
      ))}
    </>
  );
}
