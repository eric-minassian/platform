/**
 * Something an address names that isn't there: a page, an app, or one thing
 * of an app's ("No collection src on atlas"), why that may be, and the way
 * back to where it would be listed. It stands in the page's own place, so its
 * line is the page's heading.
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { Icon } from './Icon.ts';

/** The heading for one of an app's things that isn't there, its id in code type. */
export const missing = <M>(
  h: Html.H<M>,
  noun: string,
  id: string,
  where: string,
): ReadonlyArray<View.Input<M>> => [`No ${noun} `, h.span.class('mono').children(id), ` ${where}`];

export const NotFound = <M>(
  h: Html.H<M>,
  options: {
    readonly title: string | ReadonlyArray<View.Input<M>>;
    readonly body: string;
    readonly action: { readonly href: string; readonly label: string };
  },
) =>
  h.div
    .class('not-found')
    .children(
      h.div
        .class('empty')
        .children(
          h.span.class('empty-icon').children(Icon(h, 'search-x')),
          h.h1
            .class('empty-title')
            .children(...(typeof options.title === 'string' ? [options.title] : options.title)),
          h.p.class('empty-body').children(options.body),
          h.div
            .class('empty-action')
            .children(
              h.a
                .class('btn')
                .attrs({ href: options.action.href, 'data-size': 's' })
                .children(options.action.label),
            ),
        ),
    );
