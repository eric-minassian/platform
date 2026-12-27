/**
 * How much room parts of a page took when this browser last drew them, so what
 * stands in for them while they're read takes the same and nothing beside or
 * under them moves as they land. Kept apart for a phone, where the same words
 * wrap onto more lines. A thing never opened before takes the room of the last
 * one of its kind (`like`).
 *
 *   a part:    part.style(heldRoom(key, reading)).onMount(HoldsHeights({ key, reading }))
 *   a list:    list.onMount(HoldsHeights({ key, parts: 'tbody > tr' })), and heldRows(key, 4) while read
 *   a table:   HeldColumns(h, { key, reading }) first in it, and its rows heldRows(key, 4) while read
 *   a line:    line.onMount(HoldsBoxes({ key, reading: isReading(items) })).children(Slots(h, { key, items }))
 *   a control: HeldWidth(h, { key, reading, children: MenuButton(…) }), where its words change
 *   sections:  body.onMount(HoldsSections({ key, reading })), `SectionFrames` in it while read, and each
 *              that reads more of its own .style(sectionRoom(key, title, reading))
 */
import { Effect, Queue, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Component, Mount, type View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { stageMemory } from '../queries/remembered.ts';
import { PHONE } from '../shell/viewport.ts';
import { Icon } from './Icon.ts';

/** More than the parts of all the pages someone goes round in a day. */
const KEEPS = 800;

export const onPhone = () => globalThis.matchMedia?.(PHONE).matches;
const keyHere = (key: string): string => (onPhone() ? `phone:${key}` : key);

/** A memory of drawn shapes: this thing's, else the last one's of its kind. */
const shapeMemory = <S extends Schema.Codec<unknown>>(name: string, shape: S) => {
  const memory = stageMemory(name, shape, KEEPS);
  return {
    read: (key: string, like?: string): S['Type'] | null =>
      memory.read(keyHere(key)) ?? (like === undefined ? null : memory.read(keyHere(`any:${like}`))),
    write: (key: string, like: string | undefined, drawn: S['Type']) =>
      memory.writeAll(
        [key, ...(like === undefined ? [] : [`any:${like}`])].map((each) => ({
          key: keyHere(each),
          shown: () => drawn,
        })),
      ),
  };
};

const heights = shapeMemory('heights', Schema.Array(Schema.Int));
/** Width and height. */
const Box = Schema.Tuple([Schema.Finite, Schema.Finite]);
type Box = typeof Box.Type;
const boxes = shapeMemory('boxes', Schema.Array(Box));
/** A section by its heading. */
const HeldSection = Schema.Struct({ title: Schema.String, height: Schema.Int });
export type HeldSection = typeof HeldSection.Type;
/** A section as its kind usually is, for a first visit: on a phone its words wrap and its columns stack. */
export type UsualSection = HeldSection & { readonly phone: number };
const sections = shapeMemory('sections', Schema.Array(HeldSection));

/** The heights last drawn under a key, or null where this browser never drew them. */
export const heldHeights = (key: string, like?: string): ReadonlyArray<number> | null =>
  heights.read(key, like);

/**
 * The rows a list holds while it's read: those it had, each as tall as it was, else `usual` of its own
 * height.
 */
export const heldRows = (key: string, usual: number): ReadonlyArray<{ readonly height?: string }> =>
  heldHeights(key)?.map((height) => ({ height: `${height}px` })) ?? Array.from({ length: usual }, () => ({}));

const px = (length: number | undefined): string | undefined =>
  length === undefined ? undefined : `${length}px`;

/** One part's height as a style's value; undefined, so no style at all, where it isn't known. */
export const heldHeight = (key: string, like?: string): string | undefined => px(heldHeights(key, like)?.[0]);

/** Room as a style. What's in it stays at its top: a grid's rows would share what's left over. */
export type Room = {
  readonly minHeight: string | undefined;
  readonly alignContent: 'start' | undefined;
};
const roomOf = (height: string | undefined): Room => ({
  minHeight: height,
  alignContent: height === undefined ? undefined : 'start',
});

/**
 * The room a part keeps until all of it is read, whatever of it lands first: a style beside its
 * `HoldsHeights`.
 */
export const heldRoom = (key: string, reading: boolean, like?: string): Room =>
  roomOf(reading ? heldHeight(key, like) : undefined);

/** The room each of a list's parts keeps, in their order, until all that's in them is read. */
export const heldRooms = (key: string, reading: boolean): ReadonlyArray<Room> =>
  (reading ? (heldHeights(key) ?? []) : []).map((height) => roomOf(px(height)));

/** The boxes a line's things last took, in their order, or null where this browser never drew them. */
export const heldBoxes = (key: string, like?: string): ReadonlyArray<Box> | null => boxes.read(key, like);

/** The sections a page's body last had, in their order, or null where this browser never drew it. */
export const heldSections = (key: string, like?: string): ReadonlyArray<HeldSection> | null =>
  sections.read(key, like);

/** Those it had, else those its kind usually has. */
export const sectionsOr = (
  usual: ReadonlyArray<UsualSection>,
  key: string,
  like?: string,
): ReadonlyArray<HeldSection> =>
  heldSections(key, like) ??
  usual.map(({ title, height, phone }) => ({ title, height: onPhone() ? phone : height }));

/** The room one section of a body keeps until all of it is read (`HoldsSections` on the body). */
export const sectionRoom = (
  key: string,
  title: string,
  reading: boolean,
  like?: string,
  usual: ReadonlyArray<UsualSection> = [],
): Room =>
  roomOf(reading ? px(sectionsOr(usual, key, like).find((each) => each.title === title)?.height) : undefined);

/** The most parts of one element kept: a page of a list, with the heads its rows are under. */
const PARTS = 64;

const heightOf = (part: Element): number => Math.round(part.getBoundingClientRect().height);
const heightsOf = (element: Element, parts: string | undefined): ReadonlyArray<number> =>
  (parts === undefined ? [element] : [...element.querySelectorAll(parts)].slice(0, PARTS)).map(heightOf);

/** What an element's margins take back of its own box: a finger's room around something small. */
const givenBack = (from: string, to: string): number =>
  Math.min(0, Number.parseFloat(from) || 0) + Math.min(0, Number.parseFloat(to) || 0);

/** An element's things by their places in it: a slot's own number (`Slots`), else its order. */
const boxesOf = (element: Element): ReadonlyArray<Box> => {
  const drawn: Array<Box> = [];
  for (const [at, part] of [...element.children].entries()) {
    const { width, height } = part.getBoundingClientRect();
    const { marginLeft, marginRight, marginTop, marginBottom } = getComputedStyle(part);
    const wide = width + givenBack(marginLeft, marginRight);
    const tall = height + givenBack(marginTop, marginBottom);
    const slot = Number(part.getAttribute('data-slot') ?? at);
    while (drawn.length < slot) drawn.push([0, 0]);
    drawn[slot] = [Math.round(wide * 100) / 100, Math.round(tall * 100) / 100];
  }
  return drawn;
};

/** Its parts by what they're called: a row's id (`data-held`), a section's own name, a fact's label. */
const sectionsOf = (element: Element): ReadonlyArray<HeldSection> =>
  [...element.children].slice(0, PARTS).flatMap((part) => {
    const title =
      part.getAttribute('data-held') ??
      part.getAttribute('aria-label') ??
      part.querySelector(':scope > dt')?.textContent ??
      null;
    return title === null ? [] : [{ title, height: heightOf(part) }];
  });

/** As the element is first laid out, and each time its size changes after. */
const resized = (element: Element) =>
  Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const observer = new ResizeObserver(() => Queue.offerUnsafe(queue, undefined));
        observer.observe(element);
        return observer;
      }),
      (observer) => Effect.sync(() => observer.disconnect()),
    ),
  );

