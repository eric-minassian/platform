/**
 * What the analytics pages draw alike: a segmented choice, a dimension's
 * value as it reads, the filters narrowing a page as chips (with how its
 * answer was read), the visitors on the site now, and figures' places while
 * they load.
 */
import type { AnalyticsDimension, AnalyticsFilters } from '@ericminassian/platform-core';
import type { Html } from 'effect/ui/html';
import { countOf, countryFlag, countryName, DIMENSION_LABELS, sourceNote } from '#domain/analytics';
import { Unread } from '../../ui/ErrorState.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, IconButton, Skeleton, SkeletonText } from '../../ui/parts.ts';

/**
 * One of a few choices, as an outlined chip on the chosen one; the group is named by `label`. A
 * choice that isn't there yet (its data is loading, or the stage has none) keeps its place,
 * disabled, saying why in its `note`, so the row never grows or shrinks under the pointer.
 */
export const Segmented = <M, V extends string>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly value: V;
    readonly options: ReadonlyArray<{
      readonly value: V;
      readonly label: string;
      readonly disabled?: boolean | undefined;
      readonly note?: string | undefined;
    }>;
    readonly onPick: (value: V) => M;
  },
) =>
  h.div
    .class('seg')
    .attrs({ role: 'group', 'aria-label': options.label })
    .children(
      options.options.map((o) =>
        h.button
          .key(o.value)
          .class('seg-item')
          .attrs({
            type: 'button',
            'aria-pressed': o.value === options.value ? 'true' : 'false',
            'aria-disabled': o.disabled ? 'true' : undefined,
            title: o.note,
          })
          .on('click', () => (o.disabled ? undefined : options.onPick(o.value)))
          .children(o.label),
      ),
    );

const CHANNEL_LABELS: Record<string, string> = {
  direct: 'Direct',
  search: 'Search',
  social: 'Social',
  ai: 'AI assistants',
  email: 'Email',
  paid: 'Paid',
  referral: 'Referral',
};

const capitalized = (v: string) => (v ? v[0]!.toUpperCase() + v.slice(1) : v);

/** How a dimension's value reads in a row or a chip. */
export function valueLabel(dim: AnalyticsDimension, value: string): string {
  if (!value) return dim === 'referrer' ? 'No referrer' : '(none)';
  if (dim === 'channel') return CHANNEL_LABELS[value] ?? capitalized(value);
  if (dim === 'country') return countryName(value);
  if (dim === 'device') return capitalized(value);
  return value;
}

/** A value with what sets it apart at a glance: a country's flag, a path in code type. */
export const ValueText = <M>(h: Html.H<M>, dim: AnalyticsDimension, value: string) => {
  const flag = dim === 'country' ? countryFlag(value) : '';
  const mono = dim === 'page' || dim === 'entry' || dim === 'referrer';
  return h.span
    .class('value-text')
    .children(
      flag === '' ? null : h.span.class('value-flag').attr('aria-hidden', 'true').children(flag),
      h.span.class(mono ? 'mono truncate' : 'truncate').children(valueLabel(dim, value)),
    );
};

/**
 * The filters narrowing the page, as chips that each take themselves off, and how the answer was
 * read: from the raw lines, on a sample of sessions. Nothing when there's neither.
 */
export const FilterBar = <M>(
  h: Html.H<M>,
  options: {
    readonly filters: AnalyticsFilters;
    readonly source?: 'rollups' | 'insights' | undefined;
    readonly sampled?: number | undefined;
    readonly onRemove: (dim: AnalyticsDimension) => M;
    readonly onClear: M;
  },
) => {
  const { filters } = options;
  const note = sourceNote(options.source, options.sampled);
  if (filters.length === 0 && note === '') return null;
  return h.div.class('flex min-h-7 flex-wrap items-center gap-2').children(
    filters.length === 0
      ? null
      : h.ul
          .class('flex flex-wrap items-center gap-1.5')
          .attr('aria-label', 'Filters')
          .children(
            filters.map((f) =>
              h.li
                .key(f.dim)
                .class('filter-chip')
                .children(
                  h.span.class('t-secondary').children(DIMENSION_LABELS[f.dim]),
                  ValueText(h, f.dim, f.value),
                  IconButton(h, {
                    icon: 'close',
                    size: 's',
                    label: `Remove filter ${DIMENSION_LABELS[f.dim]} ${valueLabel(f.dim, f.value)}`,
                  }).on('click', options.onRemove(f.dim)),
                ),
            ),
            filters.length > 1
              ? h.li
                  .key('clear')
                  .children(
                    Button(h, { variant: 'link', size: 's' })
                      .on('click', options.onClear)
                      .children('Clear filters'),
                  )
              : null,
          ),
    note === ''
      ? null
      : h.span
          .class('t-small t-secondary ml-auto inline-flex items-center gap-1.5')
          .children(Icon(h, 'database', 's'), note),
  );
};

/**
 * Visitors on the site now: a page view in the last five minutes. A count whose read failed is
 * "—", as any figure is (`Unread`), with what failed in `unread`.
 */
export const LiveCount = <M>(h: Html.H<M>, count: number | { readonly unread: string }) =>
  h.span
    .class('live-count')
    .attr('title', typeof count === 'number' ? 'Visitors with a page view in the last 5 minutes' : undefined)
    .children(
      h.span.class('live-count-dot').attrs({
        'aria-hidden': 'true',
        'data-live': typeof count === 'number' && count > 0 ? '' : undefined,
      }),
      typeof count === 'number'
        ? `${countOf(count, 'visitor', 'visitors')} online`
        : [Unread(h, count.unread, 'online'), ' visitors online'],
    );

/**
 * Figures while they're read, drawn as they will be: each one's label (a shimmer where it's not known
 * yet, `null`), its value's line and its note's, so the cards are their loaded height. The note is a
 * `change` (an arrow and a share, whose line is a touch taller) or `words`; `noted` says which
 * figures have one, where some won't (all do when it's left out).
 */
export const StatsLoading = <M>(
  h: Html.H<M>,
  labels: ReadonlyArray<string | null>,
  note: 'change' | 'words' = 'change',
  noted?: ReadonlyArray<boolean>,
) =>
  h.div
    .class('stats')
    .attr('aria-busy', 'true')
    .children(
      labels.map((label, i) =>
        h.div
          .key(label ?? `figure:${i}`)
          .class('panel')
          .children(
            h.div.class('stat').children(
              h.div.class('stat-label').children(label ?? SkeletonText(h, 'variant')),
              h.div.class('stat-value').children(SkeletonText(h, '1,234')),
              noted?.[i] === false
                ? null
                : h.div.class('stat-note').children(
                    note === 'words'
                      ? SkeletonText(h, '50% of all')
                      : // Its arrow and its words, as a change is drawn, so the line sits on them alike.
                        h.span
                          .class('delta')
                          .attr('aria-hidden', 'true')
                          .children(Skeleton(h, 'size-3'), SkeletonText(h, '2.0%')),
                  ),
            ),
          ),
      ),
    );
