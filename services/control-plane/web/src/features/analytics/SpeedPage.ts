/**
 * One page's speed over the last 7 days: its vitals, the picked one over time against where it stops
 * being good, how its loads spread, the elements behind the poor ones, and the slowest visits, each
 * opening the session it was in. The figures are the ones its row in Speed's list has, from the same
 * answer, so they're there at once; its own series is read apart.
 */
import '../../styles/cards.css';
import {
  type AnalyticsFilters,
  type Vital,
  VITAL_SPECS,
  VITALS,
  type VitalElementsResponse,
  type VitalPage,
  type VitalSplit,
  type VitalsResponse,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import {
  countryName,
  fmtVitalTick,
  resMs,
  VITAL_LABELS,
  VITAL_NAMES,
  vitalFilters,
  withoutFilter,
} from '#domain/analytics';
import { type ApiFailure, failureOf } from '#domain/errors';
import { fmtCount, fmtDateTime, fmtPct, plural, relTime, visitorName } from '#domain/format';
import { markersOf } from '#domain/markers';
import { drawnWindow } from '#domain/view';
import { ChartEmpty, ChartFailed, ChartLegend, ChartSkeleton } from '../../charts/Legend.ts';
import { referenceItems, TimeChart, type TimeChartArgs } from '../../charts/TimeChart.ts';
import { hereOf, sessionHref, stageOf, trafficHref } from '../../links.ts';
import { filtersArg, GetVitals } from '../../queries/analytics.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { ElementVital, GetVitalElements, GetVitalVisits } from '../../queries/vitals.ts';
import { AppRoute } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { ClearFilters } from '../../ui/Filters.ts';
import { awaited, heldHeight, heldRows, HoldsHeights } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Icon } from '../../ui/Icon.ts';
import { ItemHeader } from '../../ui/ItemHeader.ts';
import { Kpis } from '../../ui/Kpis.ts';
import { missing, NotFound } from '../../ui/NotFound.ts';
import { Page } from '../../ui/Page.ts';
import { Section, Skeleton, SkeletonText } from '../../ui/parts.ts';
import { Card } from '../overview/Card.ts';
import { filterWords, valueLabel } from './parts.ts';
import { isVital, speedArgs, VitalValue, VITALS_HELP } from './ratings.ts';
import { vitalFigure, VITALS_UNREAD } from './Speed.ts';

const TrafficRoute = AppRoute.subset(['Traffic']);
const isElementVital = Schema.is(ElementVital);

const HEIGHT = 168;
/** Elements a page lists. */
const ELEMENTS = 6;

const SpeedPageMessage = UiSchema.TaggedEnum({
  PickedVital: { vital: Schema.Literals(VITALS) },
  ClearedFilters: {},
});
type Msg = typeof SpeedPageMessage.Type;
type H = Html.H<Msg>;

/** The filters its loads are narrowed by: a page filter is this page's own, so it goes. */
const narrowed = (f: AnalyticsFilters | undefined) => withoutFilter(vitalFilters(f ?? []), 'page');

