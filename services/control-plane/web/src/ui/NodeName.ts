/** A part of a stage named in a row: its kind's icon, its name, and what it is ("refresh queue"). */
import type { Html } from 'effect/ui/html';
import { nodeWords } from '#domain/nodes';
import { Icon } from './Icon.ts';

export const NodeName = <M>(h: Html.H<M>, id: string) => {
  const node = nodeWords(id);
  return h.span
    .class('node-name')
    .children(
      Icon(h, node.icon, 's'),
      h.span.class(node.plain ? 'node-name-text' : 'node-name-text mono').children(node.name),
      node.what === undefined ? null : h.span.class('t-secondary').children(node.what),
    );
};
