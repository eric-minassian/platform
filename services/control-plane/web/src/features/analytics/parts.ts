/**
 * What the analytics pages draw alike: a figure's change from the period
 * before, a segmented choice, a dimension's value as it reads, the filters
 * narrowing a page as chips (with how its answer was read), the visitors on
 * the site now, and figures' places while they load.
 */
import type { AnalyticsDimension, AnalyticsFilters } from '@ericminassian/platform-core';
import type { Html } from 'effect/ui/html';
import { countOf, countryFlag, countryName, DIMENSION_LABELS, sourceNote } from '#domain/analytics';
import { fmtPct, type Tone } from '#domain/format';
import { Icon } from '../../ui/Icon.ts';
import { Button, IconButton, Skeleton } from '../../ui/parts.ts';

/**
 * A figure's change from the previous period, coloured only when it's news: a direction that
 * matters, 3% and up. `points` reads a change of shares (0–1) in percentage points, since "+12%"
 * of a rate is ambiguous; whether it's news is still judged relative to the earlier share.
 */
export const Delta = <M>(
  h: Html.H<M>,
  now: number | null,
  before: number | null,
  better: 'up' | 'down' | 'none',
  points = false,
) => {
  if (now === null || before === null || (before === 0 && !points)) return h.span('no earlier data');
  const change = before === 0 ? (now === 0 ? 0 : Infinity) : (now - before) / before;
  const pts = (now - before) * 100;
  if (points ? Math.abs(pts) < 0.05 : Math.abs(change) < 0.005)
    return h.span.class('whitespace-nowrap').children('no change');
  const good = better === 'none' || Math.abs(change) < 0.03 ? undefined : change > 0 === (better === 'up');
  const size = points
    ? `${Math.abs(pts) < 10 ? Math.abs(pts).toFixed(1) : Math.abs(pts).toFixed(0)} pts`
    : fmtPct(Math.abs(change));
  const tone: Tone | undefined = good === undefined ? undefined : good ? 'ok' : 'bad';
  // One line in a narrow figure; it may wrap between the change and its phrase, not inside either.
  return h.span.children(
    h.span
      .class('delta whitespace-nowrap')
      .attr('data-tone', tone)
      .children(`${(points ? pts : change) > 0 ? '+' : '−'}${size}`),
    ' ',
    h.span.class('whitespace-nowrap').children('vs previous'),
  );
};

/** One of a few choices, as an outlined chip on the chosen one; the group is named by `label`. */
export const Segmented = <M, V extends string>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly value: V;
    readonly options: ReadonlyArray<{ readonly value: V; readonly label: string }>;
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
          .attrs({ type: 'button', 'aria-pressed': o.value === options.value ? 'true' : 'false' })
          .on('click', options.onPick(o.value))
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

/** Visitors on the site now: a page view in the last five minutes. */
export const LiveCount = <M>(h: Html.H<M>, count: number) =>
  h.span
    .class('live-count')
    .attr('title', 'Visitors with a page view in the last 5 minutes')
    .children(
      h.span
        .class('live-count-dot')
        .attrs({ 'aria-hidden': 'true', 'data-live': count > 0 ? '' : undefined }),
      `${countOf(count, 'visitor', 'visitors')} online`,
    );

/** Figures' places while they load: as many as there will be, their size. */
export const StatsLoading = <M>(h: Html.H<M>, count: number) =>
  h.div
    .class('stats')
    .attr('aria-busy', 'true')
    .children(
      Array.from({ length: count }, (_, i) =>
        h.div
          .key(String(i))
          .class('panel stat')
          .children(Skeleton(h, 'h-4 w-20'), Skeleton(h, 'h-7 w-24'), Skeleton(h, 'h-3 w-28')),
      ),
    );
