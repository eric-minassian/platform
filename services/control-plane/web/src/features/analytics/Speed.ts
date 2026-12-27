/**
 * How fast a stage's pages were for the people who loaded them: under the tabs, the vitals of every
 * load (`SpeedBar`), and the pages by the one that's picked, worst first (`Speed`). A page opens on its
 * own (`SpeedPage`). It reads the last 7 days whatever the console's window (`windowOf`): a p75 needs
 * more loads than a quiet page has in a day.
 */
import { type Vital, VITALS, type VitalPage } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Router, UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import {
  fmtVital,
  RATING_LABEL,
  RATING_TONE,
  ratingOf,
  thresholdsOf,
  VITAL_ABOUT,
  VITAL_LABELS,
  VITAL_NAMES,
  vitalFilters,
  withoutFilter,
} from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { fmtNum, fmtPct } from '#domain/format';
import { hereOf, stageOf, trafficHref } from '../../links.ts';
import { GetVitals } from '../../queries/analytics.ts';
import { AppRoute } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { UnreadCell } from '../../ui/ErrorState.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { IndexTable } from '../../ui/IndexTable.ts';
import { type Figure, Kpis } from '../../ui/Kpis.ts';
import { PageBody } from '../../ui/Page.ts';
import { EmptyState, Section } from '../../ui/parts.ts';
import { filterWords } from './parts.ts';
import { isVital, speedArgs, speedOrder, SplitBar, VitalValue, VITALS_HELP } from './ratings.ts';

const TrafficRoute = AppRoute.subset(['Traffic']);
type TrafficRoute = typeof TrafficRoute.Type;

export const VITALS_UNREAD = 'Couldn’t load the vitals';

const SpeedMessage = UiSchema.TaggedEnum({
  PickedVital: { vital: Schema.Literals(VITALS) },
});
type Msg = typeof SpeedMessage.Type;

/** A vital's p75 as a figure, its rating named under it. */
export const vitalFigure = <M>(
  h: Html.H<M>,
  vital: Vital,
  p75: number | null | undefined,
  read: 'reading' | 'failed' | 'read',
): Figure<M> => {
  const rating = ratingOf(vital, p75);
  const value: View.Input<M> =
    read === 'failed'
      ? UnreadCell(h, VITALS_UNREAD)
      : rating === undefined
        ? '—'
        : h.span
            .class('vital-value')
            .children(
              h.span.class('dot').attrs({ 'aria-hidden': 'true', 'data-tone': RATING_TONE[rating] }),
              fmtVital(vital, p75),
            );
  return {
    key: vital,
    label: VITAL_LABELS[vital],
    value: read === 'reading' ? undefined : value,
    title: `${VITAL_NAMES[vital]}: ${VITAL_ABOUT[vital].toLowerCase()}`,
    note: read !== 'read' ? undefined : rating === undefined ? 'No loads' : RATING_LABEL[rating],
  };
};

/** Every load's vitals, across the page under its tabs: the picked one ranks the pages. */
export const SpeedBar = Html.component({
  name: 'SpeedBar',
  props: Schema.Struct({ route: TrafficRoute }),
  model: Schema.Null,
  message: SpeedMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    vitals: {
      query: GetVitals,
      args: ({ props, reads }) => speedArgs(props.route, reads.prefs.refreshMs),
    },
  },
}).make({
  init: () => null,
  update: {
    PickedVital: ($, { vital }) => $.run(pickVital($.props.route, vital)),
  },
  view: (h) => {
    const result = h.queries.vitals;
    const data = AsyncResult.isSuccess(result) ? result.value : undefined;
    const read = data !== undefined ? 'read' : AsyncResult.isFailure(result) ? 'failed' : 'reading';
    const vital = h.props.route.search.vital ?? 'lcp';
    const words = filterWords(vitalFilters(h.props.route.search.f ?? []));
    return h.div.class('tr-vitals').children(
      Kpis(h, {
        label: 'Vitals of every page',
        figures: VITALS.map((v) =>
          vitalFigure(h, v, data?.vitals.find((each) => each.vital === v)?.p75, read),
        ),
        picked: vital,
        onPick: (key) => SpeedMessage.PickedVital({ vital: isVital(key) ? key : 'lcp' }),
        waiting: data !== undefined && result.waiting,
      }),
      HelpTip(h, {
        key: 'help',
        props: {
          label: 'About these figures',
          text: `p75 of real visits over the last 7 days, across ${words === '' ? 'all pages' : words}. ${VITAL_LABELS[vital]} is ${thresholdsOf(vital)}.`,
        },
      }),
    );
  },
});

const pickVital = (route: TrafficRoute, vital: Vital) =>
  Router.patchSearch(
    TrafficRoute,
    route,
    { vital: vital === 'lcp' ? undefined : vital },
    { history: 'replace' },
  ).pipe(Command.asNoop);