/** And as things come into it or go, which a list that scrolls in its own box doesn't grow with. */
const relisted = (element: Element) =>
  Stream.merge(
    resized(element),
    Stream.callback<void>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const observer = new MutationObserver(() => Queue.offerUnsafe(queue, undefined));
          observer.observe(element, { childList: true, subtree: true });
          return observer;
        }),
        (observer) => Effect.sync(() => observer.disconnect()),
      ),
    ),
  );

/** As each of an element's things is laid out, or changes its size, and as they come and go. */
const rearranged = (element: Element) =>
  Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const sizes = new ResizeObserver(() => Queue.offerUnsafe(queue, undefined));
        const watch = () => {
          sizes.disconnect();
          for (const part of element.children) sizes.observe(part);
          // Nothing in it is a shape too: what's gone leaves no place.
          if (element.children.length === 0) Queue.offerUnsafe(queue, undefined);
        };
        const parts = new MutationObserver(watch);
        parts.observe(element, { childList: true });
        watch();
        return () => {
          sizes.disconnect();
          parts.disconnect();
        };
      }),
      (stop) => Effect.sync(stop),
    ),
  );

/**
 * Keeps the element's height as it settles, or those of the parts of it that match `parts`. Not
 * while it's `reading`: what stands in for it isn't its size.
 */
