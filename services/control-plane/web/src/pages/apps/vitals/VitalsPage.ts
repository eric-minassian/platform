/**
 * Core Web Vitals as real visitors had them: each vital's p75 with Google's
 * rating and the split of page loads into good, needs-improvement and poor;
 * the chosen one over time with the deployments that moved it; every page
 * and device; and the elements behind poor LCP, INP and CLS. Clicking a page
 * or device filters the page by it. The filters, the chosen vital, the table's
 * dimension and the elements' vital live in the URL.
 */
import {
  type AnalyticsDimension,
  AnalyticsDimension as Dimension,
  type Vital,
  VITAL_SPECS,
  VITALS,
  type VitalsResponse,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import {
  bucketWord,
  countOf,
  filterSearch,
  fmtVital,
  RATING_LABEL,
  RATING_TONE,
  ratingOf,
  resMs,
  thresholdsOf,
  toggleFilter,
  VITAL_ABOUT,
  VITAL_LABELS,
  VITAL_NAMES,
  withoutFilter,
} from '#domain/analytics';
import { failureMessage, failureOf } from '#domain/errors';
import { markersOf } from '#domain/markers';
import { STEADY_REQUESTS } from '#domain/series';
import { type TimeSearch, zoomTo } from '#domain/time';
import { drawnWindow, resolutionOf } from '#domain/view';
import { ChartLegend, ChartSkeleton, LEGEND_SLOT_PX } from '../../../charts/Legend.ts';
import type { ChartMarker } from '../../../charts/overlay.ts';
import { TimeChart } from '../../../charts/TimeChart.ts';
import { FilterBar } from '../../../features/analytics/parts.ts';
import { ElementsCard, ShareBar, VitalsTable } from '../../../features/analytics/Vitals.ts';
import { pageTitle, stageOf, timeOf } from '../../../links.ts';
import { filtersArg, GetVitals } from '../../../queries/analytics.ts';
import { ListDeployments } from '../../../queries/deployments.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { Page } from '../../../ui/Page.ts';
import { PageHeader, Panel, Skeleton } from '../../../ui/parts.ts';

const VitalsRoute = AppRoute.subset(['Vitals']);
type VitalsRoute = typeof VitalsRoute.Type;
type Search = VitalsRoute['search'];

const CHART_HEIGHT = 220;

const VitalsMessage = UiSchema.TaggedEnum({
  PickedVital: { vital: Schema.Literals(VITALS) },
  PickedBy: { by: Schema.Literals(['page', 'device']) },
  PickedElements: { vital: Schema.Literals(['lcp', 'inp', 'cls']) },
  ToggledFilter: { dim: Dimension, value: Schema.String },
  RemovedFilter: { dim: Dimension },
  ClearedFilters: {},
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});
type VitalsMessage = typeof VitalsMessage.Type;

export const VitalsPage = Html.component({
  name: 'VitalsPage',
  props: Schema.Struct({ route: VitalsRoute }),
  model: Schema.Null,
  message: VitalsMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    // The page's buckets, as every chart of the range draws them (30 minutes for a day).
    vitals: {
      query: GetVitals,
      args: ({ props, reads }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
        res: resolutionOf(timeOf(props.route)),
        ...filtersArg(props.route.search.f),
      }),
    },
    deployments: {
      query: ListDeployments,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
  },
}).make({
  init: () => null,
  update: ($, message) => {
    const route = $.props.route;
    const filters = route.search.f ?? [];
    const patch = (search: Partial<Search>, history: 'push' | 'replace' = 'replace') =>
      $.run(Router.patchSearch(VitalsRoute, route, search, { history }).pipe(Command.asNoop));
    return VitalsMessage.match(message, {
      PickedVital: (msg) => patch({ vital: msg.vital === 'lcp' ? undefined : msg.vital }),
      PickedBy: (msg) => patch({ by: msg.by === 'page' ? undefined : msg.by }),
      PickedElements: (msg) => patch({ elements: msg.vital }),
      // A row's filter is a new view of the page: Back returns to the one before.
      ToggledFilter: (msg) =>
        patch({ f: filterSearch(toggleFilter(filters, { dim: msg.dim, value: msg.value })) }, 'push'),
      RemovedFilter: (msg) => patch({ f: filterSearch(withoutFilter(filters, msg.dim)) }),
      ClearedFilters: () => patch({ f: undefined }),
      ZoomedChart: (msg) => patch(zoomTo(msg.from, msg.to), 'push'),
    });
  },
  head: ({ props }) => [Head.title(pageTitle('Vitals', props.route))],
  view: (h) => {
    const { route } = h.props;
    const { search } = route;
    const app = route.params.app;
    const stage = stageOf(route);
    const time = timeOf(route);
    const window = windowArgs(time, h.reads.prefs.refreshMs);
    const res = resolutionOf(time);
    const filters = search.f ?? [];
    const vital: Vital = search.vital ?? 'lcp';
    const result = h.queries.vitals;
    const data = AsyncResult.isSuccess(result) ? result.value : undefined;
    const failure = failureOf(result);
    const waiting = AsyncResult.isSuccess(result) && result.waiting;
    const scope = { app, stage, window, f: filters };
    const toggled = ({ dim, value }: { readonly dim: AnalyticsDimension; readonly value: string }) =>
      VitalsMessage.ToggledFilter({ dim, value });

    return Page(h, {
      children: [
        PageHeader(h, {
          title: 'Vitals',
          description: 'Core Web Vitals at the 75th percentile of page loads, rated by Google’s thresholds.',
        }),
        FilterBar(h, {
          filters,
          source: data?.source,
          onRemove: (dim) => VitalsMessage.RemovedFilter({ dim }),
          onClear: VitalsMessage.ClearedFilters(),
        }),
        data !== undefined
          ? vitalCards(h, data, vital, waiting)
          : failure !== undefined
            ? h.div
                .class('panel stat')
                .attr('role', 'alert')
                .children(h.p.class('t-secondary').children(failureMessage(failure)))
            : cardsLoading(h),
        Panel(h, {
          title: `${VITAL_LABELS[vital]} over time`,
          // The buckets of the answer on screen (a kept one keeps its own until the new one arrives).
          description: `p75 per ${bucketWord(data?.res ?? res)}; ${thresholdsOf(vital)}`,
          dimmed: waiting,
          children: [
            data !== undefined
              ? chart(h, data, vital, {
                  time,
                  utc: h.reads.prefs.utc,
                  markers: AsyncResult.isSuccess(h.queries.deployments)
                    ? markersOf(h.queries.deployments.value)
                    : [],
                })
              : failure !== undefined
                ? h.div
                    .class('grid place-items-center')
                    .style({ height: `${CHART_HEIGHT + LEGEND_SLOT_PX}px` })
                    .children(
                      h.p.class('t-secondary').attr('role', 'alert').children(failureMessage(failure)),
                    )
                : ChartSkeleton(h, CHART_HEIGHT + LEGEND_SLOT_PX),
          ],
        }),
        VitalsTable(h, {
          key: 'table',
          props: {
            ...scope,
            res,
            vital,
            // In the URL, so a link shows the same rows; a device filter opens on the devices it picked from.
            by: search.by ?? (filters.some((f) => f.dim === 'device') ? 'device' : 'page'),
          },
          onEmit: {
            Toggled: toggled,
            PickedBy: ({ by }) => VitalsMessage.PickedBy({ by }),
          },
        }),
        ElementsCard(h, {
          key: 'elements',
          props: { ...scope, vital: search.elements ?? (vital === 'inp' || vital === 'cls' ? vital : 'lcp') },
          onEmit: { PickedVital: ({ vital: v }) => VitalsMessage.PickedElements({ vital: v }) },
        }),
      ],
    });
  },
});

