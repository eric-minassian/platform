/**
 * The head of one thing's page (a job, a collection, an issue): its name as
 * the page's heading, its facts on the line under it, its actions at the end.
 * It's the only heading that repeats the breadcrumb, since a page about one
 * thing starts by saying which.
 *
 *   ItemHeader(h, {
 *     title: 'refresh', held: `${app}/${stage}/jobs/refresh`,
 *     beside: [Status(h, 'bad', 'Failing')],
 *     facts: ['Queue', runs === undefined ? undefined : `${fmtNum(runs)} runs`],
 *     actions: [Button(h, { size: 's', icon: 'play' }).children('Run now')],
 *   })
 *
 * What's beside the title, the facts and the actions are each a slot (`ui/held.ts`): one that's
 * still read (`undefined`) holds the room it had, and `null` is none. The heading is one element from
 * the first frame on, whether or not its words are known yet, since arriving on the page focuses it.
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { heldBoxes, HoldsBoxes, isReading, onPhone, Slots } from './held.ts';
import { Skeleton } from './parts.ts';

const LINE_PX = 28;
/** On a first visit, a line of facts not one of which is known. */
const USUAL_FACTS = [64, 96, 120];

export const ItemHeader = <
  M,
  B extends View.Input<M, unknown> = undefined,
  A extends View.Input<M, unknown> = undefined,
  F extends View.Input<M, unknown> = View.Input<M>,
  T extends View.Input<M, unknown> = undefined,
>(
  h: Html.H<M>,
  options: {
    /** Undefined while it's read, when it isn't in the address. */
    readonly title: string | undefined;
    /**
     * What it is ("Issue"): the heading's name while its title is read, and which others its header is like.
     */
    readonly noun?: string | undefined;
    /** Whose header it is (`app/stage/item`): what's still read takes the room it had last time. */
    readonly held?: string | undefined;
    /** Where the title can be changed in place: the field (`.item-title-field`), drawn as the heading. */
    readonly field?: T | undefined;
    /** Beside the title: how it stands, a badge. */
    readonly beside?: ReadonlyArray<B> | undefined;
    /** How wide its name usually is, in px, for a first visit: a sentence, unless it says. */
    readonly usualTitle?: number | undefined;
    /** How many lines its name usually takes on a phone, for a first visit: one, unless it says. */
    readonly usualLines?: number | undefined;
    /** What it is, in short: each a few words, set apart by a dot. Undefined while none of it is known. */
    readonly facts?: ReadonlyArray<F> | undefined;
    /** How wide each fact usually is, in px, or the words it will most likely have, for a first visit. */
    readonly usual?: ReadonlyArray<number | string> | undefined;
    readonly actions?: ReadonlyArray<A> | undefined;
    /** Which action is the page's main one: a phone has it first. */
    readonly main?: number | undefined;
    /** The words each action's button will most likely have, for a first visit. */
    readonly likely?: ReadonlyArray<string | number | null> | undefined;
  },
) => {
  const { title, noun, field, beside, facts, actions, usual = USUAL_FACTS } = options;
  const of = (part: string) => ({
    key: `head:${part}:${options.held ?? title ?? ''}`,
    ...(noun === undefined ? {} : { like: `head:${part}:${noun}` }),
  });
  const [width, height] = (title === undefined && heldBoxes(of('title').key, of('title').like)?.[0]) || [
    options.usualTitle ?? 320,
    onPhone() ? LINE_PX * (options.usualLines ?? 1) : LINE_PX,
  ];
  // As many as it had: they may take a line more than is usual.
  const line = facts ?? (heldBoxes(of('facts').key, of('facts').like) ?? usual).map(() => undefined);
  const heading = h.h1.key('title').class('item-title');
  return h.header
    .class('item-head')
    .attr('aria-busy', title === undefined || facts === undefined ? 'true' : undefined)
    .children(
      h.div.class('item-head-main').children(
        h.div
          .class('item-head-line')
          .onMount(HoldsBoxes({ ...of('title'), reading: title === undefined }))
          .children(
            title === undefined
              ? heading
                  .attr('aria-label', noun)
                  .style({ width: `${width}px`, height: `${height}px` })
                  .children(h.span.class('item-title-held').children(Skeleton(h, 'h-4 w-full')))
              : heading
                  .attr('aria-label', field === undefined ? undefined : title)
                  .children(field === undefined ? title : field),
            beside === undefined
              ? null
              : h.div
                  .class('item-head-beside')
                  .onMount(HoldsBoxes({ ...of('beside'), reading: isReading(beside) }))
                  .children(Slots(h, { ...of('beside'), items: beside })),
          ),
        h.div
          .class('item-facts')
          .onMount(HoldsBoxes({ ...of('facts'), reading: isReading(line) }))
          .children(Slots(h, { ...of('facts'), items: line, usual })),
      ),
      actions === undefined
        ? null
        : h.div
            .class('item-actions')
            .onMount(HoldsBoxes({ ...of('actions'), reading: isReading(actions) }))
            .children(
              Slots(h, {
                ...of('actions'),
                items: actions,
                usual: options.likely,
                look: 'buttons',
                main: options.main,
              }),
            ),
    );
};