const COLUMNS = ['lcp', 'inp', 'cls'] as const;

export const Speed = Html.component({
  name: 'Speed',
  props: Schema.Struct({ route: TrafficRoute }),
  model: Schema.Null,
  message: SpeedMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    vitals: {
      query: GetVitals,
      args: ({ props, reads }) => speedArgs(props.route, reads.prefs.refreshMs),
    },
  },
}).make({
  init: () => null,
  update: {
    PickedVital: ($, { vital }) => $.run(pickVital($.props.route, vital)),
  },
  view: (h) => {
    const { route } = h.props;
    const app = route.params.app;
    const here = hereOf(route);
    const vital = route.search.vital ?? 'lcp';
    const name = VITAL_LABELS[vital];
    const filters = route.search.f ?? [];
    const known = vitalFilters(filters);
    const words = filterWords(known);
    const result = h.queries.vitals;
    const pages = AsyncResult.isSuccess(result) ? result.value.pages : undefined;
    const rows = pages === undefined ? undefined : speedOrder(pages, vital);
    const ratings = (page: VitalPage, long: boolean) => {
      const split = page.split?.[vital];
      if (split === undefined) return h.span.class('t-secondary').children('—');
      return h.span
        .class('tr-ratings')
        .children(
          SplitBar(h, split),
          h.span
            .class('tr-ratings-poor')
            .children(fmtPct(split.poor, 0), h.span.children(long ? ` poor ${name}` : ' poor')),
        );
    };
    const meta = [`p75 over the last 7 days`, `worst ${name} first`, ...(words === '' ? [] : [words])].join(
      ' · ',
    );
    return PageBody(h, {
      children: [
        Section(h, {
          title: 'Pages',
          count: rows?.length,
          beside: [HelpTip(h, { key: 'help', props: { label: 'About vitals', text: VITALS_HELP } })],
          end: [h.span.class('section-note tr-meta').attr('title', meta).children(meta)],
          children: [
            IndexTable<Msg, VitalPage>(h, {
              label: 'Pages',
              noun: 'the vitals',
              held: `speed:${app}/${stageOf(route)}`,
              rows,
              failure: failureOf(result),
              waiting: rows !== undefined && result.waiting,
              id: (page) => page.route,
              name: {
                label: 'Page',
                mono: true,
                least: 200,
                href: (page) =>
                  trafficHref(app, here, {
                    tab: 'speed',
                    // Its own page is of one page already.
                    f: keptBy(withoutFilter(filters, 'page')),
                    vital: route.search.vital,
                    page: page.route,
                  }),
                text: (page) => page.route,
              },
              columns: [
                {
                  key: 'loads',
                  label: 'Loads',
                  end: true,
                  width: 76,
                  yields: 1,
                  cell: (page) =>
                    h.span.children(
                      fmtNum(page.views),
                      h.span.class('tr-loads-word').children(page.views === 1 ? ' load' : ' loads'),
                    ),
                  card: 'end',
                },
                ...COLUMNS.map((each) => ({
                  key: each,
                  label: VITAL_LABELS[each],
                  title: `${VITAL_NAMES[each]}: ranks the pages by its ratings`,
                  end: true,
                  sort: 'number' as const,
                  width: each === 'inp' ? 88 : 80,
                  cell: (page: VitalPage) => VitalValue(h, each, page[each]),
                })),
                {
                  key: 'ratings',
                  label: `${name} ratings`,
                  width: [100, 208],
                  yields: 2,
                  cell: (page) => ratings(page, false),
                },
              ],
              usualLines: 2,
              lines: (page) => [
                h.span
                  .class('tr-line')
                  .children(
                    COLUMNS.map((each) =>
                      h.span.key(each).children(`${VITAL_LABELS[each]} `, VitalValue(h, each, page[each])),
                    ),
                  ),
                ratings(page, true),
              ],
              // A header picks the vital the pages are ranked by, worst first: there's no other order.
              sort: {
                by: { key: vital, desc: true },
                on: (sort) =>
                  SpeedMessage.PickedVital({
                    vital: sort !== null && isVital(sort.key) ? sort.key : vital,
                  }),
              },
              // The filters, and their way off, are at the page's top on each of its tabs.
              empty:
                known.length > 0
                  ? EmptyState(h, {
                      icon: 'search',
                      title: `No page loads from ${words} in the last 7 days`,
                    })
                  : EmptyState(h, {
                      icon: 'gauge',
                      title: 'No page loads in the last 7 days',
                      children: ['The browsers that load this stage’s pages report how fast they were.'],
                    }),
            }),
          ],
        }),
      ],
    });
  },
});

const keptBy = <A>(filters: ReadonlyArray<A>) => (filters.length === 0 ? undefined : filters);
