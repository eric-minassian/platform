/**
 * The stage as a system: what its live deployment declares, by layer, and the calls between those
 * parts as its traces tallied them over the window, seen through one of four lenses. What's picked
 * opens beside it. Under it, the window's deploys, issues and requests.
 *
 * It's drawn once what says which parts there are has been read; figures and lenses then change what
 * parts say, never where they stand (`features/map/layout.ts`).
 */
import '../../../styles/map.css';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Component, Head, Mount, Router, UiSchema, type View } from 'effect/ui';
import { Html, HtmlSubscription } from 'effect/ui/html';
import { liveOn } from '#domain/deployments';
import { failureOf } from '#domain/errors';
import { fmtUsd, monthName } from '#domain/format';
import { pickedOnMap } from '#domain/nodes';
import { drawnWindow, resolutionOf } from '#domain/view';
import { NothingLive } from '../../../features/app/NothingLive.ts';
import { MapCanvas } from '../../../features/map/canvas.ts';
import {
  DetailBody,
  DetailLoading,
  DetailFoot,
  headOf,
  type PartDetail,
  UndeclaredBody,
} from '../../../features/map/detail.ts';
import {
  drawnMap,
  layoutOf,
  manifestOf,
  type MapParts,
  type MapReads,
  noticeOf,
  partsOf,
  readFailure,
} from '../../../features/map/draw.ts';
import { type Lens, LENSES, rateWords } from '../../../features/map/figures.ts';
import { isTallied } from '../../../features/map/graph.ts';
import { HoldMap, type MapEvents } from '../../../features/map/HoldMap.ts';
import { orderOf } from '../../../features/map/layout.ts';
import { MapList } from '../../../features/map/phone.ts';
import { MapTimeline } from '../../../features/map/timeline.ts';
import { undeclaredOf, undeclaredPart } from '../../../features/map/undeclared.ts';
import { type Here, hereOf, mapHref, pageHref, pageTitle, stageOf, timeOf } from '../../../links.ts';
import { AnalyticsLive, GetAnalyticsSummary, GetBreakdown, GetVitals } from '../../../queries/analytics.ts';
import { GetAppSummary } from '../../../queries/apps.ts';
import { ListIssues } from '../../../queries/changes.ts';
import { DataLive, GetStorageUsage, ListCollections } from '../../../queries/data.ts';
import { GetDeployment } from '../../../queries/deployments.ts';
import { GetNodeCosts, NodeCostsLive } from '../../../queries/nodeCosts.ts';
import { GetLimits, GetRoutes, GetSeries, GetUptime, ObserveLive } from '../../../queries/observe.ts';
import { ListJobStats, TracesLive } from '../../../queries/traces.ts';
import { GetUses, UsesLive } from '../../../queries/uses.ts';
import { windowArgs } from '../../../queries/window.ts';
import { AppRoute } from '../../../routes.ts';
import { ConsoleKey } from '../../../shell/ConsoleKey.ts';
import { PHONE } from '../../../shell/viewport.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { awaited, heldHeights, heldRooms, HoldsHeights } from '../../../ui/held.ts';
import { HelpTip } from '../../../ui/HelpTip.ts';
import { Inspector } from '../../../ui/Inspector.ts';
import { MenuButton } from '../../../ui/MenuButton.ts';
import { Page } from '../../../ui/Page.ts';
import { Flash, IconButton, QuietLink, Skeleton } from '../../../ui/parts.ts';
import { Subbar } from '../../../ui/Subbar.ts';

const MapRoute = AppRoute.subset(['Map']);

const LENS_LABEL: Readonly<Record<Lens, string>> = {
  traffic: 'Traffic',
  errors: 'Errors',
  latency: 'Latency',
  cost: 'Cost',
};

/** The inspector stands beside the map; on a narrower window it lies over it (`shell/shell.css`). */
const BESIDE = '(min-width: 1100px)';
const NEAREST = 1.6;
const FARTHEST = 0.4;

