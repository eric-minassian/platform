/**
 * Breakdown cards: each value of a dimension a row with a bar of its share,
 * or, for a dimension of a few values (devices), one bar split between them.
 * Clicking a value filters the whole page by it; clicking it again takes the
 * filter off. Another range, filter or tab keeps the last rows on screen,
 * dimmed, until its own arrive.
 */
import {
  AnalyticsDimension,
  AnalyticsFilters,
  type BreakdownResponse,
  type BreakdownRow,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { DIMENSION_LABELS } from '#domain/analytics';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtNum, fmtPct } from '#domain/format';
import { CATEGORICAL } from '#domain/series';
import { filtersArg, GetBreakdown } from '../../queries/analytics.ts';
import { WindowArgs } from '../../queries/window.ts';
import { Button, Skeleton } from '../../ui/parts.ts';
import { Segmented, ValueText, valueLabel } from './parts.ts';

type Count = 'views' | 'visitors' | 'sessions';

const COUNT_LABEL: Record<Count, string> = { views: 'Views', visitors: 'Visitors', sessions: 'Sessions' };

/** Which count a dimension's rows lead with: views for pages, sessions for entries, visitors otherwise. */
const PREFERRED: Record<'page' | 'entry' | 'other', readonly Count[]> = {
  page: ['views', 'visitors', 'sessions'],
  entry: ['sessions', 'visitors', 'views'],
  other: ['visitors', 'sessions', 'views'],
};

const countOf = (by: AnalyticsDimension, rows: readonly BreakdownRow[]): Count => {
  const order = PREFERRED[by === 'page' || by === 'entry' ? by : 'other'];
  return order.find((c) => rows.some((r) => r[c] !== undefined)) ?? order[0]!;
};

/** A row's height, px (`.breakdown-row`): the card's rows scroll in the room of the first `shown`. */
const ROW_PX = 32;

const Tab = Schema.Struct({ value: Schema.String, label: Schema.String });

const scope = {
  app: AppName,
  stage: StageName,
  window: WindowArgs,
  f: AnalyticsFilters,
};

const BreakdownMessage = UiSchema.TaggedEnum({
  PickedTab: { tab: Schema.String },
  ClickedRow: { dim: AnalyticsDimension, value: Schema.String },
  ClickedShowAll: { dim: AnalyticsDimension },
});

export const BreakdownEvents = UiSchema.TaggedEnum({
  PickedTab: { tab: Schema.String },
  /** Filter the page by the value, or take its filter off. */
  Toggled: { dim: AnalyticsDimension, value: Schema.String },
});

export const BreakdownCard = Html.component({
  name: 'BreakdownCard',
  props: Schema.Struct({
    ...scope,
    /** The card's name; its title too when it has one tab. */
    title: Schema.String,
    tabs: Schema.Array(Tab),
    tab: Schema.String,
    /** The dimension the rows are of (a tab can cover several, chosen in the `actions` slot). */
    by: AnalyticsDimension,
    /** Rows shown before "Show all". */
    shown: Schema.Finite,
    /** Stretches to its column's height (a card under another). */
    grow: Schema.optional(Schema.Boolean),
  }),
  model: Schema.Struct({
    /** The dimension whose rows are all shown; another tab starts at the top rows again. */
    all: Schema.NullOr(AnalyticsDimension),
  }),
  message: BreakdownMessage,
  events: BreakdownEvents,
  slots: ['actions'],
  queries: {
    rows: {
      query: GetBreakdown,
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        window: props.window,
        by: props.by,
        ...filtersArg(props.f),
      }),
    },
  },
}).make({
  init: () => ({ all: null }),
  update: ($, message) => {
    return BreakdownMessage.match(message, {
      PickedTab: (msg) => $.emit(BreakdownEvents.PickedTab({ tab: msg.tab })),
      ClickedRow: (msg) => $.emit(BreakdownEvents.Toggled({ dim: msg.dim, value: msg.value })),
      ClickedShowAll: (msg) => $.evolve({ all: (all) => (all === msg.dim ? null : msg.dim) }),
    });
  },
  view: (h, model) => {
    const { title, tabs, tab, shown } = h.props;
    const result = h.queries.rows;
    return h.section
      .class('panel breakdown', h.props.grow && 'flex-1')
      .attr('aria-label', title)
      .children(
        h.header.class('breakdown-header').children(
          h.h2
            .class('panel-title min-w-0 truncate')
            .children(tabs.length > 1 ? (tabs.find((t) => t.value === tab)?.label ?? title) : title),
          h.div.class('flex items-center gap-1.5').children(
            h.slots.actions,
            tabs.length > 1
              ? Segmented(h, {
                  label: title,
                  value: tab,
                  options: tabs,
                  onPick: (next) => BreakdownMessage.PickedTab({ tab: next }),
                })
              : null,
          ),
        ),
        AsyncResult.isSuccess(result)
          ? rows(h, result.value, {
              shown,
              all: model.all === result.value.by,
              active: h.props.f.find((f) => f.dim === result.value.by)?.value,
              waiting: result.waiting,
            })
          : AsyncResult.isFailure(result)
            ? h.p
                .class('t-secondary flex flex-1 items-center justify-center px-4 py-8')
                .attr('role', 'alert')
                .children(failure(result))
            : rowsLoading(h, shown),
      );
  },
});

