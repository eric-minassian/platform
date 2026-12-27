/** An org's mark: its initials on ink, square as its apps' marks are, where a person's is round. */
import type { Html } from 'effect/ui/html';

/** Two letters for a hyphenated name ("design-lab" → "DL"), else its first. */
const initials = (name: string) =>
  name
    .split('-')
    .filter((word) => word !== '')
    .slice(0, 2)
    .map((word) => word.slice(0, 1).toUpperCase())
    .join('');

export const OrgMark = <M>(h: Html.H<M>, name: string, size: 's' | 'm' | 'l' = 's') => {
  const text = initials(name);
  return h.span
    .class('org-mark')
    .attrs({ 'aria-hidden': 'true', 'data-size': size, 'data-two': text.length > 1 ? '' : undefined })
    .children(text);
};