const MapMessage = UiSchema.TaggedEnum({
  Resized: { width: Schema.Finite, height: Schema.Finite },
  Traced: { part: Schema.NullOr(Schema.String) },
  Zoomed: { by: Schema.Finite },
  Opened: { id: Schema.String },
  ClosedPart: {},
  ReadParts: {},
  ChangedPhone: { phone: Schema.Boolean },
  ChangedRoom: { beside: Schema.Boolean },
});

const matches = (query: string): boolean => globalThis.matchMedia?.(query).matches ?? false;
const windowNow = () => ({ phone: matches(PHONE), beside: matches(BESIDE) });

/** The one picked from an app's stages. */
const partOf = (item: string | undefined) => (item?.includes('>') ? undefined : item);
const wireOf = (item: string | undefined): readonly [from: string, to: string] | undefined => {
  const [from, to] = item?.split('>') ?? [];
  return from === undefined || to === undefined ? undefined : [from, to];
};

export const MapPage = Html.component({
  name: 'MapPage',
  props: Schema.Struct({ route: MapRoute }),
  model: Schema.Struct({
    /** The room for the canvas and the inspector; null until it's measured. */
    view: Schema.NullOr(Schema.Struct({ width: Schema.Finite, height: Schema.Finite })),
    /** The scale the viewer set; null for the one the map opens at, 0 for the whole map. */
    zoom: Schema.NullOr(Schema.Finite),
    traced: Schema.NullOr(Schema.String),
    /** Parts in the order they were first drawn, for this app, stage and window (`at`). */
    order: Schema.NullOr(Schema.Struct({ at: Schema.String, ids: Schema.Array(Schema.String) })),
    phone: Schema.Boolean,
    beside: Schema.Boolean,
  }),
  message: MapMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    summary: { query: GetAppSummary, args: ({ props }) => ({ app: props.route.params.app }) },
    live: {
      query: GetDeployment,
      args: ({ props, queries }) => liveOn(queries.summary, stageOf(props.route)),
    },
    uses: {
      query: GetUses,
      args: ({ props, reads }) => windowed(props.route, reads.prefs.refreshMs),
      onChange: () => MapMessage.ReadParts(),
    },
    routes: {
      query: GetRoutes,
      args: ({ props, reads }) => windowed(props.route, reads.prefs.refreshMs),
      onChange: () => MapMessage.ReadParts(),
    },
    jobs: {
      query: ListJobStats,
      args: ({ props, reads }) => windowed(props.route, reads.prefs.refreshMs),
      onChange: () => MapMessage.ReadParts(),
    },
    issues: {
      query: ListIssues,
      args: ({ props }) => ({
        app: props.route.params.app,
        stage: stageOf(props.route),
        status: 'open' as const,
      }),
    },
    collections: {
      query: ListCollections,
      args: ({ props }) => ({ app: props.route.params.app, stage: stageOf(props.route) }),
      onChange: () => MapMessage.ReadParts(),
    },
    uptime: {
      query: GetUptime,
      args: ({ props, reads }) => windowed(props.route, reads.prefs.refreshMs),
    },
    limits: {
      query: GetLimits,
      args: ({ props, reads }) => windowed(props.route, reads.prefs.refreshMs),
    },
    latency: {
      query: GetSeries,
      args: ({ props, reads }) => ({
        ...windowed(props.route, reads.prefs.refreshMs),
        res: resolutionOf(timeOf(props.route)),
        query: { metric: 'latency' as const, stat: 'histogram' as const },
      }),
    },
    usage: {
      query: GetStorageUsage,
      args: ({ props, queries }) =>
        (manifestOf(queries.live)?.storage.length ?? 0) === 0
          ? undefined
          : { app: props.route.params.app, stage: stageOf(props.route) },
    },
    visitors: {
      query: GetAnalyticsSummary,
      args: ({ props, reads, queries }) =>
        manifestOf(queries.live)?.analytics === undefined
          ? undefined
          : analyticsArgs(props.route, reads.prefs.refreshMs),
    },
    vitals: {
      query: GetVitals,
      args: ({ props, reads, queries }) =>
        manifestOf(queries.live)?.analytics === undefined ||
        !(props.route.search.item === 'visitors' || props.route.search.lens === 'latency')
          ? undefined
          : analyticsArgs(props.route, reads.prefs.refreshMs),
    },
    pages: {
      query: GetBreakdown,
      args: ({ props, reads, queries }) =>
        manifestOf(queries.live)?.analytics === undefined
          ? undefined
          : { ...windowed(props.route, reads.prefs.refreshMs), by: 'page' as const },
    },
    costs: {
      query: GetNodeCosts,
      args: ({ props }) =>
        props.route.search.lens === 'cost' || props.route.search.item === 'server'
          ? { app: props.route.params.app, stage: stageOf(props.route) }
          : undefined,
    },
    calls: {
      query: GetUses,
      args: ({ props, reads }) => {
        const wire = wireOf(props.route.search.item);
        if (wire === undefined || !wire.every(isTallied)) return undefined;
        const [caller, node] = wire;
        return { ...windowed(props.route, reads.prefs.refreshMs), node, caller };
      },
      // Another two parts' calls aren't these ones'.
      dropPrevious: true,
    },
  },
  restore: (model) => ({ ...model, traced: null, ...windowNow() }),
})
  .make({
    init: () => ({ view: null, zoom: null, traced: null, order: null, ...windowNow() }),
    subscriptions: () => [
      HtmlSubscription.onMediaQuery(PHONE, (phone) => MapMessage.ChangedPhone({ phone })),
      HtmlSubscription.onMediaQuery(BESIDE, (beside) => MapMessage.ChangedRoom({ beside })),
    ],
    update: {
      Resized: ($, { width, height }) => $.evolve({ view: () => ({ width, height }) }),
      Traced: ($, { part }) => (part === $.model.traced ? $.model : $.evolve({ traced: () => part })),
      Zoomed: ($, { by }) => {
        if (by === 0) return $.evolve({ zoom: () => 0 });
        const order = orderFor($.model, $.props.route);
        const drawn = drawnMap(partsOf($.queries, timeOf($.props.route), order), {
          ...$.model,
          order,
          selected: $.props.route.search.item,
        });
        if (drawn === undefined) return $.model;
        const zoom = Math.min(NEAREST, Math.max(Math.min(FARTHEST, drawn.whole), drawn.scale * by));
        return $.evolve({ zoom: () => zoom });
      },
      Opened: ($, { id }) => {
        const { item } = $.props.route.search;
        return $.run(
          Router.patchSearch(
            MapRoute,
            $.props.route,
            { item: id === item ? undefined : id },
            { history: item === undefined ? 'push' : 'replace' },
          ).pipe(Command.asNoop),
        );
      },
      ClosedPart: ($) =>
        $.run(
          Router.patchSearch(MapRoute, $.props.route, { item: undefined }, { history: 'replace' }).pipe(
            Command.asNoop,
          ),
        ),
      ReadParts: ($) => {
        const order = orderFor($.model, $.props.route);
        const read = partsOf($.queries, timeOf($.props.route), order);
        if (read === undefined) return $.model;
        const ids = orderOf(read.graph, layoutOf(read, order));
        const at = orderKey($.props.route);
        return $.model.order?.at === at && $.model.order.ids.join() === ids.join()
          ? $.model
          : $.evolve({ order: () => ({ at, ids }) });
      },
      ChangedPhone: ($, { phone }) => (phone === $.model.phone ? $.model : $.evolve({ phone })),
      ChangedRoom: ($, { beside }) => (beside === $.model.beside ? $.model : $.evolve({ beside })),
    },
    head: ({ props }) => [Head.title(pageTitle('Map', props.route))],
    view: (h, model) => {
      const { route } = h.props;
      const { app } = route.params;
      const stage = stageOf(route);
      const here = hereOf(route);
      const lens = route.search.lens ?? 'traffic';
      const { summary, live, uses } = h.queries;
      const record = AsyncResult.isSuccess(summary)
        ? summary.value.stages.find((each) => each.stage === stage)
        : undefined;
      if (AsyncResult.isSuccess(summary) && record?.currentDeployment === undefined)
        return Page(h, {
          title: 'Map',
          children: [NothingLive(h, route)],
        });

      const selected = route.search.item;
      const order = orderFor(model, route);
      const parts = partsOf(h.queries, timeOf(route), order);
      const drawn = model.phone ? undefined : drawnMap(parts, { ...model, order, selected });
      const manifest = manifestOf(live);
      const undeclared = undeclaredOf(manifest);
      const part = partOf(selected);
      const picked = selected === undefined ? undefined : undeclaredPart(selected);
      const node =
        parts === undefined || part === undefined
          ? undefined
          : [...parts.graph.nodes, ...parts.graph.routes].find((each) => each.id === part);
      const wire = parts?.graph.wires.find((each) => each.id === selected);
      const href = (id: string | undefined, through: Lens = lens) =>
        mapHref(app, here, { lens: through === 'traffic' ? undefined : through, item: id });
      const view =
        parts === undefined
          ? undefined
          : {
              graph: parts.graph,
              figures: parts.figures,
              lens,
              selected,
              href: (id: string) => href(id),
              open: (id: string) => MapMessage.Opened({ id }),
            };

      const detail =
        view === undefined || parts === undefined
          ? undefined
          : ({
              ...view,
              app,
              stage,
              here,
              manifest,
              record,
              hosts: stage === 'prod' && AsyncResult.isSuccess(summary) ? (summary.value.hosts ?? []) : [],
              uses: AsyncResult.isSuccess(uses) ? uses.value : undefined,
              calls: h.queries.calls,
              pages: h.queries.pages,
              vitals: h.queries.vitals,
              limits: AsyncResult.isSuccess(h.queries.limits) ? h.queries.limits.value.value : undefined,
              collections: AsyncResult.isSuccess(h.queries.collections)
                ? h.queries.collections.value
                : undefined,
              usage: AsyncResult.isSuccess(h.queries.usage) ? h.queries.usage.value : undefined,
              window: drawnWindow(here.time, parts.now),
              now: parts.now,
              utc: h.reads.prefs.utc,
            } satisfies PartDetail<typeof MapMessage.Type>);
      const failure = parts === undefined ? readFailure(h.queries) : undefined;
      // Until the map is read, what its address says of it.
      const named = selected === undefined ? undefined : pickedOnMap(selected);
      const head =
        detail === undefined && picked === undefined && named !== undefined
          ? { icon: named.icon, title: named.name, mono: named.mono, kind: '' }
          : picked === undefined
            ? headOf(node, wire)
            : { icon: picked.icon, title: picked.name, mono: false, kind: 'not declared' };
      const foot = detail === undefined || picked !== undefined ? null : DetailFoot(h, detail, node, wire);
      const inspector =
        selected === undefined || (failure !== undefined && picked === undefined)
          ? undefined
          : Inspector(h, {
              key: 'part',
              props: {
                item: selected,
                icon: head.icon,
                title: head.title,
                mono: head.mono,
                label: 'Selected part',
                reading: detail === undefined && picked === undefined,
              },
              onEmit: { RequestedClose: () => MapMessage.ClosedPart() },
              slots: {
                actions: h.span.class('map-ikind').children(head.kind),
                body:
                  picked !== undefined
                    ? UndeclaredBody(h, app, stage, picked)
                    : detail === undefined
                      ? DetailLoading(h)
                      : DetailBody(h, detail, node, wire),
                foot: foot === null ? null : h.span.class('map-foot').children(foot),
              },
            });

      const notice = parts === undefined ? undefined : noticeOf(h.queries, parts, stage, h.reads.prefs.utc);
      const traced = tracedIn(parts, model.traced) ?? tracedIn(parts, selected);
      const lanes = `map:${app}/${stage}/${lens}`;
      const { collections, uptime, limits, latency, usage, visitors, vitals, pages, costs, calls } =
        h.queries;
      // Figures that land after the parts they're on.
      const filling = awaited(
        collections,
        uptime,
        limits,
        latency,
        usage,
        visitors,
        vitals,
        pages,
        costs,
        calls,
      );
      return Page(h, {
        title: 'Map',
        fill: !model.phone,
        bleed: true,
        subbar: Subbar(h, {
          label: 'What the map shows',
          tabs: LENSES.map((each) => ({
            label: LENS_LABEL[each],
            href: href(selected, each),
            current: each === lens,
          })),
          end: [
            h.div
              .class('map-legend')
              .children(
                ...(lens === 'cost'
                  ? costLegend(h, app, here, h.queries.costs)
                  : parts === undefined
                    ? []
                    : legend(h, lens, parts)),
              ),
            lens === 'cost' || undeclared.length === 0
              ? null
              : h.div.class('map-undeclared').children(
                  h.span.class('map-undeclared-list').children(
                    'Not declared ',
                    ...undeclared.flatMap((each, i) => [
                      i === 0 ? null : h.span.key(`sep:${each.id}`).class('map-sep').children(' · '),
                      h.a
                        .key(each.id)
                        .attrs({
                          href: href(each.id),
                          'data-item': each.id,
                          'aria-current': selected === each.id ? 'true' : undefined,
                        })
                        .children(each.name),
                    ]),
                  ),
                  h.span.class('map-undeclared-menu').children(
                    MenuButton(h, {
                      key: 'undeclared',
                      props: {
                        look: 'link',
                        text: `Not declared ${undeclared.length}`,
                        size: 's',
                        align: 'end',
                        heading: 'Not declared in plat.config.ts',
                        entries: undeclared.map((each) => ({
                          value: each.id,
                          label: each.name,
                          icon: each.icon,
                          href: href(each.id),
                          selected: selected === each.id,
                        })),
                      },
                    }),
                  ),
                ),
            h.span.class('map-help').children(
              HelpTip(h, {
                key: 'about',
                props: {
                  label: 'Where the map comes from',
                  text: `Parts come from ${stage}’s live plat.config.ts; the calls between them, from its traces over the range at the top.`,
                },
              }),
            ),
            h.div
              .class('map-zoom')
              .attrs({ role: 'group', 'aria-label': 'Zoom' })
              .children(
                IconButton(h, { icon: 'zoom-out', label: 'Zoom out', size: 'xs' }).on(
                  'click',
                  MapMessage.Zoomed({ by: 0.8 }),
                ),
                h.span
                  .class('map-zoom-now')
                  .children(drawn === undefined ? '100%' : `${Math.round(drawn.scale * 100)}%`),
                IconButton(h, { icon: 'zoom-in', label: 'Zoom in', size: 'xs' }).on(
                  'click',
                  MapMessage.Zoomed({ by: 1.25 }),
                ),
                IconButton(h, { icon: 'maximize-2', label: 'Fit the map', size: 'xs' }).on(
                  'click',
                  MapMessage.Zoomed({ by: 0 }),
                ),
              ),
          ],
        }),
        inspector,
        children: [
          h.div.class('map-main').children(
            failure === undefined
              ? null
              : h.div
                  .class('map-failed')
                  .children(
                    ErrorState(h, { key: 'failed', props: { title: 'Couldn’t load the map', failure } }),
                  ),
            notice === undefined
              ? null
              : h.div.class('map-notice').children(
                  'failure' in notice
                    ? ErrorState(h, {
                        key: 'notice',
                        props: { title: notice.title, failure: notice.failure, inline: true },
                      })
                    : Flash(h, { tone: 'info', children: [notice.text] }),
                ),
            model.phone
              ? view === undefined
                ? failure === undefined
                  ? listLoading(h, heldHeights(lanes))
                  : null
                : h.div
                    .key('list')
                    .class('map-phone')
                    .onMount(HoldsHeights({ key: lanes, parts: LANES }))
                    .children(
                      MapList(h, view, heldRooms(lanes, filling)),
                      undeclared.length === 0
                        ? null
                        : h.p.class('map-phone-undeclared').children(
                            'Not declared ',
                            ...undeclared.map((each) =>
                              h.a
                                .key(each.id)
                                .attrs({ href: href(each.id), 'data-item': each.id })
                                .children(each.name),
                            ),
                          ),
                    )
              : failure !== undefined
                ? null
                : h.div
                    .key('view')
                    .class('map-view')
                    .attrs({
                      role: 'group',
                      'aria-label': `Map of ${app} on ${stage}`,
                      'data-tracing': traced === undefined ? undefined : '',
                      'aria-busy': drawn === undefined ? 'true' : undefined,
                    })
                    .onMount(
                      HoldMap({
                        scale: drawn?.scale ?? 1,
                        shown: drawn?.shown ?? null,
                        cover: drawn?.cover ?? 0,
                      }).pipe(Mount.map((event): typeof MapMessage.Type => heard(event))),
                    )
                    .children(
                      drawn === undefined || view === undefined
                        ? canvasLoading(h)
                        : h.div
                            .key('sizer')
                            .class('map-sizer')
                            .style({
                              width: `${drawn.placed.width * drawn.scale + drawn.cover}px`,
                              height: `${drawn.height * drawn.scale}px`,
                            })
                            .children(
                              h.div
                                .class('map-scaled')
                                .style({
                                  // Unlike a transform, zoom sets the words at their own size: they stay
                                  // sharp.
                                  zoom: drawn.scale === 1 ? undefined : drawn.scale.toFixed(4),
                                })
                                .children(
                                  MapCanvas(h, {
                                    ...view,
                                    layout: drawn.layout,
                                    placed: drawn.placed,
                                    stretches: drawn.stretches,
                                    traced,
                                  }),
                                ),
                            ),
                    ),
            failure === undefined &&
              h.div
                .key('timeline')
                .class('contents')
                .children(
                  MapTimeline(h, {
                    key: 'timeline',
                    props: {
                      app,
                      stage,
                      here,
                      live: record?.currentDeployment,
                      edgeOnly: manifest !== undefined && manifest.web?.server === undefined,
                      served: parts?.figures.requests,
                    },
                  }),
                ),
          ),
        ],
      });
    },
  })
  .pipe(Component.provide([AnalyticsLive, DataLive, NodeCostsLive, ObserveLive, TracesLive, UsesLive]));

