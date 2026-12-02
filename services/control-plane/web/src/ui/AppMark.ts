/** An app's mark: its initial on a colour of its own, the same for its name everywhere. */
import type { Html } from 'effect/ui/html';

const COLORS = ['--chart-1', '--chart-3', '--chart-4', '--chart-2', '--chart-6', '--chart-8'];

export const AppMark = <M>(h: Html.H<M>, name: string, size: 's' | 'm' = 's') => {
  let hash = 0;
  for (const c of name) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  return h.span
    .class('app-mark')
    .attrs({ 'aria-hidden': 'true', 'data-size': size })
    .style({ background: `var(${COLORS[hash % COLORS.length] ?? '--chart-1'})` })
    .children(name.slice(0, 1));
};
