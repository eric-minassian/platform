/**
 * The stage's pages, busiest first: who saw each, how its loads felt and what broke on it. A press on
 * one narrows the page to it, as a press on a channel or a country does. Rollups know, of every page
 * unfiltered, the sessions that began there and how many bounced; a filtered answer, read from the
 * lines, knows its visitors instead: the columns are the ones the answer has.
 */
import {
  AnalyticsDimension,
  AnalyticsFilters,
  type BreakdownRow,
  type Issue,
  QueryResolution,
  type VitalPage,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { DIMENSION_LABELS, VITAL_ABOUT, VITAL_LABELS, vitalFilters, withoutFilter } from '#domain/analytics';
import { type ApiFailure, failureOf } from '#domain/errors';
import { fmtCount, fmtNum, fmtPct } from '#domain/format';
import { type Here, issueHref, issuesHref, trafficHref } from '../../links.ts';
import { filtersArg, GetBreakdown, GetVitals } from '../../queries/analytics.ts';
import { ListIssues } from '../../queries/changes.ts';
import { WindowArgs } from '../../queries/window.ts';
import { ErrorState } from '../../ui/ErrorState.ts';
import { heldHeights, HoldsHeights } from '../../ui/held.ts';
import { HelpTip } from '../../ui/HelpTip.ts';
import { Icon } from '../../ui/Icon.ts';
import { MenuButton } from '../../ui/MenuButton.ts';
import { Section, Skeleton } from '../../ui/parts.ts';
import { RowControls } from '../../ui/rows.ts';
import { ShowAll } from '../../ui/ShowMore.ts';
import { LISTED, listedWord, pickEntries } from './Breakdown.ts';
import { filterWords } from './parts.ts';
import { VitalHeld, VitalValue, VITALS_HELP } from './ratings.ts';

/** Rows before "Show more". */
const SHOWN = 12;

const VITAL_COLUMNS = ['lcp', 'inp', 'cls'] as const;

const PageKind = Schema.Literals(['page', 'entry']);
const isKind = Schema.is(PageKind);

const PagesMessage = UiSchema.TaggedEnum({
  PickedKind: { by: Schema.String },
  PressedRow: { value: Schema.String },
  ToggledAll: {},
});
type H = Html.H<typeof PagesMessage.Type>;

export const PagesEvents = UiSchema.TaggedEnum({
  Picked: { by: PageKind },
  Toggled: { dim: AnalyticsDimension, value: Schema.String },
});

export const Pages = Html.component({
  name: 'Pages',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    window: WindowArgs,
    /** The page's own window, for the links it makes. */
    time: Schema.Struct({
      range: Schema.optional(Schema.String),
      from: Schema.optional(Schema.Finite),
      to: Schema.optional(Schema.Finite),
    }),
    res: QueryResolution,
    f: AnalyticsFilters,
    by: PageKind,
  }),
  /** The list all of whose rows are shown. */
  model: Schema.Struct({ all: Schema.NullOr(PageKind) }),
  message: PagesMessage,
  events: PagesEvents,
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
    vitals: {
      query: GetVitals,
      args: ({ props }) =>
        props.by === 'page' && unknownBy(props.f) === undefined
          ? {
              app: props.app,
              stage: props.stage,
              window: props.window,
              res: props.res,
              ...filtersArg(withoutFilter(props.f, 'page')),
            }
          : undefined,
    },
    // What broke on a page, by name: the count beside it is the window's, the issue the stage's.
    issues: {
      query: ListIssues,
      args: ({ props, queries }) =>
        AsyncResult.isSuccess(queries.rows) && queries.rows.value.rows.some((row) => row.errors)
          ? { app: props.app, status: 'open' as const }
          : undefined,
    },
  },
}).make({
  init: () => ({ all: null }),
  update: {
    PickedKind: ($, { by }) =>
      isKind(by) && by !== $.props.by ? $.emit(PagesEvents.Picked({ by })) : $.model,
    PressedRow: ($, { value }) => $.emit(PagesEvents.Toggled({ dim: $.props.by, value })),
    ToggledAll: ($) => $.evolve({ all: $.model.all === $.props.by ? null : $.props.by }),
  },
  view: (h, model) => {
    const { app, stage, f, by, time } = h.props;
    const here: Here = { time, stage };
    const result = h.queries.rows;
    const failure = failureOf(result);
    const answer = AsyncResult.isSuccess(result) ? result.value : undefined;
    const rows = answer?.by === by ? answer.rows : undefined;
    const picked = f.find((each) => each.dim === by)?.value;
    // Narrowed to one page, the list is that page, as every figure above it is.
    const kept = picked === undefined ? rows : rows?.filter((row) => row.value === picked);
    const words = filterWords(f, by);
    const without = unknownBy(f);
    const vitals = AsyncResult.isSuccess(h.queries.vitals) ? h.queries.vitals.value.pages : undefined;
    const columns = columnsOf(h, {
      by,
      // Told by the filters while there's no answer to tell by.
      rolled: answer?.by === by ? answer.source === 'rollups' : withoutFilter(f, by).length === 0,
      vitals,
      vitalsFailed: AsyncResult.isFailure(h.queries.vitals),
      without,
      issues: AsyncResult.isSuccess(h.queries.issues) ? h.queries.issues.value.issues : [],
      app,
      here,
    });
    const meta = [
      ...(by === 'page'
        ? [without === undefined ? 'Vitals at p75' : `No vitals by ${without}`]
        : ['Sessions']),
      ...(words === '' ? [] : [words]),
    ].join(' · ');
    const held = `pages:${app}/${stage}/${by}`;
    const shown = kept?.slice(0, model.all === by ? undefined : SHOWN);
    const more = (kept?.length ?? 0) - SHOWN;
    return Section(h, {
      title: LISTED[by],
      // The count is the menu's: after its mark, it would read as the menu's own.
      count: kept === undefined ? undefined : null,
      heading: [
        MenuButton(h, {
          key: 'kind',
          props: {
            look: 'link',
            size: 's',
            text: LISTED[by],
            ...(kept === undefined ? {} : { count: kept.length }),
            label: `${LISTED[by]}${kept === undefined ? '' : `, ${fmtNum(kept.length)}`}, list something else`,
            entries: pickEntries(['page', 'entry'], by),
          },
          onEmit: { Picked: ({ value }) => PagesMessage.PickedKind({ by: value }) },
        }),
      ],
      beside:
        by === 'page'
          ? [HelpTip(h, { key: 'help', props: { label: 'About vitals', text: VITALS_HELP } })]
          : undefined,
      end: [h.span.class('section-note tr-meta').attr('title', meta).children(meta)],
      children: [
        kept !== undefined && kept.length === 0
          ? h.p
              .key('none')
              .class('tr-none')
              .children(
                picked === undefined
                  ? `No ${listedWord(by)} in this range`
                  : `Nobody saw ${picked} in this range`,
              )
          : h.div
              .key('table')
              .id(h.id('rows'))
              .class('tr-pages kept')
              .attrs({
                'aria-busy': kept === undefined && failure === undefined ? 'true' : undefined,
                'data-dimmed': kept !== undefined && result.waiting ? '' : undefined,
              })
              .children(
                table(h, {
                  by,
                  columns,
                  rows: shown,
                  picked,
                  failure,
                  held,
                }),
                more <= 0
                  ? null
                  : ShowAll(h, {
                      list: h.id('rows'),
                      count: shown?.length ?? 0,
                      folded: more,
                      all: model.all === by,
                      onToggle: PagesMessage.ToggledAll(),
                    })
                      .key('more')
                      .class('tr-more'),
              ),
      ],
    });
  },
});