const heard = (event: typeof MapEvents.Type): typeof MapMessage.Type => {
  switch (event._tag) {
    case 'Resized':
      return MapMessage.Resized({ width: event.width, height: event.height });
    case 'Traced':
      return MapMessage.Traced({ part: event.part });
    case 'Zoomed':
    default:
      return MapMessage.Zoomed({ by: event.by });
  }
};

type Route = typeof MapRoute.Type;
const windowed = (route: Route, refreshMs: number) => ({
  app: route.params.app,
  stage: stageOf(route),
  window: windowArgs(timeOf(route), refreshMs),
});
const analyticsArgs = (route: Route, refreshMs: number) => ({
  ...windowed(route, refreshMs),
  res: resolutionOf(timeOf(route)),
});

const orderKey = (route: Route) => {
  const { range, from, to } = timeOf(route);
  return [route.params.app, stageOf(route), range, from, to].join();
};
const orderFor = (
  model: { readonly order: { readonly at: string; readonly ids: ReadonlyArray<string> } | null },
  route: Route,
) => (model.order?.at === orderKey(route) ? model.order.ids : undefined);

/** The part or wire to trace, if the map has it. */
const tracedIn = (parts: MapParts | undefined, id: string | null | undefined): string | undefined =>
  id != null &&
  parts !== undefined &&
  (parts.graph.nodes.some((node) => node.id === id) ||
    parts.graph.routes.some((route) => route.id === id) ||
    parts.graph.wires.some((wire) => wire.id === id))
    ? id
    : undefined;

