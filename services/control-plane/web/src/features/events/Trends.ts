/**
 * Events over time: the busiest on one chart (a log scale by default, since
 * their counts run orders of magnitude apart), every event in a table with
 * its change from the period before and its trend, and the one picked there
 * broken down by one of its props.
 */
import { type EventsResponse, QueryResolution } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { bucketWord, resMs, sourceNote } from '#domain/analytics';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtNum, fmtPct } from '#domain/format';
import { markersOf } from '#domain/markers';
import { CATEGORICAL } from '#domain/series';
import type { TimeSearch } from '#domain/time';
import { drawnWindow } from '#domain/view';
import { mergeBuckets } from '../../charts/axis.ts';
import { ChartLegend, ChartSkeleton, LEGEND_SLOT_PX } from '../../charts/Legend.ts';
import type { ChartMarker } from '../../charts/overlay.ts';
import { settled, Sparkline, SPARKLINE_POINTS } from '../../charts/Sparkline.ts';
import { TimeChart } from '../../charts/TimeChart.ts';
import { ListDeployments } from '../../queries/deployments.ts';
import { GetEventPropNames, GetEventProps, ListEvents } from '../../queries/events.ts';
import { WindowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Badge, EmptyState, IconButton, Panel, Skeleton } from '../../ui/parts.ts';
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

const TrendsMessage = UiSchema.TaggedEnum({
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
  model: Schema.Struct({ scale: Schema.Literals(['log', 'linear']), sort: Schema.NullOr(Sort) }),
  message: TrendsMessage,
  events: TrendsEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    events: {
      query: ListEvents,
      args: ({ props }) => ({ app: props.app, stage: props.stage, window: props.window, res: props.res }),
    },
    deployments: { query: ListDeployments, args: ({ props }) => ({ app: props.app, stage: props.stage }) },
  },
}).make({
  // Events' counts run orders of magnitude apart: on a log scale the quiet ones aren't flat lines at 0.
  init: () => ({ scale: 'log' as const, sort: null }),
  update: ($, message) => {
    return TrendsMessage.match(message, {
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
                utc: h.reads.prefs.utc,
                markers,
              })
            : failure !== undefined
              ? h.div
                  .class('grid place-items-center')
                  .style({ height: `${TREND_HEIGHT + LEGEND_SLOT_PX}px` })
                  .children(h.p.class('t-secondary').attr('role', 'alert').children(failureMessage(failure)))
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
            description: 'Declared in plat.config.ts, and the platform’s own',
            flush: true,
            dimmed: AsyncResult.isSuccess(result) && result.waiting,
            children: [
              failure !== undefined && data === undefined
                ? h.p.class('t-secondary px-4 py-6').attr('role', 'alert').children(failureMessage(failure))
                : eventsTable(h, data, colors, model.sort ?? BY_COUNT, selected?.name),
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
    readonly utc: boolean;
    readonly markers: ReadonlyArray<ChartMarker>;
  },
) => {
  const names = byCount(data)
    .slice(0, CHARTED)
    .map((e) => e.name);
  if (names.length === 0) {
    return h.div
      .class('chart-empty')
      .style({ height: `${TREND_HEIGHT + LEGEND_SLOT_PX}px` })
      .children(
        'No events in this range. Track them with ',
        h.code.class('mono').children('track()'),
        ' from ',
        h.code.class('mono').children('@ericminassian/platform/client'),
        '.',
      );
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
  const now = Date.parse(data.to);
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

/** An event's change from the period before; one decimal down the column, so its figures line up. */
const change = (now: number, before: number): string => {
  if (!before) return now ? 'new' : '—';
  const c = (now - before) / before;
  if (Math.abs(c) < 0.0005) return '0.0%';
  return `${c > 0 ? '+' : '−'}${fmtPct(Math.abs(c), 1)}`;
};

const eventsTable = (
  h: Html.H<typeof TrendsMessage.Type>,
  data: EventsResponse | undefined,
  colors: ReadonlyMap<string, string>,
  sort: Sort,
  selected: string | undefined,
) => {
  if (data !== undefined && data.events.length === 0)
    return EmptyState(h, { title: 'No events in this range' });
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
          header('change', 'vs previous', true).class('w-28'),
          h.th.class('w-32 max-sm:hidden').children('Trend'),
        ),
      ),
      h.tbody.children(
        data === undefined
          ? Array.from({ length: 5 }, (_, i) =>
              h.tr
                .key(String(i))
                .attr('aria-busy', 'true')
                .children(
                  h.td.children(Skeleton(h, 'h-3.5').style({ width: `${[50, 35, 60, 25, 40][i]}%` })),
                  h.td.children(Skeleton(h, 'ml-auto h-3.5 w-10')),
                  h.td.children(Skeleton(h, 'ml-auto h-3.5 w-12')),
                  h.td.class('max-sm:hidden').children(Skeleton(h, 'h-3.5 w-24')),
                ),
            )
          : sorted.map((e) => {
              const open = TrendsMessage.ClickedEvent({ name: e.name });
              return h.tr
                .key(e.name)
                .attrs({
                  'data-clickable': '',
                  tabindex: '0',
                  'aria-selected': e.name === selected ? 'true' : 'false',
                })
                .on('click', open)
                .on('keydown', ({ key }) => (key === 'Enter' || key === ' ' ? open : undefined), {
                  preventDefault: true,
                })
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
                    .attrs({ 'data-numeric': '', 'data-secondary': '' })
                    .children(change(e.count, e.previous)),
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
              ? h.p.class('t-secondary').attr('role', 'alert').children(failureMessage(namesFailure))
              : h.div
                  .class('flex flex-col gap-4')
                  .attr('aria-busy', 'true')
                  .children(Skeleton(h, 'h-7 w-full'), valuesLoading(h))
            : shown === undefined
              ? EmptyState(h, {
                  title: `No props on ${name} in this range`,
                  children: [
                    'The app passes them to ',
                    h.code.class('mono').children('track()'),
                    ' after the event’s name.',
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
                  h.div
                    .class('event-prop-values scrollbar-thin')
                    .children(
                      AsyncResult.isSuccess(values)
                        ? propValues(h, values.value.rows, name, shown, values.waiting)
                        : valuesFailure !== undefined
                          ? h.p
                              .class('t-secondary')
                              .attr('role', 'alert')
                              .children(failureMessage(valuesFailure))
                          : valuesLoading(h),
                    ),
                ),
        ),
        note === '' ? null : h.footer.class('panel-footer t-small t-secondary').children(note),
      );
  },
});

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
  if (rows.length === 0) return EmptyState(h, { title: `No ${prop} on ${name} in this range` });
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
