/**
 * Values ranked by a count, a row each: its name over a bar as long as its
 * share of the largest, and the figure at the row's end. In neutral ink, as
 * volume is drawn everywhere. Where a row filters the page, it's a button that
 * stays pressed while the filter is on.
 *
 *   BarRows(h, {
 *     label: 'Channels by visitors',
 *     rows: rows.map((r) => ({
 *       key: r.value, name: r.label, note: '33% bounce', value: r.visitors, figure: fmtNum(r.visitors),
 *     })),
 *     picked: route.search.f?.channel,
 *     onPick: (channel) => Message.PickedChannel({ channel }),
 *   })
 */
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { SkeletonText } from '../ui/parts.ts';

export interface BarRow<M> {
  readonly key: string;
  readonly name: View.Input<M>;
  /** The name is an identifier (a path, an event). */
  readonly mono?: boolean | undefined;
  /** Before the name: an icon, a flag. */
  readonly lead?: View.Input<M> | undefined;
  /** After the name, muted: another rate of the same thing. */
  readonly note?: string | undefined;
  /** On the row's hover: the name whole, and what else is known of it. */
  readonly title?: string | undefined;
  /** What the bar's length is of. */
  readonly value: number;
  /** The value as the row's end says it. */
  readonly figure: string;
  /** After the figure, in a column of its own: its share of them all. */
  readonly share?: string | undefined;
  /** Over the row, muted: what the rows from here on are ("Other"). */
  readonly heading?: string | undefined;
  /** It can't be picked, where the others can. */
  readonly fixed?: boolean | undefined;
}

export const BarRows = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly rows: ReadonlyArray<BarRow<M>>;
    /** The key of the row the page is filtered to. */
    readonly picked?: string | undefined;
    readonly onPick?: ((key: string) => M) | undefined;
  },
) => {
  const { rows, picked, onPick } = options;
  const most = Math.max(0, ...rows.map((row) => row.value));
  return h.ul
    .class('bar-rows')
    .attr('aria-label', options.label)
    .children(
      rows.map((row) => {
        const inner = [
          h.span
            .class('bar-fill')
            .attr('aria-hidden', 'true')
            .style({ width: `${most === 0 ? 0 : (row.value / most) * 100}%` }),
          row.lead ?? null,
          h.span.class('bar-name', row.mono && 'mono').children(row.name),
          row.note === undefined ? null : h.span.class('bar-note').children(row.note),
          h.span.class('bar-figure').children(row.figure),
          row.share === undefined ? null : h.span.class('bar-share').children(row.share),
        ];
        return h.li.key(row.key).children(
          row.heading === undefined ? null : h.div.class('bar-heading').children(row.heading),
          onPick === undefined || row.fixed
            ? h.div
                .class('bar-row')
                .attr('title', row.title)
                .children(...inner)
            : h.button
                .class('bar-row')
                .attrs({
                  type: 'button',
                  title: row.title,
                  'aria-pressed': row.key === picked ? 'true' : 'false',
                })
                .on('click', onPick(row.key))
                .children(...inner),
        );
      }),
    );
};

/** The rows while they're read: as many as the list had last time (`queries/remembered.ts`). */
export const BarRowsLoading = <M>(h: Html.H<M>, rows: number) =>
  h.ul
    .class('bar-rows')
    .attrs({ 'aria-busy': 'true', 'aria-hidden': 'true' })
    .children(
      Array.from({ length: rows }, (_, i) =>
        h.li
          .key(String(i))
          .children(
            h.div
              .class('bar-row')
              .children(
                h.span.class('bar-fill').style({ width: `${Math.max(8, 100 - i * 18)}%` }),
                h.span
                  .class('bar-name')
                  .children(SkeletonText(h, ['United States', 'Germany', 'Direct'][i % 3]!)),
                h.span.class('bar-figure').children(SkeletonText(h, '1.2K')),
              ),
          ),
      ),
    );