export const HoldsHeights = Mount.make(
  'HoldsHeights',
  {
    args: {
      key: Schema.String,
      like: Schema.optional(Schema.String),
      parts: Schema.optional(Schema.String),
      reading: Schema.optional(Schema.Boolean),
    },
  },
  (element: Element, _, changes) =>
    changes.pipe(
      Stream.switchMap(({ key, like, parts, reading }) =>
        reading === true
          ? Stream.empty
          : (parts === undefined ? resized(element) : relisted(element)).pipe(
              Stream.map(() => heightsOf(element, parts)),
              Stream.changesWith((a, b) => a.join() === b.join()),
              Stream.mapEffect((drawn) => heights.write(key, like, drawn)),
            ),
      ),
      Stream.runDrain,
      Effect.as(Component.noop),
    ),
);

/**
 * Keeps the boxes of what stands in an element (a header's facts, a table's columns), once none of it is
 * `reading`.
 */
export const HoldsBoxes = Mount.make(
  'HoldsBoxes',
  {
    args: {
      key: Schema.String,
      like: Schema.optional(Schema.String),
      reading: Schema.optional(Schema.Boolean),
    },
  },
  (element: Element, _, changes) =>
    changes.pipe(
      Stream.switchMap(({ key, like, reading }) =>
        reading === true
          ? Stream.empty
          : rearranged(element).pipe(
              Stream.map(() => boxesOf(element)),
              Stream.changesWith((a, b) => a.join() === b.join()),
              Stream.mapEffect((drawn) => boxes.write(key, like, drawn)),
            ),
      ),
      Stream.runDrain,
      Effect.as(Component.noop),
    ),
);

/** A table's cells that are a column each: its headers, or, where they're only read out, its first row's. */
const columnsOf = (table: Element): ReadonlyArray<Element> => {
  const heads = [...table.querySelectorAll(':scope > thead th')];
  return heads.some((head) => head.getBoundingClientRect().width > 2)
    ? heads
    : [...(table.querySelector(':scope > tbody > tr')?.children ?? [])];
};

/** A table's columns and rows, as they're drawn. */
const tableOf = (table: Element) => ({
  // One that's hidden at this width isn't a column of it.
  columns: columnsOf(table)
    .map((cell) => Math.round(cell.getBoundingClientRect().width * 100) / 100)
    .filter((width) => width > 0)
    .map((width): Box => [width, 0]),
  rows: heightsOf(table, ':scope > tbody > tr'),
});

const HoldsTable = Mount.make(
  'HoldsTable',
  { args: { key: Schema.String, reading: Schema.Boolean } },
  (group: HTMLElement, _, changes) =>
    changes.pipe(
      Stream.switchMap(({ key, reading }) => {
        const table = group.closest('table');
        const body = table?.querySelector(':scope > tbody') ?? null;
        return reading || table === null || body === null
          ? Stream.empty
          : Stream.mergeAll([rearranged(body), ...columnsOf(table).map(resized)], {
              concurrency: 'unbounded',
            }).pipe(
              Stream.map(() => tableOf(table)),
              Stream.changesWith(
                (a, b) => a.columns.join() === b.columns.join() && a.rows.join() === b.rows.join(),
              ),
              Stream.mapEffect(({ columns, rows }) =>
                Effect.all([
                  boxes.write(`columns:${key}`, undefined, columns),
                  heights.write(key, undefined, rows),
                ]),
              ),
            );
      }),
      Stream.runDrain,
      Effect.as(Component.noop),
    ),
);

/**
 * First in a plain table: the browser sizes a column by what's in it, so while its rows are read
 * they're as wide as they last were with them, and nothing beside them moves as they land. Its rows'
 * heights are kept too: `heldRows` of the same key stands in for them.
 */
export const HeldColumns = <M>(h: Html.H<M>, options: { readonly key: string; readonly reading: boolean }) =>
  h.colgroup
    .onMount(HoldsTable(options))
    .children(
      (options.reading ? (heldBoxes(`columns:${options.key}`) ?? []) : []).map(([width], at) =>
        h.col.key(String(at)).style({ width: `${width}px` }),
      ),
    );