export const SpeedPage = Html.component({
  name: 'SpeedPage',
  props: Schema.Struct({ route: TrafficRoute, page: Schema.String }),
  model: Schema.Null,
  message: SpeedPageMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    pages: {
      query: GetVitals,
      args: ({ props, reads }) => speedArgs(props.route, reads.prefs.refreshMs),
    },
    own: {
      query: GetVitals,
      args: ({ props: { route, page }, reads }) => ({
        ...speedArgs(route, reads.prefs.refreshMs),
        f: [...narrowed(route.search.f), { dim: 'page' as const, value: page }],
      }),
    },
    elements: {
      query: GetVitalElements,
      args: ({ props: { route }, reads }) => {
        const vital = route.search.vital ?? 'lcp';
        const { app, stage, window } = speedArgs(route, reads.prefs.refreshMs);
        return isElementVital(vital) ? { app, stage, window, vital } : undefined;
      },
    },
    visits: {
      query: GetVitalVisits,
      args: ({ props: { route, page }, reads }) => {
        const { app, stage, window } = speedArgs(route, reads.prefs.refreshMs);
        return {
          app,
          stage,
          window,
          vital: route.search.vital ?? 'lcp',
          route: page,
          ...filtersArg(narrowed(route.search.f)),
        };
      },
    },
    deployments: {
      query: ListDeployments,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
    },
  },
}).make({
  init: () => null,
  update: ($, message) => {
    const { route } = $.props;
    return $.run(
      Router.patchSearch(
        TrafficRoute,
        route,
        SpeedPageMessage.match(message, {
          PickedVital: ({ vital }) => ({ vital: vital === 'lcp' ? undefined : vital }),
          ClearedFilters: () => ({ f: undefined }),
        }),
        { history: 'replace' },
      ).pipe(Command.asNoop),
    );
  },
  view: (h) => {
    const { route, page } = h.props;
    const app = route.params.app;
    const here = hereOf(route);
    const vital: Vital = route.search.vital ?? 'lcp';
    const name = VITAL_LABELS[vital];
    const { pages, own } = h.queries;
    const words = filterWords(narrowed(route.search.f));
    const series = AsyncResult.isSuccess(own) ? own.value : undefined;
    const listed = AsyncResult.isSuccess(pages)
      ? pages.value.pages.find((each) => each.route === page)
      : undefined;
    // A page past the list's end is known by its own answer.
    const row = listed ?? series?.pages.find((each) => each.route === page);
    const read =
      row !== undefined
        ? ('read' as const)
        : AsyncResult.isFailure(own) && !AsyncResult.isInitial(pages)
          ? ('failed' as const)
          : ('reading' as const);
    if (row === undefined && AsyncResult.isSuccess(own) && !own.waiting)
      return Page(h, {
        inPlace: true,
        children:
          words === ''
            ? NotFound(h, {
                title: missing(h, 'page', page, `loaded on ${stageOf(route)}`),
                body: 'Speed lists the pages that loaded in the last 7 days.',
                action: { href: trafficHref(app, here, { tab: 'speed' }), label: 'All pages' },
              })
            : [
                ItemHeader(h, { title: page, noun: 'Page', facts: ['No loads in 7 days', words] }),
                h.p
                  .class('tr-none')
                  .children(
                    `Nobody the filters keep loaded ${page} in the last 7 days. `,
                    ClearFilters(h, SpeedPageMessage.ClearedFilters()),
                  ),
              ],
      });
    const split = row?.split?.[vital];
    const failure = failureOf(own);
    return Page(h, {
      children: [
        ItemHeader(h, {
          title: page,
          noun: 'Page',
          held: `${app}/${stageOf(route)}/speed${page}`,
          facts:
            row === undefined
              ? read === 'failed'
                ? []
                : undefined
              : [
                  h.span
                    .attr('title', row.views >= 1000 ? fmtCount(row.views) : undefined)
                    .children(`${plural(row.views, 'load')} in 7 days`),
                  ...(words === ''
                    ? []
                    : [
                        h.span
                          .class('inline-flex items-center gap-2')
                          .children(words, ClearFilters(h, SpeedPageMessage.ClearedFilters())),
                      ]),
                ],
        }),
        Card(h, {
          part: 'vitals',
          title: 'Last 7 days',
          note: 'p75 of real visits, every 6 hours',
          end: [HelpTip(h, { key: 'help', props: { label: 'About vitals', text: VITALS_HELP } })],
          children: [
            h.div.class('tr-five').children(
              Kpis(h, {
                label: `Vitals of ${page}`,
                figures: VITALS.map((v) => vitalFigure(h, v, row?.[v], read)),
                picked: vital,
                onPick: (key) => SpeedPageMessage.PickedVital({ vital: isVital(key) ? key : 'lcp' }),
              }),
            ),
            h.div.class('ov-chart').children(
              series === undefined
                ? failure === undefined
                  ? ChartSkeleton(h, HEIGHT + LEGEND)
                  : ChartFailed(h, { height: HEIGHT + LEGEND, title: VITALS_UNREAD, failure })
                : chart(h, series, vital, {
                    utc: h.reads.prefs.utc,
                    markers: AsyncResult.isSuccess(h.queries.deployments)
                      ? markersOf(h.queries.deployments.value)
                      : [],
                    marking: awaited(h.queries.deployments),
                  }),
            ),
          ],
        }),
        h.div.class('tr-pair').children(
          Card(h, {
            part: 'spread',
            title: `Distribution of ${name}`,
            end:
              split === undefined
                ? undefined
                : [
                    h.span
                      .class('section-note')
                      .children(`${fmtPct(split.good, 0)} good · ${fmtPct(split.poor, 0)} poor`),
                  ],
            children: [spread(h, vital, row, read)],
          }),
          elements(h, {
            vital,
            page,
            words,
            result: h.queries.elements,
            held: `elements:${app}/${stageOf(route)}${page}:${vital}`,
          }),
        ),
        visits(h, {
          vital,
          page,
          words,
          result: h.queries.visits,
          held: `visits:${app}/${stageOf(route)}`,
          href: (sid, ts) => sessionHref(app, here, sid, Date.parse(ts)),
        }),
      ],
    });
  },
});

