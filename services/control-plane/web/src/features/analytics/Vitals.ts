/**
 * How Core Web Vitals read: a p75 in its unit, flagged by a dot when Google
 * rates it below good; the split of page loads into good, needs-improvement
 * and poor as one bar; every page's or device's p75 of each vital in a
 * sortable table whose rows filter the page; and the elements behind poor
 * LCP, INP and CLS.
 */
import {
  AnalyticsDimension,
  AnalyticsFilters,
  QueryResolution,
  type Vital,
  VITALS,
} from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { fmtVital, RATING_LABEL, RATING_TONE, ratingOf, VITAL_LABELS } from '#domain/analytics';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtNum, fmtPct } from '#domain/format';
import { filtersArg, GetVitals } from '../../queries/analytics.ts';
import { ElementVital, GetVitalElements } from '../../queries/vitals.ts';
import { WindowArgs } from '../../queries/window.ts';
import { Button, EmptyState, Panel, Skeleton } from '../../ui/parts.ts';
import { nextSort, Sort, SortHeader, sortedBy } from '../../ui/table.ts';
import { Segmented, ValueText } from './parts.ts';

const VitalName = Schema.Literals(VITALS);
const isVital = Schema.is(VitalName);

/** A vital's value in the text colour; a rating below good adds a dot of its tone, and the rating is its title. */
export const VitalValue = <M>(h: Html.H<M>, vital: Vital, value: number | null | undefined) => {
  const rating = ratingOf(vital, value);
  if (rating === undefined) return h.span.class('t-secondary').children('—');
  return h.span
    .class('vital-value')
    .attr('title', RATING_LABEL[rating])
    .children(
      rating === 'good'
        ? null
        : h.span
            .class('tone-dot')
            .attrs({ 'data-tone': RATING_TONE[rating], role: 'img', 'aria-label': RATING_LABEL[rating] }),
      fmtVital(vital, value),
    );
};

/** Good, needs-improvement and poor shares (0–1) of page loads, side by side, each share in words under its colour. */
export const ShareBar = <M>(
  h: Html.H<M>,
  shares: { readonly good: number; readonly needsImprovement: number; readonly poor: number },
) => {
  const parts = [
    { key: 'good', share: shares.good, tone: 'ok', label: 'good' },
    { key: 'ni', share: shares.needsImprovement, tone: 'warn', label: 'need improvement' },
    { key: 'poor', share: shares.poor, tone: 'bad', label: 'poor' },
  ] as const;
  return h.span.class('share-bar').children(
    h.span.class('sr-only').children(parts.map((p) => `${fmtPct(p.share)} ${p.label}`).join(', ')),
    h.span
      .class('share-bar-track')
      .attr('aria-hidden', 'true')
      .children(
        parts.map((p) =>
          p.share > 0
            ? h.span
                .key(p.key)
                .attr('data-tone', p.tone)
                .style({ width: `${p.share * 100}%` })
            : null,
        ),
      ),
    h.span
      .class('share-bar-shares')
      .attr('aria-hidden', 'true')
      .children(
        parts.map((p) =>
          h.span
            .key(p.key)
            .class('inline-flex items-center gap-1 whitespace-nowrap')
            .children(h.span.class('tone-dot').attr('data-tone', p.tone), fmtPct(p.share)),
        ),
      ),
  );
};

// ---------------------------------------------------------------------------
// By page and by device
// ---------------------------------------------------------------------------

export const VitalsBy = Schema.Literals(['page', 'device']);
export type VitalsBy = typeof VitalsBy.Type;

const BY: ReadonlyArray<{ readonly value: VitalsBy; readonly label: string }> = [
  { value: 'page', label: 'Pages' },
  { value: 'device', label: 'Devices' },
];

/** On a phone the table keeps the chosen vital and the next, so the pages keep room for their paths. */
const PHONE_VITALS = 2;

const scope = {
  app: AppName,
  stage: StageName,
  window: WindowArgs,
  f: AnalyticsFilters,
};

const VitalsTableMessage = UiSchema.TaggedEnum({
  ClickedHeader: { column: Schema.String, numeric: Schema.Boolean },
  ClickedRow: { dim: AnalyticsDimension, value: Schema.String },
  PickedBy: { by: VitalsBy },
});