const failure = (result: AsyncResult.AsyncResult<unknown, Parameters<typeof failureMessage>[0]>) => {
  const f = failureOf(result);
  return f === undefined ? "This breakdown couldn't be read." : failureMessage(f);
};

/** The column header's line, then the rows as they will sit, and the "Show all" line. */
const rowsLoading = <M>(h: Html.H<M>, shown: number) =>
  h.div
    .class('flex flex-1 flex-col pb-1')
    .attr('aria-busy', 'true')
    .children(
      h.div.class('flex h-9 items-end px-4 pb-1.5').children(Skeleton(h, 'h-3 w-20')),
      h.div.class('flex flex-col px-2').children(
        Array.from({ length: shown }, (_, i) =>
          h.div
            .key(String(i))
            .class('flex items-center px-2')
            .style({ height: `${ROW_PX}px` })
            .children(Skeleton(h, 'h-6').style({ width: `${92 - i * 9}%` })),
        ),
      ),
    );

const rows = (
  h: Html.H<typeof BreakdownMessage.Type>,
  response: BreakdownResponse,
  options: {
    readonly shown: number;
    readonly all: boolean;
    readonly active: string | undefined;
    readonly waiting: boolean;
  },
) => {
  const by = response.by;
  const list = response.rows;
  const count = countOf(by, list);
  // Bounces exist only where the take-back line names the dimension; elsewhere the column is left out.
  const bounces = list.some((r) => r.bounces !== undefined && r.sessions !== undefined);
  const max = Math.max(1, ...list.map((r) => r[count] ?? 0));
  if (list.length === 0) {
    return h.p
      .class('t-secondary flex flex-1 items-center justify-center px-4 py-8')
      .children('Nothing in this range');
  }
  const { shown, all, active } = options;
  return h.div
    .class('flex flex-1 flex-col pb-1 transition-opacity', options.waiting && 'opacity-60')
    .attrs({ 'aria-busy': options.waiting ? 'true' : undefined })
    .style({ '--rows-room': `${shown * ROW_PX}px` })
    .children(
      h.div
        .class('breakdown-columns')
        .attrs({ 'aria-hidden': 'true', 'data-bounces': bounces ? '' : undefined })
        .children(
          h.span(DIMENSION_LABELS[by]),
          h.span.class('text-right').children(COUNT_LABEL[count]),
          bounces ? h.span.class('text-right').children('Bounce') : null,
        ),
      // All of them scroll in the room of the first `shown`: the card keeps its height, and its neighbour's.
      h.div.class('breakdown-scroll scrollbar-thin').children(
        h.ul
          .class('flex flex-col px-2')
          .attr('aria-label', `${DIMENSION_LABELS[by]} by ${COUNT_LABEL[count].toLowerCase()}`)
          .children(
            (all ? list : list.slice(0, shown)).map((r) => {
              const n = r[count] ?? 0;
              const on = active === r.value;
              const rate = r.bounces !== undefined && r.sessions ? r.bounces / r.sessions : undefined;
              return h.li.key(`v:${r.value}`).children(
                h.button
                  .class('breakdown-row')
                  .attrs({
                    type: 'button',
                    'aria-pressed': on ? 'true' : 'false',
                    title: on ? 'Remove this filter' : `Show only ${valueLabel(by, r.value)}`,
                    'data-bounces': bounces ? '' : undefined,
                  })
                  .on('click', BreakdownMessage.ClickedRow({ dim: by, value: r.value }))
                  .children(
                    h.span
                      .class('breakdown-bar')
                      .attr('aria-hidden', 'true')
                      .style({ width: `${Math.max(1.5, (n / max) * 100)}%` }),
                    ValueText(h, by, r.value),
                    h.span.class('relative text-right tabular').children(fmtNum(n)),
                    bounces
                      ? h.span
                          .class('t-secondary relative text-right tabular')
                          .children(rate === undefined ? '—' : fmtPct(rate, 0))
                      : null,
                  ),
              );
            }),
          ),
      ),
      list.length > shown
        ? h.div.class('breakdown-more').children(
            Button(h, { variant: 'link', size: 's' })
              .attr('aria-expanded', all ? 'true' : 'false')
              .on('click', BreakdownMessage.ClickedShowAll({ dim: by }))
              .children(all ? `Top ${shown}` : `Show all ${list.length}`),
          )
        : null,
    );
};

