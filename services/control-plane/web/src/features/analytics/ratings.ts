/**
 * How Core Web Vitals read: a p75 in its unit after a dot of Google's rating, the split of page loads
 * into good, needs improvement and poor as one thin bar, and the pages of Speed worst first, as its
 * list and the switcher beside a page's name both have them.
 */
import { type Vital, VITALS, type VitalPage, type VitalSplit } from '@ericminassian/platform-core';
import type { Html } from 'effect/ui/html';
import { fmtVital, RATING_LABEL, RATING_TONE, ratingOf, VITAL_LABELS, vitalFilters } from '#domain/analytics';
import { fmtPct } from '#domain/format';
import { SPEED_SPAN } from '#domain/time';
import { stageOf } from '../../links.ts';
import { filtersArg } from '../../queries/analytics.ts';
import { windowArgs } from '../../queries/window.ts';
import type { AppRoute } from '../../routes.ts';
import { SkeletonText } from '../../ui/parts.ts';

type TrafficRoute = Extract<AppRoute, { readonly _tag: 'Traffic' }>;

/** What Speed's bar, its list and the switcher ask of the vitals: one answer between them. */
export const speedArgs = (route: TrafficRoute, refreshMs: number) => ({
  app: route.params.app,
  stage: stageOf(route),
  window: windowArgs({ range: SPEED_SPAN }, refreshMs),
  res: '6h' as const,
  ...filtersArg(vitalFilters(route.search.f ?? [])),
});

/** The pages worst first: by the share of their loads the vital was poor on, then by its p75. */
export const speedOrder = (pages: ReadonlyArray<VitalPage>, vital: Vital): ReadonlyArray<VitalPage> => {
  const poor = (page: VitalPage) => page.split?.[vital]?.poor ?? -1;
  return pages.toSorted(
    (a, b) => poor(b) - poor(a) || (b[vital] ?? -1) - (a[vital] ?? -1) || b.views - a.views,
  );
};

/** `LCP 3.39s · 21% poor`. */
export const speedSub = (page: VitalPage, vital: Vital): string => {
  const split = page.split?.[vital];
  return [
    `${VITAL_LABELS[vital]} ${fmtVital(vital, page[vital])}`,
    ...(split === undefined ? [] : [`${fmtPct(split.poor, 0)} poor`]),
  ].join(' · ');
};

export const speedTone = (page: VitalPage, vital: Vital) => {
  const rating = ratingOf(vital, page[vital]);
  const tone = rating === undefined ? undefined : RATING_TONE[rating];
  return tone === 'ok' || tone === 'warn' || tone === 'bad' ? { tone } : {};
};

/** A vital's value after a dot of its rating, which its title and a screen reader name. */
export const VitalValue = <M>(h: Html.H<M>, vital: Vital, value: number | null | undefined) => {
  const rating = ratingOf(vital, value);
  if (rating === undefined) return h.span.class('t-secondary').children('—');
  return h.span
    .class('vital-value')
    .attr('title', RATING_LABEL[rating])
    .children(
      h.span.class('dot').attrs({ 'data-tone': RATING_TONE[rating], 'aria-hidden': 'true' }),
      fmtVital(vital, value),
      h.span.class('sr-only').children(`, ${RATING_LABEL[rating].toLowerCase()}`),
    );
};

/** One while it's read: a dot and a figure's room. */
export const VitalHeld = <M>(h: Html.H<M>) =>
  h.span
    .class('vital-value')
    .attr('aria-hidden', 'true')
    .children(h.span.class('dot invisible'), SkeletonText(h, '2.17s'));

/** `41% good, 38% need improvement, 21% poor`. */
const splitWords = (split: VitalSplit): string =>
  `${fmtPct(split.good, 0)} good, ${fmtPct(split.needsImprovement, 0)} need improvement, ${fmtPct(split.poor, 0)} poor`;

/** Good, needs-improvement and poor shares of the loads, side by side in the ratings' colours. */
export const SplitBar = <M>(h: Html.H<M>, split: VitalSplit) =>
  h.span
    .class('split-bar')
    .attrs({ role: 'img', 'aria-label': splitWords(split), title: splitWords(split) })
    .children(
      (
        [
          ['ok', split.good],
          ['warn', split.needsImprovement],
          ['bad', split.poor],
        ] as const
      )
        .filter(([, share]) => share > 0)
        .map(([tone, share]) =>
          h.span
            .key(tone)
            .attr('data-tone', tone)
            .style({ width: `${share * 100}%` }),
        ),
    );

export const isVital = (key: string): key is Vital => (VITALS as ReadonlyArray<string>).includes(key);

/** What the vitals are and where their ratings change, for a mark beside them. */
export const VITALS_HELP =
  'The 75th percentile of real visits. LCP is good up to 2.5s and poor above 4s, INP up to 200ms and above 500ms, CLS up to 0.1 and above 0.25.';