export const VitalsTableEvents = UiSchema.TaggedEnum({
  Toggled: { dim: AnalyticsDimension, value: Schema.String },
  PickedBy: { by: VitalsBy },
});

/** Each page's or device's p75 of every vital, busiest first: a row filters the page by it (again takes it off). */
/** The table's own order, as the read answers: busiest first. */
const BY_VIEWS: Sort = { key: 'views', desc: true };

export const VitalsTable = Html.component({
  name: 'VitalsTable',
  props: Schema.Struct({ ...scope, res: QueryResolution, vital: VitalName, by: VitalsBy }),
  model: Schema.Struct({ sort: Schema.NullOr(Sort) }),
  message: VitalsTableMessage,
  events: VitalsTableEvents,
  // The page's own read, with the same args: one request.
  queries: {
    vitals: {
      query: GetVitals,
      args: ({ props }) => ({
        app: props.app,
        stage: props.stage,
        window: props.window,
        res: props.res,
        ...filtersArg(props.f),
      }),
    },
  },
}).make({
  init: () => ({ sort: null }),
  update: ($, message) => {
    return VitalsTableMessage.match(message, {
      ClickedHeader: (msg) =>
        $.evolve({ sort: (sort) => nextSort(sort ?? BY_VIEWS, msg.column, msg.numeric) }),
      ClickedRow: (msg) => $.emit(VitalsTableEvents.Toggled({ dim: msg.dim, value: msg.value })),
      PickedBy: (msg) => $.emit(VitalsTableEvents.PickedBy({ by: msg.by })),
    });
  },
  view: (h, model) => {
    const { vital, by, f } = h.props;
    const result = h.queries.vitals;
    const active = f.find((x) => x.dim === by)?.value;
    const order = [vital, ...VITALS.filter((v) => v !== vital)];
    const header = (column: string, label: string, numeric: boolean, phone = true) =>
      SortHeader(h, {
        key: column,
        label,
        numeric,
        sort: model.sort ?? BY_VIEWS,
        onSort: VitalsTableMessage.ClickedHeader({ column, numeric }),
      }).class(phone ? '' : 'max-sm:hidden', column === vital ? 'text-[var(--heading)]' : '');
    const failure = failureOf(result);
    const rows: ReadonlyArray<{
      readonly key: string;
      readonly views: number;
      readonly values: Readonly<Record<Vital, number | null>>;
    }> = AsyncResult.isSuccess(result)
      ? by === 'page'
        ? result.value.pages.map((r) => ({ key: r.route, views: r.views, values: r }))
        : result.value.devices.map((r) => ({ key: r.device, views: r.views, values: r }))
      : [];
    const sorted = sortedBy(rows, model.sort ?? BY_VIEWS, (r, column) =>
      column === 'name' ? r.key : column === 'views' ? r.views : isVital(column) ? r.values[column] : null,
    );
    return Panel(h, {
      title: by === 'page' ? 'Pages' : 'Devices',
      description: 'Each one’s p75, busiest first. Pick one to see only its page loads.',
      flush: true,
      dimmed: AsyncResult.isSuccess(result) && result.waiting,
      actions: [
        Segmented(h, {
          label: 'Break down by',
          value: by,
          options: BY,
          onPick: (next) => VitalsTableMessage.PickedBy({ by: next }),
        }),
      ],
      children: [
        failure !== undefined && !AsyncResult.isSuccess(result)
          ? h.p.class('t-secondary px-4 py-6').attr('role', 'alert').children(failureMessage(failure))
          : AsyncResult.isSuccess(result) && rows.length === 0
            ? EmptyState(h, { title: 'No page loads in this range' })
            : h.div.class('overflow-x-auto').children(
                h.table
                  .class('tbl')
                  .attr('aria-label', by === 'page' ? 'Vitals by page' : 'Vitals by device')
                  .children(
                    h.thead.children(
                      h.tr.children(
                        header('name', by === 'page' ? 'Page' : 'Device', false).class('w-full'),
                        header('views', 'Views', true),
                        order.map((v, i) => header(v, VITAL_LABELS[v], true, i < PHONE_VITALS)),
                      ),
                    ),
                    h.tbody.children(
                      AsyncResult.isSuccess(result)
                        ? sorted.map((r) => {
                            const toggle = VitalsTableMessage.ClickedRow({ dim: by, value: r.key });
                            return h.tr
                              .key(`r:${r.key}`)
                              .attrs({
                                'data-clickable': '',
                                tabindex: '0',
                                'aria-selected': r.key === active ? 'true' : 'false',
                                title: r.key === active ? 'Remove this filter' : undefined,
                              })
                              .on('click', toggle)
                              .on(
                                'keydown',
                                ({ key }) => (key === 'Enter' || key === ' ' ? toggle : undefined),
                                {
                                  preventDefault: true,
                                },
                              )
                              .children(
                                h.td
                                  .attr('data-truncate', '')
                                  .children(
                                    by === 'page'
                                      ? h.span.class('mono').attr('title', r.key).children(r.key)
                                      : ValueText(h, 'device', r.key),
                                  ),
                                h.td.attr('data-numeric', '').children(fmtNum(r.views)),
                                order.map((v, i) =>
                                  h.td
                                    .key(v)
                                    .class(i < PHONE_VITALS ? '' : 'max-sm:hidden')
                                    .attr('data-numeric', '')
                                    .children(VitalValue(h, v, r.values[v])),
                                ),
                              );
                          })
                        : Array.from({ length: 6 }, (_, i) =>
                            h.tr
                              .key(String(i))
                              .attr('aria-busy', 'true')
                              .children(
                                h.td.children(
                                  Skeleton(h, 'h-3.5').style({ width: `${[40, 30, 15, 25, 35, 20][i]}%` }),
                                ),
                                h.td.children(Skeleton(h, 'ml-auto h-3.5 w-10')),
                                order.map((v, j) =>
                                  h.td
                                    .key(v)
                                    .class(j < PHONE_VITALS ? '' : 'max-sm:hidden')
                                    .children(Skeleton(h, 'ml-auto h-3.5 w-12')),
                                ),
                              ),
                          ),
                    ),
                  ),
              ),
      ],
    });
  },
});

