/**
 * Events over time: the busiest on one chart (a log scale by default, since
 * their counts run orders of magnitude apart), every event in a table with
 * its change from the period before and its trend, and the one picked there
 * broken down by one of its props.
 */
import { type EventsResponse, QueryResolution } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Effect, Schema, Stream } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Command, Subscription, UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { answeredAt, bucketWord, resMs, sourceNote } from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { fmtNum } from '#domain/format';
import { markersOf } from '#domain/markers';
import { CATEGORICAL } from '#domain/series';
import type { TimeSearch } from '#domain/time';
import { drawnWindow } from '#domain/view';
import { mergeBuckets } from '../../charts/axis.ts';
import { ChartEmpty, ChartFailed, ChartLegend, ChartSkeleton, LEGEND_SLOT_PX } from '../../charts/Legend.ts';
import type { ChartMarker } from '../../charts/overlay.ts';
import { settled, Sparkline, SPARKLINE_POINTS } from '../../charts/Sparkline.ts';
import { TimeChart } from '../../charts/TimeChart.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { GetEventPropNames, GetEventProps, ListEvents } from '../../queries/events.ts';
import { stageMemory } from '../../queries/remembered.ts';
import { WindowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import {
  Badge,
  Delta,
  EmptyLoading,
  EmptyState,
  FailedRoom,
  IconButton,
  Panel,
  previousPeriod,
  Skeleton,
  SkeletonText,
} from '../../ui/parts.ts';
import { Row } from '../../ui/rows.ts';
import { SelectField } from '../../ui/SelectField.ts';
import { nextSort, Sort, SortHeader, sortedBy } from '../../ui/table.ts';
import { Segmented } from '../analytics/parts.ts';
import { EventText } from './steps.ts';

/** Lines on the trend chart: the busiest events (one per categorical colour), the rest stay in the table. */
const CHARTED = CATEGORICAL.length;

const TREND_HEIGHT = 220;

const byCount = (data: EventsResponse) => data.events.toSorted((a, b) => b.count - a.count);

/**
 * The charted events' colours: the busiest, each by its name's place among them (the app's own,
 * then the platform's `$` ones), so a colour stays with its event while their counts trade places.
 */
const chartColors = (data: EventsResponse): ReadonlyMap<string, string> => {
  const names = byCount(data)
    .slice(0, CHARTED)
    .map((e) => e.name)
    .toSorted((a, b) => Number(a.startsWith('$')) - Number(b.startsWith('$')) || a.localeCompare(b));
  return new Map(names.map((name, i) => [name, CATEGORICAL[i]!]));
};

const SCALES = [
  { value: 'log', label: 'Log' },
  { value: 'linear', label: 'Linear' },
] as const;

const TimeSearchSchema = Schema.Struct({
  range: Schema.optional(Schema.String),
  from: Schema.optional(Schema.Finite),
  to: Schema.optional(Schema.Finite),
});

/** The events a stage's table listed last time: its next load holds as many rows. */
const rowsMemory = stageMemory('event-rows', Schema.Finite);

const RememberRows = Command.make(
  'RememberEventRows',
  { args: { key: Schema.String, rows: Schema.Finite } },
  ({ key, rows }) => rowsMemory.write(key, rows),
);

const TrendsMessage = UiSchema.TaggedEnum({
  ReadRemembered: { rows: Schema.NullOr(Schema.Finite) },
  ChangedEvents: {},
  PickedScale: { scale: Schema.Literals(['log', 'linear']) },
  ClickedHeader: { column: Schema.String, numeric: Schema.Boolean },
  ClickedEvent: { name: Schema.String },
  PickedProp: { prop: Schema.String },
  ClosedProps: {},
  ZoomedChart: { from: Schema.Finite, to: Schema.Finite },
});

/** The table's own order, as the read answers: the most counted first. */
const BY_COUNT: Sort = { key: 'count', desc: true };

export const TrendsEvents = UiSchema.TaggedEnum({
  /** The event broken down by a prop, or none. */
  Selected: { event: Schema.NullOr(Schema.String) },
  PickedProp: { prop: Schema.String },
  Zoomed: { from: Schema.Finite, to: Schema.Finite },
});

export const Trends = Html.component({
  name: 'EventTrends',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: TimeSearchSchema,
    window: WindowArgs,
    res: QueryResolution,
    event: Schema.optional(Schema.String),
    prop: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    scale: Schema.Literals(['log', 'linear']),
    sort: Schema.NullOr(Sort),
    /** The rows the stage's table listed last time; null before it's read, or on a first visit. */
    remembered: Schema.NullOr(Schema.Finite),
  }),
  message: TrendsMessage,
  events: TrendsEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    events: {
      query: ListEvents,
      args: ({ props }) => ({ app: props.app, stage: props.stage, window: props.window, res: props.res }),
      onChange: () => TrendsMessage.ChangedEvents(),
    },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
  },
}).make({
  // Events' counts run orders of magnitude apart: on a log scale the quiet ones aren't flat lines at 0.
  init: () => ({ scale: 'log' as const, sort: null, remembered: null }),
  subscriptions: ({ props }) => [
    Subscription.make('remembered', `${props.app}/${props.stage}`, (key) =>
      Stream.fromEffect(Effect.sync(() => TrendsMessage.ReadRemembered({ rows: rowsMemory.read(key) }))),
    ),
  ],
  update: ($, message) => {
    return TrendsMessage.match(message, {
      ReadRemembered: (msg) => ($.model.remembered === null ? $.evolve({ remembered: msg.rows }) : $.model),
      ChangedEvents: () => {
        const result = $.queries.events;
        if (!AsyncResult.isSuccess(result)) return $.model;
        const rows = result.value.events.length;
        return rows === $.model.remembered
          ? $.model
          : $.evolve({ remembered: rows }).run(
              RememberRows.make({ key: `${$.props.app}/${$.props.stage}`, rows }).pipe(Command.asNoop),
            );
      },
      PickedScale: (msg) => $.evolve({ scale: msg.scale }),
      ClickedHeader: (msg) =>
        $.evolve({ sort: (sort) => nextSort(sort ?? BY_COUNT, msg.column, msg.numeric) }),
      ClickedEvent: (msg) =>
        $.emit(TrendsEvents.Selected({ event: msg.name === $.props.event ? null : msg.name })),
      PickedProp: (msg) => $.emit(TrendsEvents.PickedProp({ prop: msg.prop })),
      ClosedProps: () => $.emit(TrendsEvents.Selected({ event: null })),
      ZoomedChart: (msg) => $.emit(TrendsEvents.Zoomed({ from: msg.from, to: msg.to })),
    });
  },
  view: (h, model) => {
    const result = h.queries.events;
    const data = AsyncResult.isSuccess(result) ? result.value : undefined;
    const failure = failureOf(result);
    const colors = data === undefined ? new Map<string, string>() : chartColors(data);
    const selected = data?.events.find((e) => e.name === h.props.event);
    const markers = AsyncResult.isSuccess(h.queries.deployments)
      ? markersOf(h.queries.deployments.value)
      : [];
    return h.div.class('contents').children(
      Panel(h, {
        title: 'Over time',
        // The buckets of the answer on screen (a kept one keeps its own until the new one arrives).
        description: `The busiest events, per ${bucketWord(data?.res ?? h.props.res)}`,
        dimmed: AsyncResult.isSuccess(result) && result.waiting,
        actions: [
          Segmented(h, {
            label: 'Scale',
            value: model.scale,
            options: SCALES,
            onPick: (scale) => TrendsMessage.PickedScale({ scale }),
          }),
        ],
        children: [
          data !== undefined
            ? trendChart(h, data, colors, {
                log: model.scale === 'log',
                highlight: selected?.name,
                time: h.props.time,
                arrived: AsyncResult.isSuccess(result) ? result.timestamp : Date.parse(data.to),
                utc: h.reads.prefs.utc,
                markers,
              })
            : failure !== undefined
              ? // The events' read, said once, first on screen, with Retry: the table under it keeps its room quietly.
                ChartFailed(h, {
                  height: TREND_HEIGHT + LEGEND_SLOT_PX,
                  title: "Couldn't load the events",
                  failure,
                })
              : ChartSkeleton(h, TREND_HEIGHT + LEGEND_SLOT_PX),
        ],
      }),
      h.div
        .class(
          'grid grid-cols-1 items-start gap-4',
          selected !== undefined && 'wide:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]',
        )
        .children(
          Panel(h, {
            title: 'Events',
            description: "Declared in plat.config.ts, and the platform's own",
            flush: true,
            dimmed: AsyncResult.isSuccess(result) && result.waiting,
            children: [
              failure !== undefined && data === undefined
                ? // The room the table took while it was read, so the cards under it stay put; the
                  // chart above says the read failed.
                  FailedRoom(h, tableRoom(model.remembered ?? HELD_ROWS))
                : data === undefined && model.remembered === 0
                  ? EmptyLoading(h)
                  : eventsTable(
                      h,
                      data,
                      colors,
                      model.sort ?? BY_COUNT,
                      selected?.name,
                      previousPeriod(h.props.time),
                      model.remembered ?? HELD_ROWS,
                    ),
            ],
          }),
          selected === undefined
            ? null
            : EventProps(h, {
                key: `props:${selected.name}`,
                props: {
                  app: h.props.app,
                  stage: h.props.stage,
                  // Read when asked: a prop's values come from Logs Insights, not on the auto-refresh.
                  window: { ...h.props.window, live: 0 },
                  name: selected.name,
                  ...(h.props.prop === undefined ? {} : { prop: h.props.prop }),
                },
                onEmit: {
                  PickedProp: ({ prop }) => TrendsMessage.PickedProp({ prop }),
                  Closed: () => TrendsMessage.ClosedProps(),
                },
              }),
        ),
    );
  },
});