// ---------------------------------------------------------------------------
// The vitals, one card each
// ---------------------------------------------------------------------------

/** The two vitals after the Core Web Vitals share a row of their own when five don't fit; the last spans a phone's two columns. */
const placement = (v: Vital) => ({
  'data-extra': v === 'fcp' || v === 'ttfb' ? '' : undefined,
  'data-last': v === VITALS.at(-1) ? '' : undefined,
});

/** A card's name line: the vital's short name, and its full one where the cards are wide enough. */
const vitalName = (h: Html.H<VitalsMessage>, vital: Vital) =>
  h.span
    .class('vital-card-name')
    .attr('title', VITAL_ABOUT[vital])
    .children(
      h.span.class('font-semibold text-[var(--heading)]').children(VITAL_LABELS[vital]),
      h.span.class('vital-card-full t-small t-secondary truncate').children(VITAL_NAMES[vital]),
    );

/**
 * Five in a row where they fit; else the three Core Web Vitals over the other two, and on a phone
 * two by two with the last across both. Picking one charts it.
 */
const vitalCards = (h: Html.H<VitalsMessage>, data: VitalsResponse, selected: Vital, waiting: boolean) =>
  h.div.class('vital-cards-frame').children(
    h.fieldset
      .class('vital-cards transition-opacity', waiting && 'opacity-60')
      .attr('aria-busy', waiting ? 'true' : undefined)
      .children(
        h.legend.class('sr-only').children('Vitals'),
        VITALS.map((v) => {
          const summary = data.vitals.find((s) => s.vital === v);
          const measured = summary !== undefined && summary.count > 0 ? summary : undefined;
          const rating = ratingOf(v, measured?.p75);
          return h.button
            .key(v)
            .class('vital-card')
            .attrs({
              ...placement(v),
              type: 'button',
              'aria-pressed': v === selected ? 'true' : 'false',
              'aria-label': `${VITAL_LABELS[v]}: ${measured === undefined ? 'no page loads' : fmtVital(v, measured.p75)}${rating === undefined ? '' : `, ${RATING_LABEL[rating].toLowerCase()}`}`,
            })
            .on('click', VitalsMessage.PickedVital({ vital: v }))
            .children(
              vitalName(h, v),
              h.span
                .class('vital-card-value', measured === undefined && 't-secondary')
                .children(fmtVital(v, measured?.p75)),
              // The rating in words, in its own line: beside the figure it pushed a long one out of the card.
              h.span
                .class('vital-card-rating')
                .children(
                  rating === undefined
                    ? h.span.class('t-secondary truncate').children('No page loads reported it')
                    : h.span
                        .class('inline-flex min-w-0 items-center gap-1.5')
                        .attr('data-tone', RATING_TONE[rating])
                        .children(
                          h.span.class('tone-dot').attr('data-tone', RATING_TONE[rating]),
                          h.span.class('truncate').children(RATING_LABEL[rating]),
                        ),
                ),
              measured === undefined
                ? // The bar's track and its line of shares, empty: every card is as tall as the others.
                  h.span
                    .class('share-bar')
                    .attr('aria-hidden', 'true')
                    .children(h.span.class('share-bar-track'), h.span.class('share-bar-shares').children('​'))
                : ShareBar(h, measured),
              h.span
                .class('t-small t-secondary tabular')
                .children(countOf(summary?.count ?? 0, 'page load', 'page loads')),
            );
        }),
      ),
  );