// ---------------------------------------------------------------------------
// Behind poor scores
// ---------------------------------------------------------------------------

const ELEMENT_VITALS: ReadonlyArray<{ readonly value: ElementVital; readonly label: string }> = [
  { value: 'lcp', label: 'LCP' },
  { value: 'inp', label: 'INP' },
  { value: 'cls', label: 'CLS' },
];

/** What the elements behind each vital are. */
const ELEMENT_NOUN: Record<ElementVital, string> = {
  lcp: 'The largest element of page loads with a poor LCP',
  inp: 'The interactions that responded slowest',
  cls: 'The elements that moved the layout most',
};

/** Rows shown before "Show all". */
const ELEMENTS_SHOWN = 6;

const ElementsMessage = UiSchema.TaggedEnum({
  PickedVital: { vital: ElementVital },
  ClickedShowAll: { list: Schema.String },
});

export const ElementsEvents = UiSchema.TaggedEnum({ PickedVital: { vital: ElementVital } });

export const ElementsCard = Html.component({
  name: 'VitalElements',
  props: Schema.Struct({ ...scope, vital: ElementVital }),
  model: Schema.Struct({
    /** The list (vital and page) shown in full; another starts at its top rows again. */
    all: Schema.NullOr(Schema.String),
  }),
  message: ElementsMessage,
  events: ElementsEvents,
  queries: {
    elements: {
      query: GetVitalElements,
      args: ({ props }) => ({ app: props.app, stage: props.stage, window: props.window, vital: props.vital }),
    },
  },
}).make({
  init: () => ({ all: null }),
  update: ($, message) => {
    return ElementsMessage.match(message, {
      PickedVital: (msg) => $.emit(ElementsEvents.PickedVital({ vital: msg.vital })),
      ClickedShowAll: (msg) => $.evolve({ all: (all) => (all === msg.list ? null : msg.list) }),
    });
  },
  view: (h, model) => {
    const { vital, f } = h.props;
    const result = h.queries.elements;
    const page = f.find((x) => x.dim === 'page')?.value;
    // Attribution is read per page, not per device: a device filter doesn't narrow it.
    const everyDevice = f.some((x) => x.dim === 'device');
    const list = `${vital}|${page ?? ''}`;
    const failure = failureOf(result);
    return Panel(h, {
      title: 'Behind poor scores',
      description: `${ELEMENT_NOUN[vital]}${everyDevice ? ', on every device' : ''}`,
      flush: true,
      dimmed: AsyncResult.isSuccess(result) && result.waiting,
      actions: [
        Segmented(h, {
          label: 'Elements of',
          value: vital,
          options: ELEMENT_VITALS,
          onPick: (next) => ElementsMessage.PickedVital({ vital: next }),
        }),
      ],
      children: [
        AsyncResult.isSuccess(result)
          ? elementRows(h, {
              vital: result.value.vital,
              rows: result.value.rows,
              page,
              all: model.all === list,
              list,
            })
          : failure !== undefined
            ? h.p.class('t-secondary px-4 py-6').attr('role', 'alert').children(failureMessage(failure))
            : h.div
                .class('flex flex-col')
                .attr('aria-busy', 'true')
                .children(
                  h.div.class('element-row element-head').children(Skeleton(h, 'h-3 w-16')),
                  [70, 55, 62].map((w) =>
                    h.div
                      .key(String(w))
                      .class('element-row')
                      .children(
                        Skeleton(h, 'h-3.5').style({ width: `${w}%` }),
                        Skeleton(h, 'element-page h-3.5 w-24'),
                        Skeleton(h, 'ml-auto h-3.5 w-8'),
                        Skeleton(h, 'ml-auto h-3.5 w-12'),
                      ),
                  ),
                ),
      ],
    });
  },
});

