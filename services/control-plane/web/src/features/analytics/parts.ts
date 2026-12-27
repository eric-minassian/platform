/**
 * What the analytics pages draw alike: how a dimension's value reads, the filters narrowing a page as
 * chips, and the visitors on the site now.
 */
import type { AnalyticsDimension, AnalyticsFilters } from '@ericminassian/platform-core';
import type { View } from 'effect/ui';
import type { Html } from 'effect/ui/html';
import { countryName, DIMENSION_LABELS } from '#domain/analytics';
import { fmtNum } from '#domain/format';
import { Unread } from '../../ui/ErrorState.ts';
import { ClearFilters, FilterChip } from '../../ui/Filters.ts';
import type { IconName } from '../../ui/Icon.ts';
import { SkeletonText } from '../../ui/parts.ts';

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

/** How a dimension's value reads in a row, a chip or a sentence. */
export function valueLabel(dim: AnalyticsDimension, value: string): string {
  if (!value) return dim === 'referrer' ? 'No referrer' : '(none)';
  if (dim === 'channel') return CHANNEL_LABELS[value] ?? capitalized(value);
  if (dim === 'country') return countryName(value);
  if (dim === 'device') return capitalized(value);
  return value;
}

/** The kinds of device a visit is from, and the icon of each. */
export const DEVICE_ICONS: Readonly<Record<string, IconName>> = {
  desktop: 'monitor',
  mobile: 'smartphone',
  tablet: 'tablet',
};

/** Whether a dimension's values are identifiers: what you'd paste into code. */
export const isPath = (dim: AnalyticsDimension): boolean => dim === 'page' || dim === 'entry';

/** `Search · Mobile`: what a figure is of, in words; `except` leaves out a list's own dimension. */
export const filterWords = (filters: AnalyticsFilters, except?: AnalyticsDimension): string =>
  filters
    .filter((f) => f.dim !== except)
    .map((f) => valueLabel(f.dim, f.value))
    .join(' · ');

/** The filters in force beside the page's tabs, each with its way off, and the way off of them all. */
export const FilterChips = <M>(
  h: Html.H<M>,
  options: {
    readonly filters: AnalyticsFilters;
    /** Why a filter does nothing in this view, or undefined where it does. */
    readonly idle?: ((dim: AnalyticsDimension) => string | undefined) | undefined;
    readonly onRemove: (dim: AnalyticsDimension) => M;
    readonly onClear: M;
  },
): View.Children<M, never> =>
  options.filters.length === 0
    ? []
    : [
        ...options.filters.map((f) =>
          FilterChip(h, {
            field: DIMENSION_LABELS[f.dim],
            value: valueLabel(f.dim, f.value),
            mono: isPath(f.dim),
            idle: options.idle?.(f.dim),
            onRemove: options.onRemove(f.dim),
          }).key(f.dim),
        ),
        ClearFilters(h, options.onClear).key('clear'),
      ];

/** Visitors on the site now: a page view in the last five minutes. Undefined while it's read. */
export const LiveCount = <M>(h: Html.H<M>, count: number | undefined | { readonly unread: string }) =>
  h.span
    .class('live-count')
    .attr('title', typeof count === 'number' ? 'Visitors with a page view in the last 5 minutes' : undefined)
    .children(
      h.span.class('dot').attrs({
        'aria-hidden': 'true',
        'data-tone': typeof count === 'number' && count > 0 ? 'ok' : undefined,
        'data-live': typeof count === 'number' && count > 0 ? '' : undefined,
      }),
      count === undefined
        ? SkeletonText(h, '12 online')
        : h.span.children(
            h.b.children(typeof count === 'number' ? fmtNum(count) : Unread(h, count.unread, 'online')),
            ' online',
          ),
    );