const key = <M>(h: Html.H<M>, width: number, failing = false) =>
  h.svg
    .attrs({ width: '18', height: '8', 'aria-hidden': 'true' })
    .children(
      h.path
        .class('map-key')
        .attrs({ d: 'M0 4h18', 'stroke-width': String(width), 'data-failing': failing ? '' : undefined }),
    );

/** What the wires' widths and colours stand for. */
const legend = <M>(h: Html.H<M>, lens: Lens, parts: MapParts): ReadonlyArray<View.Content<M>> => {
  const { graph, figures } = parts;
  if (graph.wires.length === 0) return [];
  const most = Math.max(...graph.wires.map((wire) => wire.calls));
  return [
    lens === 'traffic'
      ? h.span
          .key('width')
          .attr('title', 'A wire is as wide as its calls, by their square root')
          .children(
            key(h, 1),
            h.span.children('Few'),
            key(h, 6),
            h.span.children(rateWords(most, figures.minutes)),
          )
      : h.span
          .key('plain')
          .children(key(h, 1.5), lens === 'latency' ? 'What a call takes, on average' : 'No errors'),
    h.span
      .key('failing')
      .attr('title', '1% of its calls or more')
      .children(key(h, 1.5, true), 'Failing'),
  ];
};

const costLegend = <M>(
  h: Html.H<M>,
  app: Route['params']['app'],
  here: Here,
  costs: MapReads['costs'],
): ReadonlyArray<View.Content<M>> => {
  const month = monthName(Date.now());
  const failure = failureOf(costs);
  return [
    AsyncResult.isSuccess(costs)
      ? h.span.key('cost').children(`${month} so far `, h.b.children(fmtUsd(costs.value.monthToDateUsd)))
      : failure === undefined
        ? h.span.key('cost').children(`${month} so far `, Skeleton(h, 'h-2.5 w-10'))
        : h.span.key('cost').children('Couldn’t load the cost'),
    QuietLink(h, pageHref(app, 'Cost', here), 'Cost').key('page'),
  ];
};

