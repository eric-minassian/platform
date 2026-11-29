import { Fragment } from 'react';

/** Text whose `backtick` spans are code, as the models write their prose. */
export function Inline({ text }: { text: string }) {
  return (
    <>
      {text
        .split(/(`[^`]+`)/g)
        .map((part, i) =>
          part.length > 2 && part.startsWith('`') && part.endsWith('`') ? (
            <code key={i}>{part.slice(1, -1)}</code>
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
          <span className="pd-path-part">{i < parts.length - 1 ? `${part}/` : part}</span>
        </Fragment>
      ))}
    </>
  );
}
