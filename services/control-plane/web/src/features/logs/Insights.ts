/**
 * Logs Insights, for what filters can't express: a query, run on the stage's log groups over the
 * page's window, and its answer as a table, or as a chart where it's binned over time. The address
 * keeps the query last run, so a link to it runs it again.
 */
import { names } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema, type View } from 'effect/ui';
import { Html, HtmlKeyboard } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { counted, fmtBytes, fmtMs, fmtNum, plural } from '#domain/format';
import { chartOf, columnKinds, insightsCommand, TEMPLATES } from '#domain/insights';
import { describeTime, type TimeSearch } from '#domain/time';
import { drawnWindow } from '#domain/view';
import { TimeChart, type TimeChartArgs } from '../../charts/TimeChart.ts';
import { type InsightsRead, RunInsights } from '../../queries/logs.ts';
import { windowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { CopyButton } from '../../ui/CopyButton.ts';
import { failureReason } from '../../ui/ErrorState.ts';
import { heldHeight, HoldsHeights } from '../../ui/held.ts';
import { Icon } from '../../ui/Icon.ts';
import { Button, EmptyState, Flash, Skeleton, SkeletonText } from '../../ui/parts.ts';
import { withMod } from '../../ui/shortcut.ts';
import { searchProps } from './Histogram.ts';

const InsightsMessage = UiSchema.TaggedEnum({
  EditedDraft: { value: Schema.String },
  RequestedRun: {},
  PickedTemplate: { query: Schema.String },
});

export const InsightsEvents = UiSchema.TaggedEnum({
  /** A query was run: the address keeps it. */
  Ran: { query: Schema.String },
});

export const Insights = Html.component({
  name: 'Insights',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    time: searchProps.time,
    /** The query the address carries: run as soon as the page opens. Empty for none yet. */
    query: Schema.String,
  }),
  model: Schema.Struct({
    draft: Schema.String,
    /** The query last run, and how many runs so far (each press reads again). */
    ran: Schema.NullOr(Schema.Struct({ query: Schema.String, run: Schema.Finite })),
  }),
  message: InsightsMessage,
  events: InsightsEvents,
  reads: { prefs: ConsoleKey },
  queries: {
    result: {
      query: RunInsights,
      args: ({ props, model }) =>
        model.ran === null
          ? undefined
          : {
              app: props.app,
              stage: props.stage,
              // It runs once per press: the viewer's refresh pace isn't part of what it asks.
              window: windowArgs(props.time, 0),
              query: model.ran.query,
              run: model.ran.run,
            },
    },
  },
}).make({
  init: ($) => ({
    draft: $.props.query === '' ? TEMPLATES[0].query : $.props.query,
    ran: $.props.query === '' ? null : { query: $.props.query, run: 0 },
  }),
  update: {
    EditedDraft: ($, { value }) => $.evolve({ draft: value }),
    RequestedRun: ($) => {
      const query = $.model.draft.trim();
      if (query === '' || $.queries.result.waiting) return $.model;
      return $.evolve({ ran: { query, run: ($.model.ran?.run ?? 0) + 1 } }).emit(
        InsightsEvents.Ran({ query }),
      );
    },
    PickedTemplate: ($, { query }) =>
      $.evolve({ draft: query, ran: { query, run: ($.model.ran?.run ?? 0) + 1 } }).emit(
        InsightsEvents.Ran({ query }),
      ),
  },
  view: (h, model) => {
    const { app, stage, time } = h.props;
    const { utc } = h.reads.prefs;
    const result = h.queries.result;
    const running = model.ran !== null && result.waiting;
    const run = InsightsMessage.RequestedRun();
    const failure = AsyncResult.isFailure(result) ? failureOf(result) : undefined;
    const heldFor = (query: string) => `insights:${app}/${stage}:${query}`;
    return h.div.class('insights').children(
      h.div.class('insights-edit').children(
        h.section
          .class('insights-editor')
          .attr('aria-label', 'Query')
          .children(
            h.div.class('insights-editor-head').children(
              h.span
                .class('mono truncate')
                .attr('title', 'The log groups it reads')
                .children(`${names.logGroupPrefix(app, stage)}*`),
              h.span.class('t-secondary').children(describeTime(time, utc)),
              Button(h, {
                variant: 'primary',
                size: 'xs',
                icon: 'play',
                disabled: running || model.draft.trim() === '',
              })
                .class('ml-auto insights-run')
                .attr('aria-keyshortcuts', 'Meta+Enter Control+Enter')
                .on('click', () => (running ? undefined : run))
                .children(
                  running ? 'Running…' : 'Run',
                  running ? null : h.span.class('kbd-in').attr('aria-hidden', 'true').children(withMod('↵')),
                ),
            ),
            h.textarea
              .class('insights-query')
              .attrs({
                'aria-label': 'Logs Insights query',
                'aria-keyshortcuts': 'Meta+Enter Control+Enter',
                autocapitalize: 'off',
                spellcheck: 'false',
                rows: '7',
              })
              .value(model.draft)
              .on('input', ({ value }) => InsightsMessage.EditedDraft({ value }))
              .on(
                'keydown',
                HtmlKeyboard.shortcuts([{ key: 'Enter', mod: true, whileTyping: true, message: run }]),
                { preventDefault: true },
              ),
          ),
        h.nav
          .class('insights-templates')
          .attr('aria-labelledby', h.id('templates'))
          .children(
            h.h2.id(h.id('templates')).children('Start from'),
            TEMPLATES.map((template) =>
              h.button
                .key(template.name)
                .class('insights-template')
                .attrs({
                  type: 'button',
                  'aria-current': model.draft === template.query ? 'true' : undefined,
                })
                .on('click', InsightsMessage.PickedTemplate({ query: template.query }))
                .children(
                  Icon(h, template.chart ? 'chart-line' : 'table-2', 's'),
                  h.span.class('truncate').children(template.name),
                ),
            ),
          ),
      ),
      failure === undefined
        ? null
        : Flash(h, {
            tone: 'bad',
            alert: true,
            title: 'The query didn’t run',
            children: [failureReason(failure)],
          }),
      model.ran === null
        ? h.div.class('logs-empty insights-empty').children(
            EmptyState(h, {
              icon: 'text-search',
              title: 'Run a query to see its results',
              children: ['It reads the stage’s raw lines, and costs $0.005 for each GB it scans.'],
            }),
          )
        : AsyncResult.isSuccess(result)
          ? results(h, result.value, {
              held: heldFor(result.value.query),
              waiting: result.waiting,
              time,
              utc,
              command:
                time.from === undefined
                  ? insightsCommand(app, stage, result.value.query, time.range ?? '24h')
                  : undefined,
            })
          : AsyncResult.isInitial(result)
            ? resultsSkeleton(h, heldFor(model.ran.query))
            : null,
    );
  },
});

