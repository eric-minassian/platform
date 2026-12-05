/**
 * What an app costs: Cost Explorer's daily cost of everything tagged to it,
 * and what its servers would cost a month in each compute mode (the chooser's
 * daily estimate, and how far along a switch is).
 */
import type { StageCompute } from '@ericminassian/platform-core';
import { Schema } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { Head, type View } from 'effect/ui';
import { Html } from 'effect/ui/html';
import { failureOf } from '#domain/errors';
import { fmtNum, fmtUsd, fmtUsdEstimate, relTime } from '#domain/format';
import { DailyCostChart } from '../../../charts/DailyCostChart.ts';
import { ChartSkeleton } from '../../../charts/Legend.ts';
import { COMPUTE_LABEL } from '../../../features/deployments/parts.ts';
import { pageTitle } from '../../../links.ts';
import { GetCost } from '../../../queries/cost.ts';
import { AppRoute } from '../../../routes.ts';
import { ErrorState } from '../../../ui/ErrorState.ts';
import { Page } from '../../../ui/Page.ts';
import { Badge, PageHeader, Panel, Stat, StatLoading } from '../../../ui/parts.ts';
import { Term } from '../../../ui/Term.ts';

const CostRoute = AppRoute.subset(['Cost']);

export const CostPage = Html.component({
  name: 'CostPage',
  props: Schema.Struct({ route: CostRoute }),
  model: Schema.Null,
  message: Schema.Never,
  queries: { cost: { query: GetCost, args: ({ props }) => ({ app: props.route.params.app }) } },
}).make({
  init: () => null,
  update: ($) => $.model,
  head: ({ props }) => [Head.title(pageTitle('Cost', props.route))],
  view: (h) => {
    const app = h.props.route.params.app;
    const result = h.queries.cost;
    const header = PageHeader(h, {
      title: 'Cost',
      description: "Cost Explorer's figures for resources tagged to this app, refreshed daily.",
    });
    // While it's read, the page in its loaded shape: the figures' labels and fixed notes around
    // shimmers, and the chart's card with its subtitle, a chart's height and its footer.
    if (AsyncResult.isInitial(result)) {
      return Page(h, {
        children: [
          header,
          h.div
            .class('stats')
            .attr('aria-busy', 'true')
            .children(
              Object.values<Figure>(FIGURES).map(({ label, note }) =>
                h.div
                  .key(label)
                  .class('panel')
                  .children(StatLoading(h, label, note)),
              ),
            ),
          dailyPanel(h, ChartSkeleton(h, CHART_HEIGHT)),
        ],
      });
    }
    if (!AsyncResult.isSuccess(result)) {
      const failure = failureOf(result);
      return Page(h, {
        children: [
          header,
          // A card of its own (keyed): mounted in place under the header, not the loading state's
          // chart card slid up into the figures' row.
          Panel(h, {
            label: 'Cost',
            children: [
              ErrorState(h, {
                key: 'error',
                props: { title: "Couldn't load the cost", ...(failure === undefined ? {} : { failure }) },
              }),
            ],
          }).key('failed'),
        ],
      });
    }
    const c = result.value;
    const last7 = c.days.slice(-7).reduce((a, d) => a + d.usd, 0);
    const average = c.days.length > 0 ? c.days.reduce((a, d) => a + d.usd, 0) / c.days.length : 0;
    return Page(h, {
      children: [
        header,
        h.div
          .class('stats')
          .children(
            figure(h, FIGURES.month, fmtUsd(c.monthToDateUsd)),
            figure(h, FIGURES.week, fmtUsd(last7)),
            figure(h, FIGURES.average, fmtUsd(average), `over ${c.days.length} days`),
          ),
        dailyPanel(
          h,
          DailyCostChart(h, {
            series: [{ key: 'usd', label: 'Cost', color: 'var(--chart-1)', days: c.days }],
            ariaLabel: `${app} cost per day`,
            height: CHART_HEIGHT,
          }),
        ),
        c.compute === undefined || c.compute.length === 0 ? null : computePanel(h, c.compute),
      ],
    });
  },
});

interface Figure {
  readonly label: string;
  /** A note that doesn't wait on the answer, drawn while it's read too. */
  readonly note?: string;
}

/** The figures over the chart. */
const FIGURES = {
  month: { label: 'Month to date', note: 'this calendar month, UTC' },
  week: { label: 'Last 7 days', note: 'the latest day may be partial' },
  average: { label: 'Daily average' },
} satisfies Record<string, Figure>;

