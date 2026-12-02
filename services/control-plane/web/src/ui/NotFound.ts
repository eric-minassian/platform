/** Something asked for isn't there: what, and the way back. */
import type { Html } from 'effect/ui/html';
import { Icon } from './Icon.ts';

export const NotFound = <M>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    readonly body: string;
    readonly action: { readonly href: string; readonly label: string };
  },
) =>
  h.div
    .class('grid min-h-[50dvh] place-items-center')
    .children(
      h.div
        .class('empty')
        .children(
          Icon(h, 'search', 'l'),
          h.h1.class('empty-title t-heading-m').children(options.title),
          h.p.children(options.body),
          h.a.class('btn mt-3').attr('href', options.action.href).children(options.action.label),
        ),
    );