/** The first filter a load's vitals aren't known by, in words: they can't be shown under it. */
const unknownBy = (f: AnalyticsFilters): string | undefined => {
  const known = vitalFilters(f);
  const unknown = f.find((each) => !known.includes(each));
  return unknown === undefined
    ? undefined
    : unknown.dim.startsWith('utm_')
      ? DIMENSION_LABELS[unknown.dim]
      : DIMENSION_LABELS[unknown.dim].toLowerCase();
};

interface Column {
  readonly key: string;
  readonly label: string;
  readonly title?: string | undefined;
  readonly cell: (row: BreakdownRow) => View.Input<typeof PagesMessage.Type>;
}

const columnsOf = (
  h: H,
  o: {
    readonly by: 'page' | 'entry';
    readonly rolled: boolean;
    readonly vitals: ReadonlyArray<VitalPage> | undefined;
    readonly vitalsFailed: boolean;
    readonly without: string | undefined;
    readonly issues: ReadonlyArray<Issue>;
    readonly app: AppName;
    readonly here: Here;
  },
): ReadonlyArray<Column> => {
  const count = (
    key: string,
    label: string,
    of: (row: BreakdownRow) => number | undefined,
    title?: string,
  ) => ({
    key,
    label,
    title,
    cell: (row: BreakdownRow) => {
      const n = of(row);
      return n === undefined
        ? h.span.class('t-secondary').children('—')
        : h.span.attr('title', n >= 1000 ? fmtCount(n) : undefined).children(fmtNum(n));
    },
  });
  const bounce = (
    of: (row: BreakdownRow) => readonly [bounces: number | undefined, sessions: number | undefined],
  ): Column => ({
    key: 'bounce',
    label: 'Bounce',
    title: 'Of the sessions that began on the page, those that left without doing anything more',
    cell: (row) => {
      const [bounces, sessions] = of(row);
      return bounces === undefined || !sessions
        ? h.span.class('t-secondary').children('—')
        : h.span.children(fmtPct(bounces / sessions, 0));
    },
  });
  if (o.by === 'entry')
    return [
      count('sessions', 'Sessions', (row) => row.sessions, 'Sessions that began on the page'),
      ...(o.rolled ? [bounce((row) => [row.bounces, row.sessions])] : []),
    ];
  return [
    ...(o.rolled
      ? [
          count('views', 'Views', (row) => row.views),
          count('entries', 'Entries', (row) => row.entries, 'Sessions that began on the page'),
          bounce((row) => [row.entryBounces, row.entries]),
        ]
      : [count('visitors', 'Visitors', (row) => row.visitors), count('views', 'Views', (row) => row.views)]),
    ...VITAL_COLUMNS.map((vital): Column => ({
      key: vital,
      label: VITAL_LABELS[vital],
      title: VITAL_ABOUT[vital],
      cell: (row) =>
        o.vitals === undefined && !o.vitalsFailed && o.without === undefined
          ? VitalHeld(h)
          : VitalValue(h, vital, o.vitals?.find((page) => page.route === row.value)?.[vital]),
    })),
    ...(o.rolled
      ? [
          {
            key: 'errors',
            label: 'JS errors',
            title: undefined,
            cell: (row: BreakdownRow) => errorsCell(h, row, o),
          },
        ]
      : []),
    {
      key: 'speed',
      label: 'Speed',
      title: undefined,
      cell: (row) =>
        RowControls(h, [
          h.a
            .class('btn tr-go')
            .attrs({
              href: trafficHref(o.app, o.here, { tab: 'speed', page: row.value }),
              'data-variant': 'icon',
              'data-size': 's',
              'aria-label': `Speed of ${row.value}`,
              title: `Speed of ${row.value}`,
            })
            .children(Icon(h, 'gauge', 's')),
        ]),
    },
  ];
};