const figure = <M>(h: Html.H<M>, f: Figure, value: string, note?: string) =>
  h.div
    .key(f.label)
    .class('panel')
    .children(Stat(h, { label: f.label, value, note: f.note ?? note }));

const CHART_HEIGHT = 200;

/** Cost per day, around its chart (or the chart's skeleton). */
const dailyPanel = <M, R>(h: Html.H<M>, chart: View.Content<M, R>) =>
  Panel(h, {
    title: 'Cost per day',
    description: 'Resources tagged to the app',
    children: [
      chart,
      h.footer
        .class('panel-footer t-small t-secondary -mx-4 -mb-4 mt-4')
        .children('Shared platform resources (router, tables, buckets) count under Platform.'),
    ],
  });

/** A mode's estimate; the cheaper of the two says so in a badge, not in a coloured figure. */
const estimate = <M>(h: Html.H<M>, usd: number, cheaper: boolean, detail: string) =>
  h.div.children(
    h.div
      .class('flex items-center justify-end gap-2')
      .children(cheaper ? Badge(h, 'Cheaper') : null, `≈ ${fmtUsdEstimate(usd)}`),
    h.div.class('t-small t-secondary').children(detail),
  );

const computePanel = <M>(h: Html.H<M>, stages: ReadonlyArray<StageCompute>) =>
  Panel(h, {
    title: 'Server compute, per month',
    description: "Each mode priced daily from the stage's recent traffic, before the free tier",
    flush: true,
    children: [
      h.table
        .class('tbl')
        .attr('aria-label', 'Server compute')
        .children(
          h.thead.children(
            h.tr.children(
              h.th.attr('scope', 'col').children('Stage'),
              h.th.attr('scope', 'col').children('Runs in'),
              h.th.attr('scope', 'col').children(h.span.class('mono t-small').children('web.compute')),
              h.th
                .attrs({ scope: 'col', 'data-numeric': '' })
                .children(Term(h, { key: 'request', props: { term: 'request' } })),
              h.th
                .attrs({ scope: 'col', 'data-numeric': '' })
                .children(Term(h, { key: 'instance', props: { term: 'instance' } })),
              h.th.attrs({ scope: 'col', 'data-numeric': '' }).children('Requests a month'),
            ),
          ),
          h.tbody.children(
            stages.map((s) => {
              const e = s.estimate;
              const none = h.span.class('t-secondary').children('—');
              return h.tr.key(s.stage).children(
                h.td.class('mono').children(s.stage),
                h.td.children(
                  Badge(h, COMPUTE_LABEL[s.compute]),
                  s.streak === undefined
                    ? null
                    : h.div
                        .class('t-small t-secondary mt-1')
                        .children(
                          `${COMPUTE_LABEL[s.streak.to].toLowerCase()} cheaper, day ${s.streak.days} of 3`,
                        ),
                ),
                h.td.class('mono').children(s.setting),
                h.td
                  .attr('data-numeric', '')
                  .children(
                    e === undefined
                      ? none
                      : estimate(
                          h,
                          e.request.monthlyUsd,
                          e.request.monthlyUsd < e.instance.monthlyUsd,
                          `${fmtNum(e.request.coldStartsPerMonth)} cold starts`,
                        ),
                  ),
                h.td
                  .attr('data-numeric', '')
                  .children(
                    e === undefined
                      ? none
                      : estimate(
                          h,
                          e.instance.monthlyUsd,
                          e.instance.monthlyUsd < e.request.monthlyUsd,
                          `${fmtNum(e.instance.environmentHoursPerMonth)} environment hours`,
                        ),
                  ),
                h.td.attr('data-numeric', '').children(
                  e === undefined
                    ? none
                    : h.div.children(
                        h.div.children(fmtNum(e.requestsPerMonth)),
                        // When it was priced is the panel's "daily": the age stays in the title, off the figure.
                        h.div
                          .class('t-small t-secondary')
                          .attr('title', `Estimated ${relTime(e.at)}`)
                          .children(`based on the last ${e.days === 1 ? 'day' : `${e.days} days`}`),
                      ),
                ),
              );
            }),
          ),
        ),
      h.footer
        .class('panel-footer t-small t-secondary')
        .children(
          'On ',
          h.code.class('mono').children('auto'),
          ', a stage moves to the other mode once it has cost 25% less three days running. Previews always run in request mode.',
        ),
    ],
  });