/** The legend's line over the chart (`LEGEND_SLOT_PX`). */
const LEGEND = 28;

/** The picked vital's p75s, against where it stops being good; past halfway to poor, that bound too. */
const chart = (
  h: H,
  data: VitalsResponse,
  vital: Vital,
  options: {
    readonly utc: boolean;
    readonly markers: ReturnType<typeof markersOf>;
    readonly marking: boolean;
  },
) => {
  const spec = VITAL_SPECS[vital];
  const now = Date.parse(data.to);
  const values = data.series.map((bucket) => bucket[vital]);
  const highest = Math.max(0, ...values.filter((v) => v !== null));
  const poor = highest >= (spec.good + spec.poor) / 2;
  const args: TimeChartArgs = {
    timestamps: data.series.map((bucket) => Date.parse(bucket.t)),
    stepMs: resMs(data.res),
    series: [{ key: vital, label: `p75 ${VITAL_LABELS[vital]}`, color: 'var(--chart-1)', values }],
    kind: 'line',
    unit: spec.unit,
    log: false,
    height: HEIGHT,
    // Past the higher bound, so its name has room over its line.
    minTop: (poor ? spec.poor : spec.good) * 1.15,
    guides: [
      { value: spec.good, label: 'Good up to' },
      ...(poor ? [{ value: spec.poor, label: 'Poor above' }] : []),
    ],
    ariaLabel: `p75 ${VITAL_LABELS[vital]}, every 6 hours`,
    markers: [...options.markers],
    marking: options.marking,
    utc: options.utc,
    window: drawnWindow({ range: '7d' }, now),
    now,
    zoomable: false,
  };
  return [
    ChartLegend(h, {
      items: [
        { id: vital, label: `p75 ${VITAL_LABELS[vital]}`, color: 'var(--chart-1)' },
        ...referenceItems(args),
      ],
      line: true,
      split: true,
    }).key('legend'),
    TimeChart(h, args, { empty: `No load reported ${VITAL_LABELS[vital]} in the last 7 days` }),
  ];
};

const toneIn = (vital: Vital, from: number) => {
  const { good, poor } = VITAL_SPECS[vital];
  return from >= poor ? 'bad' : from >= good ? 'warn' : 'ok';
};

/** Empty buckets past the slowest load are one: the tail is as long as what's in it. */
const drawnBuckets = (vital: Vital, counts: ReadonlyArray<number>) => {
  const { bounds, poor } = VITAL_SPECS[vital];
  const last = Math.max(
    counts.findLastIndex((n) => n > 0),
    bounds.indexOf(poor) + 1,
  );
  return counts
    .slice(0, last + 1)
    .map((n, i) => ({ n, from: i === 0 ? 0 : bounds[i - 1]!, to: bounds[i] ?? null }));
};

/** The buckets whose starts are written: where the ratings change, and those with room beside them. */
const labelled = (vital: Vital, count: number): ReadonlySet<number> => {
  const { bounds, good, poor } = VITAL_SPECS[vital];
  const named = new Set([bounds.indexOf(good) + 1, bounds.indexOf(poor) + 1]);
  for (let i = 1; i < count; i++) if (!named.has(i - 1) && !named.has(i + 1)) named.add(i);
  return named;
};

/**
 * How the page's loads spread over the vital, a bar a bucket in its rating's colour. An answer read
 * from the lines (a filtered one) has the three ratings alone, which are drawn as three.
 */
