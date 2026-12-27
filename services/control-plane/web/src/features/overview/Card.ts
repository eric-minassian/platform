/**
 * A card of the Overview: its name, how many it lists, and the way to the page with the rest. Each
 * reads for itself, so one that's slow or failed leaves the others as they are; `held` keeps its
 * body the height this browser last drew it at, so nothing moves as the cards land.
 */
import '../../styles/cards.css';
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { ErrorState } from '../../ui/ErrorState.ts';
import { heldBoxes, heldHeight, HoldsBoxes, HoldsHeights } from '../../ui/held.ts';
import { SkeletonText } from '../../ui/parts.ts';

export const Card = <
  M,
  C extends View.Children<M>,
  E extends View.Children<M> = [],
  B extends View.Children<M> = [],
>(
  h: Html.H<M>,
  options: {
    /** What it's called in the page's order on a phone (`styles/overview.css`). */
    readonly part: string;
    readonly title: string;
    /** How many it holds: undefined while that's read, null for none to say. */
    readonly count?: number | null | undefined;
    /** Muted words after the title: what the figures under it cover. */
    readonly note?: string | undefined;
    /** Right after its name: what it means (a `HelpTip`). */
    readonly beside?: B | undefined;
    readonly end?: E | undefined;
    readonly children: C;
  },
) => {
  const { count } = options;
  const reading = 'count' in options && count === undefined;
  const key = `card:${globalThis.location?.pathname ?? ''}:${options.title}`;
  // The room its count had, so its help is where it will be.
  const room = reading ? heldBoxes(key, options.title)?.[1]?.[0] : undefined;
  return h.section
    .class('panel ov-card')
    .attrs({ 'data-part': options.part, 'aria-label': options.title })
    .children(
      h.header
        .class('ov-card-head')
        .onMount(HoldsBoxes({ key, like: options.title, reading }))
        .children(
          h.h2.class('panel-title').attr('data-slot', '0').children(options.title),
          room === undefined || room === 0
            ? count === undefined || count === null
              ? null
              : h.span.class('ov-count').attr('data-slot', '1').children(String(count))
            : h.span.class('ov-count').style({ width: `${room}px` }),
          options.note === undefined
            ? null
            : h.span.class('ov-note').attr('data-slot', '2').children(options.note),
          options.beside === undefined
            ? null
            : h.span.class('ov-beside').attr('data-slot', '3').children(options.beside),
          options.end === undefined
            ? null
            : h.div.class('ov-card-end').attr('data-slot', '4').children(options.end),
        ),
      h.div.class('ov-card-body').children(options.children),
    );
};

/**
 * Its list once read, whose height is kept for the next load. While something its rows add to is
 * still being read (`whole` false), it's as tall as it was last time.
 */
export const CardList = <M, C extends View.Children<M>>(h: Html.H<M>, held: string, rows: C, whole = true) =>
  h.div
    .key('list')
    .class('ov-list')
    .style({ minHeight: whole ? undefined : heldHeight(held) })
    .onMount(HoldsHeights({ key: held }))
    .children(rows);

/**
 * Its list while it's read, in the room it last took: rows of two lines, and one for what it leaves
 * out. Null where nobody knows how many: the cards under it wait until someone does (`data-unsized`),
 * and are drawn where they'll stay.
 */
export const CardReading = <M>(
  h: Html.H<M>,
  held: string,
  size: { readonly rows: number; readonly more?: boolean } | null,
) =>
  h.div
    .key('reading')
    .class('ov-list ov-reading')
    .style({ height: heldHeight(held) })
    .attrs({
      'aria-busy': 'true',
      'data-unsized': size === null && heldHeight(held) === undefined ? '' : undefined,
    })
    .children(
      Array.from({ length: size?.rows ?? 3 }, (_, i) =>
        h.div
          .key(String(i))
          .class('ov-row')
          .attr('aria-hidden', 'true')
          .children(
            h.span.class('ov-row-mark').children(SkeletonText(h, '00')),
            h.span
              .class('ov-row-text')
              .children(
                h.span.class('ov-row-line').children(SkeletonText(h, 'What it is and where')),
                h.span.class('ov-row-sub').children(SkeletonText(h, 'What it came to, in a line')),
              ),
          ),
      ),
      size?.more
        ? h.div.key('more').class('ov-more').attr('aria-hidden', 'true').children(SkeletonText(h, '1 more'))
        : null,
    );

/** Its read failed: why, and Retry, in the list's place. */
export const CardFailed = <M>(h: Html.H<M>, title: string, result: Parameters<typeof failureOf>[0]) =>
  h.div
    .key('failed')
    .class('ov-failed')
    .children(ErrorState(h, { key: 'error', props: { title, inline: true, failure: failureOf(result) } }));