/** The cards while they load: the same line boxes, each line a bar. */
const cardsLoading = (h: Html.H<VitalsMessage>) =>
  h.div.class('vital-cards-frame').children(
    h.div
      .class('vital-cards')
      .attr('aria-busy', 'true')
      .children(
        VITALS.map((v) =>
          h.div
            .key(v)
            .class('vital-card')
            .attrs(placement(v))
            .children(
              vitalName(h, v),
              h.span.class('vital-card-value flex items-center').children(Skeleton(h, 'h-6 w-20')),
              h.span.class('vital-card-rating').children(Skeleton(h, 'h-3 w-16')),
              h.span
                .class('share-bar')
                .children(
                  Skeleton(h, 'h-1.5 w-full'),
                  h.span.class('share-bar-shares').children(Skeleton(h, 'h-2.5 w-full')),
                ),
              h.span.class('t-small flex h-4 items-center').children(Skeleton(h, 'h-2.5 w-20')),
            ),
        ),
      ),
  );

// ---------------------------------------------------------------------------
// The chosen vital over time
// ---------------------------------------------------------------------------

/**
 * Whether a vital's p75s stand on too few page loads to join as a line. The series doesn't say
 * how many each bucket had, so the window's average stands in: under `STEADY_REQUESTS` a bucket,
 * most buckets are too few (a preview stage, a quiet night), and every bucket is a dot.
 */
const sparse = (data: VitalsResponse, vital: Vital): boolean => {
  const loads = data.vitals.find((v) => v.vital === vital)?.count ?? 0;
  const buckets = data.series.filter((s) => s[vital] !== null).length;
  return buckets > 0 && loads / buckets < STEADY_REQUESTS;
};

const chart = (
  h: Html.H<VitalsMessage>,
  data: VitalsResponse,
  vital: Vital,
  options: { readonly time: TimeSearch; readonly utc: boolean; readonly markers: ReadonlyArray<ChartMarker> },
) => {
  const dots = sparse(data, vital);
  const now = Date.parse(data.to);
  return h.div.class('min-w-0').children(
    // One series, named by the title: the legend's line is kept, so the plot sits where its neighbours' do.
    ChartLegend(h, {
      items: [],
      line: true,
      notes: dots ? ['too few page loads for a line: each bucket is a dot'] : [],
    }),
    TimeChart(
      h,
      {
        timestamps: data.series.map((s) => Date.parse(s.t)),
        stepMs: resMs(data.res),
        series: [
          {
            key: vital,
            label: `${VITAL_LABELS[vital]} p75`,
            color: 'var(--chart-1)',
            values: data.series.map((s) => s[vital]),
            dots,
          },
        ],
        kind: 'line',
        unit: VITAL_SPECS[vital].unit,
        log: false,
        height: CHART_HEIGHT,
        // The good bound always shows, so a line reads against it.
        minTop: VITAL_SPECS[vital].good * 1.15,
        guides: [
          { value: VITAL_SPECS[vital].good, label: 'Good' },
          { value: VITAL_SPECS[vital].poor, label: 'Poor' },
        ],
        ariaLabel: `${VITAL_LABELS[vital]} p75 over time`,
        markers: options.markers,
        utc: options.utc,
        window: drawnWindow(options.time, now),
        now,
        zoomable: true,
      },
      {
        empty: `No page loads reported ${VITAL_LABELS[vital]} in this range`,
        onZoom: ({ from, to }) => VitalsMessage.ZoomedChart({ from, to }),
      },
    ),
  );
};
