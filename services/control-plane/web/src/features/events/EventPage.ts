/**
 * One event: how often it happened over the range and by how many people, split by one of its props;
 * that prop's values, each a press from being all the page counts; and the latest of them, each opening
 * the session it was in. The count over time is known from the events' list, so it's drawn at once and
 * the split lands in the same bars.
 */
import '../../styles/cards.css';
import {
  canNarrowTo,
  type EventPropNamesResponse,
  type EventPropsResponse,
  type EventSeriesResponse,
  type EventsResponse,
  EventWhere,
  SYSTEM_EVENTS,
} from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Router, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { answeredAt, bucketWord, resMs } from '#domain/analytics';
import { type ApiFailure, failureOf } from '#domain/errors';
import { fmtCount, fmtDateTime, fmtNum, fmtPct, relTime, visitorName } from '#domain/format';
import { markersOf } from '#domain/markers';
import { describeTime, zoomTo } from '#domain/time';
import { drawnWindow } from '#domain/view';
import { BarRows, BarRowsLoading } from '../../charts/BarRows.ts';
import { ChartFailed, ChartSkeleton } from '../../charts/Legend.ts';
import { TimeChart, type TimeChartArgs } from '../../charts/TimeChart.ts';
import { eventsHref, hereOf, sessionHref, stageOf, timeOf } from '../../links.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { GetEventPropNames, GetEventProps, GetEventSeries, ListEvents } from '../../queries/events.ts';
import { AppRoute } from '../../routes.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState, Unread } from '../../ui/ErrorState.ts';
import { ClearFilters, FilterChip, Segments } from '../../ui/Filters.ts';
import { awaited, heldBoxes, heldHeight, heldRoom, HoldsBoxes, HoldsHeights } from '../../ui/held.ts';
import { Icon } from '../../ui/Icon.ts';
import { ItemHeader } from '../../ui/ItemHeader.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { missing, NotFound } from '../../ui/NotFound.ts';
import { Page } from '../../ui/Page.ts';
import { Section, Skeleton } from '../../ui/parts.ts';
import { EVENTS_UNREAD, eventsArgs, NONE } from './parts.ts';
import { SYSTEM_EVENT_ABOUT } from './steps.ts';

const EventsRoute = AppRoute.subset(['Events']);

const HEIGHT = 180;
/** Props side by side; with more, a menu. */
const SEGMENTS = 4;
const VALUES = 12;
const LATEST = 10;

const EventPageMessage = UiSchema.TaggedEnum({
  PickedCount: { count: Schema.Literals(['events', 'users']) },
  PickedProp: { prop: Schema.String },
  PressedValue: { where: EventWhere },
  ClearedWhere: {},
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});
type Msg = typeof EventPageMessage.Type;
type H = Html.H<Msg>;

const isSystem = (name: string) => name.startsWith('$') || SYSTEM_EVENTS.some((each) => each === name);

