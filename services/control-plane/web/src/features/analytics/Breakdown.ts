/**
 * One way of telling a stage's visitors apart (their channel, country, device), a value a row over a
 * bar of its count. A press on one narrows the whole page to it, and again takes that off; the list
 * keeps its other values either way, since its own filter isn't asked of it. Another range or filter
 * keeps the last rows, dimmed, until its own arrive.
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
import { countOf, withoutFilter } from '#domain/analytics';
import { failureOf } from '#domain/errors';
import { fmtNum, fmtPct } from '#domain/format';
import { BarRows, BarRowsLoading } from '../../charts/BarRows.ts';
import { filtersArg, GetBreakdown } from '../../queries/analytics.ts';
import { WindowArgs } from '../../queries/window.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { heldHeight, HoldsHeights } from '../../ui/held.ts';
import { Icon } from '../../ui/Icon.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { Section } from '../../ui/parts.ts';
import { ShowAll } from '../../ui/ShowMore.ts';
import { DEVICE_ICONS, filterWords, isPath, valueLabel } from './parts.ts';

/** Rows before "Show more". */
const SHOWN = 8;

/** What a list of a dimension is called, and with "the" before it, what couldn't be loaded. */
export const LISTED: Record<AnalyticsDimension, string> = {
  page: 'Pages',
  entry: 'Entry pages',
  channel: 'Channels',
  referrer: 'Referrers',
  utm_source: 'UTM sources',
  utm_medium: 'UTM mediums',
  utm_campaign: 'UTM campaigns',
  country: 'Countries',
  device: 'Devices',
  browser: 'Browsers',
  os: 'Operating systems',
};

/** A list's name inside a sentence: `the countries`, `the UTM sources`. */
export const listedWord = (by: AnalyticsDimension): string =>
  LISTED[by].replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase());

/** The title of a list that can be of several dimensions: a menu of them, drawn as the heading. */
export const pickEntries = (dims: ReadonlyArray<AnalyticsDimension>, picked: AnalyticsDimension) =>
  dims.map((dim) => ({ value: dim, label: LISTED[dim], selected: dim === picked }));

/** A row's count: its visitors, or its sessions where those aren't counted apart. */
const countIn = (row: BreakdownRow): number => row.visitors ?? row.sessions ?? row.views ?? 0;

const bounceOf = (row: BreakdownRow): string | undefined =>
  row.bounces === undefined || !row.sessions ? undefined : `${fmtPct(row.bounces / row.sessions, 0)} bounce`;

/**
 * Values that are parts of one whole read as shares; the rest, of which more than one may hold, as counts.
 */
const isShare = (by: AnalyticsDimension) => by === 'device';

const BreakdownMessage = UiSchema.TaggedEnum({
  PickedDimension: { by: Schema.String },
  PressedRow: { value: Schema.String },
  ToggledAll: {},
});

export const BreakdownEvents = UiSchema.TaggedEnum({
  /** List another dimension in its place. */
  Picked: { by: AnalyticsDimension },
  /** Narrow the page to the value, or take that off. */
  Toggled: { dim: AnalyticsDimension, value: Schema.String },
});

const isDimension = Schema.is(AnalyticsDimension);

