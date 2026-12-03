/**
 * What frames a chart: its legend and notes, kept to one line so charts side
 * by side start their plots level, and what stands in its place before data:
 * a skeleton of its size while it loads.
 */
import { Effect } from 'effect';
import { Mount } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { ChartFrames } from './ChartFrames.ts';

/** The legend's line and the space under it: every chart keeps it, with one series or many. */
export const LEGEND_SLOT_PX = 28;

export interface LegendItem {
  readonly id: string;
  readonly label: string;
  readonly color: string;
  /** `dot` for a series drawn as dots alone (a daily cron's runs), not the chart's usual mark. */
  readonly mark?: 'dot' | undefined;
}

/** A note's first letter capitalized, unless it starts with a name such as `p99`. */
const capitalized = (note: string): string =>
  /^p\d/.test(note) ? note : `${note.charAt(0).toUpperCase()}${note.slice(1)}`;

/** A note as a sentence: `1-hour buckets (low traffic).` */
export const sentence = (note: string): string => `${capitalized(note)}${/[.?!]$/.test(note) ? '' : '.'}`;

/**
 * Items that don't fit the line fold into "+N", which names them. Lines keep their place before
 * series drawn as dots (they're listed first). Refits once the navigation finishes folding.
 */
const FitLegend = Mount.make('FitLegend', { args: {} }, (list: HTMLElement) =>
  Effect.gen(function* () {
    const frames = yield* ChartFrames;
    const fit = () => {
      const items = [...list.querySelectorAll<HTMLElement>(':scope > [data-item]')];
      const more = list.querySelector<HTMLElement>(':scope > [data-more]');
      if (more === null) return;
      for (const item of items) item.hidden = false;
      more.hidden = true;
      if (list.scrollWidth <= list.clientWidth) return;
      more.hidden = false;
      const hidden: string[] = [];
      for (let i = items.length - 1; i >= 0 && list.scrollWidth > list.clientWidth; i--) {
        items[i]!.hidden = true;
        hidden.unshift(items[i]!.textContent ?? '');
      }
      more.textContent = `+${hidden.length}`;
      more.title = hidden.join(', ');
      more.setAttribute('aria-label', `${hidden.length} more: ${hidden.join(', ')}`);
    };
    fit();
    // Refits in the next frame: changing what's shown inside an observed element in its own
    // callback is a "ResizeObserver loop" the browser reports as an error.
    let pending = 0;
    const observer = new ResizeObserver(() => {
      if (frames.moving() || pending !== 0) return;
      pending = requestAnimationFrame(() => {
        pending = 0;
        fit();
      });
    });
    observer.observe(list);
    const off = frames.onSettled(fit);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        cancelAnimationFrame(pending);
        observer.disconnect();
        off();
      }),
    );
    // It fits for as long as the legend is drawn; its Scope closes with the element.
    return yield* Effect.never;
  }),
);

/**
 * A chart's legend on one line of its own (empty for one series: the title names it, unless it's
 * the one of several drawn), and at its end the chart's notes.
 */
export const ChartLegend = <M>(
  h: Html.H<M>,
  options: {
    readonly items: readonly LegendItem[];
    readonly line: boolean;
    /** How many series the chart has, drawn or not. */
    readonly of?: number | undefined;
    readonly notes?: readonly string[] | undefined;
    /** The series brought forward: the others' entries fade with their lines. */
    readonly highlight?: string | undefined;
  },
) => {
  const of = options.of ?? options.items.length;
  const shown = options.items.length > 1 || of > 1 ? options.items : [];
  const notes = options.notes ?? [];
  const ordered = shown.toSorted((a, b) => Number(a.mark === 'dot') - Number(b.mark === 'dot'));
  return h.div
    .class('chart-legend')
    .style({ marginBottom: `${LEGEND_SLOT_PX - 16}px` })
    .children(
      h.ul
        .class('legend chart-legend-items')
        .attrs({
          'aria-label': shown.length > 0 ? 'Legend' : undefined,
          'aria-hidden': shown.length === 0 ? 'true' : undefined,
        })
        .onMount(FitLegend({}))
        .children(
          ordered.map((item) =>
            h.li
              .key(item.id)
              .class('legend-item')
              .attrs({
                'data-item': '',
                'data-dim': options.highlight !== undefined && item.id !== options.highlight ? '' : undefined,
              })
              .children(
                h.span
                  .class('legend-swatch')
                  .attr('data-mark', item.mark === 'dot' ? 'dot' : options.line ? 'line' : undefined)
                  .style({ background: item.color }),
                h.span.class('max-w-56 truncate').children(item.label),
              ),
          ),
          h.li.class('legend-more tabular').attrs({ 'data-more': '', hidden: '' }),
        ),
      notes.length === 0
        ? null
        : h.span
            .class('chart-notes truncate')
            .attrs({ title: notes.map(sentence).join(' '), 'aria-label': notes.map(sentence).join(' ') })
            .children(capitalized(notes[0]!)),
    );
};

/**
 * A chart's place while it loads, shaped like one: its size, its gridlines, and stubs where the
 * axis labels go, shimmering.
 */
export const ChartSkeleton = <M>(h: Html.H<M>, height: number) =>
  h.div
    .class('chart-skeleton')
    .attrs({ 'aria-busy': 'true' })
    .style({ height: `${height}px` })
    .children(
      h.div
        .class('chart-skeleton-y')
        .attr('aria-hidden', 'true')
        .children([0, 1, 2].map((i) => h.div.key(String(i)).class('skeleton'))),
      h.div.class('chart-skeleton-plot').attr('aria-hidden', 'true'),
      h.div
        .class('chart-skeleton-x')
        .attr('aria-hidden', 'true')
        .children([0, 1, 2, 3, 4].map((i) => h.div.key(String(i)).class('skeleton'))),
    );
