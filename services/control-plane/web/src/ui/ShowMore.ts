/**
 * The end of a list with more behind it: "Show more", which asks for the next
 * page and, once it lands, moves focus on to the first row it brought, so
 * reading goes on from where it was. The next page's failure is said in the
 * button's place, with Retry.
 *
 *   const list = h.id('rows');
 *   h.table.id(list)…
 *   ShowMore(h, {
 *     list, count: rows.length, more: read.value.more,
 *     noun: 'more deployments', onMore: Message.ClickedMore(),
 *   })
 *
 * `list` is the id of the list, or of something around it. Keep this drawn once everything is listed:
 * it's what hands focus on.
 */
import { Effect, Queue, Schema, Stream } from 'effect';
import { Component, Mount, type Query } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type { ApiFailure } from '#domain/errors';
import { ErrorState } from './ErrorState.ts';
import { Button } from './parts.ts';

const rowsIn = (list: string): ReadonlyArray<HTMLElement> => {
  const of = document.getElementById(list);
  if (of === null) return [];
  const items = of.querySelectorAll<HTMLElement>('tbody > tr:not([data-group])');
  return [...(items.length > 0 ? items : of.querySelectorAll<HTMLElement>('li:not([data-group], li li)'))];
};

/** Focus to a list's row: the row itself where it opens in place, else its name, or what else it has. */
const focusRow = (row: HTMLElement) => {
  const stop =
    row.tabIndex === 0
      ? row
      : (row.querySelector<HTMLElement>('[data-cell][tabindex], [data-row-main]') ??
        row.querySelector<HTMLElement>('a[href], button'));
  // Nothing in it to press: it's read out, and Tab goes on from it.
  if (stop === null) row.setAttribute('tabindex', '-1');
  (stop ?? row).focus();
};

/**
 * Focus from the pressed button to the first of the rows its press brought, wherever the list's order
 * put it; with none, to the last there is. The next page failing, to its Retry. Each time, only when
 * nothing else has taken it since. Ends with the row's `data-item`.
 */
const HandsOn = Mount.makeStream(
  'HandsOn',
  { args: { list: Schema.String, count: Schema.Int, state: Schema.String } },
  (more: HTMLElement, initial, changes) =>
    Stream.callback<string>((landed) =>
      Effect.gen(function* () {
        let now = initial;
        let asked: { readonly count: number; readonly rows: ReadonlySet<HTMLElement> } | null = null;
        // On the window, ahead of the console's own listener: what a press draws may be there before the
        // event gets as far as the button.
        const press = (event: Event) => {
          if (event.target instanceof Node && more.contains(event.target))
            asked = { count: now.count, rows: new Set(rowsIn(now.list)) };
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => window.addEventListener('click', press, true)),
          () => Effect.sync(() => window.removeEventListener('click', press, true)),
        );
        const handOn = () => {
          if (asked === null || now.state === 'Loading') return;
          const { count, rows: before } = asked;
          if (now.count <= count && now.state === 'Available') return;
          asked = null;
          const { list, state } = now;
          requestAnimationFrame(() => {
            const active = document.activeElement;
            if (active !== null && active !== document.body && !more.contains(active)) return;
            if (state === 'Failed') return more.querySelector('button')?.focus();
            const rows = rowsIn(list);
            const row = rows.find((each) => !before.has(each)) ?? rows.at(-1);
            if (row === undefined) return;
            focusRow(row);
            const item = row.dataset['item'];
            if (item !== undefined) Queue.offerUnsafe(landed, item);
          });
        };
        yield* Effect.forkScoped(
          Stream.runForEach(changes, (next) =>
            Effect.sync(() => {
              now = next;
              handOn();
            }),
          ),
        );
      }),
    ),
);

export const ShowMore = <M>(
  h: Html.H<M>,
  options: {
    /** The list's id. */
    readonly list: string;
    /** How many rows the list draws now. */
    readonly count: number;
    /** The infinite query's `more`: whether there's a page after them, and how its load is going. */
    readonly more: Query.More<ApiFailure>;
    /** What it lists, for the failure: "more deployments". */
    readonly noun: string;
    /** The button's words, where "Show more" doesn't say which way: "Show older". */
    readonly text?: string | undefined;
    readonly onMore: M;
    /** Focus went to a row it brought, by its `data-item`: for a list that keeps where focus is. */
    readonly onLanded?: ((item: string) => M) | undefined;
  },
) =>
  h.div
    .class('show-more')
    .attr('data-done', options.more._tag === 'End' ? '' : undefined)
    .onMount(
      HandsOn({ list: options.list, count: options.count, state: options.more._tag }).pipe(
        Mount.map((item) => options.onLanded?.(item) ?? Component.noop),
      ),
    )
    .children(
      options.more._tag === 'End'
        ? null
        : options.more._tag === 'Failed'
          ? ErrorState(h, {
              key: 'more-failed',
              props: {
                title: `Couldn’t load ${options.noun}`,
                failure: options.more.error,
                inline: true,
                own: true,
                flush: true,
              },
              onEmit: { Retried: () => options.onMore },
            })
          : Button(h, { size: 's', variant: 'link', disabled: options.more._tag === 'Loading' })
              .attr('aria-busy', options.more._tag === 'Loading' ? 'true' : undefined)
              .on('click', () => (options.more._tag === 'Loading' ? undefined : options.onMore))
              .children(options.more._tag === 'Loading' ? 'Loading…' : (options.text ?? 'Show more')),
    );

/**
 * "Show 4 more" under a list that has them already, and "Show fewer" to fold them away: focus goes on
 * to the first it brought, as it does from `ShowMore`.
 */
export const ShowAll = <M>(
  h: Html.H<M>,
  options: {
    /** The list's id, or of something around it. */
    readonly list: string;
    /** How many rows the list draws now. */
    readonly count: number;
    /** How many it draws only once they're all asked for. */
    readonly folded: number;
    readonly all: boolean;
    readonly onToggle: M;
  },
) =>
  Button(h, { size: 's', variant: 'link', icon: options.all ? 'chevron-up' : 'chevron-down' })
    .attr('aria-expanded', options.all ? 'true' : 'false')
    .onMount(
      HandsOn({ list: options.list, count: options.count, state: 'Available' }).pipe(
        Mount.map(() => Component.noop),
      ),
    )
    .on('click', options.onToggle)
    .children(options.all ? 'Show fewer' : `Show ${options.folded} more`);