export const Breakdown = Html.component({
  name: 'Breakdown',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    window: WindowArgs,
    /** The page's filters, this list's own among them. */
    f: AnalyticsFilters,
    by: AnalyticsDimension,
    /** What the list can be of; one leaves its title a plain heading. */
    dims: Schema.Array(AnalyticsDimension),
  }),
  /** The dimension all of whose rows are shown: another starts at its top ones. */
  model: Schema.Struct({ all: Schema.NullOr(AnalyticsDimension) }),
  message: BreakdownMessage,
  events: BreakdownEvents,
  queries: {
    rows: {
      query: GetBreakdown,
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        window: props.window,
        by: props.by,
        ...filtersArg(withoutFilter(props.f, props.by)),
      }),
    },
  },
}).make({
  init: () => ({ all: null }),
  update: {
    PickedDimension: ($, { by }) =>
      isDimension(by) && by !== $.props.by ? $.emit(BreakdownEvents.Picked({ by })) : $.model,
    PressedRow: ($, { value }) => $.emit(BreakdownEvents.Toggled({ dim: $.props.by, value })),
    ToggledAll: ($) => $.evolve({ all: $.model.all === $.props.by ? null : $.props.by }),
  },
  view: (h, model) => {
    const { app, stage, f, by, dims } = h.props;
    const result = h.queries.rows;
    const failure = failureOf(result);
    const answer: BreakdownResponse | undefined = AsyncResult.isSuccess(result) ? result.value : undefined;
    // While another dimension is read, the answer in hand is still the last one's.
    const rows = answer?.by === by ? answer.rows : undefined;
    const words = filterWords(f, by);
    const what = rows?.every((row) => row.visitors === undefined && row.sessions !== undefined)
      ? 'Sessions'
      : isShare(by)
        ? 'Share of visitors'
        : 'Visitors';
    const held = `breakdown:${app}/${stage}/${by}`;
    return Section(h, {
      title: LISTED[by],
      heading:
        dims.length < 2
          ? undefined
          : [
              MenuButton(h, {
                key: 'dimension',
                props: {
                  look: 'link',
                  size: 's',
                  text: LISTED[by],
                  label: `${LISTED[by]}, list something else`,
                  entries: pickEntries(dims, by),
                },
                onEmit: { Picked: ({ value }) => BreakdownMessage.PickedDimension({ by: value }) },
              }),
            ],
      end: [
        h.span
          .class('section-note tr-meta')
          .attr('title', words === '' ? undefined : `${what} · ${words}`)
          .children(words === '' ? what : `${what} · ${words}`),
      ],
      children: [
        rows !== undefined
          ? h.div
              .key('rows')
              .id(h.id('rows'))
              .class('kept')
              .attr('data-dimmed', result.waiting ? '' : undefined)
              .onMount(HoldsHeights({ key: held }))
              .children(list(h, by, rows, f.find((each) => each.dim === by)?.value, model.all === by))
          : failure === undefined
            ? h.div
                .key('reading')
                .style({ height: heldHeight(held) })
                .children(BarRowsLoading(h, by === 'device' ? 3 : 6))
            : h.div.key('failed').children(
                ErrorState(h, {
                  key: 'error',
                  props: {
                    title: `Couldn’t load the ${listedWord(by)}`,
                    inline: true,
                    flush: true,
                    failure,
                  },
                }),
              ),
      ],
    });
  },
});

const list = (
  h: Html.H<typeof BreakdownMessage.Type>,
  by: AnalyticsDimension,
  rows: ReadonlyArray<BreakdownRow>,
  picked: string | undefined,
  all: boolean,
) => {
  if (rows.length === 0) return h.p.class('tr-none').children(`No ${listedWord(by)} in this range`);
  const total = rows.reduce((n, row) => n + countIn(row), 0);
  // The picked one is always in sight, however few it had.
  const top = rows.filter((row, i) => all || i < SHOWN || row.value === picked);
  const more = rows.length - SHOWN;
  return [
    BarRows(h, {
      label: `${LISTED[by]} by visitors`,
      rows: top.map((row) => {
        const icon = by === 'device' ? DEVICE_ICONS[row.value] : undefined;
        const bounce = bounceOf(row);
        const n = countIn(row);
        return {
          key: row.value,
          name: valueLabel(by, row.value),
          mono: isPath(by) || by === 'referrer',
          lead: icon === undefined ? undefined : Icon(h, icon, 's'),
          note: by === 'channel' ? bounce : undefined,
          title: [
            valueLabel(by, row.value),
            countOf(n, 'visitor', 'visitors'),
            ...(bounce === undefined ? [] : [bounce]),
          ].join(' · '),
          value: n,
          figure: isShare(by) ? fmtPct(total === 0 ? 0 : n / total, 0) : fmtNum(n),
        };
      }),
      picked,
      onPick: (value) => BreakdownMessage.PressedRow({ value }),
    }),
    more <= 0
      ? null
      : ShowAll(h, {
          list: h.id('rows'),
          count: top.length,
          folded: more,
          all,
          onToggle: BreakdownMessage.ToggledAll(),
        })
          .key('more')
          .class('tr-more'),
  ];
};