/** A page's errors in the window, and the open issue on it they're most likely of, where there's one. */
const errorsCell = (
  h: H,
  row: BreakdownRow,
  o: { readonly issues: ReadonlyArray<Issue>; readonly app: AppName; readonly here: Here },
) => {
  if (!row.errors) return h.span.class('t-secondary').children('—');
  const issue = o.issues.find(
    (each) => each.kind === 'error' && each.stage === o.here.stage && each.where === `page:${row.value}`,
  );
  const kind = issue === undefined ? undefined : /^(\w+):/.exec(issue.title)?.[1];
  return RowControls(h, [
    h.a
      .class('tr-errors')
      .attrs({
        href:
          issue === undefined
            ? issuesHref(o.app, o.here, { kind: 'error' })
            : issueHref(o.app, o.here, issue.id),
        title: issue?.title ?? `${fmtCount(row.errors)} JavaScript errors`,
      })
      .children(
        h.span.class('dot').attrs({ 'aria-hidden': 'true', 'data-tone': 'bad' }),
        fmtNum(row.errors),
        h.span.class('tr-errors-kind').children(` ${kind ?? (row.errors === 1 ? 'error' : 'errors')}`),
      ),
  ]);
};

const ROWS = 'tbody > tr';

const table = (
  h: H,
  o: {
    readonly by: 'page' | 'entry';
    readonly columns: ReadonlyArray<Column>;
    readonly rows: ReadonlyArray<BreakdownRow> | undefined;
    readonly picked: string | undefined;
    readonly failure: ApiFailure | undefined;
    readonly held: string;
  },
) => {
  const { columns, rows } = o;
  const element = h.table
    .class('tbl tr-table')
    .attr('aria-label', LISTED[o.by])
    .children(
      h.thead.children(
        h.tr.children(
          h.th.attr('scope', 'col').children(o.by === 'page' ? 'Page' : 'Entry page'),
          columns.map((column) =>
            h.th
              .key(column.key)
              .attrs({ scope: 'col', 'data-numeric': '', 'data-column': column.key, title: column.title })
              .children(
                column.key === 'speed' ? h.span.class('sr-only').children(column.label) : column.label,
              ),
          ),
        ),
      ),
      h.tbody.children(
        rows !== undefined
          ? rows.map((row) => {
              const on = row.value === o.picked;
              return h.tr
                .key(row.value)
                .attrs({ 'data-clickable': '', 'data-selected': on ? '' : undefined })
                .on('click', PagesMessage.PressedRow({ value: row.value }))
                .children(
                  h.td.children(
                    h.button
                      .class('tr-page mono')
                      .attrs({ type: 'button', 'aria-pressed': on ? 'true' : 'false', title: row.value })
                      .children(row.value),
                  ),
                  columns.map((column) =>
                    h.td
                      .key(column.key)
                      .attrs({
                        'data-numeric': '',
                        'data-column': column.key,
                        'data-label': column.label,
                      })
                      .children(column.cell(row)),
                  ),
                );
            })
          : o.failure !== undefined
            ? h.tr.key('failed').children(
                h.td
                  .attr('colspan', String(columns.length + 1))
                  .class('index-failed')
                  .children(
                    ErrorState(h, {
                      key: 'error',
                      props: {
                        title: `Couldn’t load the ${listedWord(o.by)}`,
                        inline: true,
                        failure: o.failure,
                      },
                    }),
                  ),
              )
            : (heldHeights(o.held) ?? Array.from({ length: 6 }, () => undefined)).map((height, i) =>
                h.tr
                  .key(String(i))
                  .style({ height: height === undefined ? undefined : `${height}px` })
                  .children(
                    h.td.children(Skeleton(h, i % 2 === 0 ? 'h-2.5 w-24' : 'h-2.5 w-32')),
                    columns.map((column) =>
                      h.td
                        .key(column.key)
                        .attrs({ 'data-numeric': '', 'data-column': column.key })
                        .children(column.key === 'speed' ? null : Skeleton(h, 'ml-auto h-2.5 w-10')),
                    ),
                  ),
              ),
      ),
    );
  return rows === undefined ? element : element.onMount(HoldsHeights({ key: o.held, parts: ROWS }));
};
