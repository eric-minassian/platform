/**
 * Logs Insights for when filters aren't enough: write a query, run it on the
 * stage's log groups over the page's window, and read the result as a table,
 * or as a chart when it is a `stats … by bin(…)`. The URL keeps the query last
 * run, so a link to it runs it again.
 */
import type { InsightsResponse } from '@ericminassian/platform-core';
import { AppName, StageName } from '@ericminassian/platform-core/platform-api';
import { absurd, Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { UiSchema } from 'effect/ui';
import { Html, HtmlKeyboard } from 'effect/ui/html';
import { failureMessage, failureOf } from '#domain/errors';
import { fmtBytes, fmtNum } from '#domain/format';
import { chartOf } from '#domain/insights';
import { TimeChart } from '../../charts/TimeChart.ts';
import { RunInsights } from '../../queries/logs.ts';
import { WindowArgs } from '../../queries/window.ts';
import { ConsoleKey } from '../../shell/ConsoleKey.ts';
import { Button, EmptyState, Flash, Kbd, Panel } from '../../ui/parts.ts';
import { withMod } from '../../ui/shortcut.ts';

export const SAMPLE_QUERY = `fields @timestamp, @message
| filter level = "error"
| sort @timestamp desc
| limit 100`;

const InsightsMessage = UiSchema.TaggedEnum({
  EditedDraft: { value: Schema.String },
  RequestedRun: {},
});

export const InsightsEvents = UiSchema.TaggedEnum({
  /** A query was run: the URL keeps it. */
  Ran: { query: Schema.String },
});

export const Insights = Html.component({
  name: 'Insights',
  props: Schema.Struct({
    app: AppName,
    stage: StageName,
    window: WindowArgs,
    /** The query the URL carries: run as soon as the page opens. Empty for none yet. */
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
              window: { ...props.window, live: 0 },
              query: model.ran.query,
              run: model.ran.run,
            },
    },
  },
}).make({
  init: ($) => ({
    draft: $.props.query === '' ? SAMPLE_QUERY : $.props.query,
    ran: $.props.query === '' ? null : { query: $.props.query, run: 0 },
  }),
  update: ($, message) => {
    switch (message._tag) {
      case 'EditedDraft':
        return $.evolve({ draft: message.value });
      case 'RequestedRun': {
        const query = $.model.draft.trim();
        if (query === '' || (AsyncResult.isSuccess($.queries.result) && $.queries.result.waiting))
          return $.model;
        return $.evolve({ ran: { query, run: ($.model.ran?.run ?? 0) + 1 } }).emit(
          InsightsEvents.Ran({ query }),
        );
      }
      default:
        return absurd<never>(message);
    }
  },
  view: (h, model) => {
    const result = h.queries.result;
    const running = AsyncResult.isWaiting(result);
    const run = InsightsMessage.RequestedRun();
    const rows = Math.min(14, Math.max(5, model.draft.split('\n').length + 1));
    return h.div.class('grid content-start gap-4').children(
      h.section
        .class('panel insights-editor')
        .attr('aria-label', 'Query')
        .children(
          h.textarea
            .class('insights-query')
            .attrs({
              'aria-label': 'Log query',
              'aria-keyshortcuts': 'Meta+Enter Control+Enter',
              spellcheck: 'false',
              rows: String(rows),
            })
            .value(model.draft)
            .on('input', ({ value }) => InsightsMessage.EditedDraft({ value }))
            .on(
              'keydown',
              HtmlKeyboard.shortcuts([{ key: 'Enter', mod: true, whileTyping: true, message: run }]),
              {
                preventDefault: true,
              },
            ),
          h.footer.class('panel-footer flex flex-wrap items-center gap-3').children(
            Button(h, {
              variant: 'primary',
              size: 's',
              icon: 'play',
              spinning: false,
              disabled: running || model.draft.trim() === '',
            })
              .attr('aria-keyshortcuts', 'Meta+Enter Control+Enter')
              .on('click', run)
              .children(running ? 'Running…' : 'Run query'),
            h.span
              .class('t-small t-secondary key-hint')
              .children(
                Kbd(h, withMod('↵')),
                ` runs it over the page's time window, on ${h.props.stage}'s log groups.`,
              ),
            h.span
              .class('t-small t-secondary touch-hint')
              .children(`Queries run over the page's time window, on ${h.props.stage}'s log groups.`),
          ),
        ),
      AsyncResult.isFailure(result) && !AsyncResult.isSuccess(result)
        ? Flash(h, {
            tone: 'bad',
            title: "The query didn't run",
            children: [
              failureOf(result) === undefined
                ? 'Logs Insights refused it.'
                : failureMessage(failureOf(result)!),
            ],
          })
        : null,
      AsyncResult.isSuccess(result)
        ? results(h, result.value, result.waiting, h.reads.prefs.utc)
        : AsyncResult.isInitial(result) && model.ran !== null
          ? Panel(h, {
              label: 'Results',
              children: [
                h.p.class('t-secondary p-5').attr('aria-busy', 'true').children('Running the query…'),
              ],
            })
          : model.ran === null
            ? Panel(h, {
                label: 'Results',
                children: [
                  EmptyState(h, {
                    icon: 'script',
                    title: 'Run a query to see its results',
                    children: [
                      'A query reads the raw lines, so it can filter, parse and aggregate anything. It costs $0.005 per GB it scans.',
                    ],
                  }),
                ],
              })
            : null,
    );
  },
});

const results = <M>(h: Html.H<M>, result: InsightsResponse, waiting: boolean, utc: boolean) => {
  const chart = chartOf(result);
  const seen = new Map<string, number>();
  const keyed = result.rows.map((cells) => {
    const base = cells.join('\u0000');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { key: `${base}#${n}`, cells };
  });
  return Panel(h, {
    title: 'Results',
    description: `${fmtNum(result.recordsMatched)} matched of ${fmtNum(result.recordsScanned)} scanned · ${fmtBytes(result.bytesScanned)}`,
    dimmed: waiting,
    flush: true,
    actions:
      chart !== undefined && chart.series.length > 1
        ? [
            h.ul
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
          ]
        : [],
    children: [
      chart === undefined
        ? null
        : h.div.class('px-4 pb-4').children(
            TimeChart(
              h,
              {
                timestamps: chart.timestamps,
                stepMs: chart.stepMs,
                series: chart.series,
                kind: 'bar',
                unit: 'count',
                log: false,
                height: 200,
                ariaLabel: 'Query result over time',
                markers: [],
                utc,
                now: (chart.timestamps.at(-1) ?? 0) + chart.stepMs,
                zoomable: false,
              },
              { empty: 'No rows' },
            ),
          ),
      result.rows.length === 0
        ? EmptyState(h, {
            icon: 'search',
            title: 'No rows',
            children: ['The query matched nothing in this window.'],
          })
        : h.div.class('insights-table').children(
            h.table.class('tbl').children(
              h.thead.children(
                h.tr.children(
                  result.columns.map((c, i) => h.th.key(`${i}:${c}`).attr('scope', 'col').children(c)),
                ),
              ),
              h.tbody.children(
                keyed.map((row) =>
                  h.tr.key(row.key).children(
                    row.cells.map((cell, i) =>
                      h.td
                        .key(String(i))
                        .class('mono insights-cell')
                        .children(cell ?? ''),
                    ),
                  ),
                ),
              ),
            ),
          ),
    ],
  });
};