const trendChart = (
  h: Html.H<typeof TrendsMessage.Type>,
  data: EventsResponse,
  colors: ReadonlyMap<string, string>,
  options: {
    readonly log: boolean;
    /** The table's open event, brought forward. */
    readonly highlight: string | undefined;
    readonly time: TimeSearch;
    /** When the answer arrived, by the console's clock (`answeredAt`). */
    readonly arrived: number;
    readonly utc: boolean;
    readonly markers: ReadonlyArray<ChartMarker>;
  },
) => {
  const names = byCount(data)
    .slice(0, CHARTED)
    .map((e) => e.name);
  if (names.length === 0) {
    return ChartEmpty(h, {
      height: TREND_HEIGHT + LEGEND_SLOT_PX,
      message: [
        'No events in this range. Track them with ',
        h.code.children('track()'),
        ' from ',
        h.code.children('@ericminassian/platform/client'),
        '.',
      ],
    });
  }
  const lines = names.map((name) => ({
    key: name,
    id: name,
    label: name,
    color: colors.get(name) ?? 'var(--chart-neutral)',
    values: data.series.map((p) => p.counts[name] ?? 0),
    // A count: the bucket still counting is drawn faint (the tooltip says "so far").
    counts: true,
  }));
  const forward =
    options.highlight !== undefined && colors.has(options.highlight) ? options.highlight : undefined;
  const now = answeredAt(options.time, data.to, options.arrived);
  return h.div.class('min-w-0').children(
    ChartLegend(h, { items: lines, line: true, highlight: forward }),
    TimeChart(
      h,
      {
        timestamps: data.series.map((p) => Date.parse(p.t)),
        stepMs: resMs(data.res),
        series: lines,
        kind: 'line',
        unit: 'count',
        log: options.log,
        height: TREND_HEIGHT,
        minTop: 4,
        ...(forward === undefined ? {} : { highlight: forward }),
        ariaLabel: 'Events over time',
        markers: options.markers,
        utc: options.utc,
        window: drawnWindow(options.time, now),
        now,
        zoomable: true,
      },
      { empty: 'No events in this range', onZoom: ({ from, to }) => TrendsMessage.ZoomedChart({ from, to }) },
    ),
  );
};