const spread = (h: H, vital: Vital, row: VitalPage | undefined, read: 'read' | 'reading' | 'failed') => {
  const tick = fmtVitalTick(vital);
  const counts = row?.hist?.[vital];
  const split = row?.split?.[vital];
  if (read === 'reading') return ChartSkeleton(h, HEIGHT);
  if (read === 'failed') return ChartEmpty(h, { height: HEIGHT, message: null });
  if (counts === undefined || counts.every((n) => n === 0))
    return split === undefined
      ? ChartEmpty(h, {
          height: HEIGHT,
          message: `No load reported ${VITAL_LABELS[vital]} in the last 7 days`,
        })
      : ratings(h, vital, split);
  const buckets = drawnBuckets(vital, counts);
  const named = labelled(vital, buckets.length);
  const most = Math.max(...counts);
  const total = counts.reduce((n, each) => n + each, 0);
  return h.ol
    .class('tr-spread')
    .style({ '--bars': String(buckets.length) })
    .attr('aria-label', `Loads by ${VITAL_LABELS[vital]}`)
    .children(
      buckets.map(({ n, from, to }, i) => {
        const range =
          to === null || i === buckets.length - 1 ? `Over ${tick(from)}` : `${tick(from)}–${tick(to)}`;
        const share = fmtPct(n / total);
        // The last drawn bucket holds every load past its start.
        return h.li
          .key(String(from))
          .attr('title', `${range}: ${fmtCount(n)} loads, ${share}`)
          .children(
            h.span
              .class('tr-spread-bar')
              .attrs({ 'data-tone': toneIn(vital, from), 'aria-hidden': 'true' })
              .style({ height: `${n === 0 ? 0 : Math.max(1.5, (n / most) * 100)}%` }),
            h.span
              .class('tr-spread-at')
              .attr('aria-hidden', 'true')
              .children(named.has(i) ? h.span.children(tick(from)) : null),
            h.span.class('sr-only').children(`${range}: ${fmtCount(n)} loads, ${share}`),
          );
      }),
    );
};

const ratings = (h: H, vital: Vital, split: VitalSplit) => {
  const { good, poor } = VITAL_SPECS[vital];
  const tick = fmtVitalTick(vital);
  return h.dl.class('tr-ratings-rows').children(
    (
      [
        ['ok', `Good, up to ${tick(good)}`, split.good],
        ['warn', 'Needs improvement', split.needsImprovement],
        ['bad', `Poor, above ${tick(poor)}`, split.poor],
      ] as const
    ).map(([tone, label, share]) =>
      h.div
        .key(tone)
        .children(
          h.dt(label),
          h.dd.children(
            h.span
              .class('tr-ratings-track')
              .children(h.span.attr('data-tone', tone).style({ width: `${share * 100}%` })),
            fmtPct(share, 0),
          ),
        ),
    ),
  );
};

const elements = (
  h: H,
  o: {
    readonly vital: Vital;
    readonly page: string;
    readonly words: string;
    readonly result: AsyncResult.AsyncResult<
      { readonly vital: Vital; readonly rows: VitalElementsResponse['rows'] },
      ApiFailure
    >;
    /** What its heights are kept under. */
    readonly held: string;
  },
) => {
  const { vital, page, words, result, held } = o;
  const name = VITAL_LABELS[vital];
  const title = `Elements behind poor ${name}`;
  // The first byte and the first paint wait on no one element.
  if (!isElementVital(vital))
    return Section(h, {
      title,
      children: [
        h.p
          .class('tr-none')
          .children(`${VITAL_NAMES[vital]} isn’t down to an element: it’s the page’s own answer.`),
      ],
    });
  const failure = failureOf(result);
  const rows =
    AsyncResult.isSuccess(result) && result.value.vital === vital
      ? result.value.rows.filter((each) => each.route === page)
      : undefined;
  return Section(h, {
    title,
    note: words === '' ? undefined : 'every visit',
    children: [
      rows === undefined
        ? failure === undefined
          ? h.div
              .class('tr-lines')
              .attr('aria-busy', 'true')
              .children(
                heldRows(held, 3).map((room, i) =>
                  h.div
                    .key(String(i))
                    .class('tr-line-row')
                    .style(room)
                    .children(SkeletonText(h, 'main > table.sources > img')),
                ),
              )
          : ErrorState(h, {
              key: 'elements-error',
              props: { title: 'Couldn’t load the elements', inline: true, flush: true, failure },
            })
        : rows.length === 0
          ? h.p
              .key('none')
              .class('tr-none')
              .onMount(HoldsHeights({ key: held }))
              .children(`No single element accounts for the poor ${name} loads on this page.`)
          : h.ul
              .key('rows')
              .class('tr-lines')
              .onMount(HoldsHeights({ key: held, parts: '.tr-line-row' }))
              .attr('aria-label', title)
              .children(
                rows.slice(0, ELEMENTS).map((each) =>
                  h.li
                    .key(each.element)
                    .class('tr-line-row')
                    .children(
                      h.span.class('mono tr-line-main').attr('title', each.element).children(each.element),
                      h.span.class('t-secondary').children(plural(each.count, 'load')),
                      h.span.class('tr-line-value').children(VitalValue(h, vital, each.p75)),
                    ),
                ),
              ),
    ],
  });
};

