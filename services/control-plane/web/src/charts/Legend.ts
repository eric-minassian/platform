/**
 * What frames a chart: its legend and notes, on one line, so charts side by
 * side start their plots level, or two where that names every series; and
 * what stands in its place before data: a skeleton of its size while it loads.
 */
import './charts.css';
import { Effect } from 'effect';
import { Mount, type View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import type { ApiFailure } from '#domain/errors';
import { ErrorState } from '../ui/ErrorState.ts';
import { ChartFrames } from './ChartFrames.ts';

/** The legend's line and the space under it: every chart keeps it, with one series or many. */
export const LEGEND_SLOT_PX = 28;

export interface LegendItem {
  readonly id: string;
  readonly label: string;
  readonly color: string;
  /**
   * `dot` for a series drawn as dots alone (a daily cron's runs), not the chart's usual mark, and
   * `ring` where they're hollow (the same measure at another time, behind the one it's compared with);
   * `band` for a span of the y axis shaded under the plot (a vital's needs-improvement), its wash in `color`;
   * `reference` for a line across the plot (a threshold, a vital's bound), its dashes in `color`,
   * named here when the data leaves it no room for its name (`referenceItems`).
   */
  readonly mark?: 'dot' | 'ring' | 'band' | 'reference' | undefined;
  /** A band's border, round its swatch: its wash alone is too faint at the size of one. */
  readonly edge?: string | undefined;
}

/** A note's first letter capitalized, unless it starts with a name such as `p99`. */
const capitalized = (note: string): string =>
  /^p\d/.test(note) ? note : `${note.charAt(0).toUpperCase()}${note.slice(1)}`;

/** A note as a sentence: `1-hour buckets (low traffic).` */
export const sentence = (note: string): string => `${capitalized(note)}${/[.?!]$/.test(note) ? '' : '.'}`;

/**
 * Items that don't fit in two lines fold into "+N", which names them. Lines keep their place before
 * series drawn as dots (they're listed first), and reference lines fold last: a series folded is
 * still told by its colour, a dashed line unnamed reads as data. Refits when its items change (a
 * vital switched for another: same entries, other words), when the line's width does, and once the
 * navigation finishes folding.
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
      // Two lines is as tall as it gets (`.chart-legend-items`).
      const over = () => list.scrollHeight > list.clientHeight + 1;
      if (over()) {
        more.hidden = false;
        const reference = (item: HTMLElement) => item.querySelector('[data-mark=reference]') !== null;
        const folding = [
          ...items.filter((i) => !reference(i)).toReversed(),
          ...items.filter(reference).toReversed(),
        ];
        for (const item of folding) {
          if (!over()) break;
          item.hidden = true;
        }
      }
      const hidden = items.filter((i) => i.hidden).map((i) => i.textContent ?? '');
      more.textContent = hidden.length === 0 ? '' : `+${hidden.length}`;
      more.title = hidden.join(', ');
      more.setAttribute('aria-label', `${hidden.length} more: ${hidden.join(', ')}`);
      // What this fit wrote ("+N") isn't a change to fit again for.
      changes.takeRecords();
    };
    // Entries added, dropped or reworded: in the same width, so the ResizeObserver hears nothing.
    // Its callback runs before the frame is painted, so the old fit is never drawn over new words.
    const changes = new MutationObserver(fit);
    changes.observe(list, { childList: true, subtree: true, characterData: true });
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
        changes.disconnect();
        off();
      }),
    );
    // It fits for as long as the legend is drawn; its Scope closes with the element.
    return yield* Effect.never;
  }),
);

/**
 * A chart's legend, on a line of its own or two (no entry for one series: the title names it, unless it's
 * the one of several drawn, or a split's), and at its end the chart's notes. Reference lines follow
 * the series, whatever their count, then bands.
 */
export const ChartLegend = <M>(
  h: Html.H<M>,
  options: {
    readonly items: readonly LegendItem[];
    readonly line: boolean;
    /** How many series the chart has, drawn or not. */
    readonly of?: number | undefined;
    readonly notes?: readonly string[] | undefined;
    /** The series split a query by something (failed runs by job): named even alone, as no title can. */
    readonly split?: boolean | undefined;
  },
) => {
  const references = options.items.filter((i) => i.mark === 'reference');
  const rest = options.items.filter((i) => i.mark !== 'reference');
  const of = options.of ?? rest.length;
  const series = rest.filter((i) => i.mark !== 'band').length;
  // A reference line is named whatever else is: no title says what its dashes mean.
  const shown = [
    ...(rest.length > 1 || of > 1 || (options.split === true && series > 0) ? rest : []),
    ...references,
  ];
  const notes = options.notes ?? [];
  const RANK = { dot: 1, ring: 1, reference: 2, band: 3 } as const;
  const rank = (item: LegendItem) => (item.mark === undefined ? 0 : RANK[item.mark]);
  const ordered = shown.toSorted((a, b) => rank(a) - rank(b));
  return h.div
    .class('chart-legend')
    .style({ marginBottom: `${LEGEND_SLOT_PX - 16}px` })
    .children(
      h.ul
        .class('legend chart-legend-items')
        .attrs({
          'aria-label': shown.length > 0 ? 'Legend' : undefined,
          'aria-hidden': shown.length === 0 && notes.length === 0 ? 'true' : undefined,
        })
        .onMount(FitLegend({}))
        .children(
          ordered.map((item) =>
            h.li
              .key(item.id)
              .class('legend-item')
              .attr('data-item', '')
              .children(
                h.span
                  .class('legend-swatch')
                  .attr('data-mark', item.mark ?? (options.line ? 'line' : undefined))
                  .style(
                    item.mark === 'reference' || item.mark === 'ring'
                      ? // Its dashes, or its outline, are drawn in its colour (`charts.css`).
                        { color: item.color }
                      : {
                          background: item.color,
                          ...(item.edge === undefined ? {} : { boxShadow: `inset 0 0 0 1px ${item.edge}` }),
                        },
                  ),
                h.span.class('max-w-56 truncate').children(item.label),
              ),
          ),
          h.li.class('legend-more tabular').attrs({ 'data-more': '', hidden: '' }),
          // On the entries' own lines, at the end of the last: beside them it would push one off.
          notes.length === 0
            ? null
            : h.li
                .key('notes')
                .class('chart-notes truncate')
                .attrs({ title: notes.map(sentence).join(' '), 'aria-label': notes.map(sentence).join(' ') })
                .children(capitalized(notes[0]!)),
        ),
    );
};

/**
 * What a chart says in its place when it has nothing to draw (or couldn't read it): its size, its
 * gridlines, and the message in their middle. The message is one block, wrapped and centred, so
 * words and `code` in it run as a sentence: as the plot's grid items they'd each take a row.
 */
export const ChartEmpty = <M>(
  h: Html.H<M>,
  options: {
    readonly height: number;
    // Not generic in what the message requires: in a `children` list, that would be inferred
    // from the list (`any`), not the message, and erase the page's requirements.
    readonly message: View.Input<M>;
    readonly key?: string | undefined;
  },
) => {
  const frame = h.div
    .class('chart-empty')
    .style({ height: `${options.height}px` })
    .children(h.div.class('chart-empty-message').children(options.message));
  return options.key === undefined ? frame : frame.key(options.key);
};

/**
 * What a chart says in its place when its read failed: its size and gridlines, and the failure as
 * every read says it (`ErrorState`: what didn't load, why on hover, Retry or Reload).
 */
export const ChartFailed = <M>(
  h: Html.H<M>,
  options: { readonly height: number; readonly title: string; readonly failure: ApiFailure | undefined },
) =>
  h.div
    .class('chart-empty')
    .style({ height: `${options.height}px` })
    .children(
      ErrorState(h, {
        key: 'chart-error',
        props: {
          title: options.title,
          inline: true,
          ...(options.failure === undefined ? {} : { failure: options.failure }),
        },
      }),
    );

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