/** An answer binned over time as a chart, its last bucket still counting; none for any other. */
export const insightsArgs = (
  { query, now, value: result }: InsightsRead,
  { time, utc }: { readonly time: TimeSearch; readonly utc: boolean },
): TimeChartArgs | undefined => {
  const chart = chartOf(query, result);
  return (
    chart && {
      ...chart,
      kind: 'line',
      unit: chartUnit(query, result),
      log: false,
      height: 200,
      ariaLabel: 'Query result over time',
      markers: [],
      utc,
      window: drawnWindow(time, now),
      now,
      zoomable: false,
    }
  );
};

const results = (
  h: Html.H<typeof InsightsMessage.Type>,
  read: InsightsRead,
  options: {
    readonly held: string;
    readonly waiting: boolean;
    readonly time: TimeSearch;
    readonly utc: boolean;
    readonly command: string | undefined;
  },
) => {
  const { query, took, value: result } = read;
  const chart = insightsArgs(read, options);
  const n = result.rows.length;
  return h.section
    .key('results')
    .class('insights-results')
    .onMount(HoldsHeights({ key: options.held }))
    .attrs({ 'aria-label': 'Results', 'data-waiting': options.waiting ? '' : undefined })
    .children(
      h.div.class('insights-results-head').children(
        h.strong
          .attr('role', 'status')
          .children(
            chart === undefined ? plural(n, 'row') : counted(chart.series.length, 'series', 'series'),
          ),
        h.span
          .class('t-secondary')
          .attr('title', `${fmtNum(result.recordsMatched)} of ${fmtNum(result.recordsScanned)} lines matched`)
          .children(`Scanned ${fmtBytes(result.bytesScanned)} in ${fmtMs(took)}`),
        options.command === undefined
          ? null
          : h.span.class('ml-auto').children(
              CopyButton(h, {
                key: 'cli',
                props: {
                  text: options.command,
                  what: 'the command',
                  label: 'Copy as CLI',
                  size: 'xs',
                  quiet: true,
                },
              }),
            ),
      ),
      n === 0
        ? h.div
            .class('logs-empty insights-empty')
            .children(
              EmptyState(h, { icon: 'text-search', title: 'The query matched nothing in this range' }),
            )
        : chart === undefined
          ? table(h, query, result)
          : h.div.class('insights-chart').children(
              chart.series.length < 2
                ? null
                : h.ul
                    .class('legend')
                    .attr('aria-label', 'Series')
                    .children(
                      chart.series.map((s) =>
                        h.li
                          .key(s.key)
                          .class('legend-item')
                          .children(h.span.class('legend-swatch').style({ background: s.color }), s.label),
                      ),
                    ),
              TimeChart(h, chart, { empty: 'No rows' }),
            ),
    );
};

