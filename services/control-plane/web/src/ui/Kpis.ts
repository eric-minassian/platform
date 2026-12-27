/**
 * A strip of figures over a chart or a table: each its label, its value and
 * its change from the period before (`Delta`). Where a figure picks what the
 * chart under it draws, it's a tab, underlined while it's the one drawn:
 * one stop for Tab, and the arrows, Home and End go between them.
 *
 *   Kpis(h, {
 *     label: 'Requests, last 24 hours',
 *     figures: [{ key: 'requests', label: 'Requests', value: '12,481', note: Delta(h, …) }],
 *     picked: route.search.chart ?? 'requests',
 *     onPick: (key) => Message.PickedFigure({ key }),
 *   })
 */
import { Effect } from 'effect';
import { Component, Mount, type View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { heldRoom, HoldsHeights } from './held.ts';
import { Skeleton } from './parts.ts';

export interface Figure<M> {
  readonly key: string;
  readonly label: string;
  /** Undefined while it's read. */
  readonly value: View.Input<M> | undefined;
  readonly note?: View.Input<M> | undefined;
  readonly title?: string | undefined;
}

/** The arrows, Home and End go to another figure and pick it, as a press on it would. */
const ArrowsPick = Mount.make('ArrowsPick', {}, (list: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const press = (event: KeyboardEvent) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const tabs = [...list.querySelectorAll<HTMLElement>('[role="tab"]')];
        const at = tabs.findIndex((tab) => tab === event.target);
        if (at === -1) return;
        const to = {
          ArrowRight: at + 1,
          ArrowLeft: at - 1,
          Home: 0,
          End: tabs.length - 1,
        }[event.key];
        if (to === undefined) return;
        event.preventDefault();
        const tab = tabs.at(to % tabs.length);
        tab?.focus();
        tab?.click();
      };
      list.addEventListener('keydown', press);
      return press;
    }),
    (press) => Effect.sync(() => list.removeEventListener('keydown', press)),
  ).pipe(Effect.as(Component.noop)),
);

export const Kpis = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly figures: ReadonlyArray<Figure<M>>;
    readonly picked?: string | undefined;
    readonly onPick?: ((key: string) => M) | undefined;
    /** The figures are the last answer's, while the next is read. */
    readonly waiting?: boolean | undefined;
  },
) => {
  const { figures, picked, onPick } = options;
  // One of them takes Tab even when none is drawn.
  const stop = figures.find((figure) => figure.key === picked)?.key ?? figures[0]?.key;
  const strip = h.div
    .class('kpis')
    .style({ '--n': String(figures.length) })
    .attrs({ role: onPick === undefined ? 'group' : 'tablist', 'aria-label': options.label })
    .attr('data-dimmed', options.waiting === true ? '' : undefined);
  return (onPick === undefined ? strip : strip.onMount(ArrowsPick({}))).children(
    figures.map((figure) => {
      const inner = [
        h.span.class('kpi-label').children(figure.label),
        figure.value === undefined
          ? h.span.class('kpi-value').children(Skeleton(h, 'h-3.5 w-16'))
          : h.span.class('kpi-value').attr('title', figure.title).children(figure.value),
        h.span
          .class('kpi-note')
          .children(figure.value === undefined ? Skeleton(h, 'my-1 h-2 w-20') : (figure.note ?? ' ')),
      ];
      // A note can take a second line on a phone, which its place while it's read has room for.
      const key = `kpis:${globalThis.location?.pathname ?? ''}:${options.label}:${figure.key}`;
      const reading = figure.value === undefined;
      return onPick === undefined
        ? h.div
            .key(figure.key)
            .class('kpi')
            .style(heldRoom(key, reading))
            .onMount(HoldsHeights({ key, reading }))
            .children(inner)
        : h.button
            .key(figure.key)
            .class('kpi')
            .style(heldRoom(key, reading))
            .onMount(HoldsHeights({ key, reading }))
            .attrs({
              type: 'button',
              role: 'tab',
              'aria-selected': figure.key === picked ? 'true' : 'false',
              tabindex: figure.key === stop ? '0' : '-1',
            })
            .on('click', onPick(figure.key))
            .children(inner);
    }),
  );
};
