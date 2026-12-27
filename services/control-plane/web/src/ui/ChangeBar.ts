/**
 * Changes waiting to be made together (flags on prod, edited documents): one
 * bar at the bottom of the page saying how many and where, with Discard and
 * Review, which opens the review they're all made from. The page keeps room
 * for it at its end, and toasts stand above it.
 *
 *   ChangeBar(h, {
 *     count: changes.length, stage, what: 'search-layout, new-ranking',
 *     onReview: Message.ClickedReview(), onDiscard: Message.ClickedDiscard(),
 *   })
 *
 * Where a page can hold several (each collection's changes, a selection's own bar), it draws the
 * `changebar-dock` and puts each bar in it `alone`.
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { counted } from '#domain/format';
import { Icon } from './Icon.ts';
import { Button, StagePill } from './parts.ts';

export const ChangeBar = <M>(
  h: Html.H<M>,
  options: {
    readonly count: number;
    readonly stage: string;
    /** What they change, where the stage alone doesn't say: a collection's name. */
    readonly to?: View.Input<M> | undefined;
    /** What changes, in short: "2 updated · 1 deleted". */
    readonly what?: View.Input<M> | undefined;
    /** Why they can't be reviewed yet: "1 value isn't a number". */
    readonly invalid?: string | undefined;
    /** The bar without its dock. */
    readonly alone?: boolean | undefined;
    readonly onReview: M;
    readonly onDiscard: M;
  },
) => {
  const bar =
    options.count === 0
      ? null
      : h.div
          .key('bar')
          .class('changebar')
          .attrs({ role: 'region', 'aria-label': 'Changes to review' })
          .children(
            h.span
              .class('changebar-text')
              .attr('role', 'status')
              .children(
                h.span.children(
                  counted(options.count, 'change'),
                  options.to === undefined
                    ? null
                    : h.span
                        .class('changebar-to')
                        .children(' to ', h.span.class('mono').children(options.to)),
                  ' on',
                ),
                StagePill(h, options.stage),
              ),
            options.what === undefined ? null : h.span.class('changebar-what').children(options.what),
            options.invalid === undefined
              ? null
              : h.span
                  .class('changebar-what')
                  .attr('data-tone', 'bad')
                  .children(Icon(h, 'circle-exclamation-point', 's'), h.span.children(options.invalid)),
            Button(h, { size: 's', variant: 'link' }).on('click', options.onDiscard).children('Discard'),
            Button(h, { size: 's', variant: 'primary', disabled: options.invalid !== undefined })
              .attr('title', options.invalid)
              .on('click', () => (options.invalid === undefined ? options.onReview : undefined))
              .children('Review'),
          );
  return options.alone ? bar : h.div.class('changebar-dock').children(bar);
};