/** The rows the table holds while it's read on a first visit. */
const HELD_ROWS = 5;

/**
 * The room the table takes while it's read, px: its head (34) and as many rows as it holds, each
 * as tall as its sparkline (37; 36 where the trend's column drops out), the last without its
 * hairline; or its empty state's (140).
 */
const tableRoom = (rows: number) =>
  rows === 0 ? { wide: 140, narrow: 140 } : { wide: 34 + rows * 37 - 1, narrow: 34 + rows * 36 - 1 };

/** Event names' shapes while they're read. */
const EVENTS_LIKE = ['$pageview', 'item.saved', 'source.added', 'search.run', 'digest.sent'];

const eventsTable = (
  h: Html.H<typeof TrendsMessage.Type>,
  data: EventsResponse | undefined,
  colors: ReadonlyMap<string, string>,
  sort: Sort,
  selected: string | undefined,
  against: string,
  /** The rows held while the events are read. */
  held: number,
) => {
  if (data !== undefined && data.events.length === 0)
    return EmptyState(h, { icon: 'activity', title: 'No events in this range' });
  const header = (column: string, label: string, numeric: boolean) =>
    SortHeader(h, {
      key: column,
      label,
      numeric,
      sort,
      onSort: TrendsMessage.ClickedHeader({ column, numeric }),
    });
  const rows = (() => {
    if (data === undefined) return [];
    const ranked = byCount(data);
    // A trend, not every bucket: merged to about a sparkline's points, and only the buckets that are over.
    const merged = mergeBuckets(
      {
        timestamps: data.series.map((p) => Date.parse(p.t)),
        stepMs: resMs(data.res),
        values: ranked.map((e) => data.series.map((p) => p.counts[e.name] ?? 0)),
      },
      SPARKLINE_POINTS,
    );
    const now = Date.parse(data.to);
    return ranked.map((e, i) => ({
      ...e,
      trend: settled(merged.values[i] ?? [], merged.timestamps, merged.stepMs, now),
      color: colors.get(e.name),
    }));
  })();
  const sorted = sortedBy(rows, sort, (r, column) =>
    column === 'name'
      ? r.name
      : column === 'count'
        ? r.count
        : r.previous
          ? (r.count - r.previous) / r.previous
          : Number.POSITIVE_INFINITY,
  );
  return h.table
    .class('tbl table-fixed')
    .attr('aria-label', 'Events')
    .children(
      h.thead.children(
        h.tr.children(
          header('name', 'Event', false),
          header('count', 'Count', true).class('w-24'),
          header('change', 'Change', true).class('w-28').attr('title', `vs ${against}`),
          h.th.class('w-32 max-sm:hidden').children('Trend'),
        ),
      ),
      h.tbody.children(
        data === undefined
          ? // Each cell's words in its element and the sparkline's height, so a row is as tall as it will be.
            Array.from({ length: held }, (_, i) =>
              h.tr
                .key(String(i))
                .attr('aria-busy', 'true')
                .children(
                  h.td
                    .attr('data-truncate', '')
                    .children(
                      h.span
                        .class('flex min-w-0 items-center gap-2')
                        .children(
                          h.span.class('legend-swatch shrink-0').attr('aria-hidden', 'true'),
                          h.span
                            .class('mono event-text truncate')
                            .children(SkeletonText(h, EVENTS_LIKE[i % EVENTS_LIKE.length]!)),
                        ),
                    ),
                  h.td.attr('data-numeric', '').children(SkeletonText(h, '1.2K')),
                  // Its arrow and its words, as a change is drawn: its line is a touch taller than words.
                  h.td
                    .attr('data-numeric', '')
                    .children(
                      h.span
                        .class('delta')
                        .attr('aria-hidden', 'true')
                        .children(Skeleton(h, 'size-3'), SkeletonText(h, '12%')),
                    ),
                  h.td
                    .class('max-sm:hidden')
                    .children(h.span.class('flex h-5 items-center').children(Skeleton(h, 'h-3.5 w-24'))),
                ),
            )
          : sorted.map((e) => {
              return Row(h, {
                open: TrendsMessage.ClickedEvent({ name: e.name }),
                selected: e.name === selected,
              })
                .key(e.name)
                .children(
                  h.td.attr('data-truncate', '').children(
                    h.span.class('flex min-w-0 items-center gap-2').children(
                      // Its line's key; an event off the chart keeps the room, so the names line up.
                      h.span
                        .class('legend-swatch shrink-0')
                        .attr('aria-hidden', 'true')
                        .style({ background: e.color ?? 'transparent' }),
                      EventText(h, e.name),
                      e.declared ? null : Badge(h, 'Not declared'),
                    ),
                  ),
                  h.td.attr('data-numeric', '').children(fmtNum(e.count)),
                  h.td
                    .attr('data-numeric', '')
                    .children(Delta(h, { now: e.count, before: e.previous, better: 'none', against })),
                  h.td
                    .class('max-sm:hidden')
                    .children(Sparkline(h, e.trend, { width: 96, color: e.color ?? 'var(--chart-neutral)' })),
                );
            }),
      ),
    );
};