/**
 * Keeps which sections a body has and how tall each is: its children with a name (`aria-label`), as
 * `Section`s have, a list of facts' (`KeyValues`) by their labels, or rows by their ids (`data-held`). Not
 * while it's `reading`, when what it has are `SectionFrames`.
 */
export const HoldsSections = Mount.make(
  'HoldsSections',
  {
    args: {
      key: Schema.String,
      like: Schema.optional(Schema.String),
      reading: Schema.optional(Schema.Boolean),
    },
  },
  (element: Element, _, changes) =>
    changes.pipe(
      Stream.switchMap(({ key, like, reading }) =>
        reading === true
          ? Stream.empty
          : rearranged(element).pipe(
              Stream.map(() => sectionsOf(element)),
              Stream.changesWith(
                (a, b) =>
                  a.length === b.length &&
                  a.every(({ title, height }, i) => title === b[i]?.title && height === b[i].height),
              ),
              Stream.mapEffect((drawn) => sections.write(key, like, drawn)),
            ),
      ),
      Stream.runDrain,
      Effect.as(Component.noop),
    ),
);

/** Whether any of these is asked for and has no answer yet: one that isn't asked for isn't waited on. */
export const awaited = (...reads: ReadonlyArray<AsyncResult.AsyncResult<unknown, unknown>>): boolean =>
  reads.some((read) => AsyncResult.isInitial(read) && read.waiting);

/** Whether one of a line's things is still read (`Slots`). */
export const isReading = (items: ReadonlyArray<unknown>): boolean => items.some((item) => item === undefined);

/**
 * One thing on a line whose words are partly read after it's drawn (a pick with its counts): from the
 * first it's as wide as it was with all of them, so what stands after it doesn't move.
 */
export const HeldWidth = <M, C extends View.Input<M, unknown>>(
  h: Html.H<M>,
  options: { readonly key: string; readonly reading: boolean; readonly children: C },
) => {
  const { key, reading } = options;
  return h.div
    .key(key)
    .class('held-width')
    .style({ minWidth: reading ? px(heldBoxes(key)?.[0]?.[0]) : undefined })
    .onMount(HoldsBoxes({ key, reading }))
    .children(options.children);
};

/**
 * Things side by side that are read apart (a header's facts, a bar's figures), each in a place of its
 * own: one that's still read (`undefined`) holds the box it had last time, so the others are where
 * they'll be from the first; `null` is none. The element they're in has `HoldsBoxes` of the same key.
 */
export const Slots = <M, I extends View.Input<M, unknown>>(
  h: Html.H<M>,
  options: {
    readonly key: string;
    readonly like?: string | undefined;
    readonly items: ReadonlyArray<I>;
    /**
     * On a first visit: how wide each usually is, in px, or the words it will most likely have, drawn
     * unseen for their size. One left out, or `null`, isn't drawn until it's read.
     */
    readonly usual?: ReadonlyArray<number | string | null> | undefined;
    /** Words on a line, or buttons. */
    readonly look?: 'words' | 'buttons' | undefined;
    /** Which of them is the main one, marked for its order on a phone. */
    readonly main?: number | undefined;
  },
) => {
  const { key, like, items, usual, look = 'words', main } = options;
  const own = isReading(items) ? heldBoxes(key) : null;
  const kind = own === null && isReading(items) ? heldBoxes(key, like) : null;
  return items.map((item, at) => {
    if (item === null || item === false) return null;
    const slot = h.span
      .key(String(at))
      .attrs({ 'data-slot': String(at), 'data-main': at === main ? '' : undefined });
    if (item !== undefined) return slot.children(item);
    const likely = usual?.[at];
    const bar = h.span.key('bar').class('skeleton').attr('data-look', look);
    if (own === null && likely === null) return null;
    if (own === null && typeof likely === 'string') {
      const words = h.span.key('likely').class('slot-likely', look === 'buttons' && 'btn');
      return slot
        .class('slot-held')
        .attr('aria-hidden', 'true')
        .children(
          look === 'buttons'
            ? words.attr('data-size', 's').children(Icon(h, 'ellipsis'), likely)
            : words.children(likely),
          bar,
        );
    }
    const last = own ?? kind;
    const [width, height] =
      last === null ? [typeof likely === 'number' ? likely : 0, 0] : (last[at] ?? [0, 0]);
    return width === 0
      ? null
      : slot
          .class('slot-held')
          .attr('aria-hidden', 'true')
          .style({
            width: px(width),
            height: height !== 0 ? px(height) : look === 'buttons' ? '28px' : undefined,
          })
          .children(bar);
  });
};
