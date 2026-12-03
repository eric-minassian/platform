/** An icon from `icons.ts`, drawn inline so it takes the colour of the text around it. */
import type { Html } from 'effect/ui/html';
import { ICONS, type IconName } from './icons.ts';

/** `s` is 12px, for small affordances (a chip's icon, a picker's chevron); `m` 16px; `l` 20px. */
export type IconSize = 's' | 'm' | 'l';

type Attrs = Readonly<Record<string, string | number | undefined>>;

/** Lucide writes every attribute as a string or a number; the DOM takes strings. */
const strings = (attrs: Attrs): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined) out[k] = String(v);
  return out;
};

const shape = <M>(h: Html.H<M>, tag: string, attrs: Attrs) => {
  const a = strings(attrs);
  switch (tag) {
    case 'path':
      return h.path.attrs(a);
    case 'circle':
      return h.circle.attrs(a);
    case 'rect':
      return h.rect.attrs(a);
    case 'ellipse':
      return h.ellipse.attrs(a);
    case 'line':
      return h.line.attrs(a);
    case 'polyline':
      return h.polyline.attrs(a);
    case 'polygon':
      return h.polygon.attrs(a);
    default:
      return null;
  }
};

const draw = <M>(h: Html.H<M>, name: IconName, size: IconSize) =>
  h.svg
    .class('icon')
    .attrs({ viewBox: '0 0 24 24', 'aria-hidden': 'true', 'data-size': size === 'm' ? undefined : size })
    .children(...ICONS[name].map(([tag, attrs]) => shape(h, tag, attrs)));

/** Decorative: whatever it sits in carries the name (a button's label, a link's text). */
export const Icon = <M>(h: Html.H<M>, name: IconName, size: IconSize = 'm') => h.lazy(draw, name, size);

export type { IconName };
