/** An icon from `icons.ts`, drawn inline so it takes the colour of the text around it. */
import { absurd } from 'effect';
import type { Html } from 'effect/ui/html';
import { ICONS, type IconName, type Shape } from './icons.ts';

/** `s` is 12px, for small affordances (a chip's icon, a picker's chevron); `l` is 20px. */
export type IconSize = 's' | 'm' | 'l';

const shape = <M>(h: Html.H<M>, s: Shape) => {
  switch (s[0]) {
    case 'path':
      return h.path.attrs(s[1]);
    case 'circle':
      return h.circle.attrs(s[1]);
    case 'rect':
      return h.rect.attrs(s[1]);
    case 'ellipse':
      return h.ellipse.attrs(s[1]);
    default:
      return absurd<never>(s[0]);
  }
};

const draw = <M>(h: Html.H<M>, name: IconName, size: IconSize) =>
  h.svg
    .class('icon')
    .attrs({ viewBox: '0 0 16 16', 'aria-hidden': 'true', 'data-size': size === 'm' ? undefined : size })
    .children(...ICONS[name].map((s) => shape(h, s)));

/** Decorative: whatever it sits in carries the name (a button's label, a link's text). */
export const Icon = <M>(h: Html.H<M>, name: IconName, size: IconSize = 'm') => h.lazy(draw, name, size);

export type { IconName };