/** Devices the platform tells apart, in the order their colours follow (a colour stays with its device). */
const DEVICES = ['desktop', 'mobile', 'tablet'];

const deviceColor = (value: string): string => {
  const i = DEVICES.indexOf(value);
  return i >= 0 ? CATEGORICAL[i]! : 'var(--chart-neutral)';
};

const DeviceMessage = UiSchema.TaggedEnum({ ClickedDevice: { value: Schema.String } });

/**
 * Devices: a handful of values, so one bar split between them, each a share of visitors with its
 * colour, rather than a list mostly left empty.
 */
export const DeviceSplit = Html.component({
  name: 'DeviceSplit',
  props: Schema.Struct(scope),
  model: Schema.Null,
  message: DeviceMessage,
  events: BreakdownEvents,
  queries: {
    rows: {
      query: GetBreakdown,
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        window: props.window,
        by: 'device' as const,
        ...filtersArg(props.f),
      }),
    },
  },
}).make({
  init: () => null,
  update: ($, { value }) => $.emit(BreakdownEvents.Toggled({ dim: 'device', value })),
  view: (h) => {
    const result = h.queries.rows;
    const active = h.props.f.find((f) => f.dim === 'device')?.value;
    return h.section
      .class('panel breakdown')
      .attr('aria-label', 'Devices')
      .children(
        h.header.class('breakdown-header').children(h.h2.class('panel-title').children('Devices')),
        h.div.class('flex min-h-[68px] flex-col justify-center px-4 pt-1 pb-4').children(
          AsyncResult.isSuccess(result)
            ? split(h, result.value, active, result.waiting)
            : AsyncResult.isFailure(result)
              ? h.p.class('t-secondary py-2').attr('role', 'alert').children(failure(result))
              : h.div
                  .class('flex flex-col')
                  .attr('aria-busy', 'true')
                  .children(
                    Skeleton(h, 'h-2 w-full rounded-full'),
                    h.div.class('mt-3 flex h-7 items-center gap-4 px-2').children(
                      [80, 72, 64].map((w) =>
                        Skeleton(h, 'h-3')
                          .key(String(w))
                          .style({ width: `${w}px` }),
                      ),
                    ),
                  ),
        ),
      );
  },
});

const split = (
  h: Html.H<typeof DeviceMessage.Type>,
  response: BreakdownResponse,
  active: string | undefined,
  waiting: boolean,
) => {
  const count = countOf('device', response.rows);
  const list = response.rows.filter((r) => (r[count] ?? 0) > 0);
  const total = list.reduce((n, r) => n + (r[count] ?? 0), 0);
  if (total === 0) return h.p.class('t-secondary text-center').children('Nothing in this range');
  const noun = COUNT_LABEL[count].toLowerCase();
  return h.div
    .class('flex flex-col transition-opacity', waiting && 'opacity-60')
    .attrs({ 'aria-busy': waiting ? 'true' : undefined })
    .children(
      // The list under it says the same in words; a 2px gap keeps neighbours apart.
      h.div
        .class('device-bar')
        .attr('aria-hidden', 'true')
        .children(
          list.map((r) =>
            h.span
              .key(`v:${r.value}`)
              .attr('data-dim', active !== undefined && active !== r.value ? '' : undefined)
              .style({ width: `${((r[count] ?? 0) / total) * 100}%`, background: deviceColor(r.value) }),
          ),
        ),
      h.ul
        .class('mt-3 -ml-2 flex flex-wrap gap-1')
        .attr('aria-label', `Device by ${noun}`)
        .children(
          list.map((r) => {
            const n = r[count] ?? 0;
            const on = active === r.value;
            const label = valueLabel('device', r.value);
            const rate = r.bounces !== undefined && r.sessions ? r.bounces / r.sessions : undefined;
            return h.li.key(`v:${r.value}`).children(
              h.button
                .class('device-choice')
                .attrs({
                  type: 'button',
                  'aria-pressed': on ? 'true' : 'false',
                  'aria-label': `${label}: ${fmtPct(n / total)}, ${fmtNum(n)} ${noun}`,
                  title: `${fmtNum(n)} ${noun}${rate === undefined ? '' : ` · ${fmtPct(rate, 0)} bounce`} · ${on ? 'Remove this filter' : `Show only ${label}`}`,
                })
                .on('click', DeviceMessage.ClickedDevice({ value: r.value }))
                .children(
                  h.span
                    .class('device-swatch')
                    .attr('aria-hidden', 'true')
                    .style({ background: deviceColor(r.value) }),
                  label,
                  h.span.class('t-secondary tabular').children(fmtPct(n / total)),
                ),
            );
          }),
        ),
    );
};
