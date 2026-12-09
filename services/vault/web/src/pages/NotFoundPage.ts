/** A path the vault doesn't have. */
import { Schema } from 'effect';
import { Head } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { CardHead, Page } from '../ui/parts.ts';

export const NotFoundPage = Html.component({
  name: 'NotFoundPage',
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  head: () => [Head.title('Not found')],
  view: (h) =>
    Page(h, [
      h.section
        .class('panel card')
        .children(
          CardHead(h, { icon: 'warn', title: 'Not found', lead: 'The vault has no page here.' }),
          h.a.class('btn').attrs({ href: '/', 'data-size': 'l' }).children('Go to your vault'),
        ),
    ]),
});