export const EventPage = Html.component({
  name: 'EventPage',
  props: Schema.Struct({ route: EventsRoute, event: Schema.String }),
  model: Schema.Null,
  message: EventPageMessage,
  reads: { prefs: ConsoleKey },
  queries: {
    events: { query: ListEvents, args: ({ props, reads }) => eventsArgs(props.route, reads.prefs.refreshMs) },
    // Read from the lines themselves, so when asked and not on the auto-refresh.
    names: {
      query: GetEventPropNames,
      args: ({ props, reads }) => {
        const { app, stage, window } = eventsArgs(props.route, reads.prefs.refreshMs);
        return { app, stage, window: { ...window, live: 0 as const }, name: props.event };
      },
    },
    series: {
      query: GetEventSeries,
      args: ({ props: { route, event }, reads, queries }) => {
        const { where } = route.search;
        const by = where === undefined ? propOf(route.search.prop, queries.names) : undefined;
        // With no filter and the props still unread, what to split by isn't known: one read, not two.
        if (where === undefined && by === undefined && AsyncResult.isInitial(queries.names)) return undefined;
        const { window, ...scope } = eventsArgs(route, reads.prefs.refreshMs);
        return {
          ...scope,
          window: { ...window, live: 0 as const },
          name: event,
          ...(by === undefined ? {} : { by }),
          ...(where === undefined ? {} : { where }),
        };
      },
    },
    values: {
      query: GetEventProps,
      args: ({ props: { route, event }, reads, queries }) => {
        const prop = propOf(route.search.prop, queries.names);
        if (prop === undefined) return undefined;
        const { app, stage, window } = eventsArgs(route, reads.prefs.refreshMs);
        return { app, stage, window: { ...window, live: 0 as const }, name: event, prop };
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
    const patch = (
      search: Partial<typeof EventsRoute.Type.search>,
      history: 'push' | 'replace' = 'replace',
    ) => $.run(Router.patchSearch(EventsRoute, route, search, { history }).pipe(Command.asNoop));
    return EventPageMessage.match(message, {
      PickedCount: ({ count }) => patch({ count: count === 'users' ? 'users' : undefined }),
      PickedProp: ({ prop }) => patch({ prop }),
      PressedValue: ({ where }) => {
        const on = route.search.where;
        return patch({
          where: on?.prop === where.prop && on.value === where.value ? undefined : where,
        });
      },
      ClearedWhere: () => patch({ where: undefined }),
      ZoomedChart: ({ from, to }) => patch(zoomTo(from, to), 'push'),
    });
  },
  view: (h) => {
    const { route, event } = h.props;
    const { app } = route.params;
    const { where, count } = route.search;
    const stage = stageOf(route);
    const here = hereOf(route);
    const time = timeOf(route);
    const { events, names, series, values } = h.queries;
    const listed = AsyncResult.isSuccess(events)
      ? events.value.events.find((each) => each.name === event)
      : undefined;
    const prop = propOf(route.search.prop, names);
    const by = where === undefined ? prop : undefined;
    // Split by another prop, or narrowed to another value, it's no answer to this.
    const read =
      AsyncResult.isSuccess(series) &&
      series.value.by === by &&
      series.value.where?.prop === where?.prop &&
      series.value.where?.value === where?.value
        ? series.value
        : undefined;
    const other = AsyncResult.isSuccess(series) && read === undefined;
    if (
      AsyncResult.isSuccess(events) &&
      listed === undefined &&
      (read === undefined ? AsyncResult.isSuccess(names) && names.value.seen === 0 : read.count === 0)
    )
      return Page(h, {
        inPlace: true,
        children: NotFound(h, {
          title: missing(h, 'event', event, `on ${stage}`),
          body: 'Events lists what the app declares and what it tracked in this range.',
          action: { href: eventsHref(app, here), label: 'All events' },
        }),
      });
    const total = where === undefined ? (listed?.count ?? read?.count) : read?.count;
    const users = read?.users;
    // One value left over is said by its name; two or more are the others.
    const rest =
      AsyncResult.isSuccess(values) &&
      values.value.prop === prop &&
      values.value.rows.length === HUES.length + 1
        ? values.value.rows.at(-1)?.value
        : undefined;
    const parts =
      read !== undefined && where === undefined && count !== 'users' && (read.groups?.length ?? 0) > 0
        ? partsOf(read, rest)
        : undefined;
    // One value left over takes its name from the values: the split is named once both are read.
    const naming =
      where === undefined &&
      count !== 'users' &&
      (awaited(names) || (prop !== undefined && (other || awaited(series, values))));
    const head = `event-split:${app}/${stage}/${event}`;
    const said = (n: number | undefined, what: 'event' | 'user', unread: string, failed: boolean) =>
      n === undefined && !failed
        ? undefined
        : h.span
            .class('ev-figure')
            .children(
              n === undefined
                ? h.b.children(Unread(h, unread, what))
                : h.b.attr('title', n >= 1000 ? fmtCount(n) : undefined).children(fmtNum(n)),
              n === 1 ? ` ${what}` : ` ${what}s`,
            );
    const failed = AsyncResult.isFailure(series);
    return Page(h, {
      children: [
        ItemHeader(h, {
          title: event,
          noun: 'Event',
          held: `${app}/${stage}/events/${event}`,
          facts: isSystem(event)
            ? [h.span.children('Captured automatically'), h.span.children(SYSTEM_EVENT_ABOUT[event])]
            : [
                listed === undefined && AsyncResult.isInitial(events)
                  ? undefined
                  : h.span.children(
                      listed?.declared === false ? 'Tracked, but not in ' : 'Declared in ',
                      h.span.class('mono').children('plat.config.ts'),
                    ),
              ],
          usual: [150],
          actions: [
            h.span.class('ev-figures-of').children(describeTime(time, h.reads.prefs.utc)),
            said(total, 'event', EVENTS_UNREAD, failed && AsyncResult.isFailure(events)),
            said(users, 'user', 'Couldn’t load who did it', failed),
          ],
          likely: [null, 78, 70],
        }),
        h.section
          .class('panel ov-card')
          .attrs({ 'aria-label': 'Over time', 'data-part': 'event' })
          .children(
            h.header
              .class('ov-card-head ev-card-head')
              .style(heldRoom(head, naming))
              .onMount(HoldsHeights({ key: head, reading: naming }))
              .children(
                Segments(h, {
                  label: 'Count',
                  value: count ?? 'events',
                  choices: [
                    { value: 'events', label: 'Events' },
                    { value: 'users', label: 'Users' },
                  ],
                  onPick: (picked) => EventPageMessage.PickedCount({ count: picked }),
                }),
                where === undefined
                  ? prop === undefined || count === 'users'
                    ? null
                    : h.span.class('ev-by').children(`by ${prop}`)
                  : h.span.class('ev-where').children(
                      FilterChip(h, {
                        field: where.prop,
                        value: where.value,
                        mono: true,
                        onRemove: EventPageMessage.ClearedWhere(),
                      }),
                      ClearFilters(h, EventPageMessage.ClearedWhere()),
                    ),
                naming || parts !== undefined ? legend(h, head, naming ? undefined : parts) : null,
              ),
            h.div
              .class('ov-chart kept')
              .attr('data-dimmed', read !== undefined && series.waiting ? '' : undefined)
              .children(
                overTime(h, {
                  read,
                  parts,
                  events: AsyncResult.isSuccess(events) ? events.value : undefined,
                  event,
                  users: count === 'users',
                  where,
                  failure: failureOf(series),
                  time,
                  arrived: AsyncResult.isSuccess(series)
                    ? series.timestamp
                    : AsyncResult.isSuccess(events)
                      ? events.timestamp
                      : 0,
                  utc: h.reads.prefs.utc,
                  markers: AsyncResult.isSuccess(h.queries.deployments)
                    ? markersOf(h.queries.deployments.value)
                    : [],
                }),
              ),
          ),
        h.div.class('ev-pair').children(
          properties(h, {
            names,
            values,
            prop,
            where,
            read,
            of: listed?.count,
            held: `event-values:${app}/${stage}`,
          }),
          latest(h, names, (sid, ts) => sessionHref(app, here, sid, Date.parse(ts))),
        ),
      ],
    });
  },
});

/** The prop the page is split by: the address's, else the one the event's lines carry most. */
function propOf(
  asked: string | undefined,
  names: AsyncResult.AsyncResult<EventPropNamesResponse, unknown>,
): string | undefined {
  return asked ?? (AsyncResult.isSuccess(names) ? names.value.props[0]?.prop : undefined);
}

/** The three largest values by name, in the split's order; then the rest, and the lines without the prop. */
const HUES = ['var(--series-1)', 'var(--data-strong)', 'var(--data)'] as const;

interface Part {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly of: (bucket: EventSeriesResponse['series'][number]) => number;
}

const partsOf = (read: EventSeriesResponse, rest: string | undefined): ReadonlyArray<Part> => {
  const groups = read.groups ?? [];
  const named = groups.flatMap(({ value }, i) =>
    value === null
      ? []
      : [
          {
            key: `value:${value}`,
            label: value,
            color: HUES[i] ?? 'var(--data-other)',
            of: (bucket: EventSeriesResponse['series'][number]) => bucket.groups?.[i] ?? 0,
          },
        ],
  );
  const none = groups.findIndex(({ value }) => value === null);
  const grouped = groups.reduce((n, group) => n + group.count, 0);
  return [
    ...named,
    ...(read.count > grouped
      ? [
          {
            key: 'other',
            label: rest ?? 'Other',
            color: 'var(--data-other)',
            of: (bucket: EventSeriesResponse['series'][number]) =>
              Math.max(0, bucket.count - (bucket.groups ?? []).reduce((n, each) => n + each, 0)),
          },
        ]
      : []),
    ...(none === -1 || groups[none]!.count === 0
      ? []
      : [
          {
            key: 'none',
            label: NONE,
            color: 'var(--data-none)',
            of: (bucket: EventSeriesResponse['series'][number]) => bucket.groups?.[none] ?? 0,
          },
        ]),
  ];
};

const legend = (h: H, held: string, parts: ReadonlyArray<Part> | undefined) =>
  h.ul
    .class('legend ev-legend')
    .attr('aria-label', 'Legend')
    .onMount(HoldsBoxes({ key: held, reading: parts === undefined }))
    .children(
      parts === undefined
        ? (heldBoxes(held) ?? []).map(([width, height], at) =>
            h.li
              .key(`held:${at}`)
              .attr('aria-hidden', 'true')
              .class('flex items-center')
              .style({ width: `${width}px`, height: `${height}px` })
              .children(Skeleton(h, 'h-2.5 w-full')),
          )
        : parts.map(({ key, label, color }) =>
            h.li
              .key(key)
              .class('legend-item')
              .children(
                h.span.class('legend-swatch').attr('aria-hidden', 'true').style({ background: color }),
                label,
              ),
          ),
    );

const overTime = (
  h: H,
  o: {
    readonly read: EventSeriesResponse | undefined;
    readonly parts: ReadonlyArray<Part> | undefined;
    readonly events: EventsResponse | undefined;
    readonly event: string;
    readonly users: boolean;
    readonly where: EventWhere | undefined;
    readonly failure: ApiFailure | undefined;
    readonly time: ReturnType<typeof timeOf>;
    readonly arrived: number;
    readonly utc: boolean;
    readonly markers: ReturnType<typeof markersOf>;
  },
) => {
  const { read, parts, events, event, users, where } = o;
  // The list's counts, while the split is read (or if it can't be): the same buckets, whole.
  const whole = where === undefined && !users ? events : undefined;
  const data = read ?? whole;
  if (data === undefined)
    return o.failure === undefined
      ? ChartSkeleton(h, HEIGHT).key('reading')
      : ChartFailed(h, { height: HEIGHT, title: 'Couldn’t load the event', failure: o.failure }).key(
          'failed',
        );
  const one = {
    key: 'all',
    label: users ? 'Users' : where === undefined ? event : `${where.prop} = ${where.value}`,
    color: 'var(--data-strong)',
    values:
      read === undefined
        ? (whole?.series.map((bucket) => bucket.counts[event] ?? 0) ?? [])
        : read.series.map((bucket) => (users ? bucket.users : bucket.count)),
    counts: true,
  };
  const now = answeredAt(o.time, data.to, o.arrived);
  const args: TimeChartArgs = {
    timestamps: data.series.map((bucket) => Date.parse(bucket.t)),
    stepMs: resMs(data.res),
    // The largest value on top, nearest the eye: a stack is built from its last part up.
    series:
      parts === undefined || read === undefined
        ? [one]
        : parts.toReversed().map((part) => ({
            key: part.key,
            label: part.label,
            color: part.color,
            values: read.series.map(part.of),
            counts: true,
          })),
    kind: 'bar',
    topFirst: true,
    parted: true,
    unit: 'count',
    log: false,
    height: HEIGHT,
    minTop: 4,
    ariaLabel: `${users ? `People who did ${event}` : event}, per ${bucketWord(data.res)}`,
    markers: [...o.markers],
    utc: o.utc,
    window: drawnWindow(o.time, now),
    now,
    zoomable: true,
  };
  return TimeChart(h, args, {
    empty: where === undefined ? `No ${event} in this range` : `None with this ${where.prop} in this range`,
    onZoom: ({ from, to }) => EventPageMessage.ZoomedChart({ from, to }),
  });
};

const properties = (
  h: H,
  o: {
    readonly names: AsyncResult.AsyncResult<EventPropNamesResponse, ApiFailure>;
    readonly values: AsyncResult.AsyncResult<EventPropsResponse, ApiFailure>;
    readonly prop: string | undefined;
    readonly where: EventWhere | undefined;
    readonly read: EventSeriesResponse | undefined;
    /** How many there were in all, filters or none. */
    readonly of: number | undefined;
    readonly held: string;
  },
) => {
  const { names, values, prop, where, read } = o;
  const props = AsyncResult.isSuccess(names) ? names.value.props.map((each) => each.prop) : [];
  const known = prop === undefined || props.includes(prop) ? props : [prop, ...props];
  const failure = failureOf(names) ?? failureOf(values);
  const answer = AsyncResult.isSuccess(values) && values.value.prop === prop ? values.value : undefined;
  const pick =
    prop === undefined || known.length < 2
      ? undefined
      : known.length <= SEGMENTS
        ? [
            Segments(h, {
              label: 'Prop',
              value: prop,
              choices: known.map((each) => ({ value: each, label: each })),
              onPick: (each) => EventPageMessage.PickedProp({ prop: each }),
            }),
          ]
        : [
            MenuButton(h, {
              key: 'prop',
              props: {
                look: 'picker',
                size: 's',
                text: prop,
                label: `Prop: ${prop}`,
                align: 'end',
                entries: known.map((each) => ({ value: each, label: each, selected: each === prop })),
              },
              onEmit: { Picked: ({ value }) => EventPageMessage.PickedProp({ prop: value }) },
            }),
          ];
  return Section(h, {
    title: 'Properties',
    end: pick,
    children: [
      answer !== undefined
        ? h.div
            .key('values')
            .onMount(HoldsHeights({ key: o.held }))
            .class('kept')
            .attr('data-dimmed', values.waiting ? '' : undefined)
            .children(valueRows(h, answer, { where, read, of: o.of }))
        : failure !== undefined
          ? ErrorState(h, {
              key: 'values-error',
              props: { title: 'Couldn’t load the properties', inline: true, flush: true, failure },
            })
          : AsyncResult.isSuccess(names) && prop === undefined
            ? h.p
                .key('none')
                .class('tr-none')
                .children(names.value.seen === 0 ? 'None in this range.' : 'It’s tracked without any.')
            : h.div
                .key('reading')
                // As tall as the values were, however many bars that cuts off.
                .class('overflow-hidden')
                .style({ height: heldHeight(o.held) })
                .children(BarRowsLoading(h, 5)),
    ],
  });
};

/** A prop's values in the chart's order and colours: its largest by name, then the others, then none. */
const valueRows = (
  h: H,
  answer: EventPropsResponse,
  o: {
    readonly where: EventWhere | undefined;
    readonly read: EventSeriesResponse | undefined;
    readonly of: number | undefined;
  },
) => {
  const split = o.where === undefined ? o.read : undefined;
  const rows = answer.rows.slice(0, VALUES);
  const listed = answer.rows.reduce((n, row) => n + row.count, 0);
  const total = Math.max(o.of ?? listed, listed);
  const without = split?.groups?.find((group) => group.value === null)?.count ?? 0;
  const swatch = (color: string) =>
    h.span.class('legend-swatch').attr('aria-hidden', 'true').style({ background: color });
  const share = (n: number) => (total === 0 ? '' : fmtPct(n / total, 0));
  return BarRows(h, {
    label: `Values of ${answer.prop}`,
    rows: [
      ...rows.map((row, i) => ({
        key: row.value,
        name: row.value === '' ? '(empty)' : row.value,
        lead: swatch(HUES[i] ?? 'var(--data-other)'),
        title: `${canNarrowTo(row.value) ? 'Only ' : ''}${answer.prop} = ${row.value} (${fmtCount(row.count)})`,
        fixed: !canNarrowTo(row.value),
        value: row.count,
        figure: fmtNum(row.count),
        share: share(row.count),
        heading: i === HUES.length && rows.length > HUES.length + 1 ? 'Other' : undefined,
      })),
      ...(without === 0
        ? []
        : [
            {
              key: NONE,
              name: NONE,
              lead: swatch('var(--data-none)'),
              title: `Tracked without ${answer.prop} (${fmtCount(without)})`,
              value: without,
              figure: fmtNum(without),
              share: share(without),
              fixed: true,
            },
          ]),
    ],
    picked: o.where?.prop === answer.prop ? o.where.value : undefined,
    onPick: (value) => EventPageMessage.PressedValue({ where: { prop: answer.prop, value } }),
  });
};

/** The newest few, whatever the page is narrowed to: what one carries, and the session it was in. */
const latest = (
  h: H,
  names: AsyncResult.AsyncResult<EventPropNamesResponse, ApiFailure>,
  href: (sid: string, ts: string) => string,
) => {
  const failure = failureOf(names);
  const rows = AsyncResult.isSuccess(names) ? (names.value.latest ?? []).slice(0, LATEST) : undefined;
  return Section(h, {
    title: 'Latest',
    children: [
      rows !== undefined
        ? rows.length === 0
          ? h.p.key('none').class('tr-none').children('None in this range.')
          : h.ul
              .key('rows')
              .class('tr-lines')
              .attr('aria-label', 'Latest')
              .children(
                rows.map((row, i) => {
                  const inner = [
                    h.time
                      .class('t-secondary')
                      .attrs({ datetime: row.ts, title: fmtDateTime(row.ts) })
                      .children(relTime(row.ts)),
                    h.span
                      .class('tr-visit-who')
                      .children(
                        row.sid !== undefined
                          ? visitorName(row.sid, row.user)
                          : row.user !== undefined
                            ? visitorName('', row.user)
                            : 'Server',
                      ),
                    h.span
                      .class('ev-latest-props')
                      .children(
                        Object.entries(row.props ?? {}).map(([key, value]) =>
                          h.span
                            .key(key)
                            .children(h.span.class('t-secondary').children(`${key}: `), String(value)),
                        ),
                      ),
                  ];
                  return h.li.key(`${row.ts}:${i}`).children(
                    row.sid === undefined
                      ? h.div.class('tr-line-row ev-latest').children(...inner)
                      : h.a
                          .class('tr-line-row tr-visit ev-latest')
                          .attr('href', href(row.sid, row.ts))
                          .children(...inner, Icon(h, 'chevron-right', 's')),
                  );
                }),
              )
        : failure === undefined
          ? h.div
              .key('reading')
              .class('tr-lines')
              .attr('aria-busy', 'true')
              .children(
                Array.from({ length: 10 }, (_, i) =>
                  h.div
                    .key(String(i))
                    .class('tr-line-row')
                    .children(
                      Skeleton(h, 'h-2.5 w-12'),
                      Skeleton(h, 'h-2.5 w-20'),
                      Skeleton(h, 'h-2.5 w-40'),
                    ),
                ),
              )
          : ErrorState(h, {
              key: 'latest-error',
              props: { title: 'Couldn’t load the latest', inline: true, flush: true, failure },
            }),
    ],
  });
};
