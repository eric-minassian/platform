/** An app's mark: its initial on a colour of its own, the same for its name everywhere. */
import type { Html } from 'effect/ui/html';

/** `--mark-1` … `--mark-8` (`tokens.css`), each dark enough for a white initial in both schemes. */
const MARKS = 8;

export const AppMark = <M>(h: Html.H<M>, name: string, size: 's' | 'm' | 'l' = 's') => {
  let hash = 0;
  for (const c of name) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return h.span
    .class('app-mark')
    .attrs({ 'aria-hidden': 'true', 'data-size': size })
    .style({ '--mark': `var(--mark-${(hash % MARKS) + 1})` })
    .children(name.slice(0, 1).toUpperCase());
};