interface Visit {
  readonly sid: string;
  readonly ts: string;
  readonly value: number;
  readonly user?: string | undefined;
  readonly country?: string | undefined;
  readonly dev?: string | undefined;
  readonly br?: string | undefined;
}

const visits = (
  h: H,
  o: {
    readonly vital: Vital;
    readonly page: string;
    readonly words: string;
    readonly result: AsyncResult.AsyncResult<
      { readonly vital: Vital; readonly rows: ReadonlyArray<Visit> },
      ApiFailure
    >;
    readonly held: string;
    readonly href: (sid: string, ts: string) => string;
  },
) => {
  const { vital, page, result } = o;
  const name = VITAL_LABELS[vital];
  const failure = failureOf(result);
  const rows = AsyncResult.isSuccess(result) && result.value.vital === vital ? result.value.rows : undefined;
  const note = [
    `${name} on `,
    h.span.key('page').class('mono').children(page),
    ...(o.words === '' ? [] : [` · ${o.words}`]),
  ];
  return Section(h, {
    title: 'Slowest visits',
    note,
    children: [
      rows !== undefined
        ? rows.length === 0
          ? h.p
              .key('none')
              .class('tr-none')
              .children(
                o.words === '' ? `No visit reported ${name} on this page.` : 'No visits match these filters.',
              )
          : h.ul
              .key('rows')
              .class('tr-lines kept')
              .attrs({ 'aria-label': 'Slowest visits', 'data-dimmed': result.waiting ? '' : undefined })
              .onMount(HoldsHeights({ key: o.held }))
              .children(
                rows.map((visit) =>
                  h.li.key(visit.sid).children(
                    h.a
                      .class('tr-line-row tr-visit')
                      .attr('href', o.href(visit.sid, visit.ts))
                      .children(
                        h.span.class('tr-visit-who').children(visitorName(visit.sid, visit.user)),
                        visit.country === undefined
                          ? null
                          : h.span.class('t-secondary').children(countryName(visit.country)),
                        h.span
                          .class('t-secondary tr-visit-on')
                          .children(
                            [visit.dev === undefined ? undefined : valueLabel('device', visit.dev), visit.br]
                              .filter((part) => part !== undefined)
                              .join(' · '),
                          ),
                        h.time
                          .class('t-secondary tr-visit-when')
                          .attrs({ datetime: visit.ts, title: fmtDateTime(visit.ts) })
                          .children(relTime(visit.ts)),
                        h.span.class('tr-line-value').children(VitalValue(h, vital, visit.value)),
                        Icon(h, 'chevron-right', 's'),
                      ),
                  ),
                ),
              )
        : failure === undefined
          ? h.div
              .key('reading')
              .class('tr-lines')
              .attr('aria-busy', 'true')
              .style({ height: heldHeight(o.held) })
              .children(
                [0, 1, 2, 3, 4].map((i) =>
                  h.div
                    .key(String(i))
                    .class('tr-line-row')
                    .children(Skeleton(h, 'h-2.5 w-24'), Skeleton(h, 'ml-auto h-2.5 w-16')),
                ),
              )
          : ErrorState(h, {
              key: 'visits-error',
              props: { title: 'Couldn’t load the slowest visits', inline: true, flush: true, failure },
            }),
    ],
  });
};
