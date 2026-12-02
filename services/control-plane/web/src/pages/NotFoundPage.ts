/**
 * Every "not found", one look, inside the console's frame: a path no page
 * answers, at the top level or under an app.
 */
import { Schema } from 'effect';
import { Head } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { appsHref, hereOf, pageHref } from '../links.ts';
import { AppRoute, isAppPage } from '../routes.ts';
import { NotFound } from '../ui/NotFound.ts';
import { Page } from '../ui/Page.ts';

export const NotFoundPage = Html.component({
  name: 'NotFoundPage',
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  head: () => [Head.title('Not found')],
  view: (h) => {
    const { route } = h.props;
    const here = hereOf(route);
    return Page(h, {
      children: [
        isAppPage(route)
          ? NotFound(h, {
              title: 'Page not found',
              body: 'The link may be out of date.',
              action: {
                href: pageHref(route.params.app, 'Overview', here),
                label: `Back to ${route.params.app}`,
              },
            })
          : NotFound(h, {
              title: 'Page not found',
              body: 'The link may be out of date.',
              action: { href: appsHref(here), label: 'All apps' },
            }),
      ],
    });
  },
});