// ---------------------------------------------------------------------------
// One event by a prop
// ---------------------------------------------------------------------------

const PropsMessage = UiSchema.TaggedEnum({ PickedProp: { prop: Schema.String }, ClickedClose: {} });
const PropsEvents = UiSchema.TaggedEnum({ PickedProp: { prop: Schema.String }, Closed: {} });

/** How often each value of one of an event's props came; the prop is the URL's, else the one most lines carry. */
const EventProps = Html.component({
  name: 'EventProps',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    window: WindowArgs,
    name: Schema.String,
    prop: Schema.optional(Schema.String),
  }),
  model: Schema.Null,
  message: PropsMessage,
  events: PropsEvents,
  queries: {
    names: {
      query: GetEventPropNames,
      args: ({ props }) => ({ app: props.app, stage: props.stage, window: props.window, name: props.name }),
    },
    values: {
      query: GetEventProps,
      args: ({ props, queries }) => {
        const prop =
          props.prop ??
          (AsyncResult.isSuccess(queries.names) ? queries.names.value.props[0]?.prop : undefined);
        return prop === undefined
          ? undefined
          : { app: props.app, stage: props.stage, window: props.window, name: props.name, prop };
      },
    },
  },
}).make({
  init: () => null,
  update: ($, message) =>
    message._tag === 'PickedProp'
      ? $.emit(PropsEvents.PickedProp({ prop: message.prop }))
      : $.emit(PropsEvents.Closed()),
  view: (h) => {
    const { name } = h.props;
    const names = h.queries.names;
    const values = h.queries.values;
    const known = AsyncResult.isSuccess(names) ? names.value : undefined;
    const shown = h.props.prop ?? known?.props[0]?.prop;
    const namesFailure = failureOf(names);
    const valuesFailure = failureOf(values);
    // How the values were read, at the panel's foot; not under a failure or the "no props" state.
    const note =
      (namesFailure !== undefined && known === undefined) ||
      valuesFailure !== undefined ||
      (known !== undefined && shown === undefined)
        ? ''
        : sourceNote('insights', AsyncResult.isSuccess(values) ? values.value.sampled : undefined);
    // A prop from the URL that the latest lines don't carry stays pickable.
    const props =
      known === undefined || shown === undefined
        ? []
        : known.props.some((p) => p.prop === shown)
          ? known.props
          : [{ prop: shown, count: 0 }, ...known.props];
    return h.section
      .class('panel event-props')
      .attr('aria-label', `By prop · ${name}`)
      .children(
        h.header
          .class('panel-header')
          .children(
            h.div
              .class('panel-heading')
              .children(
                h.h2
                  .class('panel-title flex min-w-0 items-center gap-1.5')
                  .children(h.span.class('shrink-0').children('By prop ·'), EventText(h, name)),
                h.p.class('panel-description').children('How often each value of one of its props came'),
              ),
            IconButton(h, { icon: 'close', label: 'Close the props', size: 's' }).on(
              'click',
              PropsMessage.ClickedClose(),
            ),
          ),
        h.div.class('panel-body flex min-h-0 flex-1 flex-col gap-4').children(
          known === undefined
            ? namesFailure !== undefined
              ? ErrorState(h, {
                  key: 'names-error',
                  props: {
                    title: "Couldn't load its props",
                    inline: true,
                    // The picker's and the values' room while they were read.
                    height: PICKER_PX + 16 + VALUES_PX,
                    failure: namesFailure,
                  },
                })
              : h.div
                  .class('flex flex-col gap-4')
                  .attr('aria-busy', 'true')
                  .children(Skeleton(h, 'h-7 w-full'), valuesLoading(h))
            : shown === undefined
              ? EmptyState(h, {
                  icon: 'list-view',
                  title: `No props on ${name} in this range`,
                  children: [
                    'The app passes them to ',
                    h.code.class('mono').children('track()'),
                    " after the event's name.",
                  ],
                })
              : h.div.class('flex min-h-0 flex-1 flex-col gap-4').children(
                  SelectField(h, {
                    key: 'prop',
                    props: {
                      label: 'Prop',
                      value: shown,
                      size: 's',
                      options: props.map((p) => ({
                        value: p.prop,
                        label: p.prop,
                        mono: true,
                        group: `On its latest ${fmtNum(known.seen)}`,
                        detail: fmtNum(p.count),
                      })),
                    },
                    onEmit: { Picked: ({ value }) => PropsMessage.PickedProp({ prop: value }) },
                  }),
                  h.div.class('event-prop-values scrollbar-thin').children(
                    AsyncResult.isSuccess(values)
                      ? propValues(h, values.value.rows, name, shown, values.waiting)
                      : valuesFailure !== undefined
                        ? ErrorState(h, {
                            key: 'values-error',
                            props: {
                              title: "Couldn't load the values",
                              inline: true,
                              height: VALUES_PX,
                              failure: valuesFailure,
                            },
                          })
                        : valuesLoading(h),
                  ),
                ),
        ),
        note === '' ? null : h.footer.class('panel-footer t-small t-secondary').children(note),
      );
  },
});

