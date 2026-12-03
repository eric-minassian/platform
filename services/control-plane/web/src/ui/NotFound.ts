/** Something asked for isn't there: what, and the way back. */
import type { Html } from 'effect/ui/html';

export const NotFound = <M>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    readonly body: string;
    readonly action: { readonly href: string; readonly label: string };
  },
) =>
  h.div
    .class('not-found')
    .children(
      h.span.class('not-found-code mono').children('404'),
      h.h1.class('t-heading-l').children(options.title),
      h.p.class('t-secondary').children(options.body),
      h.a.class('btn not-found-action').attr('href', options.action.href).children(options.action.label),
    );