/** What a chart's axis counts in: the first figure's own unit. */
const chartUnit = (query: string, result: InsightsRead['value']) =>
  columnKinds(query, result).find((kind) => kind !== 'text') === 'ms' ? 'ms' : 'count';

const table = <M>(h: Html.H<M>, query: string, result: InsightsRead['value']): View.Content<M> => {
  const kinds = columnKinds(query, result);
  // The first count carries bars, against the most any row has.
  const barred = kinds.indexOf('count');
  const most = Math.max(1, ...result.rows.map((row) => Number(row[barred] ?? 0)));
  const seen = new Map<string, number>();
  return h.div.class('insights-table').children(
    h.table.class('tbl').children(
      h.thead.children(
        h.tr.children(
          result.columns.map((column, i) =>
            h.th
              .key(`${i}:${column}`)
              .attrs({ scope: 'col', 'data-figure': kinds[i] === 'text' ? undefined : '' })
              .children(column),
          ),
        ),
      ),
      h.tbody.children(
        result.rows.map((cells) => {
          const base = cells.join('\u0000');
          const again = seen.get(base) ?? 0;
          seen.set(base, again + 1);
          return h.tr.key(`${base}#${again}`).children(
            cells.map((cell, i) => {
              const kind = kinds[i]!;
              const text =
                cell === null || cell === ''
                  ? '—'
                  : kind === 'ms'
                    ? fmtMs(Number(cell))
                    : kind === 'count'
                      ? fmtNum(Number(cell))
                      : cell;
              return h.td
                .key(String(i))
                .class(kind === 'text' && 'mono')
                .attrs({
                  'data-label': result.columns[i],
                  'data-figure': kind === 'text' ? undefined : '',
                  title: cell !== null && text !== cell ? cell : undefined,
                })
                .children(
                  i === barred
                    ? h.span
                        .class('insights-bar')
                        .attr('aria-hidden', 'true')
                        .children(h.span.style({ width: `${(Number(cell ?? 0) / most) * 100}%` }))
                    : null,
                  h.span.class('insights-cell').children(text),
                );
            }),
          );
        }),
      ),
    ),
  );
};

/** As tall as the query's results last were, whether they came as rows or a chart. */
const resultsSkeleton = <M>(h: Html.H<M>, held: string) =>
  h.section
    .key('reading')
    .class('insights-results insights-reading')
    .style({ height: heldHeight(held) })
    .attrs({ 'aria-label': 'Results', 'aria-busy': 'true' })
    .children(
      h.div
        .class('insights-results-head')
        .children(h.strong.children(SkeletonText(h, '10 rows')), SkeletonText(h, 'Scanned 58.3 MB in 1.4s')),
      h.div.class('insights-table').children(
        Array.from({ length: 8 }, (_, i) =>
          h.div
            .key(String(i))
            .class('insights-loading-row')
            .children(
              Skeleton(h, `h-3 ${['w-40', 'w-56', 'w-48', 'w-36'][i % 4]}`),
              Skeleton(h, 'ml-auto h-3 w-12'),
              Skeleton(h, 'h-3 w-10'),
            ),
        ),
      ),
    );