/** The prop's picker, and the four rows of values held while they're read, px. */
const PICKER_PX = 28;
const VALUES_PX = 4 * 32;

const valuesLoading = <M>(h: Html.H<M>) =>
  h.div
    .class('flex flex-col')
    .attr('aria-busy', 'true')
    .children(
      [90, 64, 42, 28].map((w) =>
        h.div
          .key(String(w))
          .class('flex h-8 items-center')
          .children(Skeleton(h, 'h-6').style({ width: `${w}%` })),
      ),
    );

const propValues = <M>(
  h: Html.H<M>,
  rows: ReadonlyArray<{ readonly value: string; readonly count: number }>,
  name: string,
  prop: string,
  waiting: boolean,
) => {
  if (rows.length === 0)
    return EmptyState(h, { icon: 'list-view', title: `No ${prop} on ${name} in this range` });
  const max = Math.max(1, ...rows.map((r) => r.count));
  return h.ul
    .class('flex flex-col transition-opacity', waiting && 'opacity-60')
    .attrs({ 'aria-label': `${name} by ${prop}`, 'aria-busy': waiting ? 'true' : undefined })
    .children(
      rows.map((r) =>
        h.li
          .key(`v:${r.value}`)
          .class('prop-value')
          .children(
            h.span
              .class('breakdown-bar')
              .attr('aria-hidden', 'true')
              .style({ width: `${Math.max(1.5, (r.count / max) * 100)}%` }),
            r.value === ''
              ? h.span.class('t-secondary relative').children('(empty)')
              : h.span.class('mono relative truncate').attr('title', r.value).children(r.value),
            h.span.class('relative text-right tabular').children(fmtNum(r.count)),
          ),
      ),
    );
};
