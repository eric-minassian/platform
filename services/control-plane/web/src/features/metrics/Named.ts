/**
 * Words with the identifiers among them in mono: a chart's title, "Sum of items_indexed", or a series' name.
 */
import type { Html } from 'effect/ui/html';
import { namedParts } from '#domain/board';

export const Named = <M>(h: Html.H<M>, text: string, names: ReadonlyArray<string>) =>
  namedParts(text, names).map((part, i) =>
    h.span
      .key(String(i))
      .class(part.name && 'mono')
      .children(part.text),
  );
