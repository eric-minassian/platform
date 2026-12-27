/** Who opens a stage's pages and how fast they load, measured in the browsers that do. */
import '../../../styles/traffic.css';
import { type AnalyticsDimension, AnalyticsDimension as Dimension } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { DIMENSION_LABELS, filterSearch, vitalFilters, withoutFilter } from '#domain/analytics';
import { resolutionOf } from '#domain/view';
import { FilterChips, LiveCount } from '../../../features/analytics/parts.ts';
import { Speed, SpeedBar } from '../../../features/analytics/Speed.ts';
import { SpeedPage } from '../../../features/analytics/SpeedPage.ts';
import { Visitors } from '../../../features/analytics/Visitors.ts';
import { hereOf, pageTitle, stageOf, timeOf, trafficHref } from '../../../links.ts';
import { AnalyticsLive, filtersArg, GetAnalyticsSummary } from '../../../queries/analytics.ts';
import { VitalsLive } from '../../../queries/vitals.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute, speedPageOf } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { Page } from '../../../ui/Page.ts';
import { Subbar } from '../../../ui/Subbar.ts';

const TrafficRoute = AppRoute.subset(['Traffic']);

const TrafficMessage = UiSchema.TaggedEnum({
  RemovedFilter: { dim: Dimension },
  ClearedFilters: {},
});

export const TrafficPage = Html.component({
  name: 'TrafficPage',
  props: Schema.Struct({ route: TrafficRoute }),
  model: Schema.Null,
  message: TrafficMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    // Who's there now comes with the visitors' own answer, which both tabs' bars say it from.
    summary: {
      query: GetAnalyticsSummary,
      args: ({ props, reads }) =>
        speedPageOf(props.route.search) === undefined
          ? {
              app: props.route.params.app,
              stage: stageOf(props.route),
              window: windowArgs(timeOf(props.route), reads.prefs.refreshMs),
              res: resolutionOf(timeOf(props.route)),
              ...filtersArg(props.route.search.f),
            }
          : undefined,
    },
  },
})
  .make({
    init: () => null,
    update: ($, message) => {
      const { route } = $.props;
      const filters = TrafficMessage.match(message, {
        RemovedFilter: ({ dim }) => filterSearch(withoutFilter(route.search.f ?? [], dim)),
        ClearedFilters: () => undefined,
      });
      return $.run(
        Router.patchSearch(TrafficRoute, route, { f: filters }, { history: 'replace' }).pipe(Command.asNoop),
      );
    },
    head: ({ props }) => [
      Head.title(
        pageTitle(
          speedPageOf(props.route.search) ?? (props.route.search.tab === 'speed' ? 'Speed' : 'Traffic'),
          props.route,
        ),
      ),
    ],
    view: (h) => {
      const { route } = h.props;
      const page = speedPageOf(route.search);
      if (page !== undefined) return SpeedPage(h, { key: `page:${page}`, props: { route, page } });
      const app = route.params.app;
      const here = hereOf(route);
      const speed = route.search.tab === 'speed';
      // Filters narrow both views, so they carry from one to the other.
      const { f, vital } = route.search;
      const { summary } = h.queries;
      const subbar = Subbar(h, {
        label: 'Traffic views',
        tabs: [
          { label: 'Traffic', href: trafficHref(app, here, { f, vital }), current: !speed },
          { label: 'Speed', href: trafficHref(app, here, { tab: 'speed', f, vital }), current: speed },
        ],
        filters: FilterChips(h, {
          filters: f ?? [],
          idle: speed ? notInSpeed : undefined,
          onRemove: (dim) => TrafficMessage.RemovedFilter({ dim }),
          onClear: TrafficMessage.ClearedFilters(),
        }),
        end: [
          LiveCount(
            h,
            AsyncResult.isSuccess(summary)
              ? summary.value.live
              : AsyncResult.isFailure(summary)
                ? { unread: 'Couldn’t load who’s online' }
                : undefined,
          ),
        ],
      });
      return Page(h, {
        title: 'Traffic',
        subbar: speed
          ? h.div.class('tr-top').children(subbar, SpeedBar(h, { key: 'vitals', props: { route } }))
          : subbar,
        body: speed
          ? Speed(h, { key: 'speed', props: { route } })
          : Visitors(h, { key: 'visitors', props: { route } }),
      });
    },
  })
  .pipe(Component.provide([AnalyticsLive, VitalsLive]));

/** Where a visit came from isn't on the line that reports its loads. */
const notInSpeed = (dim: AnalyticsDimension): string | undefined =>
  vitalFilters([{ dim, value: '' }]).length > 0
    ? undefined
    : `Speed isn’t measured by ${dim.startsWith('utm_') ? DIMENSION_LABELS[dim] : DIMENSION_LABELS[dim].toLowerCase()}`;