/** The map's lanes while it's read, in the places the layout gives them. */
const canvasLoading = <M>(h: Html.H<M>) =>
  h.div
    .key('loading')
    .class('map-loading')
    .children(
      [[88], [70], [246], [52, 52, 52], [52, 52, 52, 52]].map((heights, lane) =>
        h.div.key(String(lane)).children(
          Skeleton(h, 'h-2.5 w-12'),
          ...heights.map((height, i) =>
            h.div
              .key(String(i))
              .class('map-loading-node')
              .style({ height: `${height}px` })
              .children(Skeleton(h, 'h-2.5 w-20')),
          ),
        ),
      ),
    );

/** What a phone's map is made of, for its next load to take the same room: the timeline is under it. */
const LANES = '.map-list-lane, .map-phone-undeclared';

/** The lanes of an app with a few routes, jobs and collections, for its first visit. */
const USUAL_LANES = [134, 142, 430, 320, 290];

const listLoading = <M>(h: Html.H<M>, held: ReadonlyArray<number> | null) =>
  h.div
    .key('loading')
    .class('map-phone map-list')
    .attr('aria-busy', 'true')
    .children(
      (held ?? USUAL_LANES).map((height, i) =>
        h.div
          .key(String(i))
          .class('map-list-lane map-lane-held')
          .style({ height: `${height}px` })
          .children(
            h.span.class('map-list-label').children(Skeleton(h, 'h-2.5 w-14')),
            h.div.class('map-loading-node').children(Skeleton(h, 'h-2.5 w-24')),
          ),
      ),
    );