const elementRows = (
  h: Html.H<typeof ElementsMessage.Type>,
  options: {
    readonly vital: ElementVital;
    readonly rows: ReadonlyArray<{
      readonly element: string;
      readonly route: string;
      readonly count: number;
      readonly p75: number;
    }>;
    /** The page the page is filtered by: its rows alone. */
    readonly page: string | undefined;
    readonly all: boolean;
    readonly list: string;
  },
) => {
  const { vital, page } = options;
  const kept = page === undefined ? options.rows : options.rows.filter((r) => r.route === page);
  if (kept.length === 0) {
    return EmptyState(h, {
      title: `No poor ${VITAL_LABELS[vital]} ${page === undefined ? '' : `on ${page} `}in this range`,
    });
  }
  const shown = options.all ? kept : kept.slice(0, ELEMENTS_SHOWN);
  return h.div.class('flex flex-col').children(
    h.div
      .class('element-row element-head')
      .attr('aria-hidden', 'true')
      .children(
        h.span(vital === 'inp' ? 'Interaction' : 'Element'),
        h.span.class('element-page').children('Page'),
        h.span.class('text-right').children('Loads'),
        h.span.class('text-right').children('p75'),
      ),
    h.ul.attr('aria-label', `Elements behind poor ${VITAL_LABELS[vital]}`).children(
      shown.map((r) =>
        h.li
          .key(`${r.element}|${r.route}`)
          .class('element-row')
          .children(
            h.span
              .class('flex min-w-0 flex-col')
              .children(
                h.span.class('mono t-small truncate').attr('title', r.element).children(r.element),
                h.span.class('mono t-small t-secondary truncate element-page-under').children(r.route),
              ),
            h.span
              .class('mono t-small t-secondary truncate element-page')
              .attr('title', r.route)
              .children(r.route),
            h.span.class('text-right tabular').children(fmtNum(r.count)),
            h.span.class('text-right').children(VitalValue(h, vital, r.p75)),
          ),
      ),
    ),
    kept.length > ELEMENTS_SHOWN
      ? h.div.class('panel-footer').children(
          Button(h, { variant: 'link', size: 's' })
            .attr('aria-expanded', options.all ? 'true' : 'false')
            .on('click', ElementsMessage.ClickedShowAll({ list: options.list }))
            .children(options.all ? 'Show fewer' : `Show all ${kept.length}`),
        )
      : null,
  );
};
